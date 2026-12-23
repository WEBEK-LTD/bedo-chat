import type { Chat, Message } from '@bedo/contracts';
import { describe, expect, it } from 'vitest';
import { chatsToRefetch, mergeIntoWindow, mergeMessages, withChanged, withoutChat, withoutMessages } from './message-lists';

const message = (seq: number, text = `message ${seq}`) => ({ id: `id-${seq}`, chatId: 'chat', seq, text }) as Message;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => message(from + index));
const seqs = (list: readonly Message[]) => list.map((item) => item.seq);

describe('the loaded messages of a chat', () => {
  it('puts new messages in order and replaces changed ones', () => {
    const merged = mergeMessages(range(1, 3), [message(5), message(4), message(2, 'edited')]);
    expect(seqs(merged)).toEqual([1, 2, 3, 4, 5]);
    expect(merged[1]!.text).toBe('edited');
  });

  it('leaves out a change to a message from before them while older ones are not loaded', () => {
    // Message 3 got a reaction, 60 was edited and 101 is new.
    const merged = mergeIntoWindow(range(51, 100), [message(3), message(60, 'edited'), message(101)], true);
    expect(seqs(merged)).toEqual(seqs(range(51, 101)));
    expect(merged.find((item) => item.seq === 60)!.text).toBe('edited');
  });

  it('takes everything when the chat is loaded from its first message on, or is still empty', () => {
    expect(seqs(mergeIntoWindow(range(2, 4), [message(1), message(5)], false))).toEqual([1, 2, 3, 4, 5]);
    expect(seqs(mergeIntoWindow([], [message(1)], false))).toEqual([1]);
  });
});

describe('starting from scratch', () => {
  const chat = (id: string, day: number, active = true) =>
    ({ id, createdAt: `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`, lastMessageAt: active ? `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z` : null }) as Chat;
  const chats = Array.from({ length: 30 }, (_, index) => chat(`chat-${index + 1}`, index + 1));

  it('loads the open chat and those with the latest activity again, whatever order they were kept in (D-70)', () => {
    const loaded = Object.fromEntries(chats.map(({ id }) => [id, []]));
    const again = chatsToRefetch(chats, loaded, 'chat-2', 20);
    expect(again).toHaveLength(20);
    expect(again.slice(0, 3)).toEqual(['chat-2', 'chat-30', 'chat-29']);
    expect(again.at(-1)).toBe('chat-12');
  });

  it('leaves out chats that were not loaded or are gone, but not the open one', () => {
    expect(chatsToRefetch(chats, { 'chat-3': [], gone: [] }, 'chat-9', 20)).toEqual(['chat-9', 'chat-3']);
    expect(chatsToRefetch(chats, {}, 'gone', 20)).toEqual([]);
    expect(chatsToRefetch([chat('new', 5, false), chat('old', 4)], { new: [], old: [] }, null, 20)).toEqual(['old', 'new']);
  });
});

describe('topic pages (D-63)', () => {
  const pages = { 'chat:topic': [message(3), message(9)], 'chat:general': [message(4)], 'other:topic': [message(3)] };

  it('change a message only where it is shown', () => {
    const changed = withChanged(pages, 'chat', [message(3, 'edited'), message(12)]);
    expect(changed['chat:topic']!.map((item) => item.text)).toEqual(['edited', 'message 9']);
    expect(changed['chat:general']).toBe(pages['chat:general']);
    expect(changed['other:topic']).toBe(pages['other:topic']);
    // Nothing to change: the same object, so nothing is drawn again.
    expect(withChanged(pages, 'chat', [message(12)])).toBe(pages);
  });

  it('lose hidden messages and left chats', () => {
    expect(seqs(withoutMessages(pages, 'chat', new Set(['id-3']))['chat:topic']!)).toEqual([9]);
    expect(Object.keys(withoutChat(pages, 'chat'))).toEqual(['other:topic']);
  });
});
