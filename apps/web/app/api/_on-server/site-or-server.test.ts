import type { ApiRequestOptions } from '@bedo/api/serverless';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HANDED_BACK_HEADER } from '../../../front.mjs';

/** The site's own API: answers as long as its database is open, and otherwise hands on, as apps/api does. */
let siteOpen = true;
const site = vi.fn(async (request: Request, options: ApiRequestOptions = {}) => {
  const body = await request.text();
  if (siteOpen) return new Response(`the site ${body}`);
  return options.moved ? options.moved(new Request(request.url, { method: request.method, headers: request.headers, body: body || undefined })) : new Response('closed', { status: 503 });
});
vi.mock('@bedo/api/serverless', () => ({ handleApiRequest: (request: Request, options: ApiRequestOptions) => site(request, options) }));

/** The program on the server. */
let server: 'open' | 'moving' | 'closed' | 'away' = 'closed';
const asked = vi.fn(async (_url: string, init: RequestInit) => {
  if (server === 'away') throw new TypeError('fetch failed');
  const body = init.body ? new TextDecoder().decode(init.body as Uint8Array) : '';
  return new Response(`the server ${body}`, { status: server === 'open' ? 200 : 503, headers: { 'x-bedo-program': server } });
});

describe('the site or the server (D-76)', () => {
  let answerHereOrThere: (request: Request, options: ApiRequestOptions) => Promise<Response>;
  const after = () => undefined;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubGlobal('fetch', asked);
    vi.stubEnv('BEDO_API_ORIGIN', 'https://api.bedochat.test');
    vi.stubEnv('ACCESS_TOKEN_SECRET', 'a secret that only the two sides have');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.resetModules(); // a new instance of the site
    ({ answerHereOrThere } = await import('./site-or-server'));
    siteOpen = true;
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
