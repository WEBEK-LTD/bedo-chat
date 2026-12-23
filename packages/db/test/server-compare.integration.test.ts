import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir, runMigrations } from '../src/index.js';
import { createTempDatabase, type TempDatabase } from './temp-database.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const COMPARE = fileURLToPath(new URL('../../../deploy/server/compare.sql', import.meta.url));

/**
 * deploy/server/compare.sql (D-71) decides whether a copy of the database is accepted. Every kind of difference has to
 * show in its answer, in the line of what is different and in no other one.
 */
describe.runIf(enabled)('the comparison of the server\'s copies (real Postgres)', () => {
  let database: TempDatabase;
  let client: pg.Client;
  let compare: string;

  async function lines(): Promise<string[]> {
    const results = (await client.query(compare)) as unknown as pg.QueryResult<{ line: string }>[];
    return (results.at(-1)?.rows ?? []).map((row) => row.line);
  }

  /** Which lines are different while `change` is in place, without their numbers; the change is taken back afterwards. */
  async function differenceOf(change: string): Promise<string[]> {
    const before = await lines();
    await client.query('begin');
    try {
      await client.query(change);
      const after = await lines();
      return after.filter((line) => !before.includes(line)).map((line) => line.replace(/( \d+)?( [0-9a-f]{32}| -| true| false)?$/, ''));
    } finally {
      await client.query('rollback');
    }
  }

  beforeAll(async () => {
    compare = await readFile(COMPARE, 'utf8');
    database = await createTempDatabase();
    await runMigrations({ connectionString: database.url, migrationsDir: defaultMigrationsDir() });
    client = new pg.Client({ connectionString: database.url });
    await client.connect();
    await client.query(`insert into app.users (phone, name, bio) values ('+61400000001', 'طالب', '📚'), ('+61400000002', 'Zoë', null)`);
  });

  afterAll(async () => {
    await client?.end();
    await database?.drop();
  });

  it('has one line for every table and every counter, and only reads', async () => {
    const { rows } = await client.query<{ kind: string; name: string }>(
      `select case c.relkind when 'S' then 'sequence' else 'table' end as kind, n.nspname || '.' || c.relname as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('app', 'audit', 'app_meta') and c.relkind in ('r', 'p', 'S') and not c.relispartition`,
    );
    await client.query('begin transaction isolation level repeatable read, read only');
    const answer = await lines();
    await client.query('commit');
    expect(rows.length).toBeGreaterThan(80);
    expect(answer.filter((line) => /^(table|sequence) /.test(line)).map((line) => line.split(' ').slice(0, 2).join(' ')).sort())
      .toEqual(rows.map((row) => `${row.kind} ${row.name}`).sort());
    expect(answer.find((line) => line.startsWith('table app.users '))).toMatch(/^table app\.users 2 [0-9a-f]{32}$/);
    expect(answer).toContain('tables of the site in other schemas 0');
    expect(answer).toContain('large objects 0');
    expect(await lines()).toEqual(answer);
  });

  it.each([
    ['one letter', `update app.users set name = 'طالبة' where phone = '+61400000001'`, ['table app.users']],
    ['an empty text instead of none', `update app.users set bio = '' where phone = '+61400000002'`, ['table app.users']],
    ['two values swapped', `update app.users set name = case name when 'Zoë' then 'طالب' else 'Zoë' end`, ['table app.users']],
    ['a counter', `select nextval('app.audit_log_id_seq')`, ['sequence app.audit_log_id_seq']],
    ['a default', `alter table app.users alter column bio set default 'x'`, ['columns']],
    ['a check', `alter table app.users add constraint one_more check (name <> 'x')`, ['constraints']],
    ['a trigger that is switched off', `alter table app.audit_log disable trigger user`, ['triggers']],
    ['a right on one column', `grant references (id) on app.users to bedo_runtime`, ['rights']],
    ['row security', `alter table app.users enable row level security`, ['relations']],
    ['a table of the site elsewhere', `create schema later; create table later.things (id int)`, ['tables of the site in other schemas']],
  ])('shows %s', async (_what, change, expected) => {
    expect(await differenceOf(change)).toEqual(expected);
  });
});
