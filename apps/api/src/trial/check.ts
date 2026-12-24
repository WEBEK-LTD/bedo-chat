import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import type { ApiEnv } from '@bedo/config';
import type { Chat, Message, RealtimeChannelResponse, SyncResponse, UploadResponse } from '@bedo/contracts';
import { createDb } from '@bedo/db/runtime';
import { sql } from 'kysely';
import { WebSocket } from 'ws';
import { TokenService } from '../auth/token.service.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { FRONT_ADDRESS_HEADER, FRONT_HEADER, FRONT_SITE_HEADER } from '../server/program.js';
import { CHAT_MEDIA_BUCKET, STICKERS_BUCKET } from '../storage/media-storage.js';
import { PROFILE_PHOTO_BUCKET } from '../storage/profile-photo-storage.js';
import type { TrialFiles } from './files.js';

/**
 * D-73: checks the trial on the owner's server the way phones use it, over the program's own socket: two made-up people
 * talk to each other, every account of the copy opens the app and writes to one of them, every photo and file is there,
 * and many phones come at once. It says how many and how fast, and never what is in anybody's chats. What it writes is
 * gone afterwards: the trial's database is made anew.
 */
export interface CheckOptions {
  env: ApiEnv;
  proof: string;
  /** Where the trial's program listens. */
  program: string;
  /** Where the trial writes the codes. */
  codes: string;
  files: TrialFiles;
  say: (line: string) => void;
  /** Tests: fewer phones, and a shorter time. */
  phones?: number;
  seconds?: number;
}

export interface CheckResult {
  problems: string[];
  lines: string[];
}

const HOST = 'trial.bedochat.com';
/** As many chats as the web app loads when it opens. */
const CHATS_AT_START = 10;
const MESSAGES = 50;
const AT_THE_SAME_TIME = 8;
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

interface Phone {
  token: string;
  address: string;
}

const thousands = (value: number) => value.toLocaleString('en-US');
const sorted = (times: number[]) => [...times].sort((a, b) => a - b);
const usual = (times: number[]) => Math.round(sorted(times)[Math.floor(times.length / 2)] ?? 0);
const slowest = (times: number[]) => Math.round(sorted(times).at(-1) ?? 0);

export async function checkTrial(options: CheckOptions): Promise<CheckResult> {
  const { env, proof, program, codes, files, say } = options;
  const problems: string[] = [];
  const lines: string[] = [];
  const handle = createDb({ connectionString: env.DATABASE_URL, poolMax: 4, applicationName: 'bedo-trial-check' });
  const { db } = handle;
  const tokens = new TokenService(env);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  let addresses = 0;
  /** Limits count for each address: every phone has its own. */
  const nextAddress = () => `10.${Math.floor(++addresses / 65_536) + 77}.${Math.floor(addresses / 256) % 256}.${addresses % 256}`;

  const call = <T>(method: string, path: string, phone: Partial<Phone> & { address: string }, body?: unknown, raw?: Buffer, headers: Record<string, string> = {}): Promise<{ status: number; body: T; bytes: Buffer }> =>
    new Promise((resolve, reject) => {
      const payload = raw ?? (body === undefined ? null : Buffer.from(JSON.stringify(body)));
      const request = http.request(
        {
          socketPath: program,
          agent,
          method,
          path,
          timeout: 30_000,
          headers: {
            [FRONT_HEADER]: proof,
            [FRONT_SITE_HEADER]: `https://${HOST}`,
            [FRONT_ADDRESS_HEADER]: phone.address,
            host: HOST,
            ...(phone.token ? { authorization: `Bearer ${phone.token}` } : {}),
            ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
            ...headers,
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () => {
            const bytes = Buffer.concat(chunks);
            const json = String(response.headers['content-type']).startsWith('application/json') && bytes.length > 0;
            resolve({ status: response.statusCode ?? 0, body: (json ? JSON.parse(bytes.toString('utf8')) : null) as T, bytes });
          });
        },
      );
      request.on('timeout', () => request.destroy(new Error('no answer in 30 seconds')));
      request.on('error', reject);
      request.end(payload ?? undefined);
    });

  /** A call that has to work. */
  const ask = async <T>(method: string, path: string, phone: Partial<Phone> & { address: string }, body?: unknown): Promise<T> => {
    const answer = await call<T>(method, `/api${path}`, phone, body);
    if (answer.status !== 200 && answer.status !== 201) {
      const code = (answer.body as { error?: { code?: string } } | null)?.error?.code;
      throw new Error(`${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '…').split('?')[0]} was answered with ${answer.status}${code ? ` (${code})` : ''}`);
    }
    return answer.body;
  };

  /** What the app asks for when it opens. */
  const openApp = async (phone: Phone): Promise<{ chats: Chat[]; messages: number }> => {
    const [, { chats }] = await Promise.all([
      ask('GET', '/v1/me', phone),
      ask<{ chats: Chat[] }>('GET', '/v1/chats', phone),
      ask('GET', '/v1/folders', phone),
      ask('GET', '/v1/me/notification-settings', phone),
      ask('POST', '/v1/realtime/heartbeat', phone),
      ask('GET', '/v1/realtime/channel', phone),
    ]);
    const pages = await Promise.all(chats.slice(0, CHATS_AT_START).map((chat) => ask<{ messages: Message[] }>('GET', `/v1/chats/${chat.id}/messages?limit=${MESSAGES}`, phone)));
    return { chats, messages: pages.reduce((sum, page) => sum + page.messages.length, 0) };
  };

  const codeFor = async (number: string): Promise<string> => {
    for (let tries = 0; tries < 100; tries += 1) {
      const code = (await readFile(codes, 'utf8').catch(() => '')).split('\n').reverse().find((line) => line.includes(`WhatsApp to ${number}: `));
      if (code) return code.slice(-6);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('the sign-in code did not come');
  };

  const signUp = async (name: string): Promise<Phone & { id: string }> => {
    const number = `+2010${randomBytes(4).readUInt32BE().toString().padStart(8, '0').slice(-8)}`;
    await db.insertInto('app.academy_phone_list').values({ phone: number, added_by: randomUUID() }).onConflict((conflict) => conflict.doNothing()).execute();
    const address = nextAddress();
    await ask('POST', '/v1/auth/otp/request', { address }, { phone: number });
    const session = await ask<{ accessToken: string; user: { id: string } }>('POST', '/v1/auth/otp/verify', { address }, { phone: number, code: await codeFor(number) });
    const phone = { token: session.accessToken, address, id: session.user.id };
    await ask('PATCH', '/v1/me', phone, { name });
    return phone;
  };

  const step = async (name: string, run: () => Promise<string>): Promise<void> => {
    try {
      const line = `${name.padEnd(8)}${await run()}`;
      lines.push(line);
      say(`  ${line}`);
    } catch (error) {
      const problem = `${name}: ${error instanceof Error ? error.message : String(error)}`;
      problems.push(problem);
      say(`  PROBLEM  ${problem}`);
    }
  };

  let two: Array<Phone & { id: string }> = [];
  const everybody: Phone[] = [];
  try {
    await step('TALK', async () => {
      const [ana, omar] = (two = [await signUp('Trial One'), await signUp('Trial Two')]) as [Phone & { id: string }, Phone & { id: string }];
      const chat = await ask<Chat>('POST', '/v1/chats', ana, { userId: omar.id });
      const channel = await ask<RealtimeChannelResponse>('GET', '/v1/realtime/channel', omar);
      const socket = new WebSocket(`ws+unix://${program}:/realtime/v1/websocket?apikey=${channel.apiKey}&vsn=1.0.0`, { headers: { [FRONT_HEADER]: proof, [FRONT_SITE_HEADER]: `https://${HOST}` } });
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once('error', reject);
          socket.once('open', () => socket.send(JSON.stringify({ topic: `realtime:${channel.topic}`, event: 'phx_join', payload: { config: { private: true }, access_token: channel.accessToken }, ref: '1' })));
          socket.once('message', () => resolve());
        });
        const sending: number[] = [];
        const arriving: number[] = [];
        for (let index = 0; index < 20; index += 1) {
          const { seq } = await ask<{ seq: number }>('POST', '/v1/realtime/heartbeat', omar);
          const signal = new Promise<void>((resolve, reject) => {
            const late = setTimeout(() => reject(new Error('the other phone heard nothing of a new message')), 5_000);
            socket.once('message', () => {
              clearTimeout(late);
              resolve();
            });
          });
          const started = performance.now();
          const text = `Trial message ${index}`;
          const sent = ask<Message>('POST', `/v1/chats/${chat.id}/messages`, ana, { clientId: randomUUID(), text }).then(() => void sending.push(performance.now() - started));
          await Promise.all([sent, signal]);
          const news = await ask<SyncResponse>('GET', `/v1/sync?since=${seq}`, omar);
          if (!news.messages.some((message) => message.text === text)) throw new Error('a new message did not arrive on the other phone');
          arriving.push(performance.now() - started);
        }
        const upload = await ask<UploadResponse>('POST', '/v1/files/uploads', ana, { chatId: chat.id, kind: 'photo', mimeType: 'image/png', size: PICTURE.length, width: 1, height: 1 });
        const stored = await call('PUT', upload.upload.url.replace(`https://${HOST}`, ''), ana, undefined, PICTURE, upload.upload.headers);
        if (stored.status !== 200) throw new Error(`a photo could not be sent (${stored.status})`);
        const photo = await ask<Message>('POST', `/v1/chats/${chat.id}/messages`, ana, { clientId: randomUUID(), fileId: upload.fileId });
        const { url } = await ask<{ url: string }>('GET', `/v1/messages/${photo.id}/file`, omar);
        if (!(await call('GET', url.replace(`https://${HOST}`, ''), omar)).bytes.equals(PICTURE)) throw new Error('a photo arrived with something else in it');
        return `two new people signed in and talked: a message is sent in ${usual(sending)} ms and is with the other in ${usual(arriving)} ms; a photo too`;
      } finally {
        socket.terminate();
      }
    });

    await step('PEOPLE', async () => {
      const accounts = await db.selectFrom('app.users').select('id').where('status', '=', 'active').where('id', 'not in', [randomUUID(), ...two.map((phone) => phone.id)]).orderBy('id').execute();
      const groups = await sql<{ user_id: string; chats: string[] }>`
        select m.user_id, array_agg(m.conversation_id::text) as chats from app.conversation_members m join app.conversations c on c.id = m.conversation_id
        where c.type in ('group', 'channel') and c.deleted_at is null group by 1`.execute(db);
      const expected = new Map(groups.rows.map((row) => [row.user_id, row.chats]));
      const times: number[] = [];
      const failed = new Map<string, number>();
      let chats = 0;
      let messages = 0;
      const waiting = [...accounts];
      const work = async () => {
        for (let account = waiting.pop(); account; account = waiting.pop()) {
          try {
            const session = await db
              .insertInto('app.sessions')
              .values({ user_id: account.id, refresh_hash: hashToken(randomToken()), platform: 'web', device_name: 'Trial', expires_at: new Date(Date.now() + 3_600_000) })
              .returning('id')
              .executeTakeFirstOrThrow();
            const phone = { token: (await tokens.issue({ userId: account.id, sessionId: session.id })).token, address: nextAddress() };
            const started = performance.now();
            const opened = await openApp(phone);
            times.push(performance.now() - started);
            const shown = new Set(opened.chats.map((chat) => chat.id));
            if (expected.get(account.id)?.some((id) => !shown.has(id))) throw new Error('a group or channel is missing');
            chats += opened.chats.length;
            messages += opened.messages;
            if (two[0]) {
              const chat = await ask<Chat>('POST', '/v1/chats', phone, { userId: two[0].id });
              await ask('POST', `/v1/chats/${chat.id}/messages`, phone, { clientId: randomUUID(), text: 'Trial' });
            }
            everybody.push(phone);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            failed.set(reason, (failed.get(reason) ?? 0) + 1);
          }
        }
      };
      await Promise.all(Array.from({ length: AT_THE_SAME_TIME }, work));
      if (failed.size > 0) throw new Error(`${thousands(accounts.length - everybody.length)} of ${thousands(accounts.length)} accounts did not open or could not write: ${[...failed].map(([reason, count]) => `${count} times ${reason}`).join('; ')}`);
      return `all ${thousands(accounts.length)} accounts open${two[0] ? ' and can write' : ''}, with ${thousands(chats)} chats; ${thousands(messages)} messages loaded; the app opens in ${usual(times)} ms (the slowest one in ${slowest(times)})`;
    });

    await step('FILES', async () => {
      const { rows } = await sql<{ bucket: string; name: string; size: string | null }>`
        select ${CHAT_MEDIA_BUCKET}::text as bucket, object_path as name, size_bytes::text as size from app.files where status = 'ready' and not (owner_id = any(${two.map((phone) => phone.id)}::uuid[]))
        union all select ${CHAT_MEDIA_BUCKET}, thumbnail_path, null from app.files where status = 'ready' and thumbnail_path is not null and not (owner_id = any(${two.map((phone) => phone.id)}::uuid[]))
        union all select ${STICKERS_BUCKET}, object_path, null from app.stickers
        union all select ${PROFILE_PHOTO_BUCKET}, photo_key, null from app.users where photo_key is not null
        union all select ${PROFILE_PHOTO_BUCKET}, photo_key, null from app.conversations where photo_key is not null and deleted_at is null`.execute(db);
      if (rows.length === 0) return 'the chats and profiles of this copy show none';
      let missing = 0;
      for (const { bucket, name, size } of rows) {
        const found = await files.find(bucket, name);
        if (!found || (size !== null && Number(size) !== found.size)) missing += 1;
      }
      if (missing > 0) throw new Error(`${thousands(missing)} of ${thousands(rows.length)} photos and files are not in the copy`);
      return `all ${thousands(rows.length)} photos and files that the chats and profiles show are here`;
    });

    await step('MANY', async () => {
      if (everybody.length === 0) throw new Error('no account opened, so this was left out');
      const phones = Array.from({ length: options.phones ?? 200 }, (_, index) => everybody[index % everybody.length]!);
      const opening: number[] = [];
      const started = performance.now();
      await Promise.all(phones.map((phone) => openApp(phone).then(() => void opening.push(performance.now() - started))));

      const writers = await Promise.all(Array.from({ length: 10 }, (_, index) => signUp(`Trial ${index + 3}`)));
      const sending: number[] = [];
      const until = performance.now() + (options.seconds ?? 10) * 1000;
      const begun = performance.now();
      await Promise.all(
        writers.map(async (writer, index) => {
          const chat = await ask<Chat>('POST', '/v1/chats', writer, { userId: writers[(index + 1) % writers.length]!.id });
          while (performance.now() < until) {
            const at = performance.now();
            const answer = await call('POST', `/api/v1/chats/${chat.id}/messages`, writer, { clientId: randomUUID(), text: 'Trial' });
            // One person may write only so much in a minute.
            if (answer.status === 429) return;
            if (answer.status !== 201 && answer.status !== 200) throw new Error(`a message was answered with ${answer.status}`);
            sending.push(performance.now() - at);
          }
        }),
      );
      const each = (performance.now() - begun) / 1000;
      return `${phones.length} phones opened the app at the same moment: all had their chats after ${slowest(opening)} ms; ${thousands(sending.length)} messages in ${each.toFixed(1)} s, each in ${usual(sending)} ms (the slowest one in ${slowest(sending)})`;
    });
  } finally {
    agent.destroy();
    await db.destroy();
  }
  return { problems, lines };
}
