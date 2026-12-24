import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { defaultMigrationsDir, runMigrations } from '../src/index.js';
import { SiteDatabase } from '../src/move.js';
import { createTempDatabase, type TempDatabase } from './temp-database.js';

const file = (name: string): Promise<string> => readFile(fileURLToPath(new URL(`../../../${name}`, import.meta.url)), 'utf8');

/** One of the two databases, with users of its own: in a real one they are called bedo_api and bedo_copy. */
export interface SideOfPair {
  temp: TempDatabase;
  /** As the owner of the database. */
  owner: pg.Client;
  /** How the site signs in, and how the server does. */
  apiUrl: string;
  copyUrl: string;
  /** A new object each time, as every run of the server's program has one. */
  site(name?: string): SiteDatabase;
}

export interface SitePair {
  old: SideOfPair;
  own: SideOfPair;
  /** deploy/server/compare.sql */
  compare: string;
  /** supabase/migrations */
  migrations: string;
  drop(): Promise<void>;
}

const folders: string[] = [];

/** The site's updates without the newest ones, in a folder that goes away with the pair (SitePair.drop). */
export async function updatesWithout(newest: number): Promise<string> {
  const all = defaultMigrationsDir();
  const folder = await mkdtemp(path.join(tmpdir(), 'bedo-updates-'));
  folders.push(folder);
  const names = (await readdir(all)).toSorted();
  for (const name of names.slice(0, names.length - newest)) await copyFile(path.join(all, name), path.join(folder, name));
  return folder;
}

/**
 * D-76: the old database, which is open, and the one on the server, which is closed and empty. Both are made from the
 * migrations and have docs/owner-sql/site-move-functions.sql. `updates`: another folder for one of them.
 */
export async function createSitePair(updates: { old?: string; own?: string } = {}): Promise<SitePair> {
  const [functions, compare] = await Promise.all([file('docs/owner-sql/site-move-functions.sql'), file('deploy/server/compare.sql')]);
  const roles: string[] = [];

  const side = async (what: 'old' | 'own', open: boolean): Promise<SideOfPair> => {
    const temp = await createTempDatabase();
    await runMigrations({ connectionString: temp.url, migrationsDir: updates[what] ?? defaultMigrationsDir() });
    const owner = new pg.Client({ connectionString: temp.url });
    await owner.connect();
    const mark = `${what}_${randomBytes(4).toString('hex')}`;
    const [api, copy] = [`bedo_api_${mark}`, `bedo_copy_${mark}`];
    roles.push(api, copy);
    await owner.query(`create role ${api} login password 'x'; create role ${copy} login bypassrls password 'x'; grant pg_read_all_data to ${copy}; alter role ${copy} set default_transaction_read_only = on`);
    if (open) await owner.query(`grant bedo_runtime to ${api}`);
    await owner.query(functions.replaceAll('bedo_api', api).replaceAll('bedo_copy', copy));
    const urlFor = (user: string): string => {
      const url = new URL(temp.url);
      url.username = user;
      url.password = 'x';
      return url.toString();
    };
    return { temp, owner, apiUrl: urlFor(api), copyUrl: urlFor(copy), site: (name = what) => new SiteDatabase(name, { connectionString: urlFor(copy) }, { onServer: what === 'own' }) };
  };

  const [old, own] = [await side('old', true), await side('own', false)];
  return {
    old,
    own,
    compare,
    migrations: defaultMigrationsDir(),
    async drop() {
      for (const { owner, temp } of [old, own]) {
        await owner.end();
        await temp.drop();
      }
      const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
      await admin.connect();
      for (const role of roles) await admin.query(`drop role if exists ${role}`);
      await admin.end();
      for (const folder of folders.splice(0)) await rm(folder, { recursive: true });
    },
  };
}

/**
 * A copy of everything on this side's disk as it is now, as a hosting company makes one of a whole server. What it gives
 * back puts it in the place of what is there then.
 */
export async function imageOf(side: SideOfPair): Promise<() => Promise<void>> {
  const name = new URL(side.temp.url).pathname.slice(1);
  const alone = async (...statements: string[]) => {
    await side.owner.end();
    const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.connect();
    try {
      await admin.query('select pg_terminate_backend(pid, 5000) from pg_stat_activity where datname = $1', [name]);
      for (const statement of statements) await admin.query(statement);
    } finally {
      await admin.end();
    }
    side.owner = new pg.Client({ connectionString: side.temp.url });
    await side.owner.connect();
  };
  await alone(`create database ${name}_image template ${name}`);
  return () => alone(`drop database ${name}`, `alter database ${name}_image rename to ${name}`);
}

/** People, chats and messages of three months, records of the site itself, and a table with a value of every type. */
export async function fill(owner: pg.Client, { people = 60, messages = 40 } = {}): Promise<void> {
  await owner.query(`
    do $$ declare month date; begin
      foreach month in array array[date '2026-10-01', '2026-11-01', '2026-12-01'] loop
        if to_regclass('app.messages_' || to_char(month, 'YYYY_MM')) is null then
          execute format('create table app.%I partition of app.messages for values from (%L) to (%L)', 'messages_' || to_char(month, 'YYYY_MM'),
            app.message_partition_bound(month), app.message_partition_bound((month + interval '1 month')::date));
        end if;
      end loop;
    end $$`);
  await owner.query(`
    insert into app.users (phone, name, username, bio)
    select '+6140' || lpad(n::text, 7, '0'), case n % 3 when 0 then 'طالب ' || n when 1 then 'Student ' || n else 'Zoë "Müller" \\ ' || n end,
      case when n % 2 = 0 then 'Student_' || n end, case n % 5 when 0 then '📚 مذاكرة' when 1 then '' end
    from generate_series(1, ${people}) n;
    insert into app.conversations (type, created_by, title, last_seq)
    select 'group', (select id from app.users order by phone limit 1), 'Group (' || n || ', "x")', 0 from generate_series(1, 5) n;
    insert into app.conversation_members (conversation_id, user_id, role) select c.id, u.id, 'member' from app.conversations c, app.users u;
    insert into app.messages (id, conversation_id, seq, sender_id, client_id, text, created_at)
    select overlay(lpad(to_hex((extract(epoch from at) * 1000)::bigint), 12, '0') || md5(random()::text) placing '7' from 13 for 1)::char(32)::uuid, c.id, n,
      (select id from app.users where phone = '+6140' || lpad((1 + n % ${people})::text, 7, '0')), gen_random_uuid(), 'رسالة رقم ' || n || E' 🎓\\nline two, with (brackets), "quotes", \\\\ and ''apostrophes''', at
    from app.conversations c, generate_series(1, ${messages}) n, lateral (select timestamptz '2026-10-05 08:00:00.123456+00' + n * interval '40 hours' as at) t;
    update app.conversations set last_seq = ${messages}, last_message_at = now();
    insert into app.update_log (user_id, seq, kind, data) select u.id, n, 'message.new', jsonb_build_object('n', n, 'text', 'تحديث "x"') from app.users u, generate_series(1, 60) n;
    insert into app.user_sync_state (user_id, last_seq) select user_id, max(seq) from app.update_log group by user_id;
    insert into app.site_checks (kind, ok, database_ms, checked_at) select 'heartbeat', true, random() * 9, now() - n * interval '1 minute' from generate_series(1, 3000) n;
    insert into app.rate_events (bucket, at) select 'b' || n % 7, now() - n * interval '1.5 seconds' from generate_series(1, 90) n;
  `);
}

/** Both sides get it: a table that has every kind of column and of value, and columns that need care. */
export async function addEveryType(pair: SitePair): Promise<void> {
  for (const { owner } of [pair.old, pair.own]) {
    await owner.query(`
      create table app.every_type (
        gone text, "The key" text not null, number bigint generated always as identity, also_gone int, part smallint not null,
        yes boolean, small smallint, middle integer, big bigint, exact numeric, half real, whole double precision, words text, fold extensions.citext,
        at timestamptz, day date, long interval, net inet, body jsonb, plain json, "some" text[], numbers smallint[], ids uuid[], bytes bytea, tx xid8,
        twice text generated always as (words || words) stored, primary key (part, "The key"));
      alter table app.every_type drop column gone, drop column also_gone;
      create table app.without_key (line text, at timestamptz);
      grant select, insert, update, delete on app.every_type, app.without_key to bedo_runtime`);
  }
  await pair.old.owner.query(`
    insert into app.every_type ("The key", part, yes, small, middle, big, exact, half, whole, words, fold, at, day, long, net, body, plain, "some", numbers, ids, bytes, tx) values
      ('nothing', 1, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null),
      ('empty', 1, false, 0, 0, 0, 0, 0, 0, '', '', 'epoch', 'epoch', '0', '::', '{}', '{}', '{}', '{}', '{}', '', '3'),
      ('the most', 2, true, 32767, 2147483647, 9223372036854775807, 123456789012345678901234567890.123456789, 'Infinity', 1.7976931348623157e308, repeat('ض', 9000), 'MiXeD', 'infinity', 'infinity', '178000000 years', '255.255.255.255/32', '[1e400]', '[ 1 ]', array[null, 'null', '', '"', '\\', '{}', ','], '{32767,null}', array[gen_random_uuid(), null], '\\x00ff5c22', '18446744073709551615'),
      ('the least', 2, true, -32768, -2147483648, -9223372036854775808, -0.000000000000000000001, 1.1754944e-38, 5e-324, E'\\n\\t\\r', E'a\\\\"b', '4713-01-01 00:00:00+00 BC', '4713-01-01 BC', '-1 year 2 mons -3 days 04:05:06.789', 'fe80::1/64', '{"a":"\\\\ \\" \\u0001 ض"}', '{"b":  1,"b":2}', '{{a,b},{c,d}}', '[0:1]={1,2}', null, '\\x', '1'),
      ('not a number', 3, true, 1, 1, 1, 'NaN', 'NaN', '-0', 'null', 'NULL', '2026-12-24 18:00:00.000001+02', '2026-02-28', '1 microsecond', '10.0.0.0/8', 'null', 'null', null, null, null, null, null),
      (E'(a,"b")\\\\', 3, true, 1, 1, 1, 1.10, 0.1, 0.1, '(,)', '👩‍🎓', '1999-12-31 23:59:59.999999+00', '1999-12-31', '1.5 hours', '::1', '1.10', '1.10', '{"a b",c}', '{}', '{}', '\\x28', '7')`);
  await pair.old.owner.query(`insert into app.without_key values ('twice', '2026-12-24 10:00+00'), ('twice', '2026-12-24 10:00+00'), (null, null), ('', '2026-07-01 00:00:00.5+00')`);
}

export async function described(pair: SitePair): Promise<{ old: string[]; own: string[] }> {
  const [old, own] = [pair.old.site(), pair.own.site()];
  try {
    return { old: await old.describe(pair.compare), own: await own.describe(pair.compare) };
  } finally {
    await old.disconnect();
    await own.disconnect();
  }
}

/** What is in one of them, in one line that is made faster than the description. */
export async function contentOf({ owner }: SideOfPair): Promise<string> {
  const { rows } = await owner.query<{ content: string }>(
    "select md5(string_agg(t.target || coalesce(s.sum, '-'), ' ' order by t.target::text)) as content from bedo_move.tables() t left join lateral bedo_move.sums(t.target, 1) s on true",
  );
  return rows[0]!.content;
}
