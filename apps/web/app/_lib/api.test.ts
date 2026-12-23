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
  let requests: Array<{ path: string; token: string | null }> = [];
  let held: Map<string, () => void>;
  let signedOut: SignedOutReason[] = [];
  const minutes = (count: number) => vi.setSystemTime(Date.now() + count * 60_000);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    valid = 0;
    exchanged = 0;
    sessionOver = false;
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
        return answer(200, { status: 'authenticated', accessToken: `token-${valid}`, accessTokenExpiresIn: 600, user: {} } as unknown as AuthenticatedResponse);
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
});
