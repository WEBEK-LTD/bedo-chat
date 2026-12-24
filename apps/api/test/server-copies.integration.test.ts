import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { siteKeys } from '@bedo/config';
import { type AdminServerCopies, COPY_SERVER_HEADER, SERVER_COPY_RULES, SERVER_KEYS_PURPOSE } from '@bedo/contracts';
import { codeOfKey, newSealingKey } from '@bedo/server-crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { currentStep, hotp } from '../src/admin/totp.js';
import { adminClient, createTestAdmin, type TestAdmin } from './admin-helpers.js';
import { FakeMediaStorage, type IntegrationEnv, query, setupIntegrationEnv, startApp } from './integration-env.js';

/** The numbers a finished copy is reported with. */
const NUMBERS = { tables: 77, rows: 146_705, users: 418, chats: 34, messages: 557, files: 816, fileBytes: 68_312_866, missingFiles: 0 };
const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
const ago = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000);

/**
 * D-72: the page "Server copies" and the calls of the owner's server: connecting with a one-time code, asking whether a
 * copy is wanted, how a copy goes, how it ended (also when reports are lost, late or sent twice), and links to files.
 */
describe('copies on the owner’s server (real Postgres, runtime role)', () => {
  let ctx: IntegrationEnv;
  let app: NestFastifyApplication;
  const storage = new FakeMediaStorage();
  let owner: Awaited<ReturnType<typeof adminClient>>;
  let ownerAccount: TestAdmin;
  let ownerId: string;
  let moderator: Awaited<ReturnType<typeof adminClient>>;
  let token = '';

  const server = async (path: string, payload: object = {}, options: { token?: string | null; ip?: string } = {}) => {
    const sent = options.token === undefined ? token : options.token;
    const response = await app.inject({
      method: 'POST',
      url: `/v1/internal/copies/${path}`,
      headers: sent === null ? {} : { [COPY_SERVER_HEADER]: sent },
      payload,
      remoteAddress: options.ip ?? '203.0.113.10',
    });
    return { status: response.statusCode, body: response.json() };
  };
  const page = async () => {
    const response = await owner.get('/v1/admin/server-copies');
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body as AdminServerCopies;
  };
  const connect = async (name = 'host.example.test') => {
    const code = (await owner.post('/v1/admin/server-copies/connect')).body.code as string;
    const answer = await server('connect', { code, server: name }, { token: null });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    token = answer.body.token;
  };
  const report = async (body: object) => expect(await server('report', body)).toEqual({ status: 200, body: { ok: true } });
  const complete = (attempt: string, finishedAt: Date, more: object = {}) => report({ state: 'complete', attempt, finishedAt: finishedAt.toISOString(), seconds: 94, ...NUMBERS, ...more });
  const actions = async () =>
    (await query<{ action: string }>(ctx.ownerUrl, "select action from app.audit_log where action like 'server_copies.%' order by id")).rows.map((row) => row.action.replace('server_copies.', ''));

  beforeAll(async () => {
    ctx = await setupIntegrationEnv();
    app = await startApp(ctx.env, undefined, { storage });
    const admin = await createTestAdmin(ctx, app, 'super_admin');
    ownerAccount = admin;
    ownerId = admin.id;
    owner = await adminClient(app, admin);
    moderator = await adminClient(app, await createTestAdmin(ctx, app, 'moderator'));
    // Supabase's own list of the stored files, which the API's role cannot read.
    await query(
      ctx.ownerUrl,
      `create schema storage; create table storage.objects (bucket_id text, name text, metadata jsonb); alter table storage.objects enable row level security;
       insert into storage.objects values ('chat-media', 'a/1', '{"size": 1000}'), ('stickers', 'b/2', '{"size": 24}')`,
    );
  });

  afterAll(async () => {
    await app?.close();
    await ctx?.teardown();
  });

  beforeEach(async () => {
    await query(ctx.ownerUrl, 'delete from app.server_copies');
    await query(ctx.ownerUrl, 'delete from app.rate_counters');
  });

  it('is only for a Super Admin', async () => {
    expect((await moderator.get('/v1/admin/server-copies')).status).toBe(403);
    expect((await moderator.post('/v1/admin/server-copies')).status).toBe(403);
    expect((await moderator.post('/v1/admin/server-copies/connect')).status).toBe(403);
    expect((await moderator.del('/v1/admin/server-copies/connect')).status).toBe(403);
    expect((await moderator.post('/v1/admin/server-copies/keys', { code: 'AAAA-AAAA-AAAA', totpCode: '000000' })).status).toBe(403);
    expect((await moderator.del('/v1/admin/server-copies/keys')).status).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/server-copies' })).statusCode).toBe(403);
  });

  it('shows what the live site holds before any server is connected, and asks for no copy', async () => {
    await query(ctx.ownerUrl, "insert into app.users (phone, name) values ('+201000000001', 'One'), ('+201000000002', 'Two')");
    const users = (await query<{ n: number }>(ctx.ownerUrl, 'select count(*)::int as n from app.users')).rows[0]!.n;
    const nothing = { server: null, current: null, newest: null, copies: [], keys: null };
    expect(await page()).toEqual({ ...nothing, siteIsHere: false, live: { users, chats: 0, messages: 0, files: 2, fileBytes: 1024 } });
    // On the owner's server (D-76) its database has no list of the files: the program that keeps the reserve counts them.
    const folder = mkdtempSync(path.join(tmpdir(), 'bedo-report-'));
    process.env.BEDO_STATE_FILE = path.join(folder, 'state');
    try {
      expect(await page()).toEqual({ ...nothing, siteIsHere: true, live: { users, chats: 0, messages: 0, files: null, fileBytes: null } });
      writeFileSync(path.join(folder, 'report.json'), JSON.stringify({ open: 'server', files: 816, fileBytes: 68_312_866 }));
      expect((await page()).live).toEqual({ users, chats: 0, messages: 0, files: 816, fileBytes: 68_312_866 });
    } finally {
      delete process.env.BEDO_STATE_FILE;
      rmSync(folder, { recursive: true });
    }
    expect((await owner.post('/v1/admin/server-copies')).status).toBe(409);
    expect((await query(ctx.ownerUrl, 'select 1 from app.server_copies')).rowCount).toBe(0);
  });

  describe('connecting the server', () => {
    it('takes a code from the dashboard, once and only while it is open', async () => {
      expect((await server('connect', { code: '7K3M-9XQD-VT2P-B6WR', server: 'host' }, { token: null })).status).toBe(404);
      const made = await owner.post('/v1/admin/server-copies/connect');
      expect(made.status).toBe(200);
      expect(made.body.code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/);
      const minutes = (new Date(made.body.expiresAt).getTime() - Date.now()) / 60_000;
      expect(minutes).toBeGreaterThan(14.5);
      expect(minutes).toBeLessThanOrEqual(15);
      // Only the hash is stored.
      expect(JSON.stringify((await query(ctx.ownerUrl, 'select * from app.copy_server')).rows)).not.toContain(made.body.code);

      expect((await server('connect', { code: '7K3M-9XQD-VT2P-B6WR', server: 'host' }, { token: null })).status).toBe(404);
      // As a person would type it.
      const typed = ` ${made.body.code.toLowerCase().replaceAll('-', ' ').replace('0', 'o').replace('1', 'l')} `;
      const answers = await Promise.all([1, 2].map(() => server('connect', { code: typed, server: ' host.example.test ' }, { token: null })));
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 404]);
      token = answers.find((answer) => answer.status === 200)!.body.token;
      expect(token).toMatch(/^[\w-]{43}$/);
      expect(JSON.stringify((await query(ctx.ownerUrl, 'select * from app.copy_server')).rows)).not.toContain(token);

      const { server: connected } = await page();
      expect(connected).toMatchObject({ name: 'host.example.test', connectedBy: 'super_admin tester', answering: true });
      expect((await server('next')).body).toEqual({ wanted: false });
      expect(await actions()).toEqual(['code_created', 'connected']);
      const refused = await query(ctx.ownerUrl, "select details->>'reason' as reason from audit.security_events where event = 'copy_server_refused' order by id");
      expect(refused.rows.map((row) => row.reason)).toEqual(['no_open_code', 'wrong_code', 'no_open_code']);
    });

    it('refuses a code whose time is over', async () => {
      const { code } = (await owner.post('/v1/admin/server-copies/connect')).body;
      await query(ctx.ownerUrl, "update app.copy_server set code_expires_at = now() - interval '1 second'");
      expect((await server('connect', { code, server: 'host' }, { token: null })).status).toBe(404);
      // The server that was connected before still is.
      expect((await server('next')).status).toBe(200);
    });

    it('allows a few tries from one address', async () => {
      const wrong = () => server('connect', { code: 'AAAA-AAAA-AAAA-AAAA', server: 'host' }, { token: null, ip: '203.0.113.99' });
      for (let tries = 0; tries < SERVER_COPY_RULES.codeAttempts; tries += 1) expect((await wrong()).status).toBe(404);
      const { code } = (await owner.post('/v1/admin/server-copies/connect')).body;
      const refused = await server('connect', { code, server: 'host' }, { token: null, ip: '203.0.113.99' });
      expect(refused.status).toBe(429);
      expect(refused.body.error.retryAfterSeconds).toBeGreaterThan(0);
      expect((await server('connect', { code, server: 'host' }, { token: null, ip: '203.0.113.98' })).status).toBe(200);
      await connect();
    });

    it('answers 404 to everyone without the token of the connected server', async () => {
      const calls: Array<[string, object]> = [
        ['next', {}],
        ['report', { state: 'running', attempt: '20261224_010203', step: 'reading' }],
        ['files', { files: [{ bucket: 'chat-media', name: 'a/1' }] }],
      ];
      for (const [path, body] of calls) {
        for (const other of [null, '', 'x'.repeat(43)]) expect((await server(path, body, { token: other })).status, path).toBe(404);
      }
      expect((await query(ctx.ownerUrl, 'select 1 from app.server_copies')).rowCount).toBe(0);
    });

    it('gives the connection to a new server, and ends it from the dashboard', async () => {
      const before = token;
      await owner.post('/v1/admin/server-copies');
      await connect();
      expect((await server('next', {}, { token: before })).status).toBe(404);
      expect((await server('next')).body).toEqual({ wanted: true });

      const answer = await owner.del('/v1/admin/server-copies/connect');
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ server: null, current: null, copies: [{ state: 'failed', reason: 'The server was disconnected in the dashboard.', startedAt: null }] });
      expect((await server('next')).status).toBe(404);
      expect((await actions()).slice(-1)).toEqual(['disconnected']);
      await connect();
    });
  });

  describe('a copy', () => {
    it('is asked for in the dashboard and followed there until it is complete', async () => {
      const asked = await owner.post('/v1/admin/server-copies');
      expect(asked.status).toBe(200);
      expect(asked.body.current).toMatchObject({ state: 'waiting', requestedBy: 'super_admin tester', startedAt: null, step: null, rows: null });
      expect((await actions()).slice(-1)).toEqual(['requested']);
      // The server may ask more than once before it begins.
      expect((await server('next')).body).toEqual({ wanted: true });
      expect((await server('next')).body).toEqual({ wanted: true });

      const began = ago(90);
      const attempt = stamp(began);
      for (const step of ['reading', 'writing', 'comparing', 'files'] as const) {
        await report({ state: 'running', attempt, step });
        expect((await page()).current).toMatchObject({ id: asked.body.current.id, state: 'running', requestedBy: 'super_admin tester', startedAt: began.toISOString(), step });
      }
      const finished = ago(0);
      await complete(attempt, finished);
      const now = await page();
      expect(now.current).toBeNull();
      expect(now.newest).toEqual({
        id: asked.body.current.id,
        state: 'complete',
        requestedBy: 'super_admin tester',
        requestedAt: asked.body.current.requestedAt,
        startedAt: began.toISOString(),
        finishedAt: finished.toISOString(),
        step: null,
        ...NUMBERS,
        seconds: 94,
        reason: null,
      });
      expect(now.copies).toEqual([{ ...now.newest, onServer: true }]);
      expect((await server('next')).body).toEqual({ wanted: false });
    });

    it('is one, however often and by how many the button is pressed', async () => {
      const answers = await Promise.all(Array.from({ length: 5 }, () => owner.post('/v1/admin/server-copies')));
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
      await report({ state: 'running', attempt: stamp(ago(5)), step: 'reading' });
      expect((await owner.post('/v1/admin/server-copies')).body.current.state).toBe('running');
      expect((await query(ctx.ownerUrl, 'select 1 from app.server_copies')).rowCount).toBe(1);
    });

    it('is limited to a few a day from the dashboard; the nightly ones do not count', async () => {
      for (let number = 0; number < SERVER_COPY_RULES.perDay; number += 1) {
        await query(ctx.ownerUrl, `insert into app.server_copies (state, requested_by, requested_at, finished_at, reason) values ('failed', $1, now() - interval '${number * 3 + 2} hours', now(), 'x')`, [ownerId]);
        await query(ctx.ownerUrl, `insert into app.server_copies (state, requested_at, attempt, started_at, finished_at) values ('complete', now(), '2026120${number + 1}_152000', now(), now())`);
      }
      const refused = await owner.post('/v1/admin/server-copies');
      expect(refused.status).toBe(429);
      // The oldest of them was asked for 17 hours ago.
      expect(refused.body.error.retryAfterSeconds / 3600).toBeCloseTo(7, 1);
      await query(ctx.ownerUrl, "update app.server_copies set requested_at = now() - interval '25 hours' where requested_at < now() - interval '16 hours'");
      expect((await owner.post('/v1/admin/server-copies')).status).toBe(200);
    });

    it('that the server takes by itself is shown too, and a request meanwhile gets that one', async () => {
      const began = ago(20);
      await report({ state: 'running', attempt: stamp(began), step: 'reading' });
      expect((await page()).current).toMatchObject({ state: 'running', requestedBy: null, requestedAt: began.toISOString() });
      expect((await owner.post('/v1/admin/server-copies')).body.current.requestedBy).toBeNull();
      await complete(stamp(began), ago(0));
      expect((await page()).copies).toHaveLength(1);
      expect((await server('next')).body).toEqual({ wanted: false });
    });

    it('that failed says why, and the newest complete one stays the newest', async () => {
      await complete(stamp(ago(86_400)), ago(86_300));
      await owner.post('/v1/admin/server-copies');
      const attempt = stamp(ago(30));
      await report({ state: 'running', attempt, step: 'reading' });
      await report({ state: 'failed', attempt, finishedAt: ago(0).toISOString(), seconds: 30, reason: 'reading the old database was cut off' });
      const now = await page();
      expect(now.current).toBeNull();
      expect(now.copies.map((copy) => copy.state)).toEqual(['failed', 'complete']);
      expect(now.copies[0]).toMatchObject({ reason: 'reading the old database was cut off', seconds: 30, rows: null, requestedBy: 'super_admin tester' });
      expect(now.newest?.id).toBe(now.copies[1]!.id);
      // It can be asked for again.
      expect((await owner.post('/v1/admin/server-copies')).body.current.state).toBe('waiting');
    });

    it('that died on the server ends when the server is free again, unless the server says it was complete', async () => {
      const first = stamp(ago(600));
      await report({ state: 'running', attempt: first, step: 'writing' });
      expect((await server('next')).body).toEqual({ wanted: false });
      expect((await page()).copies[0]).toMatchObject({ state: 'failed', reason: 'It stopped on the server before it was complete. Nothing of it was kept.', step: null });
      // A report of a step that arrives late changes nothing; the end of the copy does.
      await report({ state: 'running', attempt: first, step: 'comparing' });
      expect((await page()).current).toBeNull();
      await complete(first, ago(500));
      expect((await page()).copies).toMatchObject([{ state: 'complete', reason: null, rows: 146_705 }]);

      // The next one begins without a word about the end of the one before.
      await report({ state: 'running', attempt: stamp(ago(60)), step: 'reading' });
      await report({ state: 'running', attempt: stamp(ago(10)), step: 'reading' });
      const now = await page();
      expect(now.current).toMatchObject({ state: 'running', startedAt: expect.any(String) });
      expect(now.copies.map((copy) => copy.state)).toEqual(['failed', 'complete']);
    });

    it('is written down once, however often and late it is reported', async () => {
      // What the server took before it was connected, told in the order it happened and then once more.
      for (let round = 0; round < 2; round += 1) {
        await report({ state: 'failed', attempt: stamp(ago(9000)), finishedAt: ago(8900).toISOString(), seconds: 90, reason: 'NOT the same' });
        await complete(stamp(ago(8000)), ago(7900), { files: null, fileBytes: null, missingFiles: null });
      }
      const now = await page();
      expect(now.copies.map((copy) => [copy.state, copy.requestedBy, copy.files])).toEqual([
        ['complete', null, null],
        ['failed', null, null],
      ]);
      expect(now.copies[0]!.requestedAt).toBe(now.copies[0]!.startedAt);
    });

    it('answers the request also when only its end was heard; an older one does not', async () => {
      await query(ctx.ownerUrl, "insert into app.server_copies (state, requested_by, requested_at) values ('waiting', $1, now() - interval '3 minutes')", [ownerId]);
      await complete(stamp(ago(900)), ago(800));
      expect((await page()).current?.state).toBe('waiting');
      await complete(stamp(ago(100)), ago(5));
      const now = await page();
      expect(now.current).toBeNull();
      expect(now.copies.map((copy) => copy.requestedBy)).toEqual(['super_admin tester', null]);
    });

    it('is refused when the report makes no sense', async () => {
      const good = { state: 'complete', attempt: '20261224_010203', finishedAt: ago(0).toISOString(), seconds: 94, ...NUMBERS };
      for (const change of [{ attempt: '20261324_010203' }, { attempt: "'; drop" }, { rows: -1 }, { rows: 1.5 }, { rows: undefined }, { state: 'waiting' }, { finishedAt: 'yesterday' }]) {
        expect((await server('report', { ...good, ...change })).status, JSON.stringify(change)).toBe(400);
      }
      expect((await server('report', { state: 'failed', attempt: '20261224_010203', finishedAt: ago(0).toISOString(), seconds: 1, reason: 'x'.repeat(501) })).status).toBe(400);
      expect((await query(ctx.ownerUrl, 'select 1 from app.server_copies')).rowCount).toBe(0);
    });
  });

  it('knows which copies are on the connected server, and never shows those of another one as its own', async () => {
    const began = ago(9000);
    const good = stamp(began);
    const cut = stamp(ago(8000));
    const tell = async () => {
      await complete(good, ago(8900));
      await report({ state: 'failed', attempt: cut, finishedAt: ago(7900).toISOString(), seconds: 90, reason: 'cut off' });
    };
    const marks = (view: AdminServerCopies) => view.copies.map((copy) => [copy.state, copy.onServer]);
    await tell();
    let now = await page();
    expect(now.newest?.startedAt).toBe(began.toISOString());
    expect(marks(now)).toEqual([
      ['failed', true],
      ['complete', true],
    ]);

    // Another server, with nothing on it.
    await connect('empty.example.test');
    now = await page();
    expect(now.server?.name).toBe('empty.example.test');
    expect(now.newest).toBeNull();
    expect(marks(now)).toEqual([
      ['failed', false],
      ['complete', false],
    ]);
    // Its own first copy dies: that one is of this server.
    await report({ state: 'running', attempt: stamp(ago(30)), step: 'reading' });
    await server('next');
    now = await page();
    expect(now.newest).toBeNull();
    expect(marks(now)).toEqual([
      ['failed', true],
      ['failed', false],
      ['complete', false],
    ]);

    // The first one again: it tells what it has, as it always does once it is connected.
    await connect();
    expect((await page()).newest).toBeNull();
    await tell();
    now = await page();
    expect(now.newest?.startedAt).toBe(began.toISOString());
    expect(marks(now)).toEqual([
      ['failed', false],
      ['failed', true],
      ['complete', true],
    ]);

    // Without a server the newest copy is the newest one that was taken.
    now = (await owner.del('/v1/admin/server-copies/connect')).body;
    expect(now.server).toBeNull();
    expect(now.newest?.rows).toBe(NUMBERS.rows);
    expect(marks(now).map(([, onServer]) => onServer)).toEqual([false, false, false]);
    await connect();
  });

  it('says when the server has not called for a while', async () => {
    const seen = (minutes: number) => query(ctx.ownerUrl, `update app.copy_server set last_seen_at = now() - interval '${minutes} minutes'`);
    await seen(4);
    expect((await page()).server?.answering).toBe(true);
    await seen(6);
    expect((await page()).server?.answering).toBe(false);
    // While it takes a copy it only calls between the steps.
    await report({ state: 'running', attempt: stamp(ago(5)), step: 'reading' });
    await seen(30);
    expect((await page()).server?.answering).toBe(true);
    await seen(61);
    expect((await page()).server?.answering).toBe(false);
    await server('next');
    expect((await page()).server?.answering).toBe(true);
  });

  it('gives the server short-lived links to the files, in the order asked for', async () => {
    storage.objects.set('chat-media/a/1', { body: Buffer.from('one'), contentType: 'image/png' });
    storage.objects.set('profile-photos/u/photo.jpg', { body: Buffer.from('two'), contentType: 'image/jpeg' });
    storage.signed.length = 0;
    const answer = await server('files', {
      files: [
        { bucket: 'profile-photos', name: 'u/photo.jpg' },
        { bucket: 'chat-media', name: 'gone' },
        { bucket: 'chat-media', name: 'a/1' },
      ],
    });
    expect(answer.status).toBe(200);
    const links = answer.body.links as Array<string | null>;
    expect(links[1]).toBeNull();
    expect([storage.objectFor(links[0]!)?.toString(), storage.objectFor(links[2]!)?.toString()]).toEqual(['two', 'one']);
    expect(new Set(storage.signed.map((link) => link.expiresInSeconds))).toEqual(new Set([600]));

    const file = { bucket: 'chat-media', name: 'a/1' };
    expect((await server('files', { files: [] })).status).toBe(400);
    expect((await server('files', { files: Array.from({ length: 101 }, () => file) })).status).toBe(400);
    expect((await server('files', { files: [{ bucket: '../chat-media', name: 'a/1' }] })).status).toBe(400);
  });

  describe("the site's keys for the server (D-76)", () => {
    const ask = (publicKey: string, options: { token?: string | null } = {}) => server('keys', { publicKey }, options);
    /** A code of the authenticator app that was not used yet. */
    const newTotp = async () => {
      await query(ctx.ownerUrl, 'update app.admin_accounts set totp_last_step = null where id = $1', [ownerId]);
      return hotp(ownerAccount.secret, currentStep(Date.now()));
    };
    const allow = async (code: string, totpCode?: string) => owner.post('/v1/admin/server-copies/keys', { code, totpCode: totpCode ?? (await newTotp()) });
    const stored = async () => (await query<{ value: string }>(ctx.ownerUrl, "select value from app.ephemeral where key = 'server-keys'")).rows[0]?.value;

    beforeEach(async () => {
      await query(ctx.ownerUrl, "delete from app.ephemeral where key = 'server-keys'");
      await connect();
    });

    it('are asked for only by the connected server', async () => {
      const { publicKey } = newSealingKey();
      expect((await ask(publicKey, { token: null })).status).toBe(404);
      expect((await ask(publicKey, { token: 'a'.repeat(43) })).status).toBe(404);
      expect((await ask('not a key')).status).toBe(400);
      expect(await stored()).toBeUndefined();
      expect((await page()).keys).toBeNull();
    });

    it('go there after a yes, sealed for the one that asked, and nobody else can read them', async () => {
      const reader = newSealingKey();
      const first = await ask(reader.publicKey);
      expect(first).toEqual({ status: 200, body: { state: 'waiting', expiresAt: expect.any(String) } });
      expect((new Date(first.body.expiresAt).getTime() - Date.now()) / 60_000).toBeGreaterThan(14.5);
      expect((await ask(reader.publicKey)).body).toEqual(first.body);
      const code = codeOfKey(reader.publicKey);
      expect((await page()).keys).toEqual({ state: 'waiting', code, askedAt: expect.any(String), expiresAt: first.body.expiresAt });

      const answer = await allow(code);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body.keys).toMatchObject({ state: 'sealed', code });
      const secrets = [ctx.env.ACCESS_TOKEN_SECRET, ctx.env.OTP_HMAC_SECRET, ctx.env.ADMIN_TOTP_KEY, ctx.env.SETTINGS_ENCRYPTION_KEY];
      for (const secret of secrets) {
        expect(JSON.stringify(answer.body)).not.toContain(secret);
        expect(await stored()).not.toContain(secret);
      }

      const sealed = await ask(reader.publicKey);
      expect(sealed.body).toEqual({ state: 'sealed', keys: expect.any(String) });
      const keys = JSON.parse(reader.open(sealed.body.keys, SERVER_KEYS_PURPOSE).toString('utf8')) as Record<string, string>;
      expect(keys).toEqual(siteKeys(ctx.env));
      expect(keys).toMatchObject({ ACCESS_TOKEN_SECRET: ctx.env.ACCESS_TOKEN_SECRET, SETTINGS_ENCRYPTION_KEY: ctx.env.SETTINGS_ENCRYPTION_KEY });
      expect(keys).not.toHaveProperty('DATABASE_URL');
      expect(() => newSealingKey().open(sealed.body.keys, SERVER_KEYS_PURPOSE)).toThrow();
      expect((await page()).keys).toMatchObject({ state: 'taken', code });
      // When the answer was lost on the way.
      expect((await ask(reader.publicKey)).body).toEqual(sealed.body);

      const written = await query<{ action: string; metadata: object }>(ctx.ownerUrl, "select action, metadata from app.audit_log where action like 'server_keys.%' order by id desc limit 2");
      expect(written.rows).toEqual([
        { action: 'server_keys.allowed', metadata: { server: 'host.example.test', code } },
        { action: 'server_keys.asked', metadata: { server: 'host.example.test', code } },
      ]);
      expect((await query(ctx.ownerUrl, "select 1 from audit.security_events where event = 'server_keys_allowed' and subject_id = $1", [ownerId])).rowCount).toBe(1);
      const minutes = await query<{ left: number }>(ctx.ownerUrl, "select extract(epoch from expires_at - now())::float8 / 60 as left from app.ephemeral where key = 'server-keys'");
      expect(minutes.rows[0]!.left).toBeLessThanOrEqual(5);
    });

    it('do not go without the code of the window and a new code of the authenticator app', async () => {
      const { publicKey } = newSealingKey();
      expect((await allow(codeOfKey(publicKey))).status).toBe(409);
      await ask(publicKey);
      const totp = await newTotp();
      expect((await allow(codeOfKey(newSealingKey().publicKey), totp)).status).toBe(409);
      const wrong = await allow(codeOfKey(publicKey), totp === '000000' ? '000001' : '000000');
      expect(wrong).toMatchObject({ status: 400, body: { error: { code: 'TOTP_INVALID' } } });
      expect((await ask(publicKey)).body.state).toBe('waiting');
      const failed = await query(ctx.ownerUrl, "select 1 from audit.security_events where event = 'admin_totp_failed' and details->>'context' = 'server_keys'");
      expect(failed.rowCount).toBe(1);
      // The code was not used up by a wrong try, and is by a right one.
      expect((await allow(codeOfKey(publicKey), totp)).status).toBe(200);
      const other = newSealingKey();
      await ask(other.publicKey);
      expect((await allow(codeOfKey(other.publicKey), totp)).body.error.code).toBe('TOTP_INVALID');
      for (let tries = 5; tries < 10; tries += 1) await allow(codeOfKey(other.publicKey), '000000');
      expect((await allow(codeOfKey(other.publicKey))).status).toBe(429);
      expect((await ask(other.publicKey)).body.state).toBe('waiting');
    });

    it('do not go after a no, also when it comes after the yes', async () => {
      const one = newSealingKey();
      await ask(one.publicKey);
      expect((await owner.del('/v1/admin/server-copies/keys')).body.keys).toMatchObject({ state: 'refused' });
      expect((await ask(one.publicKey)).body).toEqual({ state: 'refused' });
      expect((await allow(codeOfKey(one.publicKey))).status).toBe(409);

      const two = newSealingKey();
      expect((await ask(two.publicKey)).body.state).toBe('waiting');
      expect((await allow(codeOfKey(two.publicKey))).status).toBe(200);
      expect((await owner.del('/v1/admin/server-copies/keys')).body.keys).toMatchObject({ state: 'refused' });
      expect((await ask(two.publicKey)).body).toEqual({ state: 'refused' });
      expect(await stored()).not.toContain('"keys"');
    });

    it('are gone when their time is over, or another server is connected', async () => {
      const reader = newSealingKey();
      await ask(reader.publicKey);
      await allow(codeOfKey(reader.publicKey));
      await query(ctx.ownerUrl, "update app.ephemeral set expires_at = now() - interval '1 second' where key = 'server-keys'");
      expect((await page()).keys).toBeNull();
      expect((await ask(reader.publicKey)).body.state).toBe('waiting');
      await query(ctx.ownerUrl, 'delete from app.rate_counters');
      expect((await allow(codeOfKey(reader.publicKey))).status).toBe(200);
      await connect('another.example.test');
      expect((await page()).keys).toBeNull();
      expect((await ask(reader.publicKey)).body.state).toBe('waiting');
    });
  });
});

describe('copies on the owner’s server before the database update is run', () => {
  let ctx: IntegrationEnv;
  let app: NestFastifyApplication;

  beforeAll(async () => {
    ctx = await setupIntegrationEnv({}, { migrateThrough: '20261212120000' });
    app = await startApp(ctx.env);
  });

  afterAll(async () => {
    await app?.close();
    await ctx?.teardown();
  });

  it('says that the page is not available, and everything else works', async () => {
    const owner = await adminClient(app, await createTestAdmin(ctx, app, 'super_admin'));
    for (const answer of [await owner.get('/v1/admin/server-copies'), await owner.post('/v1/admin/server-copies'), await owner.post('/v1/admin/server-copies/connect'), await owner.del('/v1/admin/server-copies/connect')]) {
      expect(answer.status).toBe(503);
      expect(answer.body.error.code).toBe('FEATURE_UNAVAILABLE');
    }
    const call = (path: string, payload: object) => app.inject({ method: 'POST', url: `/v1/internal/copies/${path}`, headers: { [COPY_SERVER_HEADER]: 'x'.repeat(43) }, payload });
    expect((await call('next', {})).statusCode).toBe(404);
    expect((await call('connect', { code: '7K3M-9XQD-VT2P-B6WR', server: 'host' })).statusCode).toBe(404);
    expect((await owner.get('/v1/admin/monitoring')).status).toBe(200);
    expect((await owner.get('/v1/admin/stats')).status).toBe(200);
  });
});
