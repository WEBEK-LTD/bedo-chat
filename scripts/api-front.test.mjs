// D-74: the front that passes /api on to the owner's server, and the edge function that is made from it.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { apiOrigin, passOn } from '../apps/web/front.mjs';
import { edgeFunction, placeFront, PLACES } from './api-front.mjs';
/* global ReadableStream, Request */

const SECRET = 'a secret that only the two sides have 0123456789';
const PROOF = createHmac('sha256', SECRET).update('bedo website front v1').digest('hex');

/** The program on the server, as far as the front knows it. */
let answer;
let seen = [];
const server = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    seen.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
    answer(request, response);
  });
});
const errors = mock.method(console, 'error', () => undefined);
let origin;
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  errors.mock.resetCalls();
  answer = (_request, response) => response.writeHead(200, { 'x-bedo-program': '1', 'content-type': 'application/json' }).end('{"ok":true}');
});

const front = (url, init = {}, options = {}) => passOn(new Request(`https://bedochat.com${url}`, init), { origin, secret: SECRET, address: '203.0.113.7', ...options });
const said = () => errors.mock.calls.map((call) => call.arguments.join(' ')).join('\n');

test('it hands on what the browser asks, with the proof and what the server has to know about the visitor', async () => {
  const response = await front('/api/v1/chats?limit=5&q=%D9%85', {
    method: 'POST',
    headers: { host: 'bedochat.com', 'content-type': 'application/json', cookie: 'a=1; b=2', authorization: 'Bearer x', origin: 'https://bedochat.com', 'x-bedo-csrf': '1', 'user-agent': 'A phone', 'accept-language': 'ar' },
    body: '{"text":"مرحبا"}',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, '/api/v1/chats?limit=5&q=%D9%85');
  assert.equal(seen[0].body, '{"text":"مرحبا"}');
  for (const [name, value] of Object.entries({
    'x-bedo-front': PROOF,
    'x-bedo-site': 'https://bedochat.com',
    'x-bedo-address': '203.0.113.7',
    'content-type': 'application/json',
    cookie: 'a=1; b=2',
    authorization: 'Bearer x',
    origin: 'https://bedochat.com',
    'x-bedo-csrf': '1',
    'user-agent': 'A phone',
    'accept-language': 'ar',
  })) {
    assert.equal(seen[0].headers[name], value, name);
  }
  assert.equal(seen[0].headers['x-bedo-cloudflare-visitor'], undefined);
});

test('what a visitor or something on the way says about addresses, hosts and proofs goes no further', async () => {
  await front('/api/v1/me', {
    headers: {
      'x-bedo-front': 'mine', 'x-bedo-address': '192.0.2.1', 'x-bedo-site': 'https://evil.example', 'x-bedo-cloudflare-visitor': '192.0.2.2',
      'x-forwarded-for': '192.0.2.3', 'x-forwarded-host': 'evil.example', forwarded: 'for=192.0.2.4', 'x-real-ip': '192.0.2.5', 'true-client-ip': '192.0.2.6',
      'cf-connecting-ip': '198.51.100.9', 'cf-ray': '1', 'cdn-loop': 'netlify', 'x-nf-client-connection-ip': '192.0.2.7', 'x-nf-request-id': '01', via: '1.1 x',
    },
  });
  const { headers } = seen[0];
  assert.equal(headers['x-bedo-front'], PROOF);
  assert.equal(headers['x-bedo-address'], '203.0.113.7');
  assert.equal(headers['x-bedo-site'], 'https://bedochat.com');
  // D-69: only the API decides whether to believe it.
  assert.equal(headers['x-bedo-cloudflare-visitor'], '198.51.100.9');
  assert.ok(!JSON.stringify(headers).includes('192.0.2.'));
  for (const name of ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'true-client-ip', 'cf-connecting-ip', 'cf-ray', 'cdn-loop', 'x-nf-client-connection-ip', 'x-nf-request-id', 'via']) {
    assert.equal(headers[name], undefined, name);
  }
});

test('no path leads to another place', async () => {
  for (const path of ['//elsewhere.example/api/v1/me', '/api/..//elsewhere.example', '/api/@elsewhere.example']) assert.equal((await front(path)).status, 200, path);
  assert.deepEqual(seen.map(({ url, headers }) => [url, headers.host]), ['//elsewhere.example/api/v1/me', '//elsewhere.example', '/api/@elsewhere.example'].map((path) => [path, new URL(origin).host]));
});

test('the answer comes back as the server gave it, without what Cloudflare says about itself', async () => {
  answer = (_request, response) =>
    response
      .writeHead(429, {
        'x-bedo-program': '1',
        'content-type': 'application/json; charset=utf-8',
        'content-encoding': 'gzip',
        'cache-control': 'no-store',
        'retry-after': '30',
        'x-request-id': 'r1',
        'set-cookie': ['bedo_session=1; Path=/api; HttpOnly; Secure', '__cf_bm=2; Path=/; Domain=.bedochat.com', '_cfuvid=3; Path=/', 'bedo_other=4; Path=/api'],
        'alt-svc': 'h3=":443"; ma=86400',
        nel: '{}',
        'report-to': '{}',
        server: 'cloudflare',
        'cf-ray': '1-SYD',
        'cf-cache-status': 'DYNAMIC',
      })
      .end(gzipSync('{"error":{"code":"RATE_LIMITED"}}'));
  const response = await front('/api/v1/me');
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: { code: 'RATE_LIMITED' } });
  assert.deepEqual(response.headers.getSetCookie(), ['bedo_session=1; Path=/api; HttpOnly; Secure', 'bedo_other=4; Path=/api']);
  assert.deepEqual([...new Set(response.headers.keys())].sort(), ['cache-control', 'content-type', 'retry-after', 'set-cookie', 'x-request-id']);
});

test('answers without a body, and HEAD', async () => {
  answer = (_request, response) => response.writeHead(204, { 'x-bedo-program': '1' }).end();
  assert.equal((await front('/api/v1/auth/logout', { method: 'POST' })).status, 204);
  answer = (_request, response) => response.writeHead(200, { 'x-bedo-program': '1', 'content-type': 'application/json' }).end();
  const head = await front('/api/health/live', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('an answer that is not the program\'s own is "temporarily unavailable" and says nothing about the way', async () => {
  const pages = [
    [530, { server: 'cloudflare' }, 'error code: 1033'],
    [502, { server: 'cloudflare', 'content-type': 'text/html' }, '<html>Bad gateway'],
    [403, { server: 'cloudflare', 'cf-mitigated': 'challenge' }, '<html>Just a moment...'],
    // A program with another secret answers everybody with this one, without its header.
    [404, { 'content-type': 'application/json' }, '{"error":{"code":"NOT_FOUND"}}'],
    [200, { 'content-type': 'text/html' }, 'Another site'],
    [302, { location: 'https://evil.example/' }, ''],
  ];
  for (const [status, headers, body] of pages) {
    answer = (_request, response) => response.writeHead(status, headers).end(body);
    const response = await front('/api/v1/me?token=hidden');
    assert.equal(response.status, 503, String(status));
    assert.equal(response.headers.get('retry-after'), '5');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { error } = await response.json();
    assert.equal(error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(error.retryAfterSeconds, 5);
    assert.match(error.requestId, /^[0-9a-f-]{36}$/);
  }
  assert.equal(seen.length, pages.length, 'nothing is sent twice');
  assert.match(said(), /GET \/api\/v1\/me was answered with 530 by cloudflare on the way/);
  assert.match(said(), /403 by cloudflare on the way, not by the server \(Cloudflare holds the site for a robot\)/);
  assert.ok(!said().includes('hidden'), 'what is behind the question mark is not written down');
});

test('a server that is not there, and one that hangs up', async () => {
  const response = await front('/api/v1/me', {}, { origin: 'http://127.0.0.1:9' });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'SERVICE_UNAVAILABLE');
  answer = (request) => request.socket.destroy();
  assert.equal((await front('/api/v1/chats', { method: 'POST', body: '{}' })).status, 503);
  assert.equal(seen.length, 1, 'it may have arrived, so it is not sent again');
});

test('more than the API takes is refused here, with the answer of the API', async () => {
  const limit = 1024 * 1024;
  assert.equal((await front('/api/v1/chats', { method: 'POST', body: 'x'.repeat(limit) })).status, 200);
  assert.equal(seen[0].body.length, limit);
  const streamed = () => new ReadableStream({ start(to) { to.enqueue(new Uint8Array(limit)); to.enqueue(new Uint8Array(1)); to.close(); } });
  for (const init of [{ body: 'x'.repeat(limit + 1), headers: { 'content-length': String(limit + 1) } }, { body: streamed(), duplex: 'half' }]) {
    const response = await front('/api/v1/chats', { method: 'POST', ...init });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error.code, 'VALIDATION_FAILED');
  }
  assert.equal(seen.length, 1);
});

test('without the secret (a preview of the site) nobody is asked', async () => {
  const response = await front('/api/v1/me', {}, { secret: undefined });
  assert.equal(response.status, 503);
  assert.equal(seen.length, 0);
  assert.match(said(), /ACCESS_TOKEN_SECRET is not set here/);
});

test('the address of the server: https and nothing behind the name', () => {
  assert.equal(apiOrigin('https://api.bedochat.com'), 'https://api.bedochat.com');
  assert.equal(apiOrigin('https://api.bedochat.com/'), 'https://api.bedochat.com');
  assert.equal(apiOrigin('http://127.0.0.1:4100'), 'http://127.0.0.1:4100');
  for (const wrong of ['', 'api.bedochat.com', 'http://api.bedochat.com', 'https://api.bedochat.com/api', 'https://*.bedochat.com', 'https://a:b@api.bedochat.com', 'https://api.bedochat.com?x=1']) {
    assert.throws(() => apiOrigin(wrong), /BEDO_API_ORIGIN must be an https origin/, wrong);
  }
});

test('the edge function does the same, from one file without imports', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bedo-front-'));
  try {
    const source = edgeFunction(origin);
    assert.doesNotMatch(source, /^\s*import\b/m);
    assert.ok(!source.includes(SECRET));
    writeFileSync(path.join(folder, 'edge.mjs'), source);
    const made = await import(pathToFileURL(path.join(folder, 'edge.mjs')).href);
    assert.deepEqual(made.config.path, ['/api', '/api/*']);
    assert.equal(made.config.onError, 'bypass');
    const asked = [];
    globalThis.Netlify = { env: { get: (name) => (asked.push(name), SECRET) } };
    const response = await made.default(new Request('https://bedochat.com/api/v1/me', { headers: { host: 'bedochat.com' } }), { ip: '198.51.100.77' });
    assert.equal(response.status, 200);
    assert.deepEqual(asked, ['ACCESS_TOKEN_SECRET']);
    assert.equal(seen[0].headers['x-bedo-address'], '198.51.100.77');
    assert.equal(seen[0].headers['x-bedo-front'], PROOF);
  } finally {
    delete globalThis.Netlify;
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a build gets an edge function only when it is given the server, and an old one does not stay', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bedo-front-'));
  const files = PLACES.map((place) => path.join(folder, place, 'bedo-api.mjs'));
  try {
    assert.deepEqual(PLACES, ['apps/web/.netlify/v1/edge-functions', 'apps/admin/.netlify/v1/edge-functions']);
    assert.equal(placeFront(undefined, folder), false);
    assert.ok(!existsSync(path.join(folder, 'apps')));
    assert.equal(placeFront('https://api.bedochat.com', folder), true);
    for (const file of files) assert.match(readFileSync(file, 'utf8'), /^const origin = "https:\/\/api\.bedochat\.com";$/m);
    mkdirSync(path.join(folder, 'apps/web/.netlify/v1/functions'));
    assert.equal(placeFront('', folder), false);
    for (const file of files) assert.ok(!existsSync(file), file);
    assert.throws(() => placeFront('http://api.bedochat.com', folder), /BEDO_API_ORIGIN/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('today the API is inside the site: no build is given a server yet', () => {
  const root = new URL('../', import.meta.url);
  for (const file of ['apps/web/netlify.toml', 'apps/admin/netlify.toml']) assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), /^\s*BEDO_API_ORIGIN\s*=/m, file);
  assert.ok(!existsSync(new URL('apps/web/netlify/edge-functions', root)));
});
