import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeEqual, sameUpdates, StructureError } from '../src/equal.js';
import { runMigrations } from '../src/index.js';
import { createSitePair, described, fill, type SideOfPair, type SitePair, updatesWithout } from './site-pair.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

/** D-76: an update that one database got arrives in the other by itself, as if somebody had run it there too. */
describe.runIf(enabled)('updates of the site go to the closed database (real Postgres)', () => {
  let pair: SitePair;

  async function bring(from: SideOfPair, to: SideOfPair, migrations = pair.migrations): Promise<string[]> {
    const [one, other] = [from.site(), to.site()];
    try {
      return await sameUpdates(await one.connection(), await other.connection(), migrations);
    } finally {
      await one.disconnect();
      await other.disconnect();
    }
  }
  const versions = async (side: SideOfPair) => (await side.owner.query<{ version: string }>('select version from app_meta.schema_migrations order by 1')).rows.map(({ version }) => version);

  beforeAll(async () => {
    // The one on the server has only the first two of them.
    pair = await createSitePair({ own: await updatesWithout(24) });
    await fill(pair.old.owner, { people: 5, messages: 3 });
  });

  afterAll(async () => {
    await pair?.drop();
  });

  it('runs none of them when one is missing here, or is another one', async () => {
    await expect(bring(pair.old, pair.own, await updatesWithout(1))).rejects.toThrow(/only in the first: update \d{14}_\w+, which this server does not know yet/);
    const changed = await mkdtemp(path.join(tmpdir(), 'bedo-updates-'));
    await cp(pair.migrations, changed, { recursive: true });
    await writeFile(path.join(changed, '20261021120000_store_review_account.sql'), 'select 1;');
    await expect(bring(pair.old, pair.own, changed)).rejects.toThrow('update 20261021120000_store_review_account is not the one that this server knows');
    await expect(bring(pair.old, pair.own, changed)).rejects.toBeInstanceOf(StructureError);
    expect(await versions(pair.own)).toHaveLength(2);
  });

  it('runs everything that is missing, and then the two are made in the same way, to the last function and right', async () => {
    const done = await bring(pair.old, pair.own);
    expect(done).toHaveLength(24);
    expect(done.at(-1)).toBe('20261224120000_server_copies');
    const [old, own] = [pair.old.site(), pair.own.site()];
    await makeEqual(await old.connection(), await own.connection());
    await Promise.all([old.disconnect(), own.disconnect()]);
    const all = await described(pair);
    expect(all.own).toEqual(all.old);
    expect(await bring(pair.old, pair.own)).toEqual([]);
  });

  it('stops at one that fails, and leaves nothing of it', async () => {
    const more = await mkdtemp(path.join(tmpdir(), 'bedo-updates-'));
    await cp(pair.migrations, more, { recursive: true });
    await writeFile(path.join(more, '20990101000000_one.sql'), 'create table app.one (id int primary key);');
    // It works only where these people are.
    await writeFile(path.join(more, '20990101000001_two.sql'), "create table app.two (id int primary key); select 1 / count(*) from app.users where phone = '+61400000001';");
    // An index that is made while the site goes on; nobody uses the closed database.
    await writeFile(path.join(more, '20990101000002_three.sql'), '-- bedo:no-transaction\ncreate index concurrently if not exists three on app.one (id);');
    await runMigrations({ connectionString: pair.old.temp.url, migrationsDir: more });
    await pair.own.owner.query("begin; set local session_replication_role = replica; delete from app.users where phone = '+61400000001'; commit");
    await expect(bring(pair.old, pair.own, more)).rejects.toThrow('division by zero');
    expect((await versions(pair.own)).slice(-2)).toEqual(['20261224120000', '20990101000000']);
    expect((await pair.own.owner.query("select to_regclass('app.one') is not null as one, to_regclass('app.two') is not null as two")).rows).toEqual([{ one: true, two: false }]);
    await pair.own.owner.query("insert into app.users (phone, name) values ('+61400000001', 'Again')");
    expect(await bring(pair.old, pair.own, more)).toEqual(['20990101000001_two', '20990101000002_three']);
    expect((await pair.own.owner.query("select indisvalid from pg_index where indexrelid = 'app.three'::regclass")).rows).toEqual([{ indisvalid: true }]);
  });

  it('runs nothing in a database that is open', async () => {
    await pair.old.owner.query("delete from app_meta.schema_migrations where version = '20990101000002'");
    const more = await mkdtemp(path.join(tmpdir(), 'bedo-updates-'));
    await cp(pair.migrations, more, { recursive: true });
    for (const [name, sql] of [
      ['20990101000000_one.sql', 'create table app.one (id int primary key);'],
      ['20990101000001_two.sql', "create table app.two (id int primary key); select 1 / count(*) from app.users where phone = '+61400000001';"],
      ['20990101000002_three.sql', '-- bedo:no-transaction\ncreate index concurrently if not exists three on app.one (id);'],
    ] as const) await writeFile(path.join(more, name), sql);
    await expect(bring(pair.own, pair.old, more)).rejects.toThrow('This database is open: the site works with it');
    // And the site itself may not run one.
    expect((await pair.old.owner.query("select count(*)::int as n from pg_proc where pronamespace = 'bedo_move'::regnamespace and proname = 'run_update' and has_function_privilege('public', oid, 'execute')")).rows).toEqual([{ n: 0 }]);
  });
});
