import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingHttpHeaders } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EnvValidationError } from '@bedo/config';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { BODY_LIMIT_BYTES } from '../src/app.js';
import { type ApiHandler, clientIp } from '../src/serverless.js';
import { createProgram, FRONT_ADDRESS_HEADER, FRONT_AGENT_HEADER, FRONT_CLOUDFLARE_HEADER, FRONT_HEADER, frontProof, FRONT_SITE_HEADER, type Program, PROGRAM_HEADER, type ProgramOptions, type ServerState, UPDATES_HEADER } from '../src/server/program.js';
import { listeningPlace } from '../src/server/run.js';
import { serverSettings } from '../src/server/settings.js';
import { stateIn, updatesIn } from '../src/server/state.js';

/** D-73: what is around the API when it runs as a program of its own. The API itself has its own tests. */
const PROOF = frontProof('a secret that only the two sides have 0123456789');

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

let program: Program;
let port: number;

async function start(handle: ApiHandler['handle'], options: Partial<ProgramOptions> & { close?: () => Promise<void> } = {}) {
  const { close = async () => undefined, ...rest } = options;
  program = createProgram({ api: { handle, start: async () => undefined, close }, proof: PROOF, ...rest });
  await new Promise<void>((resolve) => program.server.listen(0, '127.0.0.1', resolve));
  ({ port } = program.server.address() as AddressInfo);
}

function ask(path: string, { method = 'GET', headers = {}, body, front = true }: { method?: string; headers?: Record<string, string | string[]>; body?: Buffer | string; front?: boolean } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({ port, host: '127.0.0.1', path, method, headers: { ...(front ? { [FRONT_HEADER]: PROOF, [FRONT_SITE_HEADER]: 'https://bedochat.com' } : {}), ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

const json = (value: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' }, ...init });

afterEach(async () => {
  await program?.close();
});

describe('the API as a program of its own (D-73)', () => {
  it('answers only the front of the website', async () => {
    const handle = vi.fn(async () => json({}));
    const other = vi.fn(async () => true);
    await start(handle, { other });
    for (const proof of [null, '', PROOF.slice(1), `${PROOF.slice(0, -1)}${PROOF.endsWith('0') ? '1' : '0'}`]) {
      const answer = await ask('/api/v1/me', { front: false, headers: proof === null ? {} : { [FRONT_HEADER]: proof } });
      expect(answer.status).toBe(404);
      expect(answer.headers.connection).toBe('close');
      // Nor is it told that it reached the program, so a front with another secret does not show this to its visitors.
      expect(answer.headers[PROGRAM_HEADER]).toBeUndefined();
      expect(JSON.parse(answer.body).error.code).toBe('NOT_FOUND');
    }
    await ask('/trial/files/1', { front: false });
    expect(handle).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    expect(await ask('/api/v1/me')).toMatchObject({ status: 200, headers: { [PROGRAM_HEADER]: 'open' } });
    expect(PROOF).toMatch(/^[0-9a-f]{64}$/);
    expect(frontProof('another secret')).not.toBe(PROOF);
  });

  it('hands the request to the API as the website does', async () => {
    let seen: Request | undefined;
    await start(async (request) => {
      seen = request.clone();
      return json({ got: await request.text() }, { status: 201 });
    });
    const answer = await ask('/api/v1/chats?limit=5&q=%D9%85', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'a=1; b=2', authorization: 'Bearer x', origin: 'https://bedochat.com', 'x-bedo-csrf': '1' },
      body: '{"text":"مرحبا"}',
    });
    expect(answer.status).toBe(201);
    expect(JSON.parse(answer.body)).toEqual({ got: '{"text":"مرحبا"}' });
    expect(seen!.url).toBe('https://bedochat.com/api/v1/chats?limit=5&q=%D9%85');
    expect(seen!.method).toBe('POST');
    const headers = Object.fromEntries(seen!.headers);
    expect(headers).toMatchObject({ host: 'bedochat.com', cookie: 'a=1; b=2', authorization: 'Bearer x', origin: 'https://bedochat.com', 'x-bedo-csrf': '1' });
    // The proof goes no further than this.
    expect(JSON.stringify(headers)).not.toContain(PROOF);
  });

  it('takes the site from the front, and no other one from the path', async () => {
    const seen: Request[] = [];
    await start(async (request) => {
      seen.push(request);
      return json({});
    });
    await ask('/api/v1/me', { headers: { [FRONT_SITE_HEADER]: 'http://localhost:3100', host: 'program' } });
    expect([seen[0]!.url, seen[0]!.headers.get('host')]).toEqual(['http://localhost:3100/api/v1/me', 'localhost:3100']);
    await ask('//elsewhere.test/api/v1/me');
    expect([seen[1]!.url, seen[1]!.headers.get('host')]).toEqual(['https://bedochat.com//elsewhere.test/api/v1/me', 'bedochat.com']);
  });

  it('believes only the front about who the visitor is', async () => {
    const seen: Request[] = [];
    await start(async (request) => {
      seen.push(request);
      return json({});
    });
    const lies = { 'x-nf-client-connection-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6', 'x-forwarded-host': 'evil.test', 'x-real-ip': '6.6.6.6', 'cf-connecting-ip': '6.6.6.6', 'cf-visitor': '{}', forwarded: 'for=6.6.6.6', 'true-client-ip': '6.6.6.6' };
    await ask('/api', { headers: { ...lies, [FRONT_ADDRESS_HEADER]: '203.0.113.7' } });
    expect(clientIp(seen[0]!)).toBe('203.0.113.7');
    expect([...seen[0]!.headers].filter(([, value]) => value.includes('6.6.6.6') || value.includes('evil'))).toEqual([]);
    // Without an address from the front nobody else's word is taken for it.
    await ask('/api', { headers: lies });
    expect(clientIp(seen[1]!)).toBe('0.0.0.0');
    // Through Cloudflare (D-69): the front passes on what Cloudflare told it, and it counts only for its own addresses.
    await ask('/api', { headers: { ...lies, [FRONT_ADDRESS_HEADER]: '173.245.48.9', [FRONT_CLOUDFLARE_HEADER]: '198.51.100.4' } });
    expect(clientIp(seen[2]!)).toBe('198.51.100.4');
    await ask('/api', { headers: { ...lies, [FRONT_ADDRESS_HEADER]: '203.0.113.7', [FRONT_CLOUDFLARE_HEADER]: '198.51.100.4' } });
    expect(clientIp(seen[3]!)).toBe('203.0.113.7');
  });

  it('knows the browser by what the front says about it, and not by what the front calls itself', async () => {
    const seen: Array<string | null> = [];
    await start(async (request) => {
      seen.push(request.headers.get('user-agent'));
      expect(request.headers.has(FRONT_AGENT_HEADER)).toBe(false);
      return json({});
    });
    await ask('/api', { headers: { 'user-agent': 'the front', [FRONT_AGENT_HEADER]: 'A phone' } });
    await ask('/api', { headers: { 'user-agent': 'the front', [FRONT_AGENT_HEADER]: '' } });
    // The trial's front passes the browser's own one on.
    await ask('/api', { headers: { 'user-agent': 'A phone' } });
    expect(seen).toEqual(['A phone', null, 'A phone']);
  });

  it('gives every cookie its own header, and no body where there is none', async () => {
    await start(async (request) => {
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-type': 'text/plain' } });
      if (request.url.endsWith('/none')) return new Response(null, { status: 204 });
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'a=1; Path=/; Expires=Wed, 01 Jan 2030 00:00:00 GMT');
      headers.append('set-cookie', 'b=2; Path=/');
      return new Response('{}', { headers });
    });
    const answer = await ask('/api/cookies');
    expect(answer.headers['set-cookie']).toEqual(['a=1; Path=/; Expires=Wed, 01 Jan 2030 00:00:00 GMT', 'b=2; Path=/']);
    expect(answer.headers['content-length']).toBe('2');
    const none = await ask('/api/none', { method: 'DELETE' });
    expect([none.status, none.body, none.headers['content-length']]).toEqual([204, '', undefined]);
    expect((await ask('/api/head', { method: 'HEAD' })).status).toBe(200);
  });

  it('reads a body only up to what the API accepts, and lets the API refuse the rest', async () => {
    let size = 0;
    await start(async (request) => {
      size = (await request.arrayBuffer()).byteLength;
      return json({}, { status: size > BODY_LIMIT_BYTES ? 413 : 200 });
    });
    expect((await ask('/api', { method: 'POST', body: Buffer.alloc(BODY_LIMIT_BYTES, 1) })).status).toBe(200);
    expect(size).toBe(BODY_LIMIT_BYTES);
    const tooLarge = await ask('/api', { method: 'POST', body: Buffer.alloc(BODY_LIMIT_BYTES + 200_000, 1) });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.connection).toBe('close');
    expect(size).toBe(BODY_LIMIT_BYTES + 1);
  });

  it('starts the work after an answer when the answer is on its way, and finishes it before it ends', async () => {
    const order: string[] = [];
    let finish: () => void = () => undefined;
    await start(
      async (_request, options) => {
        options!.after!(async () => {
          order.push('work begins');
          await new Promise<void>((resolve) => (finish = resolve));
          order.push('work done');
        });
        return json({});
      },
      { close: async () => void order.push('application closed') },
    );
    expect((await ask('/api')).status).toBe(200);
    order.push('answer here');
    await vi.waitFor(() => expect(order).toContain('work begins'));
    const closed = program.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).not.toContain('application closed');
    await expect(ask('/api')).rejects.toThrow(/ECONNREFUSED/);
    finish();
    await closed;
    expect(order.slice(-2)).toEqual(['work done', 'application closed']);
    expect(order.slice().sort()).toEqual(['answer here', 'application closed', 'work begins', 'work done']);
  });

  it('answers what it was already asked before it ends', async () => {
    let answer: (response: Response) => void = () => undefined;
    let closed = false;
    await start(() => new Promise<Response>((resolve) => (answer = resolve)), { close: async () => void (closed = true) });
    const pending = ask('/api');
    await vi.waitFor(() => expect(program.server.connections ?? 1).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const ending = program.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    answer(json({ late: true }));
    const late = await pending;
    expect([late.status, late.body, late.headers.connection]).toEqual([200, '{"late":true}', 'close']);
    await ending;
    expect(closed).toBe(true);
  });

  it('says so when something breaks, without a word about what', async () => {
    await start(async () => {
      throw new Error('a secret detail');
    });
    const answer = await ask('/api');
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.body).error).toMatchObject({ code: 'INTERNAL', message: 'Something went wrong.' });
    expect(answer.body).not.toContain('secret');
  });

  it('is not disturbed by a visitor who goes away in the middle', async () => {
    let handled = 0;
    await start(async () => {
      handled += 1;
      return json({});
    });
    const socket = connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write(`POST /api HTTP/1.1\r\nhost: x\r\n${FRONT_HEADER}: ${PROOF}\r\ncontent-length: 1000\r\n\r\nonly a part`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handled).toBe(0);
    expect((await ask('/api')).status).toBe(200);
  });

  it('offers what is not for the API to somebody else first', async () => {
    const paths: string[] = [];
    await start(async (request) => json({ api: new URL(request.url).pathname }), {
      other: async (request, response) => {
        paths.push(request.url!);
        if (request.url !== '/trial/files/1') return false;
        response.writeHead(200).end('a file');
        return true;
      },
    });
    expect((await ask('/trial/files/1')).body).toBe('a file');
    expect(JSON.parse((await ask('/apian')).body)).toEqual({ api: '/apian' });
    expect(JSON.parse((await ask('/api/trial/files/1')).body)).toEqual({ api: '/api/trial/files/1' });
    expect(paths).toEqual(['/trial/files/1', '/apian']);
  });
});

describe('the server that the site works with, or not (D-76)', () => {
  it('lets the API answer only when it is the open one', async () => {
    const handle = vi.fn(async () => json({ done: true }));
    let state: ServerState = 'closed';
    await start(handle, { state: () => state });
    const message = () => ask('/api/v1/chats/0199-a/messages', { method: 'POST', body: '{"text":"Hello"}' });
    for (state of ['closed', 'moving'] as const) {
      for (const [path, method] of [['/api/v1/me', 'GET'], ['/api/v1/auth/refresh', 'POST'], ['/api/v1/chats/0199-a/messages', 'GET'], ['/api/v1/chats/0199-a/messages/1/x', 'POST'], ['/api/health/ready', 'GET']] as const) {
        const answer = await ask(path, { method });
        expect(answer, path).toMatchObject({ status: 503, headers: { [PROGRAM_HEADER]: state, 'retry-after': '5', 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' } });
        expect(JSON.parse(answer.body).error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryAfterSeconds: 5 });
      }
      // The app sends a message again as long as it takes only when it is told that there are too many at the moment.
      const answer = await message();
      expect(answer).toMatchObject({ status: 429, headers: { [PROGRAM_HEADER]: state, 'retry-after': '5' } });
      expect(JSON.parse(answer.body).error).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 5 });
    }
    expect(handle).not.toHaveBeenCalled();
    state = 'open';
    expect(await message()).toMatchObject({ status: 200, body: '{"done":true}', headers: { [PROGRAM_HEADER]: 'open' } });
    // Whoever is not the front of the website learns nothing of it.
    state = 'moving';
    const stranger = await ask('/api/v1/me', { front: false });
    expect([stranger.status, stranger.headers[PROGRAM_HEADER]]).toEqual([404, undefined]);
  });

  it('goes by the state at the moment at which the whole request is there', async () => {
    const handle = vi.fn(async () => json({}));
    let state: ServerState = 'open';
    await start(handle, { state: () => state });
    const answer = new Promise<number>((resolve, reject) => {
      const request = http.request({ port, host: '127.0.0.1', path: '/api/v1/me', method: 'PATCH', headers: { [FRONT_HEADER]: PROOF, [FRONT_SITE_HEADER]: 'https://bedochat.com', 'content-length': 4 } }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      });
      request.on('error', reject);
      request.write('{"a');
      setTimeout(() => {
        state = 'moving';
        request.end('"');
      }, 50);
    });
    expect(await answer).toBe(503);
    expect(handle).not.toHaveBeenCalled();
  });

  it('says which version it is when the site asks how it is, whatever its state, and only then', async () => {
    let state: ServerState = 'closed';
    let said: string | null = '{"running":"abc"}';
    await start(async () => json({}), { state: () => state, updates: () => said });
    for (state of ['closed', 'moving', 'open'] as const) {
      expect((await ask('/api/health/live')).headers[UPDATES_HEADER]).toBe(said);
      expect((await ask('/api/health/live?a=1')).headers[UPDATES_HEADER]).toBe(said);
      expect((await ask('/api/v1/me')).headers[UPDATES_HEADER]).toBeUndefined();
    }
    expect((await ask('/api/health/live', { front: false })).headers[UPDATES_HEADER]).toBeUndefined();
    said = null;
    expect((await ask('/api/health/live')).headers[UPDATES_HEADER]).toBeUndefined();
  });

  it('reads its version from the file that the updates write, and leaves out why one did not work', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'bedo-updates-'));
    const file = path.join(folder, 'updates.json');
    try {
      const updates = updatesIn(file);
      expect(updates()).toBeNull();
      writeFileSync(file, 'not JSON');
      expect(updates()).toBeNull();
      const [running, main] = ['a'.repeat(40), 'b'.repeat(40)];
      writeFileSync(file, JSON.stringify({ running, main, looked: '2026-12-24T14:05:12Z', failed: main, why: 'what somebody on the server has to know' }));
      expect(JSON.parse(updates()!)).toEqual({ running, main, looked: '2026-12-24T14:05:12Z', failed: main });
      writeFileSync(file, JSON.stringify({ running: null, main, looked: 'two\r\nlines', failed: 5 }));
      expect(JSON.parse(updates()!)).toEqual({ running: null, main, looked: null, failed: 5 });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('reads the state from its file every time, and is closed when it does not know', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'bedo-state-'));
    const file = path.join(folder, 'state');
    try {
      const state = stateIn(file);
      expect(state()).toBe('closed');
      const second = Math.floor(Date.now() / 1000);
      for (const [text, word] of [['open\n', 'open'], ['closed\n', 'closed'], ['open', 'open'], ['', 'closed'], ['opened\n', 'closed'], ['open closed\n', 'closed'], [`moving ${second + 60}\n`, 'moving'], ['moving\n', 'closed'], ['moving soon\n', 'closed']] as const) {
        writeFileSync(file, text);
        expect(state(), text).toBe(word);
      }
      // A move that nobody brings to its end is over at some point.
      writeFileSync(file, `moving ${second + 60}\n`);
      vi.setSystemTime((second + 60) * 1000 - 1);
      expect(state()).toBe('moving');
      vi.setSystemTime((second + 60) * 1000);
      expect(state()).toBe('closed');
      vi.useRealTimers();
      writeFileSync(file, 'open\n');
      rmSync(file);
      expect(state()).toBe('closed');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('what the program works with (D-76)', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bedo-keys-'));
  const file = path.join(folder, 'keys.json');
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it('takes the keys from their file, and what its unit says before them', () => {
    writeFileSync(file, JSON.stringify({ ACCESS_TOKEN_SECRET: 'from the file', DATABASE_URL: 'the old one', APNS_KEY: '-----BEGIN\nline' }));
    expect(serverSettings({ BEDO_KEYS_FILE: file, DATABASE_URL: 'this one' })).toEqual({ BEDO_KEYS_FILE: file, ACCESS_TOKEN_SECRET: 'from the file', DATABASE_URL: 'this one', APNS_KEY: '-----BEGIN\nline' });
    expect(serverSettings({ ACCESS_TOKEN_SECRET: 'x' })).toEqual({ ACCESS_TOKEN_SECRET: 'x' });
  });

  it('says what is wrong with the file, and never what is in it', () => {
    const problem = (): string => {
      try {
        serverSettings({ BEDO_KEYS_FILE: file });
      } catch (error) {
        expect(error).toBeInstanceOf(EnvValidationError);
        return (error as Error).message;
      }
      return 'nothing';
    };
    writeFileSync(file, '{"ACCESS_TOKEN_SECRET":"a secr');
    expect(problem()).toContain('is not complete: the keys of the site have to come to this server first');
    for (const text of ['["a secret"]', '"a secret"', 'null', '{"ACCESS_TOKEN_SECRET":["a secret"]}']) {
      writeFileSync(file, text);
      expect(problem(), text).toContain('is not a list of names and texts');
      expect(problem()).not.toContain('secr');
    }
    rmSync(file);
    expect(problem()).toContain('is not there');
  });
});

describe('where a program listens (D-73)', () => {
  it('takes the socket that systemd hands to it, and only when it is meant for it', () => {
    expect(listeningPlace({ LISTEN_PID: '42', LISTEN_FDS: '1', BEDO_LISTEN: '/run/x' }, 42)).toEqual({ fd: 3 });
    expect(listeningPlace({ LISTEN_PID: '41', LISTEN_FDS: '1', BEDO_LISTEN: '/run/x' }, 42)).toEqual({ path: '/run/x' });
    expect(listeningPlace({ BEDO_LISTEN: '4000' }, 42)).toEqual({ host: '127.0.0.1', port: 4000 });
    expect(() => listeningPlace({}, 42)).toThrow(EnvValidationError);
  });
});
