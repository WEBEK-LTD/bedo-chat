import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { type Equality, makeEqual, StructureError } from '../src/equal.js';
import { addEveryType, contentOf, createSitePair, described, fill, type SideOfPair, type SitePair } from './site-pair.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

/** D-76: what the one database has arrives in the other, all of it and nothing else, and only what is different travels. */
describe.runIf(enabled)('two databases of the site are made equal (real Postgres)', () => {
  let pair: SitePair;

  async function equal(): Promise<Equality> {
    const [old, own] = [pair.old.site(), pair.own.site()];
    try {
      return await makeEqual(await old.connection(), await own.connection());
    } finally {
      await old.disconnect();
      await own.disconnect();
    }
  }
  const changesOf = ({ changes }: Equality) => Object.fromEntries(changes.map(({ table, removed, added }) => [table, `${removed} out, ${added} in`]));
  const same = async () => {
    const { old, own } = await described(pair);
    expect(own).toEqual(old);
  };
  const written = async () => (await pair.own.owner.query<{ id: string }>('select pg_current_xact_id() as id')).rows[0]!.id;

  beforeAll(async () => {
    pair = await createSitePair();
    await fill(pair.old.owner);
    await addEveryType(pair);
  });

  afterAll(async () => {
    await pair?.drop();
  });

  it('fills an empty one, with every value of every type as it was', async () => {
    const before = Date.now();
    const equality = await equal();
    expect(equality.tables).toBeGreaterThan(75);
    expect(equality.rows).toBeGreaterThan(7000);
    expect(equality.asOf.getTime()).toBeGreaterThan(before - 5000);
    expect(changesOf(equality)).toMatchObject({ 'app.users': '0 out, 60 in', 'app.messages': '0 out, 200 in', 'app.every_type': '0 out, 6 in', 'app.without_key': '0 out, 4 in', 'app.site_checks': '0 out, 3000 in' });
    await same();
    // And read again as the site does: the columns that the database computes are there, and the text is the text.
    const values = 'select t::text as line, twice, "some"::text from app.every_type t order by "The key"';
    expect((await pair.own.owner.query(values)).rows).toEqual((await pair.old.owner.query(values)).rows);
    const words = "select count(*)::int as found from app.messages where search_vector is not null and text like '%apostrophes''%'";
    expect((await pair.own.owner.query(words)).rows).toEqual([{ found: 200 }]);
  });

  it('writes nothing when nothing is different', async () => {
    const { changes } = await equal();
    expect(changes).toEqual([]);
    await same();
  });

  it('says how long the databases worked, without the way to them', async () => {
    const [old, own] = [pair.old.site(), pair.own.site()];
    const [from, to] = [await old.connection(), await own.connection()];
    const query = from.query.bind(from);
    from.query = (async (...given: Parameters<typeof query>) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return query(...given);
    }) as typeof from.query;
    try {
      const { milliseconds } = await makeEqual(from, to);
      expect(milliseconds).toBeGreaterThan(0);
      expect(milliseconds).toBeLessThan(400);
    } finally {
      await old.disconnect();
      await own.disconnect();
    }
  });

  describe('after the site has worked', () => {
    beforeEach(async () => {
      await equal();
    });

    it('replaces the rows that are different and touches no other', async () => {
      const mark = await written();
      await pair.old.owner.query(`
        update app.users set name = 'Someone else' where phone in ('+61400000007', '+61400000008');
        insert into app.users (phone, name) values ('+61499999999', 'New');
        delete from app.update_log where seq = 3 and user_id in (select id from app.users where name <> 'New' order by id limit 5);
        update app.update_log set data = '{}' where seq = 60 and user_id = (select id from app.users where name <> 'New' order by id limit 1);
        insert into app.site_checks (kind, ok, database_ms) select 'heartbeat', true, n from generate_series(1, 7) n;
        update app.every_type set words = null where "The key" = 'nothing';
        update app.every_type set words = '' where "The key" = 'nothing';
        delete from app.without_key where line = '';
        delete from app.rate_events`);
      const equality = await equal();
      expect(changesOf(equality)).toEqual({
        'app.users': '2 out, 3 in',
        'app.update_log': '6 out, 1 in',
        'app.site_checks': '0 out, 7 in',
        'app.every_type': '1 out, 1 in',
        'app.without_key': '1 out, 0 in',
        'app.rate_events': '90 out, 0 in',
      });
      await same();
      const { rows } = await pair.own.owner.query<{ touched: number }>('select count(*)::int as touched from app.update_log where xmin::text::bigint > $1', [mark]);
      expect(rows).toEqual([{ touched: 1 }]);
    });

    it('lets a value go from one row to another, also a unique one', async () => {
      await pair.old.owner.query(`
        update app.users set username = null where phone = '+61400000010';
        update app.users set username = 'Student_10' where phone = '+61400000011'`);
      expect(changesOf(await equal())).toEqual({ 'app.users': '2 out, 2 in' });
      await same();
    });

    it('takes over the counters, also those that count on without a new row', async () => {
      await pair.old.owner.query("select nextval('app.site_checks_id_seq'), nextval('app.site_checks_id_seq')");
      expect((await equal()).changes).toEqual([]);
      const stand = 'select last::text, called from bedo_move.counters() order by counter::text';
      expect((await pair.own.owner.query(stand)).rows).toEqual((await pair.old.owner.query(stand)).rows);
      await pair.old.owner.query("insert into app.site_checks (kind, ok) values ('heartbeat', true)");
      expect(changesOf(await equal())).toEqual({ 'app.site_checks': '0 out, 1 in' });
    });

    it('takes what was there at one moment while the site goes on writing', async () => {
      const site = new pg.Client({ connectionString: pair.old.apiUrl });
      await site.connect();
      let writing = true;
      let rounds = 0;
      const writer = (async () => {
        while (writing) {
          // Always both or none.
          await site.query('begin');
          await site.query("update app.user_sync_state set last_seq = last_seq + 1 where user_id = (select id from app.users where phone = '+61400000001')");
          await site.query("insert into app.update_log (user_id, seq, kind, data) select user_id, last_seq, 'message.new', '{}' from app.user_sync_state where user_id = (select id from app.users where phone = '+61400000001')");
          await site.query('commit');
          rounds += 1;
        }
      })();
      try {
        for (let round = 0; round < 6; round += 1) {
          const before = rounds;
          const { asOf } = await equal();
          expect(rounds).toBeGreaterThan(before);
          const { rows } = await pair.own.owner.query<{ whole: boolean; late: number }>(`
            select s.last_seq = (select max(seq) from app.update_log u where u.user_id = s.user_id) as whole,
              (select count(*)::int from app.update_log where created_at > $1::timestamptz + interval '50 milliseconds') as late
            from app.user_sync_state s where user_id = (select id from app.users where phone = '+61400000001')`, [asOf]);
          expect(rows).toEqual([{ whole: true, late: 0 }]);
        }
      } finally {
        writing = false;
        await writer;
        await site.end();
      }
      await equal();
      await same();
    });

    it('makes the months that the site has made meanwhile, and does not mind one more', async () => {
      const months = async (side: SideOfPair) =>
        (await side.owner.query<{ months: string[] }>("select array_agg(line order by line) as months from bedo_move.structure() line where line like 'month %'")).rows[0]!.months;
      const before = await months(pair.own);
      await pair.old.owner.query('select app.ensure_message_partitions(6)');
      expect((await equal()).changes).toEqual([]);
      const after = await months(pair.own);
      expect(after).toEqual(await months(pair.old));
      expect(after.length).toBeGreaterThan(before.length);
      await pair.own.owner.query('select app.ensure_message_partitions(7)');
      expect((await equal()).changes).toEqual([]);
      expect(await months(pair.own)).toHaveLength(after.length + 1);
      await pair.old.owner.query('select app.ensure_message_partitions(7)');
      await same();
    });
  });

  it.each([
    ['a new column', 'alter table app.users add column shoe_size int', 'alter table app.users drop column shoe_size', 'only in the first: table app.users'],
    ['another type', 'alter table app.site_checks alter column database_ms type double precision', 'alter table app.site_checks alter column database_ms type real', 'only in the second: table app.site_checks'],
    ['a new table', 'create table app.more (id int primary key)', 'drop table app.more', 'only in the first: table app.more'],
    ['an update that was not run here', "insert into app_meta.schema_migrations (version, name, checksum) values ('20990101000000', 'later', repeat('a', 64))", "delete from app_meta.schema_migrations where version = '20990101000000'", 'only in the first: update 20990101000000'],
  ])('refuses databases that are not made in the same way: %s', async (_what, change, back, said) => {
    await equal();
    const before = (await described(pair)).own;
    await pair.old.owner.query("update app.users set name = 'Changed' where phone = '+61400000001'");
    await pair.old.owner.query(change);
    try {
      const attempt = equal();
      await expect(attempt).rejects.toThrow(StructureError);
      await expect(attempt).rejects.toThrow(said);
      expect((await described(pair)).own).toEqual(before);
    } finally {
      await pair.old.owner.query(back);
    }
    await pair.old.owner.query('vacuum full app.users');
    await equal();
    await same();
  });

  it('writes nothing into a database that is open', async () => {
    await pair.old.owner.query("update app.users set name = 'Once more' where phone = '+61400000001'");
    await equal();
    await pair.own.owner.query('select bedo_move.open(true)');
    const before = (await described(pair)).own;
    try {
      await pair.old.owner.query("update app.users set name = 'And again' where phone = '+61400000001'");
      await expect(equal()).rejects.toThrow('This database is open: only the site writes into it');
      expect((await described(pair)).own).toEqual(before);
    } finally {
      await pair.own.owner.query('select bedo_move.close(60, gen_random_uuid())');
      await pair.own.owner.query('select bedo_move.stay_closed()');
    }
    await equal();
    await same();
  });

  it('leaves the other one as it was when it is cut off, at any moment', async () => {
    await equal();
    for (let cut = 0; cut < 40; cut += 1) {
      await pair.old.owner.query("update app.users set bio = 'round ' || $1 where phone < '+61400000030'", [String(cut)]);
      const before = await contentOf(pair.own);
      const [old, own] = [pair.old.site(), pair.own.site()];
      const [from, to] = [await old.connection(), await own.connection()];
      // The program ends after so many queries, without a word.
      let left = cut;
      for (const client of [from, to]) {
        const query = client.query.bind(client);
        client.query = ((...given: Parameters<typeof query>) => {
          if (left <= 0) {
            (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
            return Promise.reject(new Error('cut off'));
          }
          left -= 1;
          return query(...given);
        }) as typeof client.query;
      }
      const outcome = await makeEqual(from, to).then(
        () => 'done',
        () => 'cut off',
      );
      await old.disconnect();
      await own.disconnect();
      if (outcome === 'done') {
        await same();
        expect(cut).toBeGreaterThan(10);
        return;
      }
      expect(await contentOf(pair.own)).toBe(before);
    }
    throw new Error('It never came to its end');
  });
});
