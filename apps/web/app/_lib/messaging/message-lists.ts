import type { Chat, Message } from '@bedo/contracts';

/** Two lists of messages as one, oldest first; where both have a message, the one from `incoming` counts. */
export function mergeMessages(current: readonly Message[], incoming: readonly Message[]): Message[] {
  if (incoming.length === 0) return [...current];
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * A chat's loaded messages with new and changed ones. The loaded messages have no gaps and end at the newest, and older
 * pages are asked for from the first one on. So a change to a message from before them (it was pinned, edited or got a
 * reaction) stays out while older ones are not loaded: everything between the two would be missing when scrolling up.
 * It comes with its own page then.
 */
export function mergeIntoWindow(loaded: readonly Message[], incoming: readonly Message[], hasOlder: boolean): Message[] {
  const first = loaded[0]?.seq;
  return mergeMessages(loaded, hasOlder && first !== undefined ? incoming.filter((message) => message.seq >= first) : incoming);
}

/**
 * The chats whose messages are fetched again when a device starts from scratch (the others load when they are opened):
 * the one on screen always (D-70: otherwise it would stand there empty), then the loaded ones with the latest activity.
 */
export function chatsToRefetch(chats: readonly Chat[], loaded: Readonly<Record<string, unknown>>, opened: string | null, limit: number): string[] {
  const activity = (chat: Chat) => chat.lastMessageAt ?? chat.createdAt;
  return chats
    .filter((chat) => chat.id === opened || chat.id in loaded)
    .sort((a, b) => Number(b.id === opened) - Number(a.id === opened) || activity(b).localeCompare(activity(a)))
    .slice(0, limit)
    .map((chat) => chat.id);
}

/** D-63: topic pages without the pages of one chat. */
export function withoutChat(pages: Record<string, Message[]>, chatId: string): Record<string, Message[]> {
  return Object.fromEntries(Object.entries(pages).filter(([key]) => !key.startsWith(`${chatId}:`)));
}

/** D-63: topic pages of one chat without some messages (hidden for the signed-in user). */
export function withoutMessages(pages: Record<string, Message[]>, chatId: string, ids: ReadonlySet<string>): Record<string, Message[]> {
  return Object.fromEntries(Object.entries(pages).map(([key, list]) => [key, key.startsWith(`${chatId}:`) ? list.filter((message) => !ids.has(message.id)) : list]));
}

/** D-63: topic pages of one chat with the messages in them that changed (new ones come from the chat's own messages). */
export function withChanged(pages: Record<string, Message[]>, chatId: string, changed: readonly Message[]): Record<string, Message[]> {
  const byId = new Map(changed.map((message) => [message.id, message]));
  const holds = ([key, list]: [string, Message[]]) => key.startsWith(`${chatId}:`) && list.some((message) => byId.has(message.id));
  const entries = Object.entries(pages);
  if (!entries.some(holds)) return pages;
  return Object.fromEntries(entries.map((entry) => (holds(entry) ? [entry[0], entry[1].map((message) => byId.get(message.id) ?? message)] : entry)));
}
