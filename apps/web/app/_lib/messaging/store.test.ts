import { setTransport } from '@bedo/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import type * as Cache from './cache';
import { MessagingStore, topicMessages } from './store';

/** What the device kept from the last time (null: nothing, as on a new device). */
const { device } = vi.hoisted(() => ({ device: { kept: null as Cache.CachedState | null } }));
vi.mock('./cache', async (original) => ({ ...(await original<typeof Cache>()), loadCache: async () => device.kept }));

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

describe('the loaded messages when everything is loaded again after a long absence (D-70)', () => {
  /** The server's messages 1 to `last` of one group, all in its topic "exam", and requests that are answered later. */
  let last: number;
  let resync: boolean;
  let held: Array<() => void> | null;
  let store: MessagingStore;
  const exam = { kind: 'topic', topicId: 'exam' } as const;
  const message = (seq: number) => ({ id: `m${seq}`, chatId: 'chat', seq, senderId: 'ben', sender: null, clientId: `c${seq}`, topicId: 'exam', text: `${seq}` });
  const chat = () => ({ id: 'chat', type: 'group', peer: null, lastSeq: last, readSeq: last, markedUnread: false, lastMessageAt: null, createdAt: '2026-12-01T00:00:00.000Z' });
  /** What is loaded, as "first-last", with every gap. */
  const parts = (list: ReadonlyArray<{ seq: number }>) => {
    const found: string[] = [];
    let from = 0;
    list.forEach((item, at) => {
      if (at === list.length - 1 || list[at + 1]!.seq !== item.seq + 1) {
        found.push(`${list[from]!.seq}-${item.seq}`);
        from = at + 1;
      }
    });
    return found;
  };
  const loaded = () => parts(store.getSnapshot().messages.chat ?? []);
  const loadedInTopic = () => parts(topicMessages(store.getSnapshot(), 'chat', exam));
  /** The device wakes up after more messages than the server sends one by one. */
  const comeBack = async () => {
    last += 1_000;
    resync = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resync).toBe(false);
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    for (const name of ['window', 'document']) vi.stubGlobal(name, { addEventListener: () => undefined, removeEventListener: () => undefined });
    last = 100;
    resync = false;
    held = null;
    setTransport(async <T>(path: string) => {
      const url = new URL(path, 'https://site.test');
      const before = Number(url.searchParams.get('before') ?? Infinity);
      const page = () => Array.from({ length: last }, (_, index) => message(index + 1)).filter(({ seq }) => seq < before).slice(-50);
      switch (url.pathname) {
        case '/v1/realtime/heartbeat':
          return { seq: last } as T;
        case '/v1/realtime/channel':
          return { enabled: false } as T;
        case '/v1/chats':
          return { chats: [chat()] } as T;
        case '/v1/folders':
          return { folders: [] } as T;
        case '/v1/sync':
          return { seq: last, updates: [], hasMore: false, resync: resync && !(resync = false), chats: [], messages: [], folders: null } as T;
        case '/v1/chats/chat/pins':
          return { messages: [] } as T;
        case '/v1/chats/chat/messages': {
          const answer = { messages: page() };
          if (held) await new Promise<void>((resolve) => held!.push(resolve));
          return answer as T;
        }
        default:
          throw new ApiError(404, 'NOT_FOUND', 'Not found.');
      }
    });
    store = new MessagingStore();
    await store.start('ana');
    await vi.advanceTimersByTimeAsync(100);
  });

  afterEach(() => {
    store.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Asks for messages, answered only after everything has been loaded again. */
  const overtaken = async (ask: () => Promise<unknown>) => {
    held = [];
    const asked = ask();
    await vi.advanceTimersByTimeAsync(10);
    const [late] = held;
    held = null;
    await comeBack();
    late!();
    await asked;
  };

  it('have no gap when older ones were on their way', async () => {
    await store.openChat('chat');
    expect(loaded()).toEqual(['51-100']);
    await overtaken(() => store.loadOlder('chat'));
    expect(loaded()).toEqual(['1051-1100']);
    // Scrolling up goes on from there.
    expect(await store.loadOlder('chat')).toBe(50);
    expect(loaded()).toEqual(['1001-1100']);
  });

  it('have no gap when the chat was just being opened', async () => {
    await overtaken(() => store.openChat('chat'));
    expect(loaded()).toEqual(['1051-1100']);
    expect(store.getSnapshot().hasOlder.chat).toBe(true);
  });

  it('have no gap in a topic either', async () => {
    await store.openChat('chat');
    await store.openTopic('chat', exam);
    await overtaken(() => store.loadOlderInTopic('chat', exam));
    expect(loadedInTopic()).toEqual(['1051-1100']);
    expect(await store.loadOlderInTopic('chat', exam)).toBe(50);
    expect(loadedInTopic()).toEqual(['1001-1100']);
    await overtaken(() => store.openTopic('chat', exam));
    expect(loadedInTopic()).toEqual(['2051-2100']);
  });
});

describe('opening the app (D-73)', () => {
  let asked: string[];
  /** The requests on their way, answered when the test says so, with the newest update the server had then. */
  let waiting: Array<{ path: string; answer: (seq: number) => void }>;
  let store: MessagingStore;
  const answer = async (path: string, seq: number) => {
    const at = waiting.findIndex((request) => request.path === path);
    expect(at, `${path} is waited for`).toBeGreaterThanOrEqual(0);
    waiting.splice(at, 1)[0]!.answer(seq);
    await vi.advanceTimersByTimeAsync(10);
  };
  const synced = () => asked.filter((path) => path.startsWith('/v1/sync'));
  const open = async (kept: Cache.CachedState | null) => {
    device.kept = kept;
    store = new MessagingStore();
    await store.start('ana');
    await vi.advanceTimersByTimeAsync(10);
  };
  const KEPT: Cache.CachedState = { userId: 'ana', seq: 7, chats: [], messages: {}, folders: [], outbox: [] };

  beforeEach(() => {
    vi.useFakeTimers();
    for (const name of ['window', 'document']) vi.stubGlobal(name, { addEventListener: () => undefined, removeEventListener: () => undefined });
    asked = [];
    waiting = [];
    setTransport(async <T>(path: string) => {
      const url = new URL(path, 'https://site.test');
      asked.push(url.pathname + url.search);
      const seq = await new Promise<number>((resolve) => waiting.push({ path: url.pathname, answer: resolve }));
      switch (url.pathname) {
        case '/v1/realtime/heartbeat':
          return { seq } as T;
        case '/v1/realtime/channel':
          return { enabled: false } as T;
        case '/v1/chats':
          return { chats: [] } as T;
        case '/v1/folders':
          return { folders: [] } as T;
        case '/v1/sync':
          return { seq, updates: [], hasMore: false, resync: false, chats: [], messages: [], folders: null } as T;
        default:
          throw new ApiError(404, 'NOT_FOUND', 'Not found.');
      }
    });
  });

  afterEach(() => {
    store.stop();
    device.kept = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('asks at once for what came meanwhile, without waiting for the heartbeat', async () => {
    await open(KEPT);
    expect(asked).toEqual(['/v1/realtime/heartbeat', '/v1/sync?since=7']);
    await answer('/v1/sync', 9);
    await answer('/v1/realtime/heartbeat', 9);
    expect(synced()).toHaveLength(1);
  });

  it('does not ask twice when the heartbeat is answered first', async () => {
    await open(KEPT);
    await answer('/v1/realtime/heartbeat', 9);
    await answer('/v1/sync', 9);
    expect(synced()).toHaveLength(1);
  });

  it('asks again when the heartbeat knows of something newer', async () => {
    await open(KEPT);
    await answer('/v1/realtime/heartbeat', 12);
    await answer('/v1/sync', 9);
    expect(synced()).toEqual(['/v1/sync?since=7', '/v1/sync?since=9']);
    // Once: a server that never gets there is not asked without end.
    await answer('/v1/sync', 9);
    expect(synced()).toHaveLength(2);
  });

  it('asks for what came while everything was loaded for the first time, as soon as it is there', async () => {
    await open(null);
    await answer('/v1/realtime/heartbeat', 5);
    await answer('/v1/realtime/channel', 0);
    // The list and the folders are asked for twice: at once, and again when the device knows how far the server is.
    for (const path of ['/v1/chats', '/v1/folders']) await answer(path, 0);
    // Meanwhile something is new (without realtime the device looks for itself every 20 seconds).
    await vi.advanceTimersByTimeAsync(20_000);
    expect(synced()).toEqual([]);
    for (const path of ['/v1/chats', '/v1/folders']) await answer(path, 0);
    expect(synced()).toEqual(['/v1/sync?since=5']);
    await answer('/v1/sync', 6);
    expect(synced()).toHaveLength(1);
  });
});

describe('reading a chat', () => {
  afterEach(() => {
    device.kept = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('stays read when an answer arrives late that the server gave before it knew', async () => {
    vi.useFakeTimers();
    for (const name of ['window', 'document']) vi.stubGlobal(name, { addEventListener: () => undefined, removeEventListener: () => undefined });
    const chat = (readSeq: number) => ({ id: 'chat', type: 'group', peer: null, lastSeq: 14, readSeq, markedUnread: false, lastMessageAt: null, createdAt: '2026-12-01T00:00:00.000Z' });
    device.kept = { userId: 'ana', seq: 7, chats: [chat(13) as unknown as Cache.CachedState['chats'][number]], messages: {}, folders: [], outbox: [] };
    const read: number[] = [];
    let answerSync: () => void = () => undefined;
    setTransport(async <T>(path: string, init: RequestInit) => {
      if (path.startsWith('/v1/sync')) {
        await new Promise<void>((resolve) => (answerSync = resolve));
        return { seq: 8, updates: [], hasMore: false, resync: false, chats: [chat(13)], messages: [], folders: null } as T;
      }
      if (path === '/v1/chats/chat/read') {
        read.push((JSON.parse(String(init.body)) as { seq: number }).seq);
        return chat(14) as T;
      }
      throw new ApiError(404, 'NOT_FOUND', 'Not found.');
    });
    const store = new MessagingStore();
    await store.start('ana');
    await vi.advanceTimersByTimeAsync(10);
    await store.markRead('chat');
    answerSync();
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getSnapshot().chats.chat).toMatchObject({ lastSeq: 14, readSeq: 14 });
    await store.markRead('chat');
    expect(read).toEqual([14]);
    store.stop();
  });
});
