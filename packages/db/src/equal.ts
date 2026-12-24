import type pg from 'pg';
import { readMigrationFiles } from './migrator.js';

/**
 * D-76: gives a closed database of the site exactly what the other one has. Only what is different travels, so the last
 * step of a move takes seconds, and the database that is kept as a reserve can be brought up to date every few minutes.
 *
 * Everything is read in one snapshot of the one database and written in one transaction of the other, which ends only
 * when every table of both has the same fingerprint. Whatever happens on the way, the other one is as it was before.
 * What is done in the databases themselves is in docs/owner-sql/site-move-functions.sql.
 */

export interface TableChange {
  table: string;
  removed: number;
  added: number;
}

export interface Equality {
  /** How many tables and rows both of them have now. */
  tables: number;
  rows: number;
  /** The tables that were different. A row that was changed counts as removed and as added. */
  changes: TableChange[];
  /** The moment from which everything is: what was written later may be missing. */
  asOf: Date;
  /** How long the slower one of the two worked to look at everything it has, by its own clock: the way to it is not in it. */
  milliseconds: number;
}

/** The two databases are not made in the same way, so the rows of one do not fit into the other. */
export class StructureError extends Error {
  override readonly name = 'StructureError';
  constructor(readonly differences: readonly string[]) {
    super(`The two databases are not made in the same way: ${differences.slice(0, 5).join('; ')}${differences.length > 5 ? `; and ${differences.length - 5} more` : ''}`);
  }
}

/** So many groups that nearly every row has one for itself. */
const EVERY_ROW = 2_147_483_647;
/** Rows are looked at one by one when a table has no more than this, and otherwise first in groups of about this many. */
const FEW_ROWS = 50;
const MOST_GROUPS = 4096;
/** Rows that travel together. */
const BATCH = 1000;

/** A session that waits for this program (it was killed, or its line was cut) may not hold up others for long. */
export const MOVE_SESSION = `set search_path = pg_catalog; set statement_timeout = 0; set lock_timeout = '60s'; set idle_in_transaction_session_timeout = '2min'`;

interface Rows {
  name: string;
  groups: number;
  which: number[];
}

interface Look {
  name: string;
  groups: number;
  inside: number;
  which: number[] | null;
}

async function structureOf(client: pg.ClientBase): Promise<Set<string>> {
  const { rows } = await client.query<{ line: string }>('select line from bedo_move.structure() line');
  return new Set(rows.map(({ line }) => line));
}

async function structureSum(client: pg.ClientBase): Promise<string> {
  const { rows } = await client.query<{ sum: string }>(`select md5(string_agg(line, e'\\n' order by line collate "C")) as sum from bedo_move.structure() line`);
  return rows[0]!.sum;
}

const MONTH = 'month ';

/**
 * Gives `to` the months of the messages that only `from` has: the site makes them ahead of time, in the database that it
 * works with. Anything else that one has and the other not is a mistake.
 */
export async function sameStructure(from: pg.ClientBase, to: pg.ClientBase): Promise<void> {
  // Every minute it is the same as before, and the whole list would be most of what travels then.
  const [one, other] = await Promise.all([structureSum(from), structureSum(to)]);
  if (one === other) return;
  const [wanted, there] = await Promise.all([structureOf(from), structureOf(to)]);
  const missing = [...wanted].filter((line) => !there.has(line));
  const months = missing.filter((line) => line.startsWith(MONTH)).map((line) => line.slice(MONTH.length));
  const differences = [
    ...missing.filter((line) => !line.startsWith(MONTH)).map((line) => `only in the first: ${line}`),
    // A month more is an empty table more.
    ...[...there].filter((line) => !wanted.has(line) && !line.startsWith(MONTH)).map((line) => `only in the second: ${line}`),
  ];
  if (differences.length > 0) throw new StructureError(differences);
  if (months.length > 0) await to.query('select bedo_move.add_months($1)', [months]);
}

/**
 * Runs in `to` the updates of the site that only `from` has: the owner ran them there, or the server did when it took a
 * new version of the site. Their text is in the source that the server's program was made of. Says which ones they were.
 */
export async function sameUpdates(from: pg.ClientBase, to: pg.ClientBase, migrationsDir: string): Promise<string[]> {
  const all = 'select version, name, checksum from app_meta.schema_migrations order by version';
  type Update = { version: string; name: string; checksum: string };
  const [wanted, there] = await Promise.all([from.query<Update>(all), to.query<Update>(all)]);
  const known = new Set(there.rows.map(({ version }) => version));
  const missing = wanted.rows.filter(({ version }) => !known.has(version));
  if (missing.length === 0) return [];
  const files = new Map((await readMigrationFiles(migrationsDir)).map((file) => [file.version, file]));
  // Nothing is begun that cannot be brought to its end.
  const updates = missing.map(({ version, name, checksum }) => {
    const file = files.get(version);
    if (!file) throw new StructureError([`only in the first: update ${version}_${name}, which this server does not know yet`]);
    if (file.checksum !== checksum) throw new StructureError([`update ${version}_${name} is not the one that this server knows`]);
    return file;
  });
  for (const { version, name, checksum, sql, transactional } of updates) {
    // Nobody uses `to`, so nobody has to go on working beside a new index.
    await to.query('select bedo_move.run_update($1, $2, $3, $4)', [version, name, checksum, transactional ? sql : sql.replace(/\bconcurrently\b/gi, '')]);
  }
  return updates.map(({ version, name }) => `${version}_${name}`);
}

/** Which of these groups are not the same in both. Only what is needed for that goes from the first to the second. */
async function differentGroups(from: pg.ClientBase, to: pg.ClientBase, looks: readonly Look[]): Promise<Rows[]> {
  if (looks.length === 0) return [];
  const { rows: sums } = await from.query<{ name: string; numbers: number[]; sums: string[] }>(
    `select x.name, array_agg(s.number) as numbers, array_agg(s.sum) as sums
     from json_to_recordset($1) x(name text, groups int, inside int, which int[]), lateral bedo_move.sums(x.name::regclass, x.groups, x.inside, x.which) s
     group by x.name`,
    [JSON.stringify(looks)],
  );
  const given = new Map(sums.map((row) => [row.name, row]));
  const { rows } = await to.query<{ name: string; which: number[] }>(
    `select x.name, array_agg(d.number) as which
     from json_to_recordset($1) x(name text, groups int, inside int, which int[], numbers int[], sums text[]), lateral (
       select number from bedo_move.sums(x.name::regclass, x.groups, x.inside, x.which) s full join unnest(x.numbers, x.sums) g(number, sum) using (number)
       where s.sum is distinct from g.sum) d
     group by x.name`,
    [JSON.stringify(looks.map((look) => ({ ...look, numbers: given.get(look.name)?.numbers ?? [], sums: given.get(look.name)?.sums ?? [] })))],
  );
  const groups = new Map(looks.map((look) => [look.name, look.groups]));
  return rows.map(({ name, which }) => ({ name, which, groups: groups.get(name)! }));
}

/** The rows that have to be replaced, table by table. */
async function differentRows(from: pg.ClientBase, to: pg.ClientBase, tables: ReadonlyArray<{ name: string; amount: number; there: number }>): Promise<Rows[]> {
  const whole: Rows[] = [];
  const large: Look[] = [];
  const small: Look[] = [];
  for (const { name, amount, there } of tables) {
    if (amount === 0 || there === 0) whole.push({ name, groups: 1, which: [0] });
    else if (amount + there <= FEW_ROWS) small.push({ name, groups: EVERY_ROW, inside: 1, which: null });
    else large.push({ name, groups: Math.min(MOST_GROUPS, Math.ceil(Math.max(amount, there) / FEW_ROWS)), inside: 1, which: null });
  }
  const groups = await differentGroups(from, to, large);
  const rows = await differentGroups(from, to, [...small, ...groups.map(({ name, groups: inside, which }) => ({ name, groups: EVERY_ROW, inside, which }))]);
  return [...whole, ...rows];
}

async function replace(from: pg.ClientBase, to: pg.ClientBase, wanted: readonly Rows[]): Promise<TableChange[]> {
  if (wanted.length === 0) return [];
  const which = JSON.stringify(wanted);
  await from.query(
    `declare lines no scroll cursor for select x.name, line
     from json_to_recordset($1) x(name text, groups int, which int[]), lateral bedo_move.lines(x.name::regclass, x.groups, x.which) line`,
    [which],
  );
  const next = () => from.query<{ name: string; line: string }>(`fetch ${BATCH} from lines`);
  const [cleared, first] = await Promise.all([
    to.query<{ name: string; removed: string }>(
      'select x.name, bedo_move.clear(x.name::regclass, x.groups, x.which) as removed from json_to_recordset($1) x(name text, groups int, which int[])',
      [which],
    ),
    next(),
  ]);
  const changes = new Map(cleared.rows.map(({ name, removed }) => [name, { table: name, removed: Number(removed), added: 0 }]));
  let { rows } = first;
  while (rows.length > 0) {
    const tables = new Map<string, string[]>();
    for (const { name, line } of rows) {
      const lines = tables.get(name);
      if (lines) lines.push(line);
      else tables.set(name, [line]);
    }
    const [added, following] = await Promise.all([
      to.query<{ name: string; added: string }>('select x.name, bedo_move.add(x.name::regclass, x.lines) as added from json_to_recordset($1) x(name text, lines text[])', [
        JSON.stringify([...tables].map(([name, lines]) => ({ name, lines }))),
      ]),
      next(),
    ]);
    for (const { name, added: amount } of added.rows) changes.get(name)!.added += Number(amount);
    rows = following.rows;
  }
  return [...changes.values()];
}

async function sameCounters(from: pg.ClientBase, to: pg.ClientBase): Promise<void> {
  const stand = 'select counter::text as name, last::text, called from bedo_move.counters()';
  type Counter = { name: string; last: string; called: boolean };
  // The first one may go on counting: it is read last of all, so the counters of the second are never behind its rows.
  const [wanted, there] = await Promise.all([from.query<Counter>(stand), to.query<Counter>(stand)]);
  const now = new Map(there.rows.map((counter) => [counter.name, counter]));
  const different = wanted.rows.filter(({ name, last, called }) => now.get(name)?.last !== last || now.get(name)?.called !== called);
  if (different.length === 0) return;
  await to.query('select bedo_move.set_counter(x.name::regclass, x.last, x.called) from json_to_recordset($1) x(name text, last bigint, called boolean)', [JSON.stringify(different)]);
}

/**
 * Gives `to` everything that `from` has. Both are connections of the server's user that nothing else uses meanwhile, and
 * `to` has to be closed; `from` may be the database that the site works with. `numbered`: what `to` has came from `from`
 * too, and unless `from` still knows of it, nothing is written (bedo_move.numbers()).
 */
export async function makeEqual(from: pg.ClientBase, to: pg.ClientBase, numbered = false): Promise<Equality> {
  type Sum = { name: string; amount: number; sum: string | null };
  // Both questions travel in one message, so the second one costs no time of its own.
  const look = async (client: pg.ClientBase) => {
    const [{ rows: tables }, { rows: time }] = (await client.query(
      `select t.target::text as name, coalesce(s.amount, 0)::float8 as amount, s.sum from bedo_move.tables() t left join lateral bedo_move.sums(t.target, 1) s on true;
       select (extract(epoch from clock_timestamp() - statement_timestamp()) * 1000)::float8 as took`,
    )) as unknown as [pg.QueryResult<Sum>, pg.QueryResult<{ took: number }>];
    return { tables, took: time[0]!.took };
  };
  try {
    await Promise.all([from.query(MOVE_SESSION), to.query(MOVE_SESSION)]);
    await Promise.all([from.query('begin transaction isolation level repeatable read, read only'), to.query('begin transaction isolation level read committed, read write')]);
    const { last } = (await to.query<{ last: string | null }>('select bedo_move.begin_writing() as last')).rows[0]!;
    // The snapshot is taken with this query, after its time.
    const { at } = (await from.query<{ at: Date }>('select statement_timestamp() as at')).rows[0]!;
    await sameStructure(from, to);

    const [wanted, there] = await Promise.all([look(from), look(to)]);
    const now = new Map(there.tables.map((table) => [table.name, table]));
    const different = wanted.tables.filter(({ name, sum }) => now.get(name)!.sum !== sum);
    const changes = await replace(from, to, await differentRows(from, to, different.map(({ name, amount }) => ({ name, amount, there: now.get(name)!.amount }))));
    await sameCounters(from, to);

    const { rows: wrong } = await to.query<{ name: string }>(
      'select x.name from json_to_recordset($1) x(name text, sum text) left join lateral bedo_move.sums(x.name::regclass, 1) s on true where s.sum is distinct from x.sum',
      [JSON.stringify(different)],
    );
    if (wrong.length > 0) throw new Error(`Not the same after it was written: ${wrong.map(({ name }) => name).join(', ')}`);
    await from.query('commit'); // it only read
    const number = numbered ? (await from.query<{ number: string }>('select bedo_move.next_number($1) as number', [last])).rows[0]!.number : null;
    await to.query('select bedo_move.equal_as_of($1, $2)', [at, number]);
    await to.query('commit');
    return {
      tables: wanted.tables.length,
      rows: wanted.tables.reduce((sum, { amount }) => sum + amount, 0),
      changes,
      asOf: at,
      milliseconds: Math.ceil(Math.max(wanted.took, there.took)),
    };
  } catch (error) {
    await Promise.allSettled([from.query('rollback'), to.query('rollback')]);
    throw error;
  }
}
