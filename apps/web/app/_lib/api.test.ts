import { describe, expect, it } from 'vitest';
import { answeredWithin, ApiError, isTemporary } from './api';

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
