import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, type DbHandle, defaultMigrationsDir, isDatabaseClosed, runMigrations } from '../src/index.js';
import { createTempDatabase, type TempDatabase } from './temp-database.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

/** D-76: a database is closed by taking away what the API's user may do in it. */
describe.runIf(enabled)('a closed database (D-76)', () => {
  const user = `bedo_closed_${randomBytes(4).toString('hex')}`;
  let temp: TempDatabase;
  let owner: pg.Client;
  let handle: DbHandle;
  const onClosed = vi.fn();

  beforeAll(async () => {
    temp = await createTempDatabase();
    await runMigrations({ connectionString: temp.url, migrationsDir: defaultMigrationsDir() });
    owner = new pg.Client({ connectionString: temp.url });
    await owner.connect();
    await owner.query(`create role ${user} login password 'x' in role bedo_runtime`);
    const url = new URL(temp.url);
    url.username = user;
    url.password = 'x';
    handle = createDb({ connectionString: url.toString(), poolMax: 2, onClosed });
  });

  afterAll(async () => {
    await handle?.db.destroy();
    await owner?.end();
    await temp?.drop();
    const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`drop role if exists ${user}`);
    await admin.end();
  });

  const settings = () => handle.db.selectFrom('app.access_settings').select('signup_mode').execute();

  it('is told from every other error', async () => {
    await handle.ping(1_000);
    expect(await settings()).toHaveLength(1);
    const statements = [
      sql`select * from app.a_table_that_is_not_there`,
      sql`select * from elsewhere.anything`,
      // Not allowed to the API at any time: this says nothing about the database.
      sql`select * from pg_authid`,
      sql`delete from audit.account_events`,
      sql`select 1 / 0`,
    ];
    for (const statement of statements) await expect(statement.execute(handle.db)).rejects.toSatisfy((error) => error instanceof pg.DatabaseError && !isDatabaseClosed(error));
    expect(onClosed).not.toHaveBeenCalled();
  });

  it('refuses every statement at once, also on connections that are open, and says so', async () => {
    await owner.query(`revoke bedo_runtime from ${user}`);
    for (const attempt of [settings, () => sql`select app.uuid_v7()`.execute(handle.db), () => sql`update app.access_settings set signup_mode = 'open'`.execute(handle.db)]) {
      onClosed.mockClear();
      await expect(attempt()).rejects.toSatisfy(isDatabaseClosed);
      expect(onClosed).toHaveBeenCalledTimes(1);
    }
    onClosed.mockClear();
    await expect(handle.db.transaction().execute((transaction) => transaction.selectFrom('app.users').select('id').execute())).rejects.toSatisfy(isDatabaseClosed);
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it('is not ready while it is closed, and is again afterwards', async () => {
    onClosed.mockClear();
    await expect(handle.ping(1_000)).rejects.toThrow('The database is closed for this program');
    expect(onClosed).toHaveBeenCalledTimes(1);
    await owner.query(`grant bedo_runtime to ${user}`);
    await handle.ping(1_000);
    expect(await settings()).toHaveLength(1);
  });
});
