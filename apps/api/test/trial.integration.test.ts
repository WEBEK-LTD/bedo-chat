import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apiEnvSchema, type ApiEnv, loadEnv } from '@bedo/config';
import { ADMIN_SESSION_COOKIE, CSRF_HEADER, CSRF_HEADER_VALUE } from '@bedo/contracts';
import { encryptWaabekApiKey } from '@bedo/server-crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { decryptSecret } from '../src/admin/totp.js';
import type { Program } from '../src/server/program.js';
import { checkTrial } from '../src/trial/check.js';
import { TrialFiles } from '../src/trial/files.js';
import { createFront, TRIAL_OPEN_PATH } from '../src/trial/front.js';
import { createTrial } from '../src/trial/program.js';
import { createTestAdmin, type TestAdmin } from './admin-helpers.js';
import { ADMIN_TEST_PASSWORD, cookieValue, FakeMediaStorage, type IntegrationEnv, query, SETTINGS_KEY, setupIntegrationEnv, startApp } from './integration-env.js';
import { client, createUser, type TestUser } from './messaging-helpers.js';

/**
 * D-73, from the live site to a trial of it: a database with people, chats, photos and every kind of live key becomes a
 * trial the way the server's installer makes one (a database made from a copy, then trial.sql), and is used and checked.
 */
const adminUrl = process.env.TEST_DATABASE_URL!;
const TRIAL_SQL = new URL('../../../deploy/server/api/trial.sql', import.meta.url);
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==', 'base64');
const HOST = 'words-of-a-tunnel.trycloudflare.com';
const KEY = 'the-key-in-the-link-0123456789';

let live: IntegrationEnv;
let folder: string;
let trialDb: string;
let trialOwnerUrl: string;
let env: ApiEnv;
let ana: TestUser;
let omar: TestUser;
let admin: TestAdmin;
let photoId: string;
let since: Date;
let trials = 0;
let program: Program | null = null;
let front: http.Server | null = null;

const url = (base: string, database: string) => Object.assign(new URL(base), { pathname: `/${database}` }).toString();
const trialSql = () => readFile(TRIAL_SQL, 'utf8');

/** A new trial of the copy, as the installer makes it. */
async function newTrial(): Promise<string> {
  const name = `${trialDb}_${++trials}`;
  await query(adminUrl, `create database ${name} template ${trialDb}`);
  trialOwnerUrl = url(live.ownerUrl, name);
  await query(trialOwnerUrl, await trialSql());
  since = new Date();
  env = loadEnv(apiEnvSchema, {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    DATABASE_URL: url(live.runtimeUrl, name),
    DATABASE_POOL_MAX: '10',
    ACCESS_TOKEN_SECRET: randomBytes(32).toString('base64'),
    OTP_HMAC_SECRET: randomBytes(32).toString('base64'),
    ADMIN_TOTP_KEY: randomBytes(32).toString('base64'),
    SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  });
  return `${folder}/${name}`;
}

/** What JSON.parse() gives. */
type Json = ReturnType<typeof JSON.parse>;

interface Running {
  place: string;
  socket: string;
  files: TrialFiles;
}

async function startTrial(): Promise<Running> {
  const place = await newTrial();
  await mkdir(place, { recursive: true });
  const socket = `${place}/api.sock`;
  program = await createTrial({ env, proof: 'the-proof', list: `${folder}/copy.files`, kept: `${folder}/kept`, folder: place, since });
  await new Promise<void>((resolve) => program!.server.listen(socket, resolve));
  const files = new TrialFiles({ list: `${folder}/copy.files`, kept: `${folder}/kept`, uploads: `${place}/files`, secret: env.ACCESS_TOKEN_SECRET });
  await files.load();
  return { place, socket, files };
}

/** The trial's front, and a browser that opened it. */
async function browser(running: Running, address: string) {
  front ??= createFront({ program: running.socket, proof: 'the-proof', key: KEY, pages: { host: 'site.test', address: '127.0.0.1', port: 1 } });
  if (!front.listening) await new Promise<void>((resolve) => front!.listen(0, '127.0.0.1', resolve));
  const { port } = front.address() as AddressInfo;
  const jar = new Map<string, string>();
  const ask = (method: string, target: string, body?: unknown, headers: Record<string, string> = {}, raw?: Buffer) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; json: Json }>((resolve, reject) => {
      const payload = raw ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
      const request = http.request(
        {
          port,
          path: target.replace(`https://${HOST}`, ''),
          method,
          headers: {
            host: HOST,
            'cf-connecting-ip': address,
            origin: `https://${HOST}`,
            [CSRF_HEADER]: CSRF_HEADER_VALUE,
            cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
            ...(payload ? { 'content-type': 'application/json' } : {}),
            ...headers,
          },
        },
        (response) => {
          for (const cookie of response.headers['set-cookie'] ?? []) {
            const name = cookie.split('=', 1)[0]!;
            jar.set(name, cookieValue([cookie], name)!);
          }
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            const bytes = Buffer.concat(chunks);
            resolve({ status: response.statusCode!, headers: response.headers, body: bytes, json: String(response.headers['content-type']).startsWith('application/json') ? JSON.parse(bytes.toString()) : null });
          });
        },
      );
      request.on('error', reject);
      request.end(payload);
    });
  expect((await ask('GET', `${TRIAL_OPEN_PATH}${KEY}`)).status).toBe(303);
  return { ask, jar, port };
}

const codes = async (running: Running) => (await readFile(`${running.place}/codes.log`, 'utf8').catch(() => '')).split('\n').filter(Boolean);
const lastCode = async (running: Running, text: string): Promise<string | undefined> => {
  for (let tries = 0; tries < 60; tries += 1) {
    const line = (await codes(running)).reverse().find((entry) => entry.includes(text));
    if (line) return line;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
};

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'bedo-trial-'));
  live = await setupIntegrationEnv({}, { signupMode: 'open' });
  const media = new FakeMediaStorage();
  const app = await startApp(live.env, undefined, { storage: media });
  [ana, omar] = [await createUser(live, app, 'Ana'), await createUser(live, app, 'Omar')];
  await createUser(live, app, 'Nour');
  admin = await createTestAdmin(live, app, 'super_admin');
  const chat = await client(app, ana).openChat(omar);
  await client(app, ana).send(chat.id, 'a private word');
  const group = await client(app, ana).post('/v1/groups', { title: 'Class', memberIds: [omar.id] });
  expect(group.status).toBeLessThan(300);
  const upload = await client(app, ana).post('/v1/files/uploads', { chatId: chat.id, kind: 'photo', mimeType: 'image/jpeg', size: JPEG.length, width: 1, height: 1 });
  media.upload(upload.body.upload.url, JPEG, 'image/jpeg');
  photoId = (await client(app, ana).post(`/v1/chats/${chat.id}/messages`, { clientId: randomUUID(), fileId: upload.body.fileId })).body.id;
  await live.settle();
  await app.close();

  // What the live site has and a trial must not have.
  const key = encryptWaabekApiKey(SETTINGS_KEY, 'a-live-key-of-whatsapp-0001');
  const hash = createHash('sha256').update('x').digest('hex');
  await query(live.ownerUrl, `insert into app.push_subscriptions (user_id, session_id, endpoint, p256dh, auth) values ($1, $2, 'https://push.example/1', 'p', 'a')`, [omar.id, omar.sessionId]);
  await query(live.ownerUrl, `insert into app.push_keys (public_key, private_key_enc) values ($1, $2) on conflict do nothing`, ['B'.repeat(87), key]);
  await query(live.ownerUrl, 'update app.gif_settings set giphy_key_enc = $1', [key]);
  await query(live.ownerUrl, `update app.review_account_settings set enabled = true, phone = '+201000000001', code_enc = $1`, [key]);
  await query(live.ownerUrl, 'update app.test_account_settings set enabled = true, code_enc = $1', [key]);
  await query(live.ownerUrl, `update app.copy_server set token_hash = $1, name = 'host', connected_by = $2, connected_at = now(), last_seen_at = now()`, [hash, admin.id]);
  await query(live.ownerUrl, `update app.otp_settings_recovery set token_hash = $1, expires_at = now() + interval '1 hour', opened_at = now()`, [hash]).catch(() => undefined);
  await query(live.ownerUrl, 'update app.admin_accounts set totp_confirmed_at = now(), totp_last_step = 5 where id = $1', [admin.id]);
  // An admin of the live site who has not signed in there yet.
  await query(live.ownerUrl, `insert into app.admin_accounts (phone, name, role) values ('+201299999999', 'New', 'moderator')`);

  // The copy, with its photos and files as bedo-copy leaves them.
  await mkdir(`${folder}/kept`, { recursive: true });
  const lines: string[] = [];
  for (const [place, { body, contentType }] of media.objects) {
    const md5 = createHash('md5').update(body).digest('hex');
    await mkdir(`${folder}/kept/${md5.slice(0, 2)}`, { recursive: true });
    await writeFile(`${folder}/kept/${md5.slice(0, 2)}/${md5}`, body);
    const [bucket, ...name] = place.split('/');
    lines.push(`${body.length}\t${md5}\t${JSON.stringify({ bucket, name: name.join('/') })}\t${JSON.stringify({ metadata: { mimetype: contentType } })}`);
  }
  expect(lines.length).toBeGreaterThan(0);
  await writeFile(`${folder}/copy.files`, `${lines.join('\n')}\n`);
  trialDb = `bedo_trial_${randomBytes(4).toString('hex')}`;
  await query(adminUrl, `create database ${trialDb} template ${new URL(live.ownerUrl).pathname.slice(1)}`);
}, 60_000);

afterEach(async () => {
  front?.closeAllConnections();
  front?.close();
  front = null;
  await program?.close();
  program = null;
});

afterAll(async () => {
  for (let index = 1; index <= trials; index += 1) await query(adminUrl, `drop database if exists ${trialDb}_${index} with (force)`);
  await query(adminUrl, `drop database if exists ${trialDb} with (force)`);
  await live?.teardown();
  await rm(folder, { recursive: true, force: true });
});

describe('a trial of the site on a copy (D-73)', () => {
  it('has nothing in it that leads to somebody outside, and leaves the copy and the live site alone', async () => {
    const before = await query(live.ownerUrl, 'select count(*) as n, max(token_hash) as token from app.push_subscriptions, app.copy_server');
    await expect(query(live.ownerUrl, await trialSql())).rejects.toThrow(/only for the database of the trial/);
    expect((await query(live.ownerUrl, 'select count(*) as n, max(token_hash) as token from app.push_subscriptions, app.copy_server')).rows).toEqual(before.rows);

    await newTrial();
    // Every column that can hold a key, a code, a token or an address: a new one has to be thought about here.
    const columns = await query<{ table: string; column: string }>(
      trialOwnerUrl,
      `select c.table_schema || '.' || c.table_name as table, c.column_name as column from information_schema.columns c
       join information_schema.tables t using (table_schema, table_name)
       where c.table_schema in ('app', 'audit') and t.table_type = 'BASE TABLE' and c.column_name ~ '(_enc|_hash|_code|token|secret|endpoint|p256dh|auth|key_|_key)$|^(code|key|auth|value)$'`,
    );
    const filled: string[] = [];
    for (const { table, column } of columns.rows) {
      const { rows } = await query<{ n: string }>(trialOwnerUrl, `select count(*) as n from ${table} where ${column} is not null`);
      if (Number(rows[0]!.n) > 0) filled.push(`${table}.${column}`);
    }
    expect(columns.rows.length).toBeGreaterThan(15);
    expect(filled.sort()).toEqual([
      // One-way: what a person types is compared with it. Admins and people with 2-Step use their own password.
      'app.admin_accounts.password_hash',
      // Of sessions that are ended (below).
      'app.sessions.refresh_hash',
    ]);
    const left = await query(trialOwnerUrl, 'select (select count(*) from app.sessions where revoked_at is null) + (select count(*) from app.admin_sessions where revoked_at is null) as open, (select count(*) from app.users) as users, (select count(*) from app.messages) as messages');
    const at = await query(live.ownerUrl, 'select 0::bigint as open, (select count(*) from app.users) as users, (select count(*) from app.messages) as messages');
    expect(left.rows).toEqual(at.rows);
  });

  it('refuses to work with the settings of the live site, or on another database', async () => {
    const place = await newTrial();
    const options = { proof: 'the-proof', list: null, kept: `${folder}/kept`, folder: place, since };
    await expect(createTrial({ ...options, env: { ...env, SUPABASE_URL: 'https://x.supabase.co' } })).rejects.toThrow(/live site's settings: SUPABASE_URL/);
    await expect(createTrial({ ...options, env: { ...env, DATABASE_URL: live.env.DATABASE_URL } })).rejects.toThrow(/database of its own/);
  });

  it('shows codes for admins and new people, and never one that opens a student’s account', async () => {
    const running = await startTrial();
    const { ask } = await browser(running, '198.51.100.10');
    expect((await ask('POST', '/api/v1/auth/otp/request', { phone: omar.phone })).status).toBeLessThan(300);
    const line = await lastCode(running, 'It is not shown');
    expect(line).toContain('only admins and new numbers can sign in');
    const all = (await codes(running)).join('\n');
    expect(all).not.toContain(omar.phone);
    expect(all).not.toMatch(/verification code is/);

    // Somebody new signs in, and is still let in after that.
    const phone = '+201055512345';
    for (let time = 0; time < 2; time += 1) {
      expect((await ask('POST', '/api/v1/auth/otp/request', { phone })).status).toBeLessThan(300);
      const code = (await lastCode(running, `WhatsApp to ${phone}: `))!.slice(-6);
      const signedIn = await ask('POST', '/api/v1/auth/otp/verify', { phone, code });
      expect(signedIn.status).toBe(200);
      await query(trialOwnerUrl, 'delete from app.ephemeral');
      await rm(`${running.place}/codes.log`);
    }
  });

  it('lets an admin in with their own password and a code from the terminal', async () => {
    const running = await startTrial();
    const { ask, jar } = await browser(running, '198.51.100.11');
    expect((await ask('POST', '/api/v1/admin/auth/password/login', { phone: admin.phone, password: 'not the password' })).status).toBe(401);
    expect(await codes(running)).toEqual([]);
    const pending = await ask('POST', '/api/v1/admin/auth/password/login', { phone: admin.phone, password: ADMIN_TEST_PASSWORD });
    expect(pending.json.status).toBe('totp_required');
    const code = (await lastCode(running, 'Authenticator code for the Admin Dashboard: '))!.slice(-6);
    const signedIn = await ask('POST', '/api/v1/admin/auth/totp/verify', { pendingToken: pending.json.pendingToken, code });
    expect(signedIn.status).toBe(200);
    expect(jar.has(ADMIN_SESSION_COOKIE)).toBe(true);
    expect((await ask('GET', '/api/v1/admin/session')).status).toBe(200);
    // The code of the live site is worth nothing here, and the other way round.
    const secrets = await query<{ totp_secret_enc: string }>(trialOwnerUrl, 'select totp_secret_enc from app.admin_accounts');
    expect(secrets.rows.length).toBe(2);
    const liveSecrets = await query<{ totp_secret_enc: string | null }>(live.ownerUrl, 'select totp_secret_enc from app.admin_accounts');
    for (const { totp_secret_enc: secret } of secrets.rows) {
      expect(liveSecrets.rows.map((row) => row.totp_secret_enc)).not.toContain(secret);
      expect(decryptSecret(Buffer.from(env.ADMIN_TOTP_KEY, 'base64'), secret).length).toBe(20);
    }
  });

  it('works in a browser like the site itself: chats, photos of the copy, photos sent in it, and signals', async () => {
    const running = await startTrial();
    const signUp = async (phone: string, address: string) => {
      const person = await browser(running, address);
      await person.ask('POST', '/api/v1/auth/otp/request', { phone });
      const signedIn = await person.ask('POST', '/api/v1/auth/otp/verify', { phone, code: (await lastCode(running, `WhatsApp to ${phone}: `))!.slice(-6) });
      expect(signedIn.status).toBe(200);
      const headers = { authorization: `Bearer ${signedIn.json.accessToken}` };
      await person.ask('PATCH', '/api/v1/me', { name: 'New' }, headers);
      return { ...person, headers, id: signedIn.json.user.id as string };
    };
    const one = await signUp('+201055500001', '198.51.100.21');
    const two = await signUp('+201055500002', '198.51.100.22');

    const channel = (await two.ask('GET', '/api/v1/realtime/channel', undefined, two.headers)).json;
    expect(channel.url).toBe(`https://${HOST}`);
    const cookie = [...two.jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const listen = (topic: string, headers: Record<string, string> = { cookie }) => {
      const socket = new WebSocket(`ws://127.0.0.1:${two.port}/realtime/v1/websocket?apikey=${channel.apiKey}&vsn=1.0.0`, { headers: { host: HOST, ...headers } });
      const heard: Array<{ event: string; topic: string; payload: Json }> = [];
      socket.on('message', (data) => heard.push(JSON.parse(String(data))));
      socket.on('open', () => socket.send(JSON.stringify({ topic: `realtime:${topic}`, event: 'phx_join', ref: '1', payload: { config: { private: true }, access_token: channel.accessToken } })));
      const ended = new Promise<void>((resolve) => socket.on('close', () => resolve()));
      socket.on('error', () => undefined);
      const wait = async (count: number) => {
        for (let tries = 0; tries < 100 && heard.length < count; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
        return heard;
      };
      return { socket, heard, wait, ended };
    };
    const mine = listen(channel.topic);
    expect((await mine.wait(1))[0]).toMatchObject({ event: 'phx_reply', payload: { status: 'ok' } });
    // Another person's channel stays closed, and without the key there is no connection at all.
    const theirs = listen((await one.ask('GET', '/api/v1/realtime/channel', undefined, one.headers)).json.topic);
    expect((await theirs.wait(1))[0]).toMatchObject({ event: 'phx_reply', payload: { status: 'error' } });
    await listen(channel.topic, {}).ended;

    await one.ask('POST', '/api/v1/realtime/heartbeat', {}, one.headers);
    await two.ask('POST', '/api/v1/realtime/heartbeat', {}, two.headers);
    const chat = (await one.ask('POST', '/api/v1/chats', { userId: two.id }, one.headers)).json;
    const sent = await one.ask('POST', `/api/v1/chats/${chat.id}/messages`, { clientId: randomUUID(), text: 'hello' }, one.headers);
    expect(sent.status).toBeLessThan(300);
    const signal = (await mine.wait(2))[1]!;
    expect(signal).toMatchObject({ topic: `realtime:${channel.topic}`, event: 'broadcast', payload: { type: 'broadcast' } });
    // Signals say that there is something new, and not what (P-17).
    expect(JSON.stringify(signal)).not.toContain('hello');
    expect(theirs.heard.length).toBe(1);
    mine.socket.close();
    theirs.socket.close();

    // A photo sent in the trial.
    const upload = (await one.ask('POST', '/api/v1/files/uploads', { chatId: chat.id, kind: 'photo', mimeType: 'image/jpeg', size: JPEG.length, width: 1, height: 1 }, one.headers)).json;
    expect(upload.upload.url.startsWith(`https://${HOST}/trial/files/`)).toBe(true);
    expect((await one.ask('PUT', upload.upload.url, undefined, upload.upload.headers, JPEG)).status).toBe(200);
    const photo = await one.ask('POST', `/api/v1/chats/${chat.id}/messages`, { clientId: randomUUID(), fileId: upload.fileId }, one.headers);
    expect(photo.status).toBeLessThan(300);
    const link = (await two.ask('GET', `/api/v1/messages/${photo.json.id}/file`, undefined, two.headers)).json.url;
    expect((await two.ask('GET', link)).body.equals(JPEG)).toBe(true);
    // Strangers get neither the message nor a link to a photo of the copy.
    expect((await one.ask('GET', `/api/v1/messages/${photoId}/file`, undefined, one.headers)).status).toBe(404);
  }, 30_000);

  it('is checked the way phones use it, and says how many and how fast but never what', async () => {
    const running = await startTrial();
    const said: string[] = [];
    const options = { env, proof: 'the-proof', program: running.socket, codes: `${running.place}/codes.log`, files: running.files, say: (line: string) => void said.push(line), phones: 30, seconds: 1 };
    const { problems, lines } = await checkTrial(options);
    expect(problems).toEqual([]);
    expect(lines).toEqual([
      expect.stringMatching(/^TALK {4}two new people signed in and talked: a message is sent in \d+ ms and is with the other in \d+ ms; a photo too$/),
      expect.stringMatching(/^PEOPLE {2}all 3 accounts open and can write, with [3-9] chats; \d+ messages loaded; the app opens in \d+ ms \(the slowest one in \d+\)$/),
      expect.stringMatching(/^FILES {3}all 1 photos and files that the chats and profiles show are here$/),
      expect.stringMatching(/^MANY {4}30 phones opened the app at the same moment: all had their chats after \d+ ms; \d+ messages in \d\.\d s, each in \d+ ms \(the slowest one in \d+\)$/),
    ]);
    expect(said.map((line) => line.trim())).toEqual(lines);
    for (const private_ of ['a private word', 'Class', 'Ana', 'Omar', ana.phone, omar.phone]) expect(said.join('\n')).not.toContain(private_);

    // It is a check: with something missing it says so, and goes on with the rest.
    const [bucket, name] = (await query<{ object_path: string }>(live.ownerUrl, 'select object_path from app.files')).rows.map((row) => ['chat-media', row.object_path])[0]!;
    await running.files.remove(bucket!, name!);
    await query(trialOwnerUrl, 'alter table app.chat_folders rename to chat_folders_gone');
    said.length = 0;
    const second = await checkTrial({ ...options, phones: 5 });
    expect(second.problems).toEqual([
      'TALK: POST /v1/chats was answered with 500 (INTERNAL)',
      expect.stringMatching(/^PEOPLE: (\d+) of \1 accounts did not open or could not write: \d+ times GET \/v1\/(folders|chats) was answered with 500 \(INTERNAL\)/),
      // Two: the photo that the first check sent is one of the trial by now.
      'FILES: 1 of 2 photos and files are not in the copy',
      'MANY: no account opened, so this was left out',
    ]);
    expect(second.lines).toEqual([]);
    expect(said).toContain('  PROBLEM  FILES: 1 of 2 photos and files are not in the copy');
  }, 60_000);
});
