import type { ApiRequestOptions } from '@bedo/api/serverless';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HANDED_BACK_HEADER, SERVER_PATH } from '../../../front.mjs';

/** The site's own API: answers as long as its database is open, and otherwise hands on, as apps/api does. */
let siteOpen = true;
/** Nobody confirmed the move in time. */
let abandoned = false;
/** What it found: the database said that it is closed, or it was not reached. */
let found: 'closed' | 'unreachable' = 'closed';
const site = vi.fn(async (request: Request, options: ApiRequestOptions = {}) => {
  const body = await request.text();
  if (siteOpen) return new Response(`the site ${body}`);
  const there = await options.moved?.(new Request(request.url, { method: request.method, headers: request.headers, body: body || undefined }), found);
  if (there) return there;
  siteOpen = there === null && abandoned;
  return siteOpen ? new Response(`the site, opened again ${body}`) : new Response('closed', { status: 503 });
});
vi.mock('@bedo/api/serverless', () => ({ handleApiRequest: (request: Request, options: ApiRequestOptions) => site(request, options) }));

/** The program on the server. */
let server: 'open' | 'moving' | 'closed' | 'away' = 'closed';
let updates: object | undefined;
const asked = vi.fn(async (_url: string, init: RequestInit) => {
  if (server === 'away') throw new TypeError('fetch failed', { cause: Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }) });
  const body = init.body ? new TextDecoder().decode(init.body as Uint8Array) : '';
  return new Response(`the server ${body}`, { status: server === 'open' ? 200 : 503, headers: { 'x-bedo-program': server, ...(updates ? { 'x-bedo-updates': JSON.stringify(updates) } : {}) } });
});

describe('the site or the server (D-76)', () => {
  let answerHereOrThere: (request: Request, options: ApiRequestOptions) => Promise<Response>;
  const after = () => undefined;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    site.mockClear();
    vi.stubGlobal('fetch', asked);
    vi.stubEnv('BEDO_API_ORIGIN', 'https://api.bedochat.test');
    vi.stubEnv('ACCESS_TOKEN_SECRET', 'a secret that only the two sides have');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.resetModules(); // a new instance of the site
    ({ answerHereOrThere } = await import('./site-or-server'));
    siteOpen = true;
    abandoned = false;
    found = 'closed';
    server = 'closed';
  });

  /** One request: the answer, and how often each side was asked. */
  async function ask(headers: Record<string, string> = {}) {
    site.mockClear();
    asked.mockClear();
    const request = new Request('https://bedochat.test/api/v1/chats?a=1', { method: 'POST', body: 'مرحبا', headers: { host: 'bedochat.test', 'x-nf-client-connection-ip': '203.0.113.7', ...headers } });
    const response = await answerHereOrThere(request, { after });
    return [await response.text(), site.mock.calls.length, asked.mock.calls.length];
  }

  it('is the site as long as its database is open, and nobody asks the server', async () => {
    server = 'open';
    for (let index = 0; index < 3; index += 1) expect(await ask()).toEqual(['the site مرحبا', 1, 0]);
    expect(site.mock.calls[0]![1]).toMatchObject({ after });
  });

  it('is the server once the database is closed: the first request finds out, the next ones go straight there', async () => {
    siteOpen = false;
    server = 'moving';
    expect(await ask()).toEqual(['the server مرحبا', 1, 1]);
    expect(await ask()).toEqual(['the server مرحبا', 1, 1]);
    server = 'open';
    expect(await ask()).toEqual(['the server مرحبا', 1, 1]);
    expect(await ask()).toEqual(['the server مرحبا', 0, 1]);
    const [url, init] = asked.mock.calls[0]!;
    expect(url).toBe('https://api.bedochat.test/api/v1/chats?a=1');
    expect(init.method).toBe('POST');
    expect(Object.fromEntries(init.headers as Headers)).toMatchObject({ 'x-bedo-address': '203.0.113.7', 'x-bedo-site': 'https://bedochat.test' });
    // Every answer makes it a minute again.
    for (const [ms, siteAsked] of [[59_999, 0], [59_999, 0], [60_000, 1], [1, 0]] as const) {
      vi.advanceTimersByTime(ms);
      expect(await ask()).toEqual(['the server مرحبا', siteAsked, 1]);
    }
  });

  it('is the site again when the server says that it is closed, with the same request', async () => {
    siteOpen = false;
    server = 'open';
    await ask();
    // On the way back: both are closed, and "busy" is the answer.
    server = 'moving';
    expect(await ask()).toEqual(['the server مرحبا', 0, 1]);
    server = 'closed';
    siteOpen = true;
    expect(await ask()).toEqual(['the site مرحبا', 1, 0]);

    siteOpen = false;
    server = 'open';
    await ask();
    server = 'closed';
    siteOpen = true;
    expect(await ask()).toEqual(['the site مرحبا', 1, 1]);
    expect(await ask()).toEqual(['the site مرحبا', 1, 0]);
  });

  it('is the site again when the server is lost in the middle of a move, once the time for it is over', async () => {
    siteOpen = false;
    server = 'moving';
    expect(await ask()).toEqual(['the server مرحبا', 1, 1]);
    for (const lost of ['away', 'closed'] as const) {
      server = lost;
      expect(await ask()).toEqual(['closed', 1, 1]);
      abandoned = true;
      expect(await ask()).toEqual(['the site, opened again مرحبا', 1, 1]);
      expect(await ask()).toEqual(['the site مرحبا', 1, 0]);
      [siteOpen, abandoned] = [false, false];
    }
    // Also when the edge, or the request before, has asked the server already.
    abandoned = true;
    expect(await ask({ [HANDED_BACK_HEADER]: 'away' })).toEqual(['the site, opened again مرحبا', 1, 0]);
    siteOpen = false;
    server = 'open';
    await ask();
    server = 'away';
    expect(await ask()).toEqual(['the site, opened again مرحبا', 1, 1]);
  });

  it('says which of the two answers, and changes nothing by that', async () => {
    const who = async () => {
      site.mockClear();
      asked.mockClear();
      const response = await answerHereOrThere(new Request(`https://bedochat.test${SERVER_PATH}`, { headers: { host: 'bedochat.test', cookie: 'a=b', authorization: 'Bearer x', 'x-nf-client-connection-ip': '203.0.113.7' } }), { after });
      expect(response.headers.get('cache-control')).toBe('no-store');
      const [url, init] = asked.mock.calls[0]!;
      expect(url).toBe('https://api.bedochat.test/api/health/live');
      expect(Object.keys(Object.fromEntries(init.headers as Headers)).sort()).toEqual(['user-agent', 'x-bedo-address', 'x-bedo-agent', 'x-bedo-front', 'x-bedo-site']);
      expect(Object.keys(Object.fromEntries(site.mock.calls[0]![0].headers)).sort()).toEqual(['host', 'x-nf-client-connection-ip']);
      expect([site.mock.calls.length, asked.mock.calls.length]).toEqual([1, 1]);
      return (await response.json()) as unknown;
    };
    abandoned = true;
    for (const state of ['closed', 'moving', 'open', 'away'] as const) {
      server = state;
      const why = state === 'away' ? { why: 'TypeError: fetch failed: ENOTFOUND' } : {};
      siteOpen = true;
      expect(await who()).toEqual({ site: 'open', server: state, milliseconds: expect.any(Number), ...why });
      siteOpen = false;
      expect(await who()).toEqual({ site: 'closed', server: state, milliseconds: expect.any(Number), ...why });
      expect(siteOpen).toBe(false);
    }
    [server, updates] = ['open', { running: 'a', main: 'b' }];
    expect(await who()).toEqual({ site: 'closed', server: 'open', milliseconds: expect.any(Number), updates });
    updates = undefined;
    // Not reached is not closed: somebody can have opened it by hand, and the server asks because of that (keeper.ts).
    found = 'unreachable';
    expect(await who()).toEqual({ site: 'away', server: 'open', milliseconds: expect.any(Number) });
    site.mockResolvedValueOnce(new Response('no database', { status: 503 }));
    expect(await (await answerHereOrThere(new Request(`https://bedochat.test${SERVER_PATH}`), { after })).json()).toMatchObject({ site: 'away' });
    // The next one is asked as if nothing had been.
    siteOpen = true;
    expect(await ask()).toEqual(['the site مرحبا', 1, 0]);
  });

  it('looks for the server only when the site needs it, if it is asked like that', async () => {
    const who = async () => {
      asked.mockClear();
      const response = await answerHereOrThere(new Request(`https://bedochat.test${SERVER_PATH}?unless=open`), { after });
      return [await response.json(), asked.mock.calls.length];
    };
    server = 'open';
    expect(await who()).toEqual([{ site: 'open', server: null, milliseconds: expect.any(Number) }, 0]);
    siteOpen = false;
    expect(await who()).toEqual([{ site: 'closed', server: 'open', milliseconds: expect.any(Number) }, 1]);
  });

  it('never sends a request to the server twice', async () => {
    siteOpen = false;
    server = 'open';
    await ask();
    server = 'away';
    expect(await ask()).toEqual(['closed', 1, 1]);
    // Handed back by the edge, which has asked it.
    expect(await ask({ [HANDED_BACK_HEADER]: 'away' })).toEqual(['closed', 1, 0]);
    siteOpen = true;
    expect(await ask({ [HANDED_BACK_HEADER]: 'closed' })).toEqual(['the site مرحبا', 1, 0]);
  });

  it('refuses more than the API takes without asking anybody', async () => {
    siteOpen = false;
    server = 'open';
    await ask();
    site.mockClear();
    asked.mockClear();
    const response = await answerHereOrThere(new Request('https://bedochat.test/api/v1/chats', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) }), { after });
    expect(response.status).toBe(413);
    expect([site.mock.calls.length, asked.mock.calls.length]).toEqual([0, 0]);
  });
});
