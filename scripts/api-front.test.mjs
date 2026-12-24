// D-74, D-76: the front that passes /api on to the owner's server, and the edge function that is made from it.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { again, apiOrigin, atEdge, bodyOf, HANDED_BACK_HEADER, passOn, SERVER_PATH, tooLarge } from '../apps/web/front.mjs';
import { edgeFunction, placeFront, PLACES, wanted } from './api-front.mjs';
/* global ReadableStream, Request, Response */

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
  answer = (_request, response) => response.writeHead(200, { 'x-bedo-program': 'open', 'content-type': 'application/json' }).end('{"ok":true}');
});

const asks = (url, init = {}) => new Request(`https://bedochat.com${url}`, init);
/** What the server says, and its answer. */
const pass = async (url, init = {}, options = {}) => {
  const request = asks(url, init);
  return passOn(request, await bodyOf(request), { origin, secret: SECRET, address: '203.0.113.7', ...options });
};
const front = async (...all) => (await pass(...all)).response;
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
    'user-agent': 'Mozilla/5.0 (compatible; bedo-website)',
    'x-bedo-agent': 'A phone',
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
        'x-bedo-program': 'open',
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
  answer = (_request, response) => response.writeHead(204, { 'x-bedo-program': 'open' }).end();
  assert.equal((await front('/api/v1/auth/logout', { method: 'POST' })).status, 204);
  answer = (_request, response) => response.writeHead(200, { 'x-bedo-program': 'open', 'content-type': 'application/json' }).end();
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
    [200, { 'x-bedo-program': 'something else' }, '{}'],
    [200, { 'content-type': 'text/html' }, 'Another site'],
    [302, { location: 'https://evil.example/' }, ''],
  ];
  for (const [status, headers, body] of pages) {
    answer = (_request, response) => response.writeHead(status, headers).end(body);
    const { state, response, why } = await pass('/api/v1/me?token=hidden');
    assert.equal(state, 'away');
    assert.equal(why.split(',')[0], `answered with ${status} by ${headers.server ?? 'something'} on the way`);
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
  assert.match(said(), /403 by cloudflare on the way, not by the server \(Cloudflare takes the site for a robot: .*Bot Fight Mode has to be off\)/);
  assert.ok(!said().includes('hidden'), 'what is behind the question mark is not written down');
});

test('a server that is not there, and one that hangs up', async () => {
  const { state, response, why } = await pass('/api/v1/me', {}, { origin: 'http://127.0.0.1:9' });
  assert.equal(state, 'away');
  assert.match(why, /^TypeError: fetch failed: /);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'SERVICE_UNAVAILABLE');
  answer = (request) => request.socket.destroy();
  assert.equal((await front('/api/v1/chats', { method: 'POST', body: '{}' })).status, 503);
  assert.equal(seen.length, 1, 'it may have arrived, so it is not sent again');
});

test('what the server says about itself comes with its answer, and not to the visitor', async () => {
  for (const [word, status] of [['open', 200], ['moving', 503], ['closed', 503]]) {
    answer = (_request, response) => response.writeHead(status, { 'x-bedo-program': word, 'content-type': 'application/json' }).end(`{"said":"${word}"}`);
    const { state, response } = await pass('/api/v1/me');
    assert.equal(state, word);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('x-bedo-program'), null);
    assert.deepEqual(await response.json(), { said: word });
  }
  // Which version it is, for the site's build.
  answer = (_request, response) => response.writeHead(200, { 'x-bedo-program': 'open', 'x-bedo-updates': '{"running":"abc"}' }).end('{}');
  const { updates, why, response } = await pass('/api/health/live');
  assert.equal(updates, '{"running":"abc"}');
  assert.equal(why, undefined);
  assert.equal(response.headers.get('x-bedo-updates'), null);
});

test('a body is read up to what the API takes', async () => {
  const limit = 1024 * 1024;
  assert.equal(await bodyOf(asks('/api/v1/me')), undefined);
  assert.equal(await bodyOf(asks('/api/v1/me', { method: 'HEAD' })), undefined);
  assert.equal(await bodyOf(asks('/api/v1/auth/logout', { method: 'POST' })), undefined);
  assert.equal(Buffer.from(await bodyOf(asks('/api/v1/chats', { method: 'POST', body: 'مرحبا' }))).toString(), 'مرحبا');
  assert.equal((await bodyOf(asks('/api/v1/chats', { method: 'POST', body: 'x'.repeat(limit) }))).length, limit);
  const streamed = () => new ReadableStream({ start(to) { to.enqueue(new Uint8Array(limit)); to.enqueue(new Uint8Array(1)); to.close(); } });
  for (const init of [{ body: 'x'.repeat(limit + 1), headers: { 'content-length': String(limit + 1) } }, { body: streamed(), duplex: 'half' }]) {
    assert.equal(await bodyOf(asks('/api/v1/chats', { method: 'POST', ...init })), null);
  }
  const response = tooLarge();
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, 'VALIDATION_FAILED');
});

test('the same request once more, for the site itself', async () => {
  const request = asks('/api/v1/chats?a=1', { method: 'POST', body: '{"text":"مرحبا"}', headers: { cookie: 'a=1; b=2', authorization: 'Bearer x', 'x-nf-client-connection-ip': '203.0.113.7' } });
  const body = await bodyOf(request);
  const same = again(request, body, { [HANDED_BACK_HEADER]: 'closed' });
  assert.equal(same.url, 'https://bedochat.com/api/v1/chats?a=1');
  assert.equal(same.method, 'POST');
  assert.deepEqual(Object.fromEntries(same.headers), { ...Object.fromEntries(request.headers), [HANDED_BACK_HEADER]: 'closed' });
  assert.equal(await same.text(), '{"text":"مرحبا"}');
  assert.equal(request.headers.has(HANDED_BACK_HEADER), false);
  assert.equal(again(asks('/api/v1/me'), undefined).body, null);
});

test('without the secret (a preview of the site) nobody is asked', async () => {
  const { state, response, why } = await pass('/api/v1/me', {}, { secret: undefined });
  assert.equal(state, 'away');
  assert.match(why, /ACCESS_TOKEN_SECRET is not set/);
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

test('at the edge the server answers, and what it does not take goes back to the site', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });
  /** What the site itself got, and what it answers. */
  let handedBack = [];
  const context = {
    ip: '198.51.100.77',
    next: async (request) => {
      handedBack.push({ url: request.url, method: request.method, said: request.headers.get(HANDED_BACK_HEADER), cookie: request.headers.get('cookie'), body: await request.text() });
      return new Response('from the site');
    },
  };
  const edge = async (url, init) => {
    handedBack = [];
    seen = [];
    return atEdge(asks(url, init), context, { origin, secret: SECRET });
  };
  const word = (state, status) => (answer = (_request, response) => response.writeHead(status, { 'x-bedo-program': state }).end(`the server, ${state}`));
  const post = { method: 'POST', body: '{"text":"مرحبا"}', headers: { cookie: 'a=1' } };

  word('open', 200);
  assert.equal(await (await edge('/api/v1/chats', post)).text(), 'the server, open');
  assert.equal(seen[0].headers['x-bedo-address'], '198.51.100.77');
  // On the way between the two databases its "busy" is the answer: the site's own database is closed too.
  word('moving', 429);
  assert.equal((await edge('/api/v1/chats', post)).status, 429);
  assert.deepEqual(handedBack, []);

  // The site does not work with the server (any more): the site answers, with all of the request.
  word('closed', 503);
  assert.equal(await (await edge('/api/v1/chats?a=1', post)).text(), 'from the site');
  assert.deepEqual(handedBack, [{ url: 'https://bedochat.com/api/v1/chats?a=1', method: 'POST', said: 'closed', cookie: 'a=1', body: '{"text":"مرحبا"}' }]);
  // For ten seconds nobody asks the server again. Without an answer Netlify goes on with the request as it is.
  assert.equal(await edge('/api/v1/chats', post), undefined);
  assert.equal(seen.length, 0);
  t.mock.timers.tick(9_999);
  assert.equal(await edge('/api/v1/me'), undefined);
  t.mock.timers.tick(1);
  word('open', 200);
  assert.equal(await (await edge('/api/v1/me')).text(), 'the server, open');

  // A server that is away is asked again at the next request; the site's own closed database refuses in the meantime.
  answer = (request) => request.socket.destroy();
  assert.equal(await (await edge('/api/v1/chats', post)).text(), 'from the site');
  assert.equal(handedBack[0].said, 'away');
  word('open', 200);
  assert.equal(await (await edge('/api/v1/me')).text(), 'the server, open');

  // How the server is, is said by the site itself.
  assert.equal(await edge(SERVER_PATH), undefined);
  assert.deepEqual([seen.length, handedBack.length], [0, 0]);

  const large = await edge('/api/v1/chats', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) });
  assert.equal(large.status, 413);
  assert.deepEqual([seen.length, handedBack.length], [0, 0]);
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
    const context = { ip: '198.51.100.77', next: async (request) => new Response(`the site: ${request.headers.get(HANDED_BACK_HEADER)}`) };
    const request = () => new Request('https://bedochat.com/api/v1/me', { headers: { host: 'bedochat.com' } });
    const response = await made.default(request(), context);
    assert.equal(response.status, 200);
    assert.deepEqual(asked, ['ACCESS_TOKEN_SECRET']);
    assert.equal(seen[0].headers['x-bedo-address'], '198.51.100.77');
    assert.equal(seen[0].headers['x-bedo-front'], PROOF);
    answer = (_request, response) => response.writeHead(503, { 'x-bedo-program': 'closed' }).end();
    assert.equal(await (await made.default(request(), context)).text(), 'the site: closed');
    assert.equal(await made.default(request(), context), undefined);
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

test('a build that knows the server has the edge function only with a word of its own', () => {
  const server = 'https://api.bedochat.com';
  assert.equal(wanted({}).edge, undefined);
  assert.equal(wanted({ BEDO_API_ORIGIN: '', BEDO_API_EDGE: '' }).edge, undefined);
  assert.equal(wanted({ BEDO_API_ORIGIN: server }).edge, undefined);
  assert.equal(wanted({ BEDO_API_ORIGIN: server, BEDO_API_EDGE: 'yes' }).edge, server);
  assert.throws(() => wanted({ BEDO_API_ORIGIN: server, BEDO_API_EDGE: 'on' }), /BEDO_API_EDGE is "yes" or not there at all/);
  assert.throws(() => wanted({ BEDO_API_EDGE: 'yes' }), /BEDO_API_EDGE needs BEDO_API_ORIGIN/);
});

test('the site knows where the server is, and asks its own API first as long as nobody has said otherwise (D-76)', () => {
  const root = new URL('../', import.meta.url);
  for (const file of ['apps/web/netlify.toml', 'apps/admin/netlify.toml']) {
    const said = readFileSync(new URL(file, root), 'utf8').match(/^\s*BEDO_API_(?:ORIGIN|EDGE)\s*=.*$/gm)?.map((line) => line.trim());
    // The address that the installer makes on the server: api. and the site's name (deploy/server/live/install.sh).
    assert.deepEqual(said, ['BEDO_API_ORIGIN = "https://api.bedochat.com"'], file);
  }
  assert.ok(!existsSync(new URL('apps/web/netlify/edge-functions', root)));
});
