import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { type BroadcastMessage, RealtimeBroadcaster } from '../messaging/realtime-broadcaster.js';
import { signRealtimeToken, TOPIC_CLAIM, verifyRealtimeToken } from '../messaging/realtime-token.js';
import { visitorOrigin } from './files.js';

export const TRIAL_REALTIME_PATH = '/realtime/v1/websocket';

interface Frame {
  topic: string;
  event: string;
  payload?: { config?: { private?: unknown }; access_token?: unknown };
  ref: string | null;
  join_ref?: string | null;
}

/**
 * D-73: realtime signals in the trial on the owner's server. It speaks as much of Supabase Realtime's protocol (Phoenix
 * 1.0.0) as the pages use, with the same rule: a device may listen on the one private channel its token names. The real
 * devices of the live site are connected to Supabase, and nothing from here gets there.
 */
export class TrialRealtime extends RealtimeBroadcaster {
  readonly enabled = true;
  private readonly secret = randomBytes(32).toString('hex');
  private readonly apiKey = randomBytes(16).toString('hex');
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  private readonly listening = new Map<string, Set<WebSocket>>();

  get client(): { url: string; apiKey: string } {
    return { url: visitorOrigin.getStore() ?? '', apiKey: this.apiKey };
  }

  deviceToken(input: { userId: string; topic: string; expiresAt: Date }): string {
    return signRealtimeToken(this.secret, input);
  }

  async send(messages: BroadcastMessage[]): Promise<void> {
    for (const { topic, event, payload } of messages) {
      const channel = `realtime:${topic}`;
      const frame = JSON.stringify({ topic: channel, event: 'broadcast', payload: { type: 'broadcast', event, payload }, ref: null });
      for (const socket of this.listening.get(channel) ?? []) {
        if (socket.readyState === WebSocket.OPEN) socket.send(frame);
      }
    }
  }

  /** Takes over a connection to TRIAL_REALTIME_PATH. */
  connect(request: IncomingMessage, connection: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://trial');
    if (url.pathname !== TRIAL_REALTIME_PATH || url.searchParams.get('apikey') !== this.apiKey) {
      connection.destroy();
      return;
    }
    this.server.handleUpgrade(request, connection, head, (socket) => {
      const channels = new Set<string>();
      const leave = (channel: string) => {
        channels.delete(channel);
        this.listening.get(channel)?.delete(socket);
        if (this.listening.get(channel)?.size === 0) this.listening.delete(channel);
      };
      socket.on('error', () => socket.terminate());
      socket.on('close', () => [...channels].forEach(leave));
      socket.on('message', (data) => {
        let frame: Frame;
        try {
          frame = JSON.parse(String(data)) as Frame;
        } catch {
          socket.close();
          return;
        }
        const reply = (status: 'ok' | 'error', response: Record<string, unknown> = {}) =>
          socket.send(JSON.stringify({ topic: frame.topic, event: 'phx_reply', payload: { status, response }, ref: frame.ref, join_ref: frame.join_ref ?? null }));
        if (frame.event === 'phx_join') {
          const token = frame.payload?.access_token;
          const claims = typeof token === 'string' ? verifyRealtimeToken(this.secret, token) : null;
          if (frame.payload?.config?.private !== true || claims?.[TOPIC_CLAIM] !== frame.topic.replace(/^realtime:/, '')) {
            reply('error', { reason: 'You do not have permissions to read from this Channel topic' });
            return;
          }
          channels.add(frame.topic);
          this.listening.set(frame.topic, (this.listening.get(frame.topic) ?? new Set()).add(socket));
          reply('ok');
        } else if (frame.event === 'phx_leave') {
          leave(frame.topic);
          reply('ok');
        } else if (frame.event === 'heartbeat') {
          reply('ok');
        }
      });
    });
  }

  /** Ends every connection. */
  close(): void {
    for (const socket of this.server.clients) socket.terminate();
    this.server.close();
  }
}
