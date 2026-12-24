import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { Logger } from '@nestjs/common';
import { BODY_LIMIT_BYTES } from '../app.js';
import { CLOUDFLARE_VISITOR_HEADER } from '../common/cloudflare.js';
import { API_PUBLIC_PATH } from '../security/csrf.js';
import { type ApiHandler, CLIENT_IP_HEADER, errorResponse } from '../serverless.js';

/**
 * D-73: the API as a program of its own, for a server of the owner's. The pages stay where they are, and what comes in
 * there under /api is passed on to this program by the website's front (at Netlify's edge). Every request is answered by
 * exactly the same code as inside the website (serverless.ts); only what is around it is different: the program runs all
 * the time, so it keeps its database connections.
 *
 * Only requests that carry the front's proof are answered. What the front says about a visitor (their address, the site
 * they are on) is believed because of that proof, and nothing else that names an address is.
 */

/** The proof that a request comes from the website's front: frontProof(). */
export const FRONT_HEADER = 'x-bedo-front';
/** The address from which the visitor reached the front. */
export const FRONT_ADDRESS_HEADER = 'x-bedo-address';
/** What the visitor's browser calls itself, or nothing: on the way here the User-Agent header is the front's own. */
export const FRONT_AGENT_HEADER = 'x-bedo-agent';
/** The site the browser is on, such as https://bedochat.com: on the way here the Host header names this program instead. */
export const FRONT_SITE_HEADER = 'x-bedo-site';
/** What Cloudflare told the front about the visitor (D-69); on the way here the header of that name is about the front. */
export const FRONT_CLOUDFLARE_HEADER = 'x-bedo-cloudflare-visitor';
/** On every answer to the front, with the state of this server: so it can tell it from an answer of something on the way (D-74). */
export const PROGRAM_HEADER = 'x-bedo-program';
/** On its answer about its health: which version of the program this is, and which one is the newest (D-76). */
export const UPDATES_HEADER = 'x-bedo-updates';

/**
 * D-76: whether this server is the one the site works with. `open`: its database is the live one. `moving`: the live
 * data is on its way between this server and the old database, and until it has arrived nothing may be written on either
 * side. `closed`: the site works with the old database.
 */
export type ServerState = 'open' | 'moving' | 'closed';

const FRONT_PURPOSE = 'bedo website front v1';

/** Made from a secret that both sides have (ACCESS_TOKEN_SECRET), as for the scheduled function; the secret stays there. */
export function frontProof(accessTokenSecret: string): string {
  return createHmac('sha256', accessTokenSecret).update(FRONT_PURPOSE).digest('hex');
}

/** Headers in which something on the way here names an address, a host or a scheme. */
const ROUTE_HEADERS = /^(?:x-bedo-(?:front|address|site|agent|cloudflare-visitor)|x-forwarded-.*|forwarded|x-real-ip|true-client-ip|cf-.*|cdn-loop|x-nf-.*)$/;

/** Tunnels keep a connection that nobody uses for 90 seconds; this side must not be the one that closes it. */
const KEEP_ALIVE_MS = 120_000;
/** How long the program waits for what it is still doing before it ends. */
const LAST_WORK_MS = 20_000;
/** While the site moves, the apps are told to come back after this long. */
const MOVING_RETRY_SECONDS = 5;
/** What the site asks when somebody wants to know how it finds this server (site-or-server.ts). */
const HEALTH_PATH = `${API_PUBLIC_PATH}/health/live`;
/** Where the app sends a message (messaging.controller.ts). */
const SEND_PATH = /^\/api\/v1\/chats\/[^/]+\/messages$/;

export interface ProgramOptions {
  api: ApiHandler;
  /** The proof that requests must carry. */
  proof: string;
  /** Asked for every request (D-76). Without it the server is always the open one, as in the trial. */
  state?: () => ServerState;
  /** What it says about its own version (state.ts: updatesIn). */
  updates?: () => string | null;
  /** Requests that are not for the API (the trial's photos and files). They carry the proof too. */
  other?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
}

export interface Program {
  readonly server: Server;
  /** Whether a request comes from the website's front. */
  isFront(request: IncomingMessage): boolean;
  /** Takes no new requests, finishes those it has and their work after the response, and closes the application. */
  close(): Promise<void>;
}

const one = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/** The body, up to one byte more than the API accepts: then the API refuses it, and the rest is not read. */
async function readBody(request: IncomingMessage): Promise<{ body: Buffer; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) break;
  }
  return { body: Buffer.concat(chunks).subarray(0, BODY_LIMIT_BYTES + 1), tooLarge: size > BODY_LIMIT_BYTES };
}

/** The request as the website itself would have handed it to the API. */
function websiteRequest(incoming: IncomingMessage, body: Buffer): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined || ROUTE_HEADERS.test(name) || name === 'connection' || name === 'keep-alive' || name === 'transfer-encoding') continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const site = new URL(one(incoming.headers[FRONT_SITE_HEADER]) ?? `https://${incoming.headers.host ?? 'localhost'}`);
  headers.set('host', site.host);
  // The front of the trial says nothing about it, and leaves the browser's own header as it is.
  const agent = one(incoming.headers[FRONT_AGENT_HEADER]);
  if (agent) headers.set('user-agent', agent);
  else if (agent === '') headers.delete('user-agent');
  const address = one(incoming.headers[FRONT_ADDRESS_HEADER]);
  if (address) headers.set(CLIENT_IP_HEADER, address);
  const behindCloudflare = one(incoming.headers[FRONT_CLOUDFLARE_HEADER]);
  if (behindCloudflare) headers.set(CLOUDFLARE_VISITOR_HEADER, behindCloudflare);
  const method = incoming.method ?? 'GET';
  // Put together, not resolved: a path like //elsewhere/api names no other site here.
  return new Request(new URL(`${site.origin}${incoming.url?.startsWith('/') ? incoming.url : '/'}`), {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' || body.length === 0 ? undefined : new Uint8Array(body),
  });
}

function outgoingHeaders(response: Response): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  return headers;
}

/**
 * The answer to a request that this server may not carry out now. The apps know both answers and ask again by
 * themselves. A message has one of its own: after "temporarily unavailable" the app tries it only a few times, but
 * after "too many at the moment" as often as it takes.
 */
function notNow(method: string | undefined, path: string): Response {
  return method === 'POST' && SEND_PATH.test(path)
    ? errorResponse(429, 'RATE_LIMITED', 'Too many requests. Try again later.', MOVING_RETRY_SECONDS)
    : errorResponse(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable.', MOVING_RETRY_SECONDS);
}

export function createProgram({ api, proof, other, updates = () => null, state = () => 'open' }: ProgramOptions): Program {
  const logger = new Logger('Server');
  const expected = Buffer.from(proof, 'utf8');
  /** Requests being answered, and work that goes on after its response. */
  const working = new Set<Promise<void>>();
  let closing: Promise<void> | null = null;

  const isFront = (request: IncomingMessage): boolean => {
    const given = Buffer.from(one(request.headers[FRONT_HEADER]) ?? '', 'utf8');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const track = (work: Promise<void>): void => {
    working.add(work);
    void work.finally(() => working.delete(work));
  };

  const send = async (request: IncomingMessage, outgoing: ServerResponse, response: Response, last = false, now: ServerState = 'open'): Promise<void> => {
    const body = Buffer.from(await response.arrayBuffer());
    if (outgoing.destroyed) return; // the visitor is gone
    if (isFront(request)) outgoing.setHeader(PROGRAM_HEADER, now);
    // The connections of a program that is ending are closed one by one, each after its answer.
    if (last || closing) outgoing.setHeader('connection', 'close');
    const empty = request.method === 'HEAD' || response.status === 204 || response.status === 304;
    outgoing.writeHead(response.status, { ...outgoingHeaders(response), ...(empty ? {} : { 'content-length': body.length }) });
    outgoing.end(empty ? undefined : body);
  };

  const respond = async (request: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
    if (!isFront(request)) {
      await send(request, outgoing, errorResponse(404, 'NOT_FOUND', 'Not found.'), true);
      return;
    }
    const path = (request.url ?? '/').split('?', 1)[0]!;
    if (path !== API_PUBLIC_PATH && !path.startsWith(`${API_PUBLIC_PATH}/`) && (await other?.(request, outgoing))) return;
    if (path === HEALTH_PATH) {
      const said = updates();
      if (said) outgoing.setHeader(UPDATES_HEADER, said);
    }
    const { body, tooLarge } = await readBody(request);
    // Asked only now, when all of the request is here: what is carried out has begun before the state changes, and is
    // waited for by the one who changes it.
    const now = state();
    if (now !== 'open') {
      await send(request, outgoing, notNow(request.method, path), tooLarge, now);
      return;
    }
    const after: Array<() => Promise<void>> = [];
    const response = await api.handle(websiteRequest(request, body), { after: (work) => after.push(work) });
    await send(request, outgoing, response, tooLarge);
    // Codes, notifications and signals begin when the answer is on its way, as on the website.
    await Promise.all(after.map((work) => work()));
  };

  const server = createServer({ keepAlive: true, keepAliveTimeout: KEEP_ALIVE_MS }, (request, outgoing) => {
    outgoing.on('error', () => undefined); // the visitor went away while the answer was written
    track(
      respond(request, outgoing).catch(async (error: unknown) => {
        if (request.destroyed && !request.complete) return; // cut off while it was still arriving
        logger.error(`${request.method} ${(request.url ?? '').split('?', 1)[0]} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        if (!outgoing.headersSent) await send(request, outgoing, errorResponse(500, 'INTERNAL', 'Something went wrong.'), true).catch(() => outgoing.destroy());
      }),
    );
  });

  return {
    server,
    isFront,
    close() {
      closing ??= (async () => {
        const closed = server.listening ? new Promise<void>((resolve) => server.close(() => resolve())) : Promise.resolve();
        server.closeIdleConnections();
        let limit: NodeJS.Timeout | undefined;
        const finished = (async () => {
          while (working.size > 0) await Promise.allSettled([...working]);
        })();
        await Promise.race([
          finished,
          new Promise<void>((resolve) => {
            limit = setTimeout(() => {
              logger.warn(`${working.size} requests were not finished in ${LAST_WORK_MS / 1000} seconds`);
              resolve();
            }, LAST_WORK_MS);
          }),
        ]);
        clearTimeout(limit);
        server.closeAllConnections();
        await closed;
        await api.close();
      })();
      return closing;
    },
  };
}
