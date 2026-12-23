import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, runMigrations } from '../src/index.js';
import { createTempDatabase, type TempDatabase } from './temp-database.js';

/**
 * D-72, migration 20261224120000: the connected server and its copies. The API's role can do what the dashboard and the
 * server need and nothing more, one copy is open at a time, and a copy's row always says how it ended.
 */
describe('copies on the owner’s server (real Postgres)', () => {
  let database: TempDatabase;
  let runtimeUrl: string;
  let adminId: string;
  const login = `bedo_test_rt_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');

  async function q<T extends pg.QueryResultRow = pg.QueryResultRow>(url: string, sql: string, params: unknown[] = []) {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return await client.query<T>(sql, params);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    database = await createTempDatabase();
    await runMigrations({ connectionString: database.url, migrationsDir: defaultMigrationsDir() });
    await q(process.env.TEST_DATABASE_URL!, `create role ${login} login password '${password}' in role bedo_runtime`);
    const url = new URL(database.url);
    url.username = login;
    url.password = password;
    runtimeUrl = url.toString();
    const admin = await q<{ id: string }>(database.url, "insert into app.admin_accounts (phone, name, role) values ('+201200000001', 'Owner', 'super_admin') returning id");
    adminId = admin.rows[0]!.id;
  });

  afterAll(async () => {
    await database?.drop();
    await q(process.env.TEST_DATABASE_URL!, `drop role if exists ${login}`);
  });

  it('starts with no server and no copies', async () => {
    const server = await q(runtimeUrl, 'select code_hash, token_hash, name, last_seen_at from app.copy_server');
    expect(server.rows).toEqual([{ code_hash: null, token_hash: null, name: null, last_seen_at: null }]);
    expect((await q(runtimeUrl, 'select 1 from app.server_copies')).rowCount).toBe(0);
  });

  it('keeps the one row of the server, whole or empty', async () => {
    const hash = 'a'.repeat(64);
    await expect(q(runtimeUrl, 'update app.copy_server set code_hash = $1', [hash])).rejects.toThrow(/copy_server_code/);
    await expect(q(runtimeUrl, 'update app.copy_server set token_hash = $1, connected_at = now()', [hash])).rejects.toThrow(/copy_server_token/);
    await expect(q(runtimeUrl, "update app.copy_server set code_hash = 'the code itself', code_expires_at = now(), code_by = $1", [adminId])).rejects.toThrow(/check/);
    await q(runtimeUrl, "update app.copy_server set code_hash = $1, code_expires_at = now() + interval '15 minutes', code_by = $2", [hash, adminId]);
    await q(
      runtimeUrl,
      "update app.copy_server set code_hash = null, code_expires_at = null, code_by = null, token_hash = $1, name = 'host.example.test', connected_by = $2, connected_at = now(), last_seen_at = now()",
      [hash, adminId],
    );
    await expect(q(runtimeUrl, 'insert into app.copy_server (id) values (true)')).rejects.toThrow(/permission denied/);
    await expect(q(runtimeUrl, 'delete from app.copy_server')).rejects.toThrow(/permission denied/);
    await expect(q(database.url, 'delete from app.copy_server')).rejects.toThrow();
    await expect(q(database.url, 'truncate app.copy_server')).rejects.toThrow();
  });

  it('has one copy waiting or running at a time', async () => {
    await q(runtimeUrl, "insert into app.server_copies (state, requested_by) values ('waiting', $1)", [adminId]);
    await expect(q(runtimeUrl, "insert into app.server_copies (state, requested_by) values ('waiting', $1)", [adminId])).rejects.toThrow(/server_copies_one_open/);
    await expect(q(runtimeUrl, "insert into app.server_copies (state, attempt, started_at) values ('running', '20261224_010203', now())")).rejects.toThrow(/server_copies_one_open/);
    await q(runtimeUrl, "update app.server_copies set state = 'running', attempt = '20261224_010203', started_at = now(), step = 'reading' where state = 'waiting'");
    await expect(q(runtimeUrl, "insert into app.server_copies (state, requested_by) values ('waiting', $1)", [adminId])).rejects.toThrow(/server_copies_one_open/);
    // What ended meanwhile (the server tells it later) can always be added.
    await q(runtimeUrl, "insert into app.server_copies (state, attempt, started_at, finished_at, reason) values ('failed', '20261223_010203', now(), now(), 'cut off')");
    await q(runtimeUrl, "update app.server_copies set state = 'complete', finished_at = now(), step = null, table_count = 77, row_count = 146705 where state = 'running'");
    await q(runtimeUrl, "insert into app.server_copies (state, requested_by) values ('waiting', $1)", [adminId]);
  });

  it('says how every copy ended, once for each attempt', async () => {
    const add = (columns: string, values: string) => q(runtimeUrl, `insert into app.server_copies (${columns}) values (${values})`);
    await expect(add('state, attempt, started_at', "'complete', '20261220_010203', now()")).rejects.toThrow(/server_copies_ended/);
    await expect(add('state, attempt, started_at, finished_at', "'failed', '20261220_010203', now(), now()")).rejects.toThrow(/server_copies_reason/);
    await expect(add('state, finished_at', "'complete', now()")).rejects.toThrow(/server_copies_begun/);
    await expect(add('state, attempt, started_at, finished_at', "'complete', 'yesterday', now(), now()")).rejects.toThrow(/check/);
    await expect(add('state, attempt, started_at, finished_at', "'complete', '20261223_010203', now(), now()")).rejects.toThrow(/duplicate key/);
  });

  it('never lets the API delete a copy or change who asked for it', async () => {
    await expect(q(runtimeUrl, 'delete from app.server_copies')).rejects.toThrow(/permission denied/);
    await expect(q(runtimeUrl, 'update app.server_copies set requested_by = null')).rejects.toThrow(/permission denied/);
    await expect(q(runtimeUrl, 'update app.server_copies set requested_at = now()')).rejects.toThrow(/permission denied/);
  });

  it('counts the stored files for the API, which cannot read the list itself', async () => {
    const count = async () => (await q(runtimeUrl, 'select files::int, bytes::int from app.stored_files()')).rows;
    expect(await count()).toEqual([{ files: 0, bytes: 0 }]);
    // As at Supabase: a table of another schema, with row level security on and nothing for the API's role.
    await q(
      database.url,
      `create schema storage;
       create table storage.objects (bucket_id text, name text, metadata jsonb);
       alter table storage.objects enable row level security;
       insert into storage.objects values ('chat-media', 'a', '{"size": 1000}'), ('stickers', 'b', '{"size": 24}'), ('stickers', 'being uploaded', null)`,
    );
    expect(await count()).toEqual([{ files: 3, bytes: 1024 }]);
    await expect(q(runtimeUrl, 'select name from storage.objects')).rejects.toThrow(/permission denied/);
  });
});
