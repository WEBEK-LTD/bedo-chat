// D-74, D-76: the way from this site to the API on the owner's server. What comes in under /api is passed on to there, so
// for the browser and the apps nothing changes: the same address, the same cookies, no other site.
//
// It is only in a build that is given BEDO_API_ORIGIN, the address of the server, and there in up to two places, from this
// one file:
// - in the site's own /api route (app/api/_on-server). The site's own API answers as always, until its database is closed
//   for the move: from then on the route passes on what comes in;
// - as an Edge Function of Netlify, in the city nearest to the visitor (scripts/api-front.mjs puts it there when it is
//   told so, after the move): it goes straight to the server, and hands back to the site what the server does not take.
// Which of the two databases may be written to is never decided here: the closed one refuses.
//
// This file has no imports and uses only what both places have: Request, Response, fetch and crypto.
/* global AbortSignal, Headers, Request, Response, TextEncoder, crypto, fetch */

/** Made from a secret that both sides have, as on the server (apps/api/src/server/program.ts: frontProof). */
const FRONT_PURPOSE = 'bedo website front v1';
/**
 * Every answer of the program on the server has this header, with the server's state (apps/api/src/server/program.ts).
 * An answer without it comes from something on the way.
 */
const PROGRAM_HEADER = 'x-bedo-program';
/** On its answer about its health: which version of the program it is, and which one is the newest (D-76). */
const UPDATES_HEADER = 'x-bedo-updates';
/**
 * What every request to the server calls itself; what the visitor's browser calls itself goes there beside it. Cloudflare,
 * which is on the way, looks at every request, and one with a browser's name that no browser sends looks like a lie to it.
 * With one name it treats a visitor's request as it treats the questions that are asked before the site moves.
 */
const FRONT_AGENT = 'Mozilla/5.0 (compatible; bedo-website)';
/** On a request that the edge hands back to the site: the server was asked already. */
export const HANDED_BACK_HEADER = 'x-bedo-handed-back';
/** Here the site says which of the two answers: its own API, or the server, as it finds it from where it is. */
export const SERVER_PATH = '/api/health/server';
/** The API takes no more than this, and does not have to be sent more (apps/api/src/app.ts). */
const BODY_LIMIT_BYTES = 1024 * 1024;
/** Netlify waits 40 seconds for an edge function's answer. */
const ANSWER_LIMIT_MS = 35_000;
/** After the server said that the site does not work with it, the edge asks it again only after this long. */
const CLOSED_MS = 10_000;

/**
 * Request headers of one connection, those in which something on the way names an address, a host or a scheme, and those
 * that are written here.
 */
const NOT_SENT =
  /^(?:x-bedo-(?:front|address|site|agent|cloudflare-visitor|handed-back)|user-agent|x-forwarded-.*|forwarded|x-real-ip|true-client-ip|cf-.*|cdn-loop|x-nf-.*|netlify-.*|via|host|connection|keep-alive|proxy-.*|transfer-encoding|te|trailer|upgrade|expect|content-length|accept-encoding)$/;
/** Response headers of one connection, and those that Cloudflare says about itself: they are not true for this site. */
const NOT_SHOWN =
  /^(?:x-bedo-(?:program|updates)|connection|keep-alive|proxy-.*|transfer-encoding|trailer|upgrade|content-encoding|content-length|set-cookie|server|via|date|age|alt-svc|nel|report-to|reporting-endpoints|server-timing|speculation-rules|cf-.*|cdn-.*|x-nf-.*)$/;

/** @type {{ secret: string, proof: Promise<string> } | null} */
let made = null;

/** @param {string} secret */
function proofFrom(secret) {
  if (made?.secret !== secret) {
    const text = new TextEncoder();
    const proof = crypto.subtle
      .importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      .then((key) => crypto.subtle.sign('HMAC', key, text.encode(FRONT_PURPOSE)))
      .then((signed) => Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, '0')).join(''));
    made = { secret, proof };
  }
  return made.proof;
}

/**
 * An answer in the form of the API's errors.
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {number} [retryAfterSeconds]
 */
function refusal(status, code, message, retryAfterSeconds) {
  return new Response(JSON.stringify({ error: { code, message, requestId: crypto.randomUUID(), ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(retryAfterSeconds ? { 'retry-after': String(retryAfterSeconds) } : {}),
    },
  });
}

const unavailable = () => refusal(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable.', 5);
export const tooLarge = () => refusal(413, 'VALIDATION_FAILED', 'The request is not valid.');

/**
 * The body, or null when there is more of it than the API takes.
 * @param {Request} request
 * @returns {Promise<Uint8Array<ArrayBuffer> | undefined | null>}
 */
export async function bodyOf(request) {
  if (request.method === 'GET' || request.method === 'HEAD' || !request.body) return undefined;
  if (Number(request.headers.get('content-length')) > BODY_LIMIT_BYTES) return null;
  const chunks = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > BODY_LIMIT_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

/**
 * Passes one request on to the program on the server. It is never sent there twice: what was sent may have arrived.
 *
 * `state` is what the server says about itself: `open`, it has carried the request out; `moving`, the site is on its way
 * between the two databases, and the answer is "busy"; `closed`, the site does not work with this server, and nothing was
 * done. `away`: no answer of the server's own, and `why` says what came instead. The answer that belongs to it is always
 * one that the apps know. `updates` is for the site's build, which waits for the server (scripts/wait-for-server.mjs).
 * @param {Pick<Request, 'method' | 'url' | 'headers'>} request As the browser sent it.
 * @param {Uint8Array<ArrayBuffer> | undefined} body
 * @param {{ origin: string, secret: string | undefined, address: string | null | undefined }} options Where the program
 *   is, the secret that both sides have, and the address from which the visitor reached Netlify.
 * @returns {Promise<{ state: 'open' | 'moving' | 'closed' | 'away', response: Response, why?: string, updates?: string }>}
 */
export async function passOn(request, body, { origin, secret, address }) {
  const url = new URL(request.url);
  const what = `${request.method} ${url.pathname}`;
  if (!secret) {
    // A preview of the site: the server's variables are there for the live site only (docs/DEPLOYMENT.md, section 2).
    console.error(`The API: ACCESS_TOKEN_SECRET is not set here, so nothing can be asked of the server (${what})`);
    return { state: 'away', response: unavailable(), why: 'ACCESS_TOKEN_SECRET is not set for this site' };
  }

  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (!NOT_SENT.test(name)) headers.set(name, value);
  });
  headers.set('x-bedo-front', await proofFrom(secret));
  headers.set('user-agent', FRONT_AGENT);
  headers.set('x-bedo-agent', request.headers.get('user-agent') ?? '');
  headers.set('x-bedo-site', `${url.protocol}//${request.headers.get('host') ?? url.host}`);
  if (address) headers.set('x-bedo-address', address);
  const behindCloudflare = request.headers.get('cf-connecting-ip');
  if (behindCloudflare) headers.set('x-bedo-cloudflare-visitor', behindCloudflare);

  /** @type {Response} */
  let answer;
  try {
    // Put together, not resolved: a path like //elsewhere/api leads to no other place.
    answer = await fetch(`${origin}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(ANSWER_LIMIT_MS) });
  } catch (error) {
    const why = reason(error);
    console.error(`The API: the server was not reached for ${what}: ${why}`);
    return { state: 'away', response: unavailable(), why };
  }
  const state = answer.headers.get(PROGRAM_HEADER);
  if (state !== 'open' && state !== 'moving' && state !== 'closed') {
    const why = `answered with ${answer.status} by ${answer.headers.get('server') ?? 'something'} on the way, not by the server${answer.headers.has('cf-mitigated') ? ' (Cloudflare takes the site for a robot: in its dashboard, under Security, Bot Fight Mode has to be off)' : ''}`;
    console.error(`The API: ${what} was ${why}`);
    await answer.body?.cancel().catch(() => undefined);
    return { state: 'away', response: unavailable(), why };
  }
  const shown = new Headers();
  answer.headers.forEach((value, name) => {
    if (!NOT_SHOWN.test(name)) shown.set(name, value);
  });
  for (const cookie of answer.headers.getSetCookie()) {
    if (!/^_{1,2}cf/i.test(cookie)) shown.append('set-cookie', cookie);
  }
  const empty = request.method === 'HEAD' || answer.status === 204 || answer.status === 304;
  const updates = answer.headers.get(UPDATES_HEADER);
  return { state, response: new Response(empty ? null : answer.body, { status: answer.status, headers: shown }), ...(updates ? { updates } : {}) };
}

/**
 * What went wrong on the way. What fetch says itself is only "fetch failed".
 * @param {unknown} error
 */
function reason(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = /** @type {{ code?: string, message?: string } | undefined} */ (error.cause);
  return [`${error.name}: ${error.message}`, cause?.code ?? cause?.message].filter(Boolean).join(': ');
}

/**
 * The same request once more, with the body that was read from it.
 * @param {Request} request
 * @param {Uint8Array<ArrayBuffer> | undefined} body
 * @param {Record<string, string>} [more] Headers that it gets as well.
 */
export function again(request, body, more = {}) {
  const headers = new Headers(request.headers);
  for (const [name, value] of Object.entries(more)) headers.set(name, value);
  return new Request(request.url, { method: request.method, headers, body });
}

let closedUntil = 0;

/**
 * At Netlify's edge: the server answers, and when the site does not work with it (any more), or it is not there, the
 * site itself does. Its own database refuses when it is closed, so nothing can be written in two places.
 * @param {Request} request
 * @param {{ ip?: string, next: (request: Request) => Promise<Response> }} context
 * @param {{ origin: string, secret: string | undefined }} options
 * @returns {Promise<Response | undefined>} Without an answer Netlify goes on to the site's own /api route.
 */
export async function atEdge(request, context, options) {
  if (Date.now() < closedUntil || new URL(request.url).pathname === SERVER_PATH) return undefined;
  const body = await bodyOf(request);
  if (body === null) return tooLarge();
  const { state, response } = await passOn(request, body, { ...options, address: context.ip });
  if (state === 'open' || state === 'moving') return response;
  if (state === 'closed') closedUntil = Date.now() + CLOSED_MS;
  return context.next(again(request, body, { [HANDED_BACK_HEADER]: state }));
}

/**
 * Checks the address of the program on the server: https and nothing behind the name (tests: this machine). Returns it
 * normalised, or throws.
 * @param {string} value
 * @returns {string}
 */
export function apiOrigin(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const here = url?.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (!url || (url.protocol !== 'https:' && !here) || url.origin !== value.replace(/\/$/, '') || value.includes('*')) {
    throw new Error(`BEDO_API_ORIGIN must be an https origin with no path, such as https://api.bedochat.com (got "${value}")`);
  }
  return url.origin;
}
