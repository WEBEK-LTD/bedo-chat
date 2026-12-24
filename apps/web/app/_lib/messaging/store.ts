import {
  blockUser,
  cancelScheduledMessage,
  createChannel as apiCreateChannel,
  listGroupTopics,
  getMyPermissions,
  joinChannel as apiJoinChannel,
  listScheduledMessages,
  realtimeViewing,
  scheduleMessage,
  searchChannels as apiSearchChannels,
  sendScheduledMessageNow,
  updateScheduledMessage,
  createFolder,
  createUpload,
  getMessageFile,
  listChatMedia,
  listStickers,
  reactToMessage,
  removeReaction,
  searchGifs,
  deleteFolder,
  deleteMessages,
  editMessage,
  forwardMessages,
  getChat,
  listChats,
  listFolders,
  listMessages,
  listPinnedMessages,
  markChatDelivered,
  markChatRead,
  openChat,
  pinMessage,
  realtimeTyping,
  reportUser,
  searchChat,
  searchEverywhere,
  searchUsers,
  sendMessage,
  sync as fetchSync,
  unblockUser,
  unpinMessage,
  updateChatState,
  updateFolder,
} from '@bedo/api-client';
import {
  type Chat,
  type Folder,
  type GifSearchResponse,
  type MediaFilter,
  type Message,
  MESSAGING_RULES,
  type ReactionBody,
  type StickerPack,
  type UploadKind,
  type Peer,
  type Presence,
  type PublicChannel,
  type RealtimeSignal,
  type ReportBody,
  type GlobalSearchResponse,
  type GroupTopic,
  type ScheduledMessage,
  type SyncResponse,
  type UserPermissions,
} from '@bedo/contracts';
import { answeredWithin, ApiError, errorMessage } from '../api';
import { type CachedState, clearCache, loadCache, loadPending, type PendingMessage, saveCache, savePending } from './cache';
import { type PreparedFile, uploadWithProgress } from './media';
import { chatsToRefetch, mergeIntoWindow, mergeMessages, withChanged, withoutChat, withoutMessages } from './message-lists';
import { ReadMarker } from './read-marker';
import { type ConnectionState, RealtimeClient } from './realtime';

/** A file being uploaded and sent (Phase 4). Kept in memory only: a page reload drops it. */
export interface PendingUpload {
  clientId: string;
  chatId: string;
  kind: UploadKind;
  fileName: string | null;
  size: number;
  previewUrl: string | null;
  caption: string | null;
  replyToId: string | null;
  /** D-63: the group topic it is posted in (null: General). */
  topicId: string | null;
  /** Phase 6: schedule it for this time instead of sending it now. */
  sendAt: string | null;
  /** 0 to 1 while uploading. */
  progress: number;
  status: 'uploading' | 'sending' | 'failed';
  error: string | null;
  createdAt: string;
}

export type { PendingMessage } from './cache';

export interface MessagingSnapshot {
  status: 'loading' | 'ready';
  connection: ConnectionState;
  chats: Record<string, Chat>;
  /** Loaded messages of each chat, oldest first (a contiguous window ending at the newest). */
  messages: Record<string, Message[]>;
  /** Whether older messages exist before the loaded window. */
  hasOlder: Record<string, boolean>;
  pins: Record<string, Message[]>;
  outbox: PendingMessage[];
  uploads: PendingUpload[];
  folders: Folder[];
  /** chatId -> time (ms) the other participant's typing indicator ends. */
  typing: Record<string, number>;
  /** Groups: chatId -> who is typing, when this member may know it (O-03); missing: "someone". */
  typingNames: Record<string, string>;
  /** Live presence of users from realtime events, newer than the chat summaries. */
  presence: Record<string, Presence | null>;
  /** Phase 6: the signed-in user's scheduled messages, per chat whose list was opened (not cached on the device). */
  scheduled: Record<string, ScheduledMessage[]>;
  /** D-63: the topics of groups with topics on, per group opened on this page (not cached on the device). */
  topics: Record<string, GroupTopic[]>;
  /**
   * D-63: pages loaded for one topic or General (key: topicKey), in memory only. The view of a topic is these merged with
   * the chat's own messages of that topic (topicMessages()), so new and changed messages need no second copy.
   */
  topicPages: Record<string, Message[]>;
  topicHasOlder: Record<string, boolean>;
}

/** D-63: one topic of a group, or its General (messages without a topic). */
export type TopicSelection = { kind: 'general' } | { kind: 'topic'; topicId: string };

export const topicKey = (chatId: string, topic: TopicSelection) => `${chatId}:${topic.kind === 'general' ? 'general' : topic.topicId}`;

const inTopic = (message: Pick<Message, 'topicId'>, topic: TopicSelection) => (message.topicId ?? null) === (topic.kind === 'general' ? null : topic.topicId);

/**
 * D-63: the loaded messages of one topic (or General), oldest first: the pages loaded for it plus the chat's loaded
 * messages in it (the chat's are newer or the same, so they win). Both end at the newest message, so this is
 * contiguous too.
 */
export function topicMessages(snapshot: Pick<MessagingSnapshot, 'messages' | 'topicPages'>, chatId: string, topic: TopicSelection): Message[] {
  const pages = snapshot.topicPages[topicKey(chatId, topic)] ?? [];
  return mergeMessages(
    pages,
    (snapshot.messages[chatId] ?? []).filter((message) => inTopic(message, topic)),
  );
}

const EMPTY: MessagingSnapshot = {
  status: 'loading',
  connection: 'connecting',
  chats: {},
  messages: {},
  hasOlder: {},
  pins: {},
  outbox: [],
  uploads: [],
  folders: [],
  typing: {},
  typingNames: {},
  presence: {},
  scheduled: {},
  topics: {},
  topicPages: {},
  topicHasOlder: {},
};

const PAGE = MESSAGING_RULES.refetchPageSize;
const TYPING_MS = MESSAGING_RULES.typingSeconds * 1000;
/** Typing is sent at most this often while the user keeps typing (the indicator lasts 6 s). */
const TYPING_SEND_MS = 3_000;
/** While not listening on the realtime channel, sync over HTTP this often. */
const POLL_MS = 20_000;
/** After a reconnect or re-fetch, only the most recently active chats get their newest page again. */
const REFETCH_CHATS = 20;
/** D-67: "received" waits this long where it may turn out not to be needed (see acknowledge). */
const DELIVERED_WAIT_MS = 1_200;
/** In groups and channels it also waits up to this much longer, so the devices of a large group do not all send at once. */
const DELIVERED_SPREAD_MS = 3_000;
/** D-67: a message the server could not take (busy, restarting) is tried this often by itself, a little later each time. */
const MAX_SEND_TRIES = 5;
const SEND_AGAIN_MS = 2_000;
/** D-70: more messages than a minute allows go on by themselves when the server says they may within this long. */
const MAX_LIMIT_WAIT_S = 90;
/** D-70: a waiting message this old, which this tab does not know, was written in a tab that is closed now. */
const LEFT_BEHIND_MS = 60_000;

/** A message or a "read" the server has not answered after this long is given up and sent again later: others wait for it. */
const ANSWER_LIMIT_MS = 20_000;

const cast = <T>(value: unknown) => value as T;

/**
 * An answer that a newer one overtook on the way. A chat's last number and how far the user has read only ever go up, so
 * a smaller one is from before something this device already knows: the list would show the message before it again, or
 * the chat would look unread again (and "read" would be sent once more).
 */
const overtaken = (chat: Chat, known: Chat | undefined) =>
  known !== undefined && (chat.lastSeq < known.lastSeq || (chat.lastSeq === known.lastSeq && chat.readSeq < known.readSeq));

/**
 * A newest page that everything being loaded again overtook on the way (after a long absence): it ends before the
 * messages loaded meanwhile begin, and those between would be missing.
 */
const outdated = (page: readonly Message[], loaded: readonly Message[]) => page.length > 0 && loaded.length > 0 && page[page.length - 1]!.seq < loaded[0]!.seq;

export function presenceOf(snapshot: MessagingSnapshot, peer: Peer): Presence | null {
  return peer.id in snapshot.presence ? (snapshot.presence[peer.id] ?? null) : peer.presence;
}

/** Chat list order: pinned chats first (most recently pinned on top), then by the latest activity. */
export function sortedChats(chats: readonly Chat[]): Chat[] {
  const activity = (chat: Chat) => chat.lastMessageAt ?? chat.createdAt;
  return [...chats].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.pinned && b.pinned) return (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? '');
    return activity(b).localeCompare(activity(a));
  });
}

/**
 * The web app's messaging state: chats, messages, folders and the outbox, kept in step with the server by
 * realtime signals, heartbeats and sync (P-17, D-36), cached locally for a fast start and offline reading. Every change
 * goes through the API, which decides what is allowed; this store never assumes a permission.
 */
export class MessagingStore {
  private snapshot: MessagingSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  private readonly realtime: RealtimeClient;
  private userId: string | null = null;
  private seq = 0;
  private initialized = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private httpSyncing = false;
  /** A sync was asked for while one was running, or while everything is loaded for the first time: run once more after it. */
  private syncAgain = false;
  /** Up to which seq the running sync has to get, as a heartbeat answered meanwhile says; else it runs once more too. */
  private syncUpTo = 0;
  /** Each start() gets a new number, so a start overtaken by stop() and another start() gives up after its await. */
  private run = 0;
  private readonly lastTypingSent = new Map<string, number>();
  private readonly sending = new Set<string>();
  /** Chats whose queued messages are being sent, one after the other. */
  private readonly delivering = new Set<string>();
  /** clientId -> when a message that a busy server could not take is sent again (performance.now()). */
  private readonly sendAgainAt = new Map<string, number>();
  /**
   * What is kept on this device of each waiting message (D-70; null: not known, because the storage failed), and
   * whether a change of it is about to be kept.
   */
  private kept = new Map<string, PendingMessage | null>();
  private keeping = false;
  /** The chat opened last, and the topic chosen in it: fetched again first when everything is. */
  private opened: { chatId: string; topic: TopicSelection | null } | null = null;
  /** Chats whose newest page is on its way, with the messages that arrived meanwhile. */
  private readonly opening = new Set<{ chatId: string; arrived: Map<string, Message> }>();
  private readonly reads = new ReadMarker(async (chatId, seq) =>
    this.upsertChat(cast<Chat>(await answeredWithin(ANSWER_LIMIT_MS, (options) => markChatRead(chatId, { seq }, options)))),
  );
  /** Chats with "received" about to be sent, and up to which message. */
  private readonly acknowledging = new Map<string, { seq: number }>();
  /** Files of uploads in progress (and their upload slot once given), for retries. */
  private readonly uploadJobs = new Map<string, { file: PreparedFile; fileId: string | null; uploaded: boolean; controller: AbortController }>();
  private stickerPacks: Promise<StickerPack[]> | null = null;
  private permissions: Promise<UserPermissions> | null = null;
  /** Phase 7: the chat this device last said it shows (null: none). */
  private viewingChat: string | null | undefined = undefined;
  private stopped = false;

  constructor() {
    this.realtime = new RealtimeClient({
      onHeartbeat: (serverSeq) => void this.onHeartbeat(serverSeq),
      onListening: () => void this.httpSync(),
      onSignal: (signal) => this.onSignal(signal),
      onState: (connection) => this.onConnection(connection),
    });
  }

  // ------------------------------------------------------------------------------ subscription

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): MessagingSnapshot => this.snapshot;

  private set(update: Partial<MessagingSnapshot>, persist = true): void {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
    if (update.outbox && !this.keeping) {
      this.keeping = true;
      queueMicrotask(() => this.keepOutbox());
    }
    if (persist) this.schedulePersist();
  }

  // ------------------------------------------------------------------------------ lifecycle

  async start(userId: string): Promise<void> {
    this.userId = userId;
    this.stopped = false;
    const run = ++this.run;
    const cached = await loadCache(userId);
    const waiting = await loadPending(userId);
    if (this.stopped || run !== this.run) return;
    this.kept = new Map(waiting.map((item) => [item.clientId, item]));
    // Anything that was being sent when a page closed is sent again, also what was kept in the state before D-70.
    this.addWaiting([...waiting, ...(cached?.outbox ?? [])]);
    if (cached) {
      this.seq = cached.seq;
      this.initialized = true;
      this.set(
        {
          status: 'ready',
          chats: Object.fromEntries(cached.chats.map((chat) => [chat.id, chat])),
          messages: cached.messages,
          hasOlder: Object.fromEntries(Object.entries(cached.messages).map(([chatId, list]) => [chatId, (list[0]?.seq ?? 1) > 1])),
          folders: cached.folders,
        },
        false,
      );
    }
    this.realtime.start();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (!this.realtime.live) void this.httpSync();
    }, POLL_MS);
    if (cached) {
      // D-73: what came while the app was closed is asked for at once, next to the first heartbeat and not only after it:
      // one way to the server and back less before it shows.
      void this.httpSync();
    } else {
      // Without a cache, show the chat list as soon as possible, even before the first heartbeat.
      void this.fullFetch(null).catch(() => undefined);
    }
  }

  stop(): void {
    this.stopped = true;
    this.realtime.stop();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.pollTimer = null;
    this.persistTimer = null;
  }

  /** Signing out: forget everything, including the local cache. */
  async wipe(): Promise<void> {
    this.stop();
    this.reads.clear();
    this.snapshot = EMPTY;
    this.seq = 0;
    this.initialized = false;
    await clearCache();
  }

  private schedulePersist(): void {
    if (!this.userId || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (!this.userId || this.stopped || !this.initialized) return;
      const state: CachedState = {
        userId: this.userId,
        seq: this.seq,
        chats: Object.values(this.snapshot.chats),
        messages: this.snapshot.messages,
        folders: this.snapshot.folders,
        outbox: [],
      };
      void saveCache(state);
    }, 500);
  }

  /**
   * D-70: what this page changed about its waiting messages is kept at once, each message for itself: nothing another
   * tab still has to send is touched, and a page closed a moment later has lost nothing. What the storage did not take
   * is given to it again with the next change or heartbeat.
   */
  private keepOutbox(): void {
    this.keeping = false;
    const { userId } = this;
    if (!userId) return;
    const { outbox } = this.snapshot;
    // A page that has stopped only takes away what was sent in its last moment.
    const changed = this.stopped ? [] : outbox.filter((item) => this.kept.get(item.clientId) !== item);
    const now = new Map(outbox.map((item) => [item.clientId, item]));
    const gone = [...this.kept.keys()].filter((clientId) => !now.has(clientId));
    this.kept = now;
    if (changed.length === 0 && gone.length === 0) return;
    void savePending(userId, changed, gone).then((saved) => {
      if (saved || userId !== this.userId) return;
      for (const clientId of [...changed.map((item) => item.clientId), ...gone]) this.kept.set(clientId, null);
    });
  }

  /** Waiting messages from this device's storage that this page does not have yet, before its own newer ones. */
  private addWaiting(items: readonly PendingMessage[]): void {
    const known = new Set(this.snapshot.outbox.map((item) => item.clientId));
    const added = items.filter((item) => !known.has(item.clientId) && known.add(item.clientId));
    if (added.length > 0) this.set({ outbox: [...added, ...this.snapshot.outbox].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) }, false);
  }

  /**
   * D-70: a message written in another tab that was closed before it could be sent. An open tab sends its own within
   * moments once the server answers, so one that still waits after a minute has nobody else.
   */
  private async takeLeftBehind(): Promise<void> {
    if (!this.userId) return;
    const before = new Date(Date.now() - LEFT_BEHIND_MS).toISOString();
    const waiting = await loadPending(this.userId);
    if (this.stopped) return;
    const left = waiting.filter((item) => item.error === null && item.createdAt < before && !this.kept.has(item.clientId));
    if (left.length === 0) return;
    for (const item of left) this.kept.set(item.clientId, item);
    this.addWaiting(left);
    this.flushOutbox();
  }

  private onConnection(connection: ConnectionState): void {
    this.set({ connection }, false);
  }

  /** Every heartbeat (25 s) returns the server's update seq: catch up when this device is behind. */
  private async onHeartbeat(serverSeq: number): Promise<void> {
    if (!this.initialized) {
      await this.fullFetch(serverSeq).catch(() => undefined);
      if (this.syncAgain) await this.httpSync();
    } else if (serverSeq !== this.seq) {
      await this.httpSync(serverSeq);
    }
    // A heartbeat means the server is reachable: messages kept because the device was offline are sent now (the
    // first heartbeat also sends what was waiting when the page was closed), and what was read meanwhile.
    this.flushOutbox();
    this.reads.retry();
    this.keepOutbox();
    void this.takeLeftBehind();
  }

  // ------------------------------------------------------------------------------ sync

  /**
   * Everything from scratch (first start, or more than 1,000 updates behind, P-17): the chat list, the
   * folders, and the newest page of the open chat and the recently active ones (50 messages per page).
   */
  private async fullFetch(serverSeq: number | null): Promise<void> {
    const [chats, folders] = await Promise.all([listChats(), listFolders()]);
    const list = cast<Chat[]>(chats.chats);
    // Messages that arrive while the pages are on their way are added to them, as for a chat being opened.
    const fetched: Array<{ chatId: string; arrived: Map<string, Message>; page: Message[] }> = [];
    const fetchPage = async (chatId: string) => {
      const entry = { chatId, arrived: new Map<string, Message>(), page: [] as Message[] };
      fetched.push(entry);
      this.opening.add(entry);
      entry.page = cast<Message[]>((await listMessages(chatId, { limit: PAGE })).messages);
    };
    /** The chat on screen, when it is not among them: another one may be opened while the pages are on their way. */
    const openedSince = () => list.find((chat) => chat.id === this.opened?.chatId && !fetched.some((entry) => entry.chatId === chat.id))?.id;
    try {
      await Promise.all(chatsToRefetch(list, this.snapshot.messages, this.opened?.chatId ?? null, REFETCH_CHATS).map(fetchPage));
      for (let chatId = openedSince(); chatId; chatId = openedSince()) await fetchPage(chatId);
    } finally {
      for (const entry of fetched) this.opening.delete(entry);
    }
    if (serverSeq !== null) this.seq = serverSeq;
    this.initialized = this.initialized || serverSeq !== null;
    // What the open chat shows besides its messages stays until it has been loaded again too.
    const { opened } = this;
    const pins = opened ? this.snapshot.pins[opened.chatId] : undefined;
    const key = opened?.topic ? topicKey(opened.chatId, opened.topic) : null;
    this.set({
      status: 'ready',
      chats: Object.fromEntries(list.map((chat) => [chat.id, chat])),
      folders: cast<Folder[]>(folders.folders),
      messages: Object.fromEntries(fetched.map(({ chatId, arrived, page }) => [chatId, mergeIntoWindow(mergeMessages([], page), [...arrived.values()], page.length === PAGE)])),
      hasOlder: Object.fromEntries(fetched.map(({ chatId, page }) => [chatId, page.length === PAGE])),
      pins: opened && pins ? { [opened.chatId]: pins } : {},
      topicPages: key && this.snapshot.topicPages[key] ? { [key]: this.snapshot.topicPages[key] } : {},
      topicHasOlder: key && this.snapshot.topicPages[key] ? { [key]: this.snapshot.topicHasOlder[key] ?? false } : {},
    });
    if (!opened || !list.some((chat) => chat.id === opened.chatId)) return;
    void this.loadPins(opened.chatId).catch(() => undefined);
    if (this.snapshot.topics[opened.chatId]) void this.loadTopics(opened.chatId).catch(() => undefined);
    const { topic } = opened;
    if (topic) void this.topicPage(opened.chatId, topic).then((page) => this.storeTopicPage(opened.chatId, topic, page, true)).catch(() => undefined);
  }

  private onSignal(message: RealtimeSignal): void {
    switch (message.type) {
      case 'updates':
        void this.httpSync();
        return;
      case 'typing': {
        const until = Date.now() + TYPING_MS;
        const typingNames = { ...this.snapshot.typingNames };
        const sender = message.userId ? (this.snapshot.messages[message.chatId] ?? []).findLast((item) => item.sender?.id === message.userId)?.sender : undefined;
        if (sender) typingNames[message.chatId] = sender.displayName.split(' ')[0]!;
        else delete typingNames[message.chatId];
        this.set({ typing: { ...this.snapshot.typing, [message.chatId]: until }, typingNames }, false);
        setTimeout(() => {
          if ((this.snapshot.typing[message.chatId] ?? 0) <= Date.now()) {
            const typing = { ...this.snapshot.typing };
            delete typing[message.chatId];
            this.set({ typing }, false);
          }
        }, TYPING_MS + 50);
        return;
      }
      case 'presence':
        this.set({ presence: { ...this.snapshot.presence, [message.userId]: message.presence } }, false);
        return;
      default:
        return;
    }
  }

  /**
   * Fetches the updates after this device's seq (P-17), page by page. The start, signals, heartbeats and the poll ask
   * for it; requests that arrive while one runs collapse into one more round. `upTo`: the server is known to be there,
   * so a running one that gets that far is enough.
   */
  private async httpSync(upTo?: number): Promise<void> {
    if (!this.initialized) {
      // Everything is being loaded for the first time. What this is about may be newer, so it is asked for right after.
      this.syncAgain = true;
      return;
    }
    if (this.httpSyncing) {
      if (upTo === undefined) this.syncAgain = true;
      else this.syncUpTo = Math.max(this.syncUpTo, upTo);
      return;
    }
    this.httpSyncing = true;
    try {
      do {
        this.syncAgain = false;
        this.syncUpTo = 0;
        for (let page = 0; page < 20; page += 1) {
          const result = cast<SyncResponse>(await fetchSync({ since: this.seq }));
          const more = await this.applySync(result);
          if (!more) break;
        }
      } while ((this.syncAgain || this.seq < this.syncUpTo) && !this.stopped);
    } catch {
      // Offline: try again on the next heartbeat or poll.
    } finally {
      this.httpSyncing = false;
    }
  }

  /** Applies one sync page; returns whether more pages follow. */
  private async applySync(result: SyncResponse): Promise<boolean> {
    if (result.resync) {
      await this.fullFetch(result.seq).catch(() => undefined);
      return false;
    }
    if (result.seq < this.seq && result.updates.length === 0) return false;
    const chats = { ...this.snapshot.chats };
    const presence = { ...this.snapshot.presence };
    for (const chat of result.chats) {
      if (overtaken(chat, chats[chat.id])) continue;
      chats[chat.id] = chat;
      if (chat.peer) delete presence[chat.peer.id];
    }
    const placed = this.withMessages(result.messages);
    const messages = placed.messages;
    let topicPages = placed.topicPages;
    const pins = { ...this.snapshot.pins };
    const topicsChanged = new Set<string>();
    const byId = new Map(result.messages.map((message) => [message.id, message]));
    const deliveredUpTo = new Map<string, number>();
    let outbox = this.snapshot.outbox;
    const typing = { ...this.snapshot.typing };
    const scheduledChanged = new Set<string>();
    for (const update of result.updates) {
      const chatId = update.chatId;
      if (!chatId) continue;
      if (update.kind === 'scheduled') scheduledChanged.add(chatId);
      if (update.kind === 'chat.removed') {
        // Left, removed or the group was deleted: the chat and its messages go from this device.
        delete chats[chatId];
        delete messages[chatId];
        delete pins[chatId];
        topicPages = withoutChat(topicPages, chatId);
        continue;
      }
      // D-63: a group's info changed (topics turned on or off, a topic created, renamed, closed): fetched again when shown.
      if (update.kind === 'chat.info' && this.snapshot.topics[chatId]) topicsChanged.add(chatId);
      if (update.kind === 'message.hidden' && update.messageId) {
        if (messages[chatId]) messages[chatId] = messages[chatId].filter((message) => message.id !== update.messageId);
        if (pins[chatId]) pins[chatId] = pins[chatId].filter((message) => message.id !== update.messageId);
        topicPages = withoutMessages(topicPages, chatId, new Set([update.messageId]));
      }
      if (update.kind === 'message.new' && update.messageId) {
        const message = byId.get(update.messageId);
        if (message && message.senderId !== this.userId) {
          deliveredUpTo.set(chatId, Math.max(deliveredUpTo.get(chatId) ?? 0, message.seq));
          // The message the other person was typing has arrived.
          delete typing[chatId];
        }
        if (message && message.senderId === this.userId) {
          // Sent from this or another device: the pending copy is now the real message.
          outbox = outbox.filter((item) => item.clientId !== message.clientId);
        }
      }
      if ((update.kind === 'message.pinned' || update.kind === 'message.unpinned') && update.messageId && pins[chatId]) {
        const message = byId.get(update.messageId);
        pins[chatId] = pins[chatId].filter((item) => item.id !== update.messageId);
        if (update.kind === 'message.pinned' && message) pins[chatId] = [message, ...pins[chatId]];
      }
      if (update.kind === 'message.deleted' && update.messageId && pins[chatId]) {
        pins[chatId] = pins[chatId].filter((item) => item.id !== update.messageId);
      }
    }
    this.seq = Math.max(this.seq, result.seq);
    this.set({
      chats,
      messages,
      pins,
      presence,
      outbox,
      typing,
      topicPages,
      ...(result.folders ? { folders: result.folders } : {}),
    });
    for (const [chatId, seq] of deliveredUpTo) this.acknowledge(chatId, seq);
    for (const chatId of topicsChanged) void this.loadTopics(chatId).catch(() => undefined);
    for (const chatId of scheduledChanged) if (this.snapshot.scheduled[chatId]) void this.loadScheduled(chatId).catch(() => undefined);
    return result.hasMore;
  }

  /**
   * Tells the sender this device received their messages (status "delivered"): at once in a private chat. D-67: in the
   * chat on screen the messages are usually marked as read in the same moment, which counts as received too, and in a
   * group or channel only the furthest member counts; there it waits a little, once for all messages arriving
   * meanwhile, and is left out when the chat was read by then.
   */
  private acknowledge(chatId: string, seq: number): void {
    const waiting = this.acknowledging.get(chatId);
    if (waiting) {
      waiting.seq = Math.max(waiting.seq, seq);
      return;
    }
    const shared = this.snapshot.chats[chatId]?.type !== 'private';
    if (!shared && this.viewingChat !== chatId) {
      void markChatDelivered(chatId, { seq }).catch(() => undefined);
      return;
    }
    const entry = { seq };
    this.acknowledging.set(chatId, entry);
    setTimeout(
      () => {
        this.acknowledging.delete(chatId);
        const chat = this.snapshot.chats[chatId];
        if (this.stopped || !chat || chat.readSeq >= entry.seq || this.reads.telling(chatId, entry.seq)) return;
        void markChatDelivered(chatId, { seq: entry.seq }).catch(() => undefined);
      },
      DELIVERED_WAIT_MS + (shared ? Math.random() * DELIVERED_SPREAD_MS : 0),
    );
  }

  // ------------------------------------------------------------------------------ chats

  upsertChat(chat: Chat): void {
    if (overtaken(chat, this.snapshot.chats[chat.id])) return;
    const presence = { ...this.snapshot.presence };
    if (chat.peer) delete presence[chat.peer.id];
    this.set({ chats: { ...this.snapshot.chats, [chat.id]: chat }, presence });
  }

  async refreshChat(chatId: string): Promise<void> {
    this.upsertChat(cast<Chat>(await getChat(chatId)));
  }

  /**
   * Loads the newest page of a chat and its pins, when opened. Messages already kept on this device are shown at once
   * and the newest page is loaded again behind them (Phase 16.13): photo previews are signed links that expire after
   * an hour, so a chat kept from an earlier visit would otherwise show pictures that no longer load.
   */
  async openChat(chatId: string): Promise<void> {
    if (this.opened?.chatId !== chatId) this.opened = { chatId, topic: null };
    await Promise.all([this.loadPins(chatId), this.loadNewestPage(chatId)]);
  }

  private async loadPins(chatId: string): Promise<void> {
    const pinned = cast<Message[]>((await listPinnedMessages(chatId)).messages);
    this.set({ pins: { ...this.snapshot.pins, [chatId]: pinned } }, false);
  }

  private async loadNewestPage(chatId: string): Promise<void> {
    const kept = this.snapshot.messages[chatId];
    // Messages that arrive while the page is on its way may be missing in it (or changed since it was read).
    const opening = { chatId, arrived: new Map<string, Message>() };
    this.opening.add(opening);
    let page: Message[];
    try {
      page = mergeMessages([], cast<Message[]>((await listMessages(chatId, { limit: PAGE })).messages));
    } finally {
      this.opening.delete(opening);
    }
    const current = this.snapshot.messages[chatId] ?? [];
    if (outdated(page, current)) return;
    const full = page.length === PAGE;
    page = mergeIntoWindow(page, [...opening.arrived.values()], full);
    const newestKept = current.length > 0 ? current[current.length - 1]!.seq : null;
    const oldestNew = page[0]?.seq ?? null;
    // More new messages than one page since the kept ones: start again from the newest page, so no gap is left.
    const gap = newestKept !== null && oldestNew !== null && oldestNew > newestKept + 1 && full;
    this.set({
      messages: { ...this.snapshot.messages, [chatId]: gap ? page : mergeMessages(current, page) },
      hasOlder: { ...this.snapshot.hasOlder, [chatId]: kept && !gap ? (this.snapshot.hasOlder[chatId] ?? full) : full },
    });
  }

  /** New and changed messages, put where they are shown: among the loaded messages of their chats and in topic pages. */
  private withMessages(list: readonly Message[]): Pick<MessagingSnapshot, 'messages' | 'topicPages'> {
    const messages = { ...this.snapshot.messages };
    let { topicPages } = this.snapshot;
    for (const chatId of new Set(list.map((message) => message.chatId))) {
      const own = list.filter((message) => message.chatId === chatId);
      for (const opening of this.opening) if (opening.chatId === chatId) for (const message of own) opening.arrived.set(message.id, message);
      if (messages[chatId]) messages[chatId] = mergeIntoWindow(messages[chatId], own, this.snapshot.hasOlder[chatId] ?? false);
      topicPages = withChanged(topicPages, chatId, own);
    }
    return { messages, topicPages };
  }

  /** Messages whose photo preview failed to load, by chat, waiting to be loaded again with fresh links. */
  private renewing = new Map<string, { seqs: Set<number>; done: Promise<void> }>();
  /** Each message gets one fresh link per page visit, so a preview that is really missing is not asked for forever. */
  private renewed = new Set<string>();

  /**
   * A photo preview did not load (its signed link expired while the page stayed open, or it was kept from an earlier
   * visit): its message is loaded again, with a fresh link. Requests from one chat are gathered into one. Resolves
   * when done; false when this message already had its second chance.
   */
  async renewPreview(message: Pick<Message, 'id' | 'chatId' | 'seq'>): Promise<boolean> {
    if (this.renewed.has(message.id)) return false;
    this.renewed.add(message.id);
    let batch = this.renewing.get(message.chatId);
    if (!batch) {
      const seqs = new Set<number>();
      const done = new Promise<void>((resolve) => setTimeout(resolve, 150)).then(() => {
        this.renewing.delete(message.chatId);
        return this.reloadSeqs(message.chatId, [...seqs].sort((a, b) => b - a)).catch(() => undefined);
      });
      batch = { seqs, done };
      this.renewing.set(message.chatId, batch);
    }
    batch.seqs.add(message.seq);
    await batch.done;
    return true;
  }

  private async reloadSeqs(chatId: string, wanted: number[]): Promise<void> {
    // Newest first; each page covers up to PAGE messages, at most a few pages.
    for (let round = 0; wanted.length > 0 && round < 4; round += 1) {
      const page = cast<Message[]>((await listMessages(chatId, { before: wanted[0]! + 1, limit: PAGE })).messages);
      if (page.length === 0) return;
      const oldest = Math.min(...page.map((item) => item.seq));
      const known = new Set((this.snapshot.messages[chatId] ?? []).map((item) => item.id));
      // Only messages already shown are replaced (the page may reach past what is loaded).
      const fresh = page.filter((item) => known.has(item.id));
      this.set({ messages: { ...this.snapshot.messages, [chatId]: mergeMessages(this.snapshot.messages[chatId] ?? [], fresh) } });
      wanted = wanted.filter((seq) => seq < oldest);
    }
  }

  async loadOlder(chatId: string): Promise<number> {
    const current = this.snapshot.messages[chatId] ?? [];
    const first = current[0];
    if (!first || !this.snapshot.hasOlder[chatId]) return 0;
    const page = cast<Message[]>((await listMessages(chatId, { before: first.seq, limit: PAGE })).messages);
    // Loaded again from the newest on meanwhile (after a long absence): this page no longer joins on to them.
    if (this.snapshot.messages[chatId]?.[0]?.id !== first.id) return 0;
    this.set({
      messages: { ...this.snapshot.messages, [chatId]: mergeMessages(this.snapshot.messages[chatId] ?? [], page) },
      hasOlder: { ...this.snapshot.hasOlder, [chatId]: page.length === PAGE },
    });
    return page.length;
  }

  async startChatWith(userId: string): Promise<Chat> {
    const chat = cast<Chat>(await openChat({ userId }));
    this.upsertChat(chat);
    return chat;
  }

  /**
   * Mark as read up to the newest message (P-20); also clears "marked as unread". May be called as often as the view
   * likes: requests go out one at a time per chat (D-67). `asked`: chosen in a menu, so it is sent even right after
   * a failure.
   */
  async markRead(chatId: string, asked = false): Promise<void> {
    const chat = this.snapshot.chats[chatId];
    if (!chat || (chat.readSeq >= chat.lastSeq && !chat.markedUnread)) return;
    await this.reads.mark(chatId, chat.lastSeq, asked);
  }

  async setChatState(chatId: string, state: { pinned?: boolean; archived?: boolean; unread?: boolean; mutedUntil?: string | null }): Promise<void> {
    if (state.unread) await this.reads.forget(chatId);
    this.upsertChat(cast<Chat>(await updateChatState(chatId, state)));
  }

  // ------------------------------------------------------------------------------ sending

  /** Queues a message (status "sending") and sends it; a retry reuses its client id. D-63: optionally into a topic. */
  send(chatId: string, text: string, replyToId: string | null, topicId: string | null = null): void {
    const item: PendingMessage = {
      clientId: crypto.randomUUID(),
      chatId,
      text,
      replyToId,
      ...(topicId ? { topicId } : {}),
      createdAt: new Date().toISOString(),
      status: 'sending',
      error: null,
    };
    this.set({ outbox: [...this.snapshot.outbox, item] });
    void this.deliverQueued(chatId);
  }

  retry(clientId: string): void {
    const item = this.snapshot.outbox.find((entry) => entry.clientId === clientId);
    if (!item) return;
    this.sendAgainAt.delete(clientId);
    this.updatePending(clientId, { status: 'sending', error: null, tries: 0 });
    void this.deliverQueued(item.chatId);
  }

  discard(clientId: string): void {
    this.set({ outbox: this.snapshot.outbox.filter((entry) => entry.clientId !== clientId) });
  }

  /** Whether a queued message still has to be sent: not refused by the server, and not on its way now. */
  private waits(item: PendingMessage): boolean {
    return !this.sending.has(item.clientId) && (item.status === 'sending' || item.error === null);
  }

  private flushOutbox(): void {
    for (const chatId of new Set(this.snapshot.outbox.filter((item) => this.waits(item)).map((item) => item.chatId))) void this.deliverQueued(chatId);
  }

  /**
   * Sends a chat's queued messages one after the other, so they arrive in the order they were written (D-67: each
   * request may reach another server instance, and a later message could overtake the one before it).
   */
  private async deliverQueued(chatId: string): Promise<void> {
    if (this.delivering.has(chatId)) return;
    this.delivering.add(chatId);
    try {
      for (;;) {
        const item = this.snapshot.outbox.find((entry) => entry.chatId === chatId && this.waits(entry));
        if (!item || this.stopped) return;
        let waitsFor: PendingMessage['waitsFor'] = 'server';
        if (performance.now() >= (this.sendAgainAt.get(item.clientId) ?? 0)) {
          if (item.status !== 'sending') this.updatePending(item.clientId, { status: 'sending', error: null });
          waitsFor = await this.deliver(item);
        }
        if (waitsFor) {
          // It is sent again later, and those written after it follow it then.
          for (const later of this.snapshot.outbox) if (later.chatId === chatId && this.waits(later)) this.updatePending(later.clientId, { status: 'failed', error: null, waitsFor });
          return;
        }
      }
    } finally {
      this.delivering.delete(chatId);
    }
  }

  private updatePending(clientId: string, change: Partial<PendingMessage>): void {
    this.set({ outbox: this.snapshot.outbox.map((entry) => (entry.clientId === clientId ? { ...entry, ...change } : entry)) });
  }

  /** Sends one message. Returns what it waits for when it is sent again by itself later. */
  private async deliver(item: PendingMessage): Promise<PendingMessage['waitsFor']> {
    if (this.sending.has(item.clientId)) return undefined;
    this.sending.add(item.clientId);
    try {
      const body = {
        clientId: item.clientId,
        text: item.text,
        ...(item.replyToId ? { replyToId: item.replyToId } : {}),
        ...(item.topicId ? { topicId: item.topicId } : {}),
      };
      const message = cast<Message>(await answeredWithin(ANSWER_LIMIT_MS, (options) => sendMessage(item.chatId, body, options)));
      this.set({ outbox: this.snapshot.outbox.filter((entry) => entry.clientId !== item.clientId), ...this.withMessages([message]) });
      void this.refreshChat(item.chatId).catch(() => undefined);
      return undefined;
    } catch (error) {
      // A network failure stays queued and is retried on reconnect; a refusal is shown with its reason. D-67: a message
      // that a busy or restarting server could not take is sent again by itself a few times (its client id makes that
      // safe), soon and with every heartbeat.
      if (error instanceof ApiError && error.code === 'NETWORK') {
        this.updatePending(item.clientId, { status: 'failed', error: null, waitsFor: 'connection' });
        return 'connection';
      }
      let tries = item.tries ?? 0;
      let wait: number | null = null;
      if (error instanceof ApiError && error.code === 'RATE_LIMITED' && error.retryAfterSeconds && error.retryAfterSeconds <= MAX_LIMIT_WAIT_S) {
        // D-70: more than a minute allows, as after a long time without a connection. The rest follows in the next one.
        wait = error.retryAfterSeconds * 1000 + Math.random() * 1000;
      } else if (error instanceof ApiError && error.status >= 500 && error.code !== 'FEATURE_UNAVAILABLE') {
        tries += 1;
        if (tries < MAX_SEND_TRIES) wait = SEND_AGAIN_MS * tries * (0.75 + Math.random() / 2);
      }
      if (wait === null) {
        this.updatePending(item.clientId, { status: 'failed', error: errorMessage(error) });
        return undefined;
      }
      this.updatePending(item.clientId, { status: 'failed', error: null, waitsFor: 'server', tries });
      this.sendAgainAt.set(item.clientId, performance.now() + wait);
      setTimeout(() => {
        this.sendAgainAt.delete(item.clientId);
        if (!this.stopped) void this.deliverQueued(item.chatId);
      }, wait);
      return 'server';
    } finally {
      this.sending.delete(item.clientId);
    }
  }

  typing(chatId: string): void {
    const now = Date.now();
    if (now - (this.lastTypingSent.get(chatId) ?? 0) < TYPING_SEND_MS) return;
    this.lastTypingSent.set(chatId, now);
    void realtimeTyping({ chatId }).catch(() => undefined);
  }

  // ------------------------------------------------------------------------------ message actions

  private replaceMessage(message: Message): void {
    this.set(this.withMessages([message]));
  }

  /** A message the API returned (a poll vote, a new poll): shown at once, before sync confirms it. */
  replaceMessagePublic(message: Message): void {
    this.replaceMessage(message);
  }

  /** Phase 5: a chat this user left or deleted goes from this device at once (sync says the same later). */
  removeChatLocally(chatId: string): void {
    const chats = { ...this.snapshot.chats };
    const messages = { ...this.snapshot.messages };
    const pins = { ...this.snapshot.pins };
    delete chats[chatId];
    delete messages[chatId];
    delete pins[chatId];
    this.set({ chats, messages, pins, topicPages: withoutChat(this.snapshot.topicPages, chatId) });
  }

  async edit(messageId: string, text: string): Promise<void> {
    this.replaceMessage(cast<Message>(await editMessage(messageId, { text })));
  }

  async remove(chatId: string, messageIds: string[], scope: 'me' | 'both'): Promise<void> {
    await deleteMessages({ chatId, messageIds, scope });
    const ids = new Set(messageIds);
    const list = this.snapshot.messages[chatId] ?? [];
    const next =
      scope === 'me'
        ? list.filter((message) => !ids.has(message.id))
        : list.map((message) => (ids.has(message.id) ? { ...message, text: null, deleted: true, replyTo: message.replyTo } : message));
    this.set({
      messages: { ...this.snapshot.messages, [chatId]: next },
      pins: { ...this.snapshot.pins, [chatId]: (this.snapshot.pins[chatId] ?? []).filter((message) => !ids.has(message.id)) },
      // D-63: a message hidden for me also leaves the topic pages (one deleted for both comes back through sync).
      ...(scope === 'me' ? { topicPages: withoutMessages(this.snapshot.topicPages, chatId, ids) } : {}),
    });
    void this.refreshChat(chatId).catch(() => undefined);
  }

  async forward(fromChatId: string, messageIds: string[], chatIds: string[]): Promise<void> {
    const result = await forwardMessages({
      fromChatId,
      messageIds,
      targets: chatIds.map((chatId) => ({ chatId, clientId: crypto.randomUUID() })),
    });
    this.set(this.withMessages(cast<Message[]>(result.messages)));
    await Promise.all(chatIds.map((chatId) => this.refreshChat(chatId).catch(() => undefined)));
  }

  async setPinned(message: Message, pinned: boolean): Promise<void> {
    const updated = cast<Message>(pinned ? await pinMessage(message.id) : await unpinMessage(message.id));
    const current = (this.snapshot.pins[message.chatId] ?? []).filter((item) => item.id !== message.id);
    this.set({ pins: { ...this.snapshot.pins, [message.chatId]: pinned ? [updated, ...current] : current } }, false);
  }

  searchInChat(chatId: string, q: string, before?: number): Promise<Message[]> {
    return searchChat(chatId, { q, ...(before ? { before } : {}) }).then((result) => cast<Message[]>(result.messages));
  }

  /** Phase 8: messages, files, images and voice messages across every chat (D-42). */
  searchEverywhere(params: { q?: string; kind?: 'messages' | 'media' | 'files' | 'voice'; fromUserId?: string; after?: string; cursor?: string }): Promise<GlobalSearchResponse> {
    return searchEverywhere(params).then((result) => cast<GlobalSearchResponse>(result));
  }

  searchPeople(q: string): Promise<Peer[]> {
    return searchUsers({ q }).then((result) => cast<Peer[]>(result.users));
  }

  // ------------------------------------------------------------------------------ media (Phase 4)

  /** Uploads a prepared file with progress, then sends it (with an optional caption and reply). */
  sendFile(chatId: string, file: PreparedFile, caption: string | null, replyToId: string | null, sendAt: string | null = null, topicId: string | null = null): void {
    const item: PendingUpload = {
      clientId: crypto.randomUUID(),
      chatId,
      kind: file.kind,
      fileName: file.fileName ?? null,
      size: file.body.size,
      previewUrl: file.previewUrl,
      caption,
      replyToId,
      topicId,
      sendAt,
      progress: 0,
      status: 'uploading',
      error: null,
      createdAt: new Date().toISOString(),
    };
    this.uploadJobs.set(item.clientId, { file, fileId: null, uploaded: false, controller: new AbortController() });
    this.set({ uploads: [...this.snapshot.uploads, item] }, false);
    void this.deliverUpload(item.clientId);
  }

  retryUpload(clientId: string): void {
    const job = this.uploadJobs.get(clientId);
    if (!job) return;
    job.controller = new AbortController();
    void this.deliverUpload(clientId);
  }

  cancelUpload(clientId: string): void {
    const job = this.uploadJobs.get(clientId);
    job?.controller.abort();
    const item = this.snapshot.uploads.find((entry) => entry.clientId === clientId);
    if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
    this.uploadJobs.delete(clientId);
    this.set({ uploads: this.snapshot.uploads.filter((entry) => entry.clientId !== clientId) }, false);
  }

  private updateUpload(clientId: string, change: Partial<PendingUpload>): void {
    this.set({ uploads: this.snapshot.uploads.map((entry) => (entry.clientId === clientId ? { ...entry, ...change } : entry)) }, false);
  }

  private async deliverUpload(clientId: string): Promise<void> {
    const job = this.uploadJobs.get(clientId);
    const item = this.snapshot.uploads.find((entry) => entry.clientId === clientId);
    if (!job || !item || this.sending.has(clientId)) return;
    this.sending.add(clientId);
    try {
      if (!job.fileId || !job.uploaded) {
        this.updateUpload(clientId, { status: 'uploading', error: null, progress: 0 });
        const { file } = job;
        const slot = await createUpload({
          chatId: item.chatId,
          kind: file.kind,
          mimeType: file.mimeType,
          size: file.body.size,
          ...(file.fileName ? { fileName: file.fileName } : {}),
          ...(file.width ? { width: file.width, height: file.height } : {}),
          ...(file.durationMs !== undefined ? { durationMs: file.durationMs } : {}),
          ...(file.waveform ? { waveform: file.waveform } : {}),
          ...(file.thumbnail ? { thumbnail: { mimeType: 'image/jpeg', size: file.thumbnail.size } } : {}),
        });
        job.fileId = slot.fileId;
        const total = file.body.size + (file.thumbnail?.size ?? 0);
        await uploadWithProgress(slot.upload.url, slot.upload.headers, file.body, (fraction) => this.updateUpload(clientId, { progress: (fraction * file.body.size) / total }), job.controller.signal);
        if (slot.thumbnailUpload && file.thumbnail) {
          await uploadWithProgress(slot.thumbnailUpload.url, slot.thumbnailUpload.headers, file.thumbnail, () => undefined, job.controller.signal).catch(() => undefined);
        }
        job.uploaded = true;
      }
      this.updateUpload(clientId, { status: 'sending', progress: 1 });
      if (item.sendAt) {
        // Phase 6: the file is checked now and sent by the server at the chosen time.
        await scheduleMessage(item.chatId, {
          sendAt: item.sendAt,
          message: {
            clientId,
            fileId: job.fileId!,
            ...(item.caption ? { text: item.caption } : {}),
            ...(item.replyToId ? { replyToId: item.replyToId } : {}),
            ...(item.topicId ? { topicId: item.topicId } : {}),
          },
        });
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        this.uploadJobs.delete(clientId);
        this.set({ uploads: this.snapshot.uploads.filter((entry) => entry.clientId !== clientId) }, false);
        void Promise.all([this.loadScheduled(item.chatId), this.refreshChat(item.chatId)]).catch(() => undefined);
        return;
      }
      const message = cast<Message>(
        await sendMessage(item.chatId, {
          clientId,
          fileId: job.fileId!,
          ...(item.caption ? { text: item.caption } : {}),
          ...(item.replyToId ? { replyToId: item.replyToId } : {}),
          ...(item.topicId ? { topicId: item.topicId } : {}),
        }),
      );
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      this.uploadJobs.delete(clientId);
      this.set({ uploads: this.snapshot.uploads.filter((entry) => entry.clientId !== clientId), ...this.withMessages([message]) });
      void this.refreshChat(item.chatId).catch(() => undefined);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      // A refused file needs a new upload slot on retry.
      if (error instanceof ApiError && error.code === 'FILE_INVALID') {
        job.fileId = null;
        job.uploaded = false;
      }
      this.updateUpload(clientId, { status: 'failed', error: error instanceof ApiError ? errorMessage(error) : 'The upload failed. Check your connection.' });
    } finally {
      this.sending.delete(clientId);
    }
  }

  /** Sends a sticker or a GIF (nothing to upload). */
  async sendPicked(chatId: string, pick: { stickerId: string } | { gifId: string }, replyToId: string | null, topicId: string | null = null): Promise<void> {
    const message = cast<Message>(await sendMessage(chatId, { clientId: crypto.randomUUID(), ...pick, ...(replyToId ? { replyToId } : {}), ...(topicId ? { topicId } : {}) }));
    this.replaceMessage(message);
    void this.refreshChat(chatId).catch(() => undefined);
  }

  /** A short-lived link to a message's file (5 minutes). */
  async fileUrl(messageId: string, download = false): Promise<string> {
    return (await getMessageFile(messageId, download ? { download: 'true' } : {})).url;
  }

  async react(message: Message, emoji: ReactionBody['emoji'] | null): Promise<void> {
    this.replaceMessage(cast<Message>(emoji ? await reactToMessage(message.id, { emoji }) : await removeReaction(message.id)));
  }

  async chatMedia(chatId: string, kind: MediaFilter, before?: number): Promise<Message[]> {
    return cast<Message[]>((await listChatMedia(chatId, { kind, ...(before ? { before } : {}) })).messages);
  }

  /** Sticker packs, fetched once per page load (and again after an error). */
  stickers(): Promise<StickerPack[]> {
    this.stickerPacks ??= listStickers()
      .then((result) => cast<StickerPack[]>(result.packs))
      .catch((error: unknown) => {
        this.stickerPacks = null;
        throw error;
      });
    return this.stickerPacks;
  }

  searchGifs(q: string, offset = 0): Promise<GifSearchResponse> {
    return searchGifs({ ...(q ? { q } : {}), ...(offset ? { offset } : {}) }).then((result) => cast<GifSearchResponse>(result));
  }

  // ------------------------------------------------------------------------------ notifications (Phase 7)

  /**
   * Tells the server which chat this device shows (page visible), so it is not pushed about that chat (D-41).
   * `force` repeats it (the server forgets it a minute after the device stops sending heartbeats).
   */
  viewing(chatId: string | null, force = false): void {
    if (!force && this.viewingChat === chatId) return;
    this.viewingChat = chatId;
    void realtimeViewing({ chatId }).catch(() => {
      this.viewingChat = undefined;
    });
  }

  // ------------------------------------------------------------------------------ channels, scheduling (Phase 6)

  /** What the signed-in user may create and do (O-21), fetched once per page load. */
  myPermissions(): Promise<UserPermissions> {
    this.permissions ??= getMyPermissions().catch((error: unknown) => {
      this.permissions = null;
      throw error;
    });
    return this.permissions;
  }

  async createChannel(body: { title: string; description?: string; isPublic: boolean }): Promise<Chat> {
    const chat = cast<Chat>(await apiCreateChannel(body));
    this.upsertChat(chat);
    return chat;
  }

  searchChannels(q: string): Promise<PublicChannel[]> {
    return apiSearchChannels({ q }).then((result) => cast<PublicChannel[]>(result.channels));
  }

  async joinChannel(channelId: string): Promise<Chat> {
    const chat = cast<Chat>(await apiJoinChannel(channelId));
    this.upsertChat(chat);
    return chat;
  }

  async loadScheduled(chatId: string): Promise<ScheduledMessage[]> {
    const list = cast<ScheduledMessage[]>((await listScheduledMessages(chatId)).scheduled);
    this.set({ scheduled: { ...this.snapshot.scheduled, [chatId]: list } }, false);
    return list;
  }

  /** Schedules a text message (files go through sendFile with a time). */
  async schedule(chatId: string, text: string, replyToId: string | null, sendAt: string, topicId: string | null = null): Promise<void> {
    await scheduleMessage(chatId, { sendAt, message: { clientId: crypto.randomUUID(), text, ...(replyToId ? { replyToId } : {}), ...(topicId ? { topicId } : {}) } });
    await Promise.all([this.loadScheduled(chatId), this.refreshChat(chatId)]);
  }

  async reschedule(item: ScheduledMessage, sendAt: string): Promise<void> {
    await updateScheduledMessage(item.id, { sendAt });
    await this.loadScheduled(item.chatId);
  }

  async cancelScheduled(item: ScheduledMessage): Promise<void> {
    await cancelScheduledMessage(item.id);
    await Promise.all([this.loadScheduled(item.chatId), this.refreshChat(item.chatId)]);
  }

  async sendScheduledNow(item: ScheduledMessage): Promise<void> {
    this.replaceMessage(cast<Message>(await sendScheduledMessageNow(item.id)));
    await Promise.all([this.loadScheduled(item.chatId), this.refreshChat(item.chatId)]);
  }

  // ------------------------------------------------------------------------------ topics (D-63)

  /** A group's topics (topics on), kept in memory while the page is open; sync fetches them again on changes. */
  async loadTopics(chatId: string): Promise<GroupTopic[]> {
    const result = await listGroupTopics(chatId);
    const topics = result.available && result.enabled ? cast<GroupTopic[]>(result.topics) : [];
    this.setTopics(chatId, topics);
    return topics;
  }

  /** The topic list as the API just returned it (after a change in the group info). */
  setTopics(chatId: string, topics: GroupTopic[]): void {
    this.set({ topics: { ...this.snapshot.topics, [chatId]: topics } }, false);
  }

  private topicPage(chatId: string, topic: TopicSelection, before?: number): Promise<Message[]> {
    const topicId = topic.kind === 'general' ? 'general' : topic.topicId;
    return listMessages(chatId, { limit: PAGE, topicId, ...(before ? { before } : {}) }).then((result) => cast<Message[]>(result.messages));
  }

  private storeTopicPage(chatId: string, topic: TopicSelection, page: Message[], replace = false, hasOlder = page.length === PAGE): void {
    const key = topicKey(chatId, topic);
    this.set(
      {
        topicPages: { ...this.snapshot.topicPages, [key]: mergeMessages(replace ? [] : (this.snapshot.topicPages[key] ?? []), page) },
        topicHasOlder: { ...this.snapshot.topicHasOlder, [key]: hasOlder },
      },
      false,
    );
  }

  /** Loads the newest page of one topic (or General) of a group, when it is chosen (pages kept from before stay). */
  async openTopic(chatId: string, topic: TopicSelection): Promise<void> {
    this.opened = { chatId, topic };
    const key = topicKey(chatId, topic);
    const page = mergeMessages([], await this.topicPage(chatId, topic));
    const kept = this.snapshot.topicPages[key] ?? [];
    if (outdated(page, kept)) return;
    const newestKept = kept.length > 0 ? kept[kept.length - 1]!.seq : null;
    const oldestNew = page[0]?.seq ?? null;
    // As for chats: more new messages than one page since the kept ones, so start again from the newest page.
    const gap = newestKept !== null && oldestNew !== null && oldestNew > newestKept + 1 && page.length === PAGE;
    const full = page.length === PAGE;
    this.storeTopicPage(chatId, topic, page, gap, kept.length > 0 && !gap ? (this.snapshot.topicHasOlder[key] ?? full) : full);
  }

  /** Older messages of one topic (or General), with the server's topic filter and the same seq cursor. */
  async loadOlderInTopic(chatId: string, topic: TopicSelection): Promise<number> {
    const first = topicMessages(this.snapshot, chatId, topic)[0];
    if (!first || !this.snapshot.topicHasOlder[topicKey(chatId, topic)]) return 0;
    const page = await this.topicPage(chatId, topic, first.seq);
    if (topicMessages(this.snapshot, chatId, topic)[0]?.id !== first.id) return 0;
    this.storeTopicPage(chatId, topic, page);
    return page.length;
  }

  // ------------------------------------------------------------------------------ safety, folders

  async setBlocked(userId: string, blocked: boolean): Promise<void> {
    if (blocked) await blockUser(userId);
    else await unblockUser(userId);
    const chat = Object.values(this.snapshot.chats).find((item) => item.peer?.id === userId);
    if (chat) await this.refreshChat(chat.id);
  }

  async report(body: ReportBody): Promise<void> {
    await reportUser(body);
  }

  async createFolder(name: string, chatIds: string[]): Promise<void> {
    this.set({ folders: cast<Folder[]>((await createFolder({ name, chatIds })).folders) });
  }

  async updateFolder(folderId: string, change: { name?: string; chatIds?: string[] }): Promise<void> {
    this.set({ folders: cast<Folder[]>((await updateFolder(folderId, change)).folders) });
  }

  async deleteFolder(folderId: string): Promise<void> {
    this.set({ folders: cast<Folder[]>((await deleteFolder(folderId)).folders) });
  }
}
