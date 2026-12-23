import { setTransport } from '@bedo/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { MessagingStore } from './store';

describe('messages waiting to be sent', () => {
  /** What the server answers to the next messages: null takes one, an error refuses it. */
  let answers: Array<ApiError | null>;
  let taken: string[];
  let store: MessagingStore;
  const outbox = () => store.getSnapshot().outbox.map((item) => [item.text, item.error, item.waitsFor]);

  beforeEach(() => {
    vi.useFakeTimers();
    answers = [];
    taken = [];
    store = new MessagingStore();
    setTransport(async <T>(path: string, init: RequestInit) => {
      if (init.method !== 'POST' || !path.endsWith('/messages')) throw new ApiError(404, 'NOT_FOUND', 'Not found.');
      const refusal = answers.shift();
      if (refusal) throw refusal;
      const { text, clientId } = JSON.parse(String(init.body)) as { text: string; clientId: string };
      taken.push(text);
      return { id: clientId, clientId, chatId: 'chat', seq: taken.length, text } as T;
    });
  });

  afterEach(() => vi.useRealTimers());

  it('go on by themselves when there are more than a minute allows, in the order they were written (D-70)', async () => {
    const full = () => new ApiError(429, 'RATE_LIMITED', 'Too many requests.', 40);
    answers = [null, null, full(), full(), null];
    for (const text of ['one', 'two', 'three', 'four']) store.send('chat', text, null);
    await vi.advanceTimersByTimeAsync(10);
    expect(taken).toEqual(['one', 'two']);
    expect(outbox()).toEqual([
      ['three', null, 'server'],
      ['four', null, 'server'],
    ]);
    await vi.advanceTimersByTimeAsync(39_000);
    expect(answers).toHaveLength(2);
    // Someone else of the same account (another device) used up the next minute too: that is no failed attempt.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(answers).toHaveLength(1);
    expect(taken).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(42_000);
    expect(taken).toEqual(['one', 'two', 'three', 'four']);
    expect(outbox()).toEqual([]);
  });

  it('show a limit that lasts longer, and what the server refuses', async () => {
    answers = [new ApiError(429, 'RATE_LIMITED', 'Too many requests.', 3600), new ApiError(403, 'CANNOT_MESSAGE', 'Refused.')];
    store.send('chat', 'one', null);
    store.send('chat', 'two', null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(taken).toEqual([]);
    expect(outbox()).toEqual([
      ['one', 'Too many attempts. Try again in 60 minutes.', undefined],
      ['two', "You can't message this user", undefined],
    ]);
  });
});
