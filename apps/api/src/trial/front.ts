import { createHash, timingSafeEqual } from 'node:crypto';
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import https from 'node:https';
import { FRONT_ADDRESS_HEADER, FRONT_HEADER, FRONT_SITE_HEADER } from '../server/program.js';
import { TRIAL_FILES_PATH } from './files.js';
import { TRIAL_REALTIME_PATH } from './realtime.js';

/**
 * D-73: the front of the trial on the owner's server. It does what Netlify does for the live site: it shows the pages
 * and passes what is meant for the API on to the program. The pages are the live site's own, fetched as any visitor gets
 * them; nothing of a visitor goes there, no cookie and no address. It has a network, and therefore neither the database
 * nor a secret of the program.
 *
 * The trial has real accounts in it, so nothing is shown without the key in the link that starts it.
 */
export const TRIAL_OPEN_PATH = '/trial/open/';
const COOKIE = '__Host-bedo-trial';

/** What a page's own request says about what it wants (Next.js), and nothing about who asks. */
const PAGE_REQUEST_HEADERS = ['accept', 'accept-encoding', 'accept-language', 'user-agent', 'range', 'if-none-match', 'if-modified-since', 'purpose', 'rsc'];
/** Headers that belong to one connection or to the live site's own way to its visitors. */
const NOT_PASSED_ON = /^(?:connection|keep-alive|proxy-.*|transfer-encoding|upgrade|te|trailer|set-cookie|alt-svc|nel|report-to|server|x-nf-.*|cf-.*)$/;

export interface FrontOptions {
  /** Where the trial's program listens. */
  program: string;
  proof: string;
  /** Opens the trial. */
  key: string;
  /** Where the pages come from. */
  pages: PagesSource;
}

export interface PagesSource {
  /** The live site, such as bedochat.com. */
  host: string;
  /** Its address, for a server that takes the site's name for one of its own websites. */
  address?: string;
  port?: number;
  /** Tests: a certificate that is not public. */
  ca?: string;
}

const digest = (text: string) => createHash('sha256').update(text).digest();

export function createFront({ program, proof, key, pages }: FrontOptions): http.Server {
  const expected = digest(key);
  const toProgram = new http.Agent({ keepAlive: true, maxSockets: 200 });
  const toPages = new https.Agent({ keepAlive: true, maxSockets: 50 });

  const isKey = (given: string) => timingSafeEqual(digest(given), expected);
  const isOpen = (request: IncomingMessage): boolean => {
    const cookies = (request.headers.cookie ?? '').split(/; */);
    return cookies.some((cookie) => cookie.startsWith(`${COOKIE}=`) && isKey(cookie.slice(COOKIE.length + 1)));
  };

  /** The visitor's request as the program wants it from a front. */
  const forProgram = (request: IncomingMessage): OutgoingHttpHeaders => {
    const headers: IncomingHttpHeaders = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (!name.startsWith('x-bedo-') || name === 'x-bedo-csrf') headers[name] = value;
    }
    return {
      ...headers,
      [FRONT_HEADER]: proof,
      [FRONT_SITE_HEADER]: `https://${request.headers.host}`,
      // cloudflared says who the visitor is; it is the only one that calls here.
      [FRONT_ADDRESS_HEADER]: String(request.headers['cf-connecting-ip'] ?? request.socket.remoteAddress ?? ''),
    };
  };

  const unavailable = (response: ServerResponse) => {
    if (response.headersSent) return void response.destroy();
    response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('The trial does not answer at the moment.\n');
  };

  const pass = (request: IncomingMessage, response: ServerResponse) => {
    const onward = http.request({ socketPath: program, agent: toProgram, method: request.method, path: request.url, headers: forProgram(request) }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    onward.on('error', () => unavailable(response));
    response.on('close', () => onward.destroy());
    request.pipe(onward);
  };

  const showPage = (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      request.resume();
      return void response.writeHead(405, { 'content-length': 0 }).end();
    }
    const headers: OutgoingHttpHeaders = { host: pages.host };
    for (const [name, value] of Object.entries(request.headers)) {
      if (PAGE_REQUEST_HEADERS.includes(name) || name.startsWith('next-')) headers[name] = value;
    }
    const onward = https.request(
      { host: pages.address ?? pages.host, port: pages.port ?? 443, servername: pages.host, ca: pages.ca, agent: toPages, method: request.method, path: request.url, headers, timeout: 20_000 },
      (answer) => {
        const shown: OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(answer.headers)) {
          if (!NOT_PASSED_ON.test(name)) shown[name] = value;
        }
        const site = `https://${pages.host}`;
        if (answer.headers.location?.startsWith(`${site}/`)) shown.location = answer.headers.location.slice(site.length);
        // The pages may call their own address. That new messages come over it too (wss) has to be said for some phones.
        const policy = answer.headers['content-security-policy'];
        if (typeof policy === 'string' && /^[a-z0-9.-]+(?::\d+)?$/i.test(request.headers.host ?? '')) {
          shown['content-security-policy'] = policy.replace("connect-src 'self'", `connect-src 'self' wss://${request.headers.host}`);
        }
        response.writeHead(answer.statusCode ?? 502, shown);
        answer.pipe(response);
      },
    );
    onward.on('timeout', () => onward.destroy(new Error('timeout')));
    onward.on('error', () => unavailable(response));
    response.on('close', () => onward.destroy());
    onward.end();
  };

  const server = http.createServer({ keepAliveTimeout: 120_000 }, (request, response) => {
    response.on('error', () => undefined);
    const path = (request.url ?? '/').split('?', 1)[0]!;
    if (path.startsWith(TRIAL_OPEN_PATH) && isKey(path.slice(TRIAL_OPEN_PATH.length))) {
      response.writeHead(303, {
        location: '/',
        'set-cookie': `${COOKIE}=${path.slice(TRIAL_OPEN_PATH.length)}; Path=/; Max-Age=86400; Secure; HttpOnly; SameSite=Lax`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      return void response.end();
    }
    if (!isOpen(request)) {
      request.resume();
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return void response.end('There is nothing here.\n');
    }
    if (path === '/api' || path.startsWith('/api/') || path.startsWith(TRIAL_FILES_PATH)) pass(request, response);
    else showPage(request, response);
  });

  server.on('upgrade', (request, visitor, head) => {
    visitor.on('error', () => visitor.destroy());
    if (!isOpen(request) || !request.url?.startsWith(TRIAL_REALTIME_PATH)) return void visitor.destroy();
    const onward = http.request({ socketPath: program, agent: false, path: request.url, headers: forProgram(request) });
    onward.on('upgrade', (answer, connection, first) => {
      connection.on('error', () => connection.destroy());
      const lines = Object.entries(answer.headers).map(([name, value]) => `${name}: ${String(value)}`);
      visitor.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (first.length > 0) visitor.write(first);
      if (head.length > 0) connection.write(head);
      visitor.pipe(connection).pipe(visitor);
      visitor.on('close', () => connection.destroy());
      connection.on('close', () => visitor.destroy());
    });
    onward.on('response', () => visitor.destroy());
    onward.on('error', () => visitor.destroy());
    onward.end();
  });
  server.on('close', () => {
    toProgram.destroy();
    toPages.destroy();
  });
  return server;
}
