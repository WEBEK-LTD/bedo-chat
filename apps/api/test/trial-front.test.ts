import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFront, TRIAL_OPEN_PATH } from '../src/trial/front.js';

/** D-73: the front of the trial: the live site's pages, the trial's own API, and nothing for anybody without the key. */
const KEY = 'the-key-in-the-link-0123456789';
const PROOF = 'the-proof';
const PAGE = gzipSync('<h1>Bedo Family</h1>');

let folder: string;
let site: https.Server;
let program: http.Server;
let front: http.Server;
const atSite: IncomingMessage[] = [];
const atProgram: Array<{ request: IncomingMessage; body: string }> = [];

function ask(target: string, { method = 'GET', headers = {}, body, open = true }: { method?: string; headers?: Record<string, string>; body?: string; open?: boolean } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const cookie = [headers.cookie, ...(open ? [`__Host-bedo-trial=${KEY}`] : [])].filter(Boolean).join('; ');
    const request = http.request(
      { port: (front.address() as AddressInfo).port, path: target, method, headers: { host: 'words.trycloudflare.com', 'cf-connecting-ip': '198.51.100.4', ...headers, ...(cookie ? { cookie } : {}) } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

beforeAll(async () => {
  folder = mkdtempSync(path.join(tmpdir(), 'bedo-trial-front-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${folder}/key.pem`, '-out', `${folder}/cert.pem`, '-days', '2', '-subj', '/CN=site.test', '-addext', 'subjectAltName=DNS:site.test'], { stdio: 'ignore' });
  const [key, cert] = [readFileSync(`${folder}/key.pem`), readFileSync(`${folder}/cert.pem`, 'utf8')];
  site = https.createServer({ key, cert }, (request, response) => {
    atSite.push(request);
    if (request.url === '/moved') return void response.writeHead(308, { location: 'https://site.test/login?x=1' }).end();
    if (request.url === '/outside') return void response.writeHead(302, { location: 'https://site.test.evil/x' }).end();
    if (request.url === '/same' && request.headers['if-none-match'] === '"1"') return void response.writeHead(304, { etag: '"1"' }).end();
    response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-security-policy': "default-src 'none'; connect-src 'self' https://x.supabase.co", 'set-cookie': 'live=1', 'x-nf-request-id': '1', etag: '"1"' }).end(PAGE);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  program = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += String(chunk)));
    request.on('end', () => {
      atProgram.push({ request, body });
      response.writeHead(201, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] }).end('{"ok":true}');
    });
  });
  program.on('upgrade', (request, socket, head) => {
    atProgram.push({ request, body: String(head) });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: abc\r\n\r\nfirst;');
    socket.on('data', (chunk: Buffer) => socket.write(`echo ${String(chunk)};`));
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => program.listen(`${folder}/program.sock`, resolve));
  front = createFront({ program: `${folder}/program.sock`, proof: PROOF, key: KEY, pages: { host: 'site.test', address: '127.0.0.1', port: (site.address() as AddressInfo).port, ca: cert } });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
});
afterAll(() => {
  for (const server of [front, program, site]) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(folder, { recursive: true, force: true });
});
beforeEach(() => {
  atSite.length = 0;
  atProgram.length = 0;
});

describe('the front of the trial (D-73)', () => {
  it('shows nothing to anybody without the key', async () => {
    for (const target of ['/', '/api/v1/me', '/trial/files/x', '/admin', `${TRIAL_OPEN_PATH}wrong`, TRIAL_OPEN_PATH]) {
      const answer = await ask(target, { open: false });
      expect([target, answer.status, answer.body.toString()]).toEqual([target, 404, 'There is nothing here.\n']);
    }
    expect((await ask('/api/v1/me', { open: false, headers: { cookie: '__Host-bedo-trial=wrong; x__Host-bedo-trial=' + KEY } })).status).toBe(404);
    expect([atSite.length, atProgram.length]).toEqual([0, 0]);
  });

  it('opens with the link, once and for all', async () => {
    const opened = await ask(`${TRIAL_OPEN_PATH}${KEY}`, { open: false });
    expect(opened.status).toBe(303);
    expect(opened.headers).toMatchObject({ location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    expect(opened.headers['set-cookie']).toEqual([`__Host-bedo-trial=${KEY}; Path=/; Max-Age=86400; Secure; HttpOnly; SameSite=Lax`]);
    expect(atSite.length).toBe(0);
  });

  it("shows the live site's pages, and tells it nothing about the visitor", async () => {
    const answer = await ask('/chats/1?x=2', { headers: { cookie: 'session=secret', authorization: 'Bearer secret', 'accept-encoding': 'gzip', 'next-router-state-tree': 'tree', rsc: '1', referer: 'https://words.trycloudflare.com/', 'x-forwarded-for': '198.51.100.4' } });
    expect(answer.status).toBe(200);
    expect(answer.body.equals(PAGE)).toBe(true);
    // New messages come over the trial's own address too, which not every phone takes from 'self'.
    const policy = "default-src 'none'; connect-src 'self' wss://words.trycloudflare.com https://x.supabase.co";
    expect(answer.headers).toMatchObject({ 'content-encoding': 'gzip', 'content-security-policy': policy, etag: '"1"' });
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(answer.headers['x-nf-request-id']).toBeUndefined();
    expect(atSite[0]!.url).toBe('/chats/1?x=2');
    expect({ ...atSite[0]!.headers }).toEqual({ host: 'site.test', 'accept-encoding': 'gzip', 'next-router-state-tree': 'tree', rsc: '1', connection: 'keep-alive' });
    expect((await ask('/', { headers: { host: "x; script-src 'unsafe-inline'" } })).headers['content-security-policy']).not.toContain('unsafe-inline');
    expect((await ask('/same', { headers: { 'if-none-match': '"1"' } })).status).toBe(304);
    expect(atProgram.length).toBe(0);
  });

  it("stays on the trial when a page of the site leads to another one, and changes nothing there", async () => {
    expect((await ask('/moved')).headers.location).toBe('/login?x=1');
    expect((await ask('/outside')).headers.location).toBe('https://site.test.evil/x');
    atSite.length = 0;
    expect((await ask('/login', { method: 'POST', body: 'x=1' })).status).toBe(405);
    expect(atSite.length).toBe(0);
  });

  it('passes the API on to the trial, with who the visitor is', async () => {
    const answer = await ask('/api/v1/chats?x=1', {
      method: 'POST',
      body: '{"a":1}',
      headers: { cookie: 'session=1', 'content-type': 'application/json', origin: 'https://words.trycloudflare.com', 'x-bedo-csrf': '1', 'x-bedo-front': 'mine', 'x-bedo-address': '6.6.6.6', 'x-bedo-site': 'https://evil.test', 'x-bedo-dispatch': 'mine' },
    });
    expect([answer.status, answer.body.toString(), answer.headers['set-cookie']]).toEqual([201, '{"ok":true}', ['a=1', 'b=2']]);
    const [{ request, body }] = atProgram as [{ request: IncomingMessage; body: string }];
    expect([request.method, request.url, body]).toEqual(['POST', '/api/v1/chats?x=1', '{"a":1}']);
    expect(request.headers).toMatchObject({ 'x-bedo-front': PROOF, 'x-bedo-address': '198.51.100.4', 'x-bedo-site': 'https://words.trycloudflare.com', 'x-bedo-csrf': '1', origin: 'https://words.trycloudflare.com' });
    expect(request.headers['x-bedo-dispatch']).toBeUndefined();
    await ask('/api');
    await ask('/trial/files/abc.def');
    expect(atProgram.map((entry) => entry.request.url)).toEqual(['/api/v1/chats?x=1', '/api', '/trial/files/abc.def']);
    expect(atSite.length).toBe(0);
  });

  it('passes a realtime connection on, both ways, and only for those who have the key', async () => {
    const upgrade = (cookie: string, target = '/realtime/v1/websocket?apikey=1') =>
      new Promise<string>((resolve) => {
        const socket = connect((front.address() as AddressInfo).port, '127.0.0.1');
        let heard = '';
        socket.on('data', (chunk: Buffer) => {
          heard += String(chunk);
          if (heard.endsWith('first;')) socket.write('hello');
          if (heard.endsWith('echo hello;')) socket.destroy();
        });
        socket.on('close', () => resolve(heard));
        socket.on('error', () => undefined);
        socket.write(`GET ${target} HTTP/1.1\r\nhost: words.trycloudflare.com\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-key: k\r\ncookie: ${cookie}\r\n\r\n`);
      });
    const heard = await upgrade(`__Host-bedo-trial=${KEY}`);
    expect(heard).toMatch(/^HTTP\/1\.1 101 Switching Protocols\r\n/);
    expect(heard).toContain('sec-websocket-accept: abc');
    expect(heard).toMatch(/first;echo hello;$/);
    expect(atProgram[0]!.request.headers).toMatchObject({ 'x-bedo-front': PROOF, upgrade: 'websocket', 'sec-websocket-key': 'k' });
    expect(await upgrade('__Host-bedo-trial=wrong')).toBe('');
    expect(await upgrade(`__Host-bedo-trial=${KEY}`, '/somewhere')).toBe('');
    expect(atProgram.length).toBe(1);
  });

  it('says that the trial does not answer when it does not', async () => {
    const alone = createFront({ program: `${folder}/nobody.sock`, proof: PROOF, key: KEY, pages: { host: 'site.test', address: '127.0.0.1', port: 1 } });
    await new Promise<void>((resolve) => alone.listen(0, '127.0.0.1', resolve));
    const real = front;
    front = alone;
    try {
      expect((await ask('/api/v1/me')).status).toBe(502);
      expect((await ask('/')).status).toBe(502);
    } finally {
      front = real;
      alone.closeAllConnections();
      alone.close();
    }
  });
});
