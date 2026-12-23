import { isTemporary } from '../api';

/** After a failed attempt, the next one waits this long, doubled after each further failure up to the maximum. */
const FIRST_WAIT_MS = 2_000;
const MAX_WAIT_MS = 60_000;

interface ChatReads {
  /** The request under way for this chat, and the position it carries. */
  running: Promise<void> | null;
  sending: number | null;
  /** The newest position read that the server has not been told yet (null: nothing waits). */
  waiting: number | null;
  failures: number;
  /** After a failure: nothing is sent before this time (ms). */
  retryAt: number;
}

/**
 * Tells the server how far each chat was read, one request at a time per chat (D-67). The chat view asks on every
 * scroll event at the newest message, many times a second; before this, each of those sent a request of its own until
 * the first answer came, so one phone could send a hundred at once and use up the database's connections for
 * everyone. Positions read while a request runs now become one more request after it, and after a failure nothing is
 * sent for a while: the next heartbeat the server answers sends what is still waiting (retry).
 */
export class ReadMarker {
  private readonly chats = new Map<string, ChatReads>();

  constructor(
    /** Sends one position and applies the answer. */
    private readonly send: (chatId: string, seq: number) => Promise<void>,
    private readonly now: () => number = () => performance.now(),
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * The chat was read up to `seq`. Resolves when the server knows, or at once while it waits after a failure
   * (`asked`: the user asked for it themselves, so it is tried now). Rejects when the request fails.
   */
  mark(chatId: string, seq: number, asked = false): Promise<void> {
    const chat = this.chat(chatId);
    if (chat.running && chat.sending !== null && seq <= chat.sending) return chat.running;
    chat.waiting = Math.max(chat.waiting ?? 0, seq);
    if (chat.running) return chat.running;
    if (!asked && this.now() < chat.retryAt) return Promise.resolve();
    return this.run(chatId, chat);
  }

  /** Whether the server is just being told that the chat was read up to `seq` (which also means received). */
  telling(chatId: string, seq: number): boolean {
    const chat = this.chats.get(chatId);
    return Boolean(chat?.running) && Math.max(chat?.sending ?? 0, chat?.waiting ?? 0) >= seq;
  }

  /**
   * The user marks the chat as unread, which a "read" still waiting would undo (D-70). Resolves when the one on its
   * way was answered.
   */
  async forget(chatId: string): Promise<void> {
    const chat = this.chats.get(chatId);
    if (!chat) return;
    chat.waiting = null;
    await chat.running?.catch(() => undefined);
    // Kept again when that one failed.
    chat.waiting = null;
  }

  /** The server answers again: sends the positions a failure left waiting. */
  retry(): void {
    for (const [chatId, chat] of this.chats) {
      if (chat.waiting !== null && !chat.running) void this.run(chatId, chat).catch(() => undefined);
    }
  }

  /** Signing out: nothing is left to send. */
  clear(): void {
    for (const chat of this.chats.values()) chat.waiting = null;
    this.chats.clear();
  }

  private chat(chatId: string): ChatReads {
    let chat = this.chats.get(chatId);
    if (!chat) {
      chat = { running: null, sending: null, waiting: null, failures: 0, retryAt: 0 };
      this.chats.set(chatId, chat);
    }
    return chat;
  }

  private run(chatId: string, chat: ChatReads): Promise<void> {
    chat.running = this.sendWaiting(chatId, chat).finally(() => {
      chat.running = null;
      chat.sending = null;
      // Asked for in the very moment the last answer was taken in (not after a failure: that waits).
      if (chat.waiting !== null && this.now() >= chat.retryAt) void this.run(chatId, chat).catch(() => undefined);
    });
    return chat.running;
  }

  private async sendWaiting(chatId: string, chat: ChatReads): Promise<void> {
    while (chat.waiting !== null) {
      const seq = chat.waiting;
      chat.waiting = null;
      chat.sending = seq;
      try {
        await this.send(chatId, seq);
        chat.failures = 0;
        chat.retryAt = 0;
      } catch (error) {
        // Kept for the next heartbeat when it may work then; a refusal (the chat is gone) is not repeated.
        if (isTemporary(error)) chat.waiting = Math.max(chat.waiting ?? 0, seq);
        // Spread out, so many devices that failed together do not come back together.
        chat.retryAt = this.now() + Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** chat.failures) * (0.75 + this.random() / 2);
        chat.failures += 1;
        throw error;
      }
    }
  }
}
