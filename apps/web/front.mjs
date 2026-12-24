// D-74: the way from this site to the API when the API runs on a server of the owner's. What comes in under /api is passed
// on to there, so for the browser and the apps nothing changes: the same address, the same cookies, no other site.
//
// It is only in a build that is given BEDO_API_ORIGIN, and then in two places, from this one file:
// - as an Edge Function of Netlify, in the city nearest to the visitor (scripts/api-front.mjs puts it there);
// - as the site's own /api route (app/api/_on-server), in case Netlify goes past the edge function because it does not
//   start. The API and its way to the old database are not in such a build at all (next.config.ts).
// So this file has no imports and uses only what both have: Request, Response, fetch and crypto.
/* global AbortSignal, Headers, Response, TextEncoder, crypto, fetch */

/** Made from a secret that both sides have, as on the server (apps/api/src/server/program.ts: frontProof). */
const FRONT_PURPOSE = 'bedo website front v1';
/** Every answer of the program on the server has this header. An answer without it comes from something on the way. */
const PROGRAM_HEADER = 'x-bedo-program';
/** The API takes no more than this, and does not have to be sent more (apps/api/src/app.ts). */
const BODY_LIMIT_BYTES = 1024 * 1024;
/** Netlify waits 40 seconds for an edge function's answer. */
const ANSWER_LIMIT_MS = 35_000;

/** Request headers of one connection, and those in which something on the way names an address, a host or a scheme. */
const NOT_SENT =
  /^(?:x-bedo-(?:front|address|site|cloudflare-visitor)|x-forwarded-.*|forwarded|x-real-ip|true-client-ip|cf-.*|cdn-loop|x-nf-.*|netlify-.*|via|host|connection|keep-alive|proxy-.*|transfer-encoding|te|trailer|upgrade|expect|content-length|accept-encoding)$/;
/** Response headers of one connection, and those that Cloudflare says about itself: they are not true for this site. */
const NOT_SHOWN =
  /^(?:x-bedo-program|connection|keep-alive|proxy-.*|transfer-encoding|trailer|upgrade|content-encoding|content-length|set-cookie|server|via|date|age|alt-svc|nel|report-to|reporting-endpoints|server-timing|speculation-rules|cf-.*|cdn-.*|x-nf-.*)$/;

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

/**
 * The body, or null when there is more of it than the API takes.
 * @param {Request} request
 * @returns {Promise<Uint8Array<ArrayBuffer> | undefined | null>}
 */
async function bodyOf(request) {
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
 * Passes one request on to the program on the server and gives back its answer. Whatever goes wrong on the way is an
 * answer that the apps know: "temporarily unavailable". It is never sent twice: what was sent may have arrived.
 * @param {Request} request As the browser sent it.
 * @param {{ origin: string, secret: string | undefined, address: string | null | undefined }} options Where the program
 *   is, the secret that both sides have, and the address from which the visitor reached Netlify.
 * @returns {Promise<Response>}
 */
export async function passOn(request, { origin, secret, address }) {
  const url = new URL(request.url);
  const what = `${request.method} ${url.pathname}`;
  if (!secret) {
    // A preview of the site: the server's variables are there for the live site only (docs/DEPLOYMENT.md, section 2).
    console.error(`The API: ACCESS_TOKEN_SECRET is not set here, so nothing can be asked of the server (${what})`);
    return unavailable();
  }
  const body = await bodyOf(request);
  if (body === null) return refusal(413, 'VALIDATION_FAILED', 'The request is not valid.');

  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (!NOT_SENT.test(name)) headers.set(name, value);
  });
  headers.set('x-bedo-front', await proofFrom(secret));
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
    console.error(`The API: the server was not reached for ${what}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    return unavailable();
  }
  if (!answer.headers.has(PROGRAM_HEADER)) {
    console.error(`The API: ${what} was answered with ${answer.status} by ${answer.headers.get('server') ?? 'something'} on the way, not by the server${answer.headers.has('cf-mitigated') ? ' (Cloudflare holds the site for a robot)' : ''}`);
    await answer.body?.cancel().catch(() => undefined);
    return unavailable();
  }
  const shown = new Headers();
  answer.headers.forEach((value, name) => {
    if (!NOT_SHOWN.test(name)) shown.set(name, value);
  });
  for (const cookie of answer.headers.getSetCookie()) {
    if (!/^_{1,2}cf/i.test(cookie)) shown.append('set-cookie', cookie);
  }
  const empty = request.method === 'HEAD' || answer.status === 204 || answer.status === 304;
  return new Response(empty ? null : answer.body, { status: answer.status, headers: shown });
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
