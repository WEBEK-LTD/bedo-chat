import { statSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { type Equality, makeEqual, MOVE_SESSION, sameStructure } from './equal.js';

/**
 * D-76: the site moves from one database to another, and back again, by the same steps. The databases themselves know which
 * one the site works with (docs/owner-sql/site-move-functions.sql), so a move that is cut off at any moment can be told
 * from one that is complete, and is brought to its end or undone: settle().
 *
 *   1. the one is closed for a time, and what the site has open there is ended
 *   2. the other gets everything that is different, and both are described and compared
 *   3. the other is marked as ready, the one is closed for good, the other is opened
 *
 * Both are never open at the same time, and as long as neither is, nothing is written in either of them.
 */

export type DatabaseState = 'open' | 'closing' | 'closed' | 'ready';

export interface DatabaseStand {
  state: DatabaseState;
  /** The number of the move that it says this about. */
  turn: string | null;
  /** closing, ready: after this moment the site may open it by itself, when the server is lost. */
  until: Date | null;
  /** closed: up to when it has what was written into the other one. */
  asOf: Date | null;
}

/** How long the sessions of the site may take to end. */
const LAST_SESSIONS_MS = 60_000;
/** No answer after this long: the line to the database is cut, and nothing says so by itself. */
const ANSWER_LIMIT_MS = 120_000;

const GOODBYE_MS = 3_000;
/** After a refused sign-in nobody tries again for this long. */
const REFUSED_MS = 10 * 60_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const cutOff = (client: pg.Client) => (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();

/** The database does not let this user in, and not only at this moment. */
const isRefusal = (error: unknown): boolean =>
  error instanceof pg.DatabaseError && (error.code?.startsWith('28') === true || /authentication|password|tenant|circuit/i.test(error.message));

/** One of the site's two databases, as the server's user sees it. */
export class SiteDatabase {
  private client: Promise<pg.Client> | null = null;

  constructor(
    /** What people call it. */
    readonly name: string,
    private readonly config: pg.ClientConfig,
    /**
     * A file that is touched when a sign-in was refused. Supabase counts these and shuts an address out that goes on
     * trying, so whoever comes next waits.
     */
    private readonly refused?: string,
  ) {}

  private waitAfterRefusal(): void {
    const at = this.refused ? statSync(this.refused, { throwIfNoEntry: false })?.mtimeMs : undefined;
    if (at !== undefined && Math.abs(Date.now() - at) < REFUSED_MS) {
      throw new Error(`${this.name} refused this server a moment ago; the next try is possible after ${new Date(at + REFUSED_MS).toISOString().slice(11, 16)} UTC`);
    }
  }

  /** The one connection of this object, a new one after the last was lost. */
  async connection(): Promise<pg.Client> {
    this.client ??= (async () => {
      this.waitAfterRefusal();
      const client = new pg.Client({ application_name: 'bedo-live', connectionTimeoutMillis: 20_000, query_timeout: ANSWER_LIMIT_MS, keepAlive: true, ...this.config });
      const lost = () => {
        this.client = null;
      };
      client.on('error', lost);
      client.on('end', lost);
      try {
        await client.connect();
        // The user of the server only reads unless it says otherwise.
        await client.query(`${MOVE_SESSION}; set default_transaction_read_only = off`);
        return client;
      } catch (error) {
        if (this.refused && isRefusal(error)) writeFileSync(this.refused, `${new Date().toISOString()}\n`);
        await client.end().catch(() => undefined);
        throw error;
      }
    })().catch((error: unknown) => {
      this.client = null;
      throw error;
    });
    return this.client;
  }

  async disconnect(): Promise<void> {
    const client = await this.client?.catch(() => null);
    this.client = null;
    if (!client) return;
    // Over a line that is cut, nobody says goodbye.
    const patience = setTimeout(() => cutOff(client), GOODBYE_MS);
    await client.end().catch(() => undefined);
    clearTimeout(patience);
  }

  /** Cuts the connection off, also in the middle of a query, which fails then. The next question opens a new one. */
  async abandon(): Promise<void> {
    const client = await this.client?.catch(() => null);
    this.client = null;
    if (client) cutOff(client);
  }

  private async ask<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T> {
    const client = await this.connection();
    try {
      return (await client.query<T>(sql, values)).rows[0]!;
    } catch (error) {
      // An answer of the database leaves the connection as it is. After anything else nobody knows what it still sends.
      if (!(error instanceof pg.DatabaseError)) await this.disconnect();
      throw error;
    }
  }

  async stand(): Promise<DatabaseStand> {
    return this.ask<DatabaseStand & pg.QueryResultRow>('select state, turn, until, as_of as "asOf" from bedo_move.state()').catch((error: unknown) => {
      // No such schema, no such function.
      const missing = error instanceof pg.DatabaseError && (error.code === '3F000' || error.code === '42883');
      throw missing ? new Error(`${this.name} does not have the functions for the move yet (docs/owner-sql/site-move-functions.sql)`, { cause: error }) : error;
    });
  }

  /** Closes it for the site and gives the number of this move. The site's sessions go on until endSessions(). */
  async close(seconds: number): Promise<string> {
    return (await this.ask<{ turn: string }>('select bedo_move.close($1) as turn', [seconds])).turn;
  }

  async endSessions(): Promise<void> {
    const last = Date.now() + LAST_SESSIONS_MS;
    while ((await this.ask<{ left: number }>('select bedo_move.end_sessions() as left')).left > 0) {
      if (Date.now() > last) throw new Error(`Sessions of the site do not end in ${this.name}`);
      await pause(200);
    }
  }

  async ready(turn: string, seconds: number): Promise<void> {
    await this.ask('select bedo_move.ready($1, $2)', [turn, seconds]);
  }

  /** false: it was opened again meanwhile. */
  async confirm(turn: string): Promise<boolean> {
    return (await this.ask<{ confirmed: boolean }>('select bedo_move.confirm($1) as confirmed', [turn])).confirmed;
  }

  async stayClosed(): Promise<void> {
    await this.ask('select bedo_move.stay_closed()');
  }

  async open(): Promise<void> {
    await this.ask('select bedo_move.open(true)');
  }

  /** How many photos and files Supabase keeps, and their size: its record of them is beside the site's tables. null: there is none. */
  async storedFiles(): Promise<{ files: number; bytes: number } | null> {
    const { there } = await this.ask<{ there: boolean }>("select to_regclass('storage.objects') is not null as there");
    if (!there) return null;
    return this.ask<{ files: number; bytes: number }>("select count(*)::float8 as files, coalesce(sum((metadata->>'size')::bigint), 0)::float8 as bytes from storage.objects");
  }

  /** Everything in it in a few lines: `compare` is deploy/server/compare.sql, which the copies are compared with too. */
  async describe(compare: string): Promise<string[]> {
    const client = await this.connection();
    const answer = (await client.query(compare)) as unknown as pg.QueryResult<{ line: string }> | Array<pg.QueryResult<{ line: string }>>;
    const lines = (Array.isArray(answer) ? answer.at(-1)! : answer).rows.map(({ line }) => line);
    await client.query(MOVE_SESSION);
    return lines;
  }
}

export interface TransferOptions {
  /** The text of deploy/server/compare.sql. */
  compare: string;
  /** If the server is lost on the way, the site goes on with the database that it had, after this long. */
  seconds?: number;
  say?: (line: string) => void;
}

/**
 * Moves the site from one database to the other. It does not go on after a mistake and leaves everything as it is then:
 * settle() is called next, whether this came to its end or not.
 */
export async function transfer(from: SiteDatabase, to: SiteDatabase, { compare, seconds = 600, say = () => undefined }: TransferOptions): Promise<Equality> {
  const [source, target] = await Promise.all([from.stand(), to.stand()]);
  if (source.state !== 'open') throw new Error(`The site does not work with ${from.name}`);
  if (target.state !== 'closed') throw new Error(`An earlier move was not brought to its end: ${to.name} is ${target.state}`);

  const turn = await from.close(seconds);
  say(`${from.name} is closed for the site`);
  await from.endSessions();

  const equality = await makeEqual(await from.connection(), await to.connection());
  say(`${to.name} has everything: ${equality.rows} rows, ${equality.changes.reduce((sum, { added }) => sum + added, 0)} of them were new or changed`);
  await sameStructure(await to.connection(), await from.connection());
  const [one, other] = await Promise.all([from.describe(compare), to.describe(compare)]);
  const differences = one.filter((line) => !other.includes(line)).concat(other.filter((line) => !one.includes(line)));
  if (differences.length > 0 || one.length === 0) throw new Error(`The two databases are not the same: ${differences.slice(0, 6).join('; ') || 'nothing was described'}`);
  say('Both are the same, value for value');

  await to.ready(turn, seconds);
  if (!(await from.confirm(turn))) throw new Error(`${from.name} was opened again meanwhile`);
  await to.open();
  say(`The site works with ${to.name}`);
  return equality;
}

export interface Settled {
  /** The database that the site works with. null: both are closed, and nothing says which one has the newest data. */
  open: SiteDatabase | null;
  /** What had to be done, if anything. */
  done: string | null;
}

/**
 * Says which of the two databases the site works with. When a move was cut off, it is brought to its end if everything
 * had arrived in the other database, and undone if not. When both are open, because somebody opened the old one by hand,
 * the old one stays.
 */
export async function settle(old: SiteDatabase, own: SiteDatabase): Promise<Settled> {
  const [first, second] = await Promise.all([old.stand(), own.stand()]);

  if (first.state === 'open') {
    if (second.state === 'closed') return { open: old, done: null };
    if (second.state === 'open') {
      await own.close(30);
      await own.endSessions();
    }
    await own.stayClosed();
    return { open: old, done: second.state === 'open' ? `both were open, and ${own.name} was closed` : `a move that was cut off is over: the site works with ${old.name}` };
  }
  if (second.state === 'open') {
    if (first.state === 'closed') return { open: own, done: null };
    await old.stayClosed();
    return { open: own, done: `a move that was cut off is over: the site works with ${own.name}` };
  }

  for (const [ready, stand, other, otherStand] of [
    [own, second, old, first],
    [old, first, own, second],
  ] as const) {
    if (stand.state === 'ready' && stand.turn === otherStand.turn && (await other.confirm(stand.turn!))) {
      await ready.open();
      return { open: ready, done: `a move that was cut off came to its end: the site works with ${ready.name}` };
    }
  }
  for (const [closing, stand, other, otherStand] of [
    [old, first, own, second],
    [own, second, old, first],
  ] as const) {
    if (stand.state === 'closing') {
      if (otherStand.state !== 'closed') await other.stayClosed();
      await closing.open();
      return { open: closing, done: `a move that was cut off was undone: the site works with ${closing.name}` };
    }
  }
  return { open: null, done: null };
}
