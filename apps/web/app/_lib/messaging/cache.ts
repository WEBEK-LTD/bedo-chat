import type { Chat, Folder, Me, Message } from '@bedo/contracts';
import { clearMediaCache } from '../media-cache';

/**
 * Local cache (blueprint: Client apps, "Local cache"): recent chats and messages kept in this browser for a
 * fast start and offline reading. The server stays the source of truth; the cache is replaced by whatever
 * the server says on every sync. It belongs to one account and is erased when that account signs out or the
 * session ends, and when another account signs in on this browser.
 */
export interface PendingMessage {
  clientId: string;
  chatId: string;
  text: string;
  replyToId: string | null;
  /** D-63: the group topic it is posted in (missing in messages queued before topics: General). */
  topicId?: string | null;
  createdAt: string;
  status: 'sending' | 'failed';
  /** Why it failed, when the server refused it (shown to the user). Null while it is sent again by itself. */
  error: string | null;
  /** D-67: what a message that is sent again by itself waits for: a connection, or a server that has time. */
  waitsFor?: 'connection' | 'server';
  /** How often a busy server could not take it so far. */
  tries?: number;
}

/**
 * The shape of cached messages; a cache in an older shape is dropped (Phase 4 added files, stickers, reactions;
 * Phase 6 channels, scheduled counts and forward origins).
 */
export const CACHE_FORMAT = 3;

export interface CachedState {
  /** CACHE_FORMAT when written (missing before Phase 4). */
  format?: number;
  userId: string;
  seq: number;
  chats: Chat[];
  /** The newest messages of each chat (at most 50 each). */
  messages: Record<string, Message[]>;
  folders: Folder[];
  /** Where waiting messages were kept before D-70 (now under keys of their own: loadPending). Always written, empty. */
  outbox: PendingMessage[];
}

const DB_NAME = 'bedo-chat';
const STORE = 'state';
const KEY = 'current';
/** Phase 14.4: the signed-in account, so the app opens straight away on the next visit. */
const ACCOUNT_KEY = 'account';
/**
 * D-70: each message waiting to be sent has a key of its own. Every tab saves its whole state under one key, and what
 * one tab knows would replace what another one still has to send.
 */
const PENDING_KEY = 'pending:';
const pendingKeys = () => IDBKeyRange.bound(PENDING_KEY, `${PENDING_KEY}\uffff`);
interface KeptMessage {
  userId: string;
  item: PendingMessage;
}
/** Messages kept per chat in the cache. */
export const CACHED_MESSAGES_PER_CHAT = 50;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    // Private windows or blocked storage: run without a cache.
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

type Action<T> = (store: IDBObjectStore) => Pick<IDBRequest<T>, 'result'>;

/** One transaction in the browser's storage: its result, or null when it failed. */
async function transact<T>(mode: IDBTransactionMode, action: Action<T>): Promise<{ result: T } | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    return await new Promise((resolve) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve({ result: request.result });
      transaction.onerror = () => resolve(null);
      transaction.onabort = () => resolve(null);
    });
  } finally {
    db.close();
  }
}

/** The storage may give no answer at all; the app then goes on without it, after this long. */
const STORAGE_LIMIT_MS = 5_000;

/**
 * D-70: a phone can take the storage away while the app sleeps. What was running then fails, sometimes with an exception
 * or without ever ending; right after that the storage is usually there again, so it is tried once more. A failure is
 * the end of this one operation only: never of the app's start or of the operations after it.
 */
async function run<T>(mode: IDBTransactionMode, action: Action<T>): Promise<T | null> {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(null);
    }, STORAGE_LIMIT_MS);
  });
  try {
    for (let time = 0; time < 2 && !late; time += 1) {
      const done = await Promise.race([transact(mode, action).catch(() => null), limit]);
      if (done) return done.result ?? null;
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Incremented by every clear, so a save that started before a sign-out never writes after it. */
let generation = 0;
/** Set by a clear (sign-out): no save is accepted until an account loads its cache again. */
let closed = false;

/** The cached state of this account, or null (nothing cached, or another account's cache, which is erased). */
export async function loadCache(userId: string): Promise<CachedState | null> {
  closed = false;
  const state = await run<CachedState>('readonly', (store) => store.get(KEY));
  if (!state) return null;
  if (state.userId !== userId || state.format !== CACHE_FORMAT) {
    // What the page of the account before is still writing no longer counts.
    generation += 1;
    await run<unknown>('readwrite', (store) => store.delete(KEY));
    await clearMediaCache();
    return null;
  }
  return state;
}

/** Waiting messages are saved one after the other, so one that was sent is not written again by an earlier save. */
let writes: Promise<unknown> = Promise.resolve();

/** This account's messages waiting to be sent, from every tab, oldest first. Another account's are erased. */
export async function loadPending(userId: string): Promise<PendingMessage[]> {
  await writes;
  const kept = (await run<KeptMessage[]>('readonly', (store) => store.getAll(pendingKeys()))) ?? [];
  const others = kept.filter((entry) => entry.userId !== userId).map((entry) => entry.item.clientId);
  if (others.length > 0) await writePending(userId, [], others);
  return kept
    .filter((entry) => entry.userId === userId)
    .map((entry) => entry.item)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Keeps waiting messages (new or changed) and forgets those sent or discarded. False when the storage failed. */
export async function savePending(userId: string, changed: readonly PendingMessage[], gone: readonly string[]): Promise<boolean> {
  return closed || writePending(userId, changed, gone);
}

function writePending(userId: string, changed: readonly PendingMessage[], gone: readonly string[]): Promise<boolean> {
  const started = generation;
  const write = writes.then(() =>
    run<number>('readwrite', (store) => {
      if (started !== generation || closed) return store.count();
      for (const clientId of gone) store.delete(PENDING_KEY + clientId);
      for (const item of changed) store.put({ userId, item } satisfies KeptMessage, PENDING_KEY + item.clientId);
      return store.count();
    }),
  );
  writes = write;
  return write.then((count) => count !== null);
}

export async function saveCache(state: CachedState): Promise<void> {
  if (closed) return;
  const started = generation;
  const trimmed: CachedState = {
    ...state,
    format: CACHE_FORMAT,
    messages: Object.fromEntries(Object.entries(state.messages).map(([chatId, list]) => [chatId, list.slice(-CACHED_MESSAGES_PER_CHAT)])),
  };
  await run<unknown>('readwrite', (store) => (started === generation && !closed ? store.put(trimmed, KEY) : store.count()));
}

/** This page writes nothing more: the browser has gone on to another account, in another tab (D-70). */
export function closeCache(): void {
  generation += 1;
  closed = true;
}

export async function clearCache(): Promise<void> {
  closeCache();
  await run<unknown>('readwrite', (store) => store.clear());
  await clearMediaCache();
}

/**
 * Phase 14.4: the account last signed in on this browser, shown at once on the next visit while the session is
 * checked with the server in the background. Erased with the rest of the cache when the session ends.
 */
export async function loadAccount(): Promise<Me | null> {
  const stored = await run<{ format: number; me: Me }>('readonly', (store) => store.get(ACCOUNT_KEY));
  return stored && stored.format === CACHE_FORMAT && stored.me?.id ? stored.me : null;
}

export async function saveAccount(me: Me): Promise<void> {
  await run<unknown>('readwrite', (store) => store.put({ format: CACHE_FORMAT, me }, ACCOUNT_KEY));
}

/** The next visit waits for the server's answer instead of showing the account kept here. */
export async function forgetAccount(): Promise<void> {
  await run<unknown>('readwrite', (store) => store.delete(ACCOUNT_KEY));
}
