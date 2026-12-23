import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Cache from './cache';

/** The browser's storage, as far as the cache uses it, which can fail like the one of a phone that has just woken up. */
class Storage {
  readonly data = new Map<string, unknown>();
  /** How the next transactions go wrong. */
  faults: Array<'throws' | 'aborts' | 'never ends'> = [];
  /** Nothing works for now. */
  away = false;

  open() {
    const request: { result: unknown; onsuccess?: () => void } = { result: { close: () => undefined, transaction: () => this.transaction() } };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }

  private transaction() {
    const fault = this.away ? 'throws' : this.faults.shift();
    if (fault === 'throws') throw new DOMException('The database connection is closing.', 'InvalidStateError');
    const operations: Array<() => void> = [];
    const request = (operation: () => unknown) => {
      const result: { result: unknown } = { result: undefined };
      operations.push(() => (result.result = operation()));
      return result;
    };
    const transaction: { objectStore(): unknown; oncomplete?: () => void; onabort?: () => void } = {
      objectStore: () => ({
        get: (key: string) => request(() => this.data.get(key)),
        getAll: (range: { lower: string; upper: string }) => request(() => [...this.data].filter(([key]) => key >= range.lower && key <= range.upper).map(([, value]) => value)),
        count: () => request(() => this.data.size),
        put: (value: unknown, key: string) => request(() => (this.data.set(key, structuredClone(value)), key)),
        delete: (key: string) => request(() => void this.data.delete(key)),
        clear: () => request(() => this.data.clear()),
      }),
    };
    queueMicrotask(() => {
      if (fault === 'never ends') return;
      if (fault === 'aborts') return transaction.onabort?.();
      for (const operation of operations) operation();
      transaction.oncomplete?.();
    });
    return transaction;
  }
}

const waiting = (clientId: string): Cache.PendingMessage => ({ clientId, chatId: 'chat', text: clientId, replyToId: null, createdAt: `2026-12-23T10:00:0${clientId.at(-1)}.000Z`, status: 'failed', error: null });

describe('the storage of the browser (D-70)', () => {
  let storage: Storage;
  let cache: typeof Cache;
  const kept = async () => (await cache.loadPending('ana')).map((item) => item.clientId);

  beforeEach(async () => {
    vi.useFakeTimers();
    storage = new Storage();
    vi.stubGlobal('indexedDB', storage);
    vi.stubGlobal('IDBKeyRange', { bound: (lower: string, upper: string) => ({ lower, upper }) });
    vi.resetModules();
    cache = await import('./cache');
    await cache.loadCache('ana');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['throws', 'aborts'] as const)('is tried once more when an operation %s', async (fault) => {
    storage.faults = [fault];
    await cache.savePending('ana', [waiting('m1')], []);
    storage.faults = [fault];
    expect(await kept()).toEqual(['m1']);
    storage.faults = [fault];
    await cache.savePending('ana', [], ['m1']);
    expect(await kept()).toEqual([]);
  });

  it('goes on keeping messages after one that could not be kept', async () => {
    storage.faults = ['throws', 'throws'];
    await cache.savePending('ana', [waiting('m1')], []);
    await cache.savePending('ana', [waiting('m2')], []);
    expect(await kept()).toEqual(['m2']);
    // The same page, after signing out: the app starts for the next account.
    storage.faults = ['throws', 'aborts'];
    await cache.clearCache();
    storage.faults = ['throws', 'throws', 'throws', 'throws'];
    expect(await cache.loadCache('ben')).toBeNull();
    expect(await cache.loadPending('ben')).toEqual([]);
  });

  it('is given again what it did not take, with the next heartbeat', async () => {
    for (const name of ['window', 'document']) vi.stubGlobal(name, { addEventListener: () => undefined, removeEventListener: () => undefined });
    const { setTransport } = await import('@bedo/api-client');
    const { MessagingStore } = await import('./store');
    // The server answers heartbeats and nothing else.
    setTransport(async <T>(path: string) => {
      if (path === '/v1/realtime/heartbeat') return { seq: 0 } as T;
      throw new Error('No connection.');
    });
    const store = new MessagingStore();
    await store.start('ana');
    storage.away = true;
    store.send('chat', 'Written while the storage was away', null);
    await vi.advanceTimersByTimeAsync(1_000);
    storage.away = false;
    expect(await kept()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    const [item] = store.getSnapshot().outbox;
    expect(await kept()).toEqual([item!.clientId]);
    // The same for one that is no longer to be sent.
    storage.away = true;
    store.discard(item!.clientId);
    await vi.advanceTimersByTimeAsync(1_000);
    storage.away = false;
    expect(await kept()).toEqual([item!.clientId]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await kept()).toEqual([]);
    store.stop();
  });

  it('does not hold up the app when it never answers', async () => {
    storage.faults = ['never ends', 'never ends', 'never ends'];
    const saved = cache.savePending('ana', [waiting('m1')], []);
    const started = Promise.all([cache.loadAccount(), cache.loadCache('ana')]);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(started).resolves.toEqual([null, null]);
    await saved;
    await cache.savePending('ana', [waiting('m2')], []);
    expect(await kept()).toEqual(['m2']);
  });

  it('is left alone when there is none (a private window)', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await cache.savePending('ana', [waiting('m1')], []);
    expect(await kept()).toEqual([]);
    expect(await cache.loadAccount()).toBeNull();
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
    await cache.savePending('ana', [waiting('m1')], []);
    expect(await kept()).toEqual([]);
  });
});
