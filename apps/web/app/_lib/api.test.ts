import type { AuthenticatedResponse } from '@bedo/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answeredWithin, ApiError, isTemporary, session, type SignedOutReason } from './api';

describe('requests others wait for (D-67)', () => {
  it('passes on the answer or the refusal', async () => {
    await expect(answeredWithin(1_000, () => Promise.resolve('answer'))).resolves.toBe('answer');
    const refusal = new ApiError(404, 'NOT_FOUND', 'Not found.');
    await expect(answeredWithin(1_000, () => Promise.reject(refusal))).rejects.toBe(refusal);
  });

  it('gives up a request that never ends, as if the connection was lost', async () => {
    let signal: AbortSignal | undefined;
    const lost = answeredWithin(20, (options) => {
      signal = options.signal;
      return new Promise(() => undefined);
    });
    await expect(lost).rejects.toMatchObject({ code: 'NETWORK' });
    expect(signal?.aborted).toBe(true);
  });

  it('knows which failures may be gone in a moment', () => {
    expect(isTemporary(new ApiError(0, 'NETWORK', ''))).toBe(true);
    expect(isTemporary(new ApiError(503, 'SERVICE_UNAVAILABLE', ''))).toBe(true);
    expect(isTemporary(new ApiError(429, 'RATE_LIMITED', ''))).toBe(true);
    expect(isTemporary(new ApiError(403, 'FORBIDDEN', ''))).toBe(false);
    expect(isTemporary(new TypeError('a bug'))).toBe(false);
  });
});

describe('the access token (D-68)', () => {
  /** The server: which token it accepts now, how often tokens were exchanged, and requests that are answered later. */
  let valid = 0;
  let exchanged = 0;
  let sessionOver = false;
  /** Whose cookie the browser has now. */
  let user = 'first';
  let requests: Array<{ path: string; token: string | null }> = [];
  let held: Map<string, () => void>;
  let signedOut: SignedOutReason[] = [];
  const minutes = (count: number) => vi.setSystemTime(Date.now() + count * 60_000);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    valid = 0;
    exchanged = 0;
    sessionOver = false;
    user = 'first';
    requests = [];
    held = new Map();
    signedOut = [];
    session.clear();
    session.onSignedOut((reason) => signedOut.push(reason));
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = url.replace(/^.*\/api/, '');
      const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      const refused = (code: string) => answer(401, { error: { code, message: code, requestId: 'test' } });
      if (path === '/v1/auth/refresh') {
        exchanged += 1;
        if (sessionOver) return refused('SESSION_INVALID');
        valid += 1;
        return answer(200, { status: 'authenticated', accessToken: `token-${valid}`, accessTokenExpiresIn: 600, user: { id: user } } as unknown as AuthenticatedResponse);
      }
      const token = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? null;
      const accepted = token === `token-${valid}`;
      requests.push({ path, token });
      if (held.has(path)) await new Promise<void>((resolve) => held.set(path, resolve));
      return accepted ? answer(200, { path, token }) : refused('UNAUTHENTICATED');
    });
  });

  afterEach(() => {
    session.onSignedOut(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('is exchanged once for all requests the server refused, also for an answer that comes later', async () => {
    await session.transport('/v1/chats', {});
    expect(exchanged).toBe(1);
    // The server no longer accepts it, though its time is not over (as after a change of the server's key).
    valid += 1;
    held.set('/v1/me', () => undefined);
    const slow = session.transport('/v1/me', {});
    await expect(session.transport('/v1/chats', {})).resolves.toEqual({ path: '/v1/chats', token: 'token-3' });
    expect(exchanged).toBe(2);
    const release = held.get('/v1/me')!;
    held.clear();
    release();
    await expect(slow).resolves.toEqual({ path: '/v1/me', token: 'token-3' });
    expect(exchanged).toBe(2);
    expect(signedOut).toEqual([]);
  });

  it('is exchanged before the request when it has run out while the phone slept', async () => {
    await session.transport('/v1/chats', {});
    minutes(9);
    await session.transport('/v1/chats', {});
    expect(exchanged).toBe(1);
    minutes(30);
    requests = [];
    await Promise.all([session.transport('/v1/chats', {}), session.transport('/v1/me', {}), session.transport('/v1/sync?since=5', {})]);
    expect(exchanged).toBe(2);
    expect(requests.map((request) => request.token)).toEqual(['token-2', 'token-2', 'token-2']);
  });

  it('ends the session only when the server says it is over', async () => {
    await session.transport('/v1/chats', {});
    minutes(30);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: '', requestId: 'test' } }), { status: 503 }));
    await expect(session.transport('/v1/chats', {})).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(session.transport('/v1/chats', {})).rejects.toMatchObject({ code: 'NETWORK' });
    expect(signedOut).toEqual([]);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { code: 'SESSION_INVALID', message: '', requestId: 'test' } }), { status: 401 }));
    await expect(session.transport('/v1/chats', {})).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    expect(signedOut).toEqual(['session_ended']);
  });

  it('gives up an exchange that is never answered, and the next request tries again (D-70)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const working = globalThis.fetch;
    const aborted: boolean[] = [];
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      const index = aborted.push(false) - 1;
      init.signal!.addEventListener('abort', () => (aborted[index] = true));
      return new Promise(() => undefined);
    });
    const lost = Promise.all([expect(session.transport('/v1/chats', {})).rejects.toMatchObject({ code: 'NETWORK' }), expect(session.transport('/v1/me', {})).rejects.toMatchObject({ code: 'NETWORK' })]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(aborted).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1);
    await lost;
    // Its answer no longer counts, however late it comes: it could bring an older token than the next one.
    expect(aborted).toEqual([true]);
    expect(signedOut).toEqual([]);
    vi.stubGlobal('fetch', working);
    await expect(session.transport('/v1/chats', {})).resolves.toEqual({ path: '/v1/chats', token: 'token-1' });
  });

  it('is never used for this page when it is another account\'s: someone else signed in in another tab (D-70)', async () => {
    let others = 0;
    session.onOtherAccount(() => (others += 1));
    await session.transport('/v1/chats', {});
    // This page's session was ended by signing out in the other tab, and the browser's cookie is the new account's.
    user = 'second';
    valid += 1;
    requests = [];
    await expect(session.transport('/v1/chats/1/messages', { method: 'POST' })).rejects.toMatchObject({ code: 'NETWORK' });
    expect(requests).toEqual([{ path: '/v1/chats/1/messages', token: 'token-1' }]);
    expect(others).toBe(1);
    expect(signedOut).toEqual([]);
    minutes(30);
    await expect(session.transport('/v1/chats', {})).rejects.toMatchObject({ code: 'NETWORK' });
    expect(requests).toHaveLength(1);
    // After signing in here, the page is the new account's.
    session.clear();
    await expect(session.transport('/v1/chats', {})).resolves.toMatchObject({ path: '/v1/chats' });
    session.onOtherAccount(null);
  });

  it('is not used for a page that shows the account kept on this device, when the first answer is about another one (D-70)', async () => {
    let others = 0;
    session.onOtherAccount(() => (others += 1));
    // The page was opened without a connection: it shows the first account and has not heard from the server yet.
    session.shows('first');
    user = 'second';
    await expect(session.transport('/v1/chats/1/messages', { method: 'POST' })).rejects.toMatchObject({ code: 'NETWORK' });
    expect(requests).toEqual([]);
    expect(others).toBe(1);
    // For the account it shows, the page goes on.
    user = 'first';
    await expect(session.transport('/v1/chats', {})).resolves.toMatchObject({ path: '/v1/chats' });
    session.onOtherAccount(null);
  });
});
