import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { ReadMarker } from './read-marker';

/** A server that answers when the test says so. */
function server() {
  const requests: Array<{ chatId: string; seq: number; answer: () => void; fail: (error: unknown) => void }> = [];
  const send = (chatId: string, seq: number) => new Promise<void>((resolve, reject) => requests.push({ chatId, seq, answer: resolve, fail: reject }));
  return { requests, send };
}

const busy = () => new ApiError(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable.');
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('telling the server what was read (D-67)', () => {
  it('sends one request however often the view asks while it runs', async () => {
    const { requests, send } = server();
    const marker = new ReadMarker(send);
    const asked = Array.from({ length: 100 }, () => marker.mark('chat', 7));
    expect(requests.map((request) => request.seq)).toEqual([7]);
    expect(marker.telling('chat', 7)).toBe(true);
    expect(marker.telling('chat', 8)).toBe(false);
    requests[0]!.answer();
    await Promise.all(asked);
    await settled();
    expect(requests).toHaveLength(1);
    expect(marker.telling('chat', 7)).toBe(false);
  });

  it('sends one more request for everything read meanwhile, and other chats do not wait', async () => {
    const { requests, send } = server();
    const marker = new ReadMarker(send);
    const done = [marker.mark('chat', 7), marker.mark('chat', 8), marker.mark('chat', 11), marker.mark('chat', 9), marker.mark('other', 3)];
    expect(requests.map(({ chatId, seq }) => [chatId, seq])).toEqual([
      ['chat', 7],
      ['other', 3],
    ]);
    requests[0]!.answer();
    requests[1]!.answer();
    await settled();
    expect(requests.map(({ chatId, seq }) => [chatId, seq])).toEqual([
      ['chat', 7],
      ['other', 3],
      ['chat', 11],
    ]);
    requests[2]!.answer();
    await Promise.all(done);
    await settled();
    expect(requests).toHaveLength(3);
  });

  it('waits after a failure, longer each time, and sends what is waiting once the server answers again', async () => {
    const { requests, send } = server();
    let now = 0;
    const marker = new ReadMarker(send, () => now, () => 0.5);
    const first = marker.mark('chat', 7);
    requests[0]!.fail(busy());
    await expect(first).rejects.toThrow();
    // Scrolling goes on: nothing is sent for two seconds, then once.
    for (now = 100; now < 2_000; now += 100) await marker.mark('chat', 8);
    expect(requests).toHaveLength(1);
    now = 2_000;
    const second = marker.mark('chat', 8);
    expect(requests).toHaveLength(2);
    requests[1]!.fail(new ApiError(0, 'NETWORK', 'Cannot reach Bedo Family.'));
    await expect(second).rejects.toThrow();
    // Twice as long after the second failure.
    now = 5_900;
    await marker.mark('chat', 8);
    expect(requests).toHaveLength(2);
    // A heartbeat was answered: the newest position goes now, without another scroll event.
    marker.retry();
    expect(requests.map((request) => request.seq)).toEqual([7, 8, 8]);
    requests[2]!.answer();
    await settled();
    marker.retry();
    expect(requests).toHaveLength(3);
    // Everything works again: the next position goes at once.
    void marker.mark('chat', 9);
    expect(requests).toHaveLength(4);
  });

  it('never waits longer than a minute', async () => {
    let now = 0;
    const send = vi.fn(() => Promise.reject(busy()));
    const marker = new ReadMarker(send, () => now, () => 0.5);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await expect(marker.mark('chat', 1)).rejects.toThrow();
      now += 60_000;
    }
    expect(send).toHaveBeenCalledTimes(12);
  });

  it('sends at once when the user asks for it, and does not repeat what the server refused', async () => {
    const { requests, send } = server();
    const marker = new ReadMarker(send, () => 0);
    const first = marker.mark('chat', 7);
    requests[0]!.fail(new ApiError(404, 'NOT_FOUND', 'Not found.'));
    await expect(first).rejects.toThrow();
    marker.retry();
    await marker.mark('chat', 7);
    expect(requests).toHaveLength(1);
    const asked = marker.mark('chat', 7, true);
    expect(requests).toHaveLength(2);
    requests[1]!.fail(busy());
    // The menu shows what went wrong.
    await expect(asked).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('forgets what waits when the user marks the chat as unread, also when the last one fails only then (D-70)', async () => {
    const { requests, send } = server();
    const marker = new ReadMarker(send, () => 0);
    const first = marker.mark('chat', 7);
    void marker.mark('chat', 8).catch(() => undefined);
    let forgotten = false;
    const forgetting = marker.forget('chat').then(() => (forgotten = true));
    await settled();
    // The one on its way first: the server would otherwise take it in after "unread".
    expect(forgotten).toBe(false);
    requests[0]!.fail(busy());
    await expect(first).rejects.toThrow();
    await forgetting;
    marker.retry();
    expect(requests).toHaveLength(1);
    // Read again later: the next position goes as usual.
    void marker.mark('chat', 9, true);
    expect(requests.map((request) => request.seq)).toEqual([7, 9]);
    await marker.forget('a chat never read');
  });

  it('sends position 0 too (an empty chat marked as unread), and nothing after signing out', async () => {
    const { requests, send } = server();
    const marker = new ReadMarker(send, () => 0);
    void marker.mark('empty', 0);
    expect(requests).toHaveLength(1);
    const failing = marker.mark('chat', 5);
    void marker.mark('chat', 6).catch(() => undefined);
    marker.clear();
    requests[1]!.answer();
    await failing;
    await settled();
    marker.retry();
    expect(requests).toHaveLength(2);
  });
});
