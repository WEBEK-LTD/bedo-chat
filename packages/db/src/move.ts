import { randomUUID } from 'node:crypto';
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
 *   3. the one says that it gave everything, the other is marked as ready, the one is closed for good, the other is opened
 *
 * Both are never open at the same time, and as long as neither is, nothing is written in either of them.
 */

export type DatabaseState = 'open' | 'closing' | 'given' | 'closed' | 'ready';

export interface DatabaseStand {
  state: DatabaseState;
  /** The number of the move that it says this about. */
  turn: string | null;
  /** closing, given, ready: after this moment the site may open it by itself, when the server is lost. */
  until: Date | null;
  /** closed: up to when it has what was written into the other one. */
  asOf: Date | null;
  /** The number of the last that it got from the server's database: gave(). */
  has: string | null;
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

export interface SiteDatabaseOptions {
  /** It is the one on the server, whose disk can be put back to an earlier day: what it gives has a number. See gave(). */
  onServer?: boolean;
  /**
   * A file that is touched when a sign-in was refused. Supabase counts these and shuts an address out that goes on trying,
   * so whoever comes next waits.
   */
  refused?: string;
}

/** One of the site's two databases, as the server's user sees it. */
export class SiteDatabase {
  private client: Promise<pg.Client> | null = null;

  constructor(
    /** What people call it. */
    readonly name: string,
    private readonly config: pg.ClientConfig,
    private readonly options: SiteDatabaseOptions = {},
  ) {}

  private waitAfterRefusal(): void {
    const { refused } = this.options;
    const at = refused ? statSync(refused, { throwIfNoEntry: false })?.mtimeMs : undefined;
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
        if (this.options.refused && isRefusal(error)) writeFileSync(this.options.refused, `${new Date().toISOString()}\n`);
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
    return this.ask<DatabaseStand & pg.QueryResultRow>('select state, turn, until, as_of as "asOf", has from bedo_move.state()').catch((error: unknown) => {
      // No such schema, no such function.
      const missing = error instanceof pg.DatabaseError && (error.code === '3F000' || error.code === '42883');
      throw missing ? new Error(`${this.name} does not have the functions for the move yet (docs/owner-sql/site-move-functions.sql)`, { cause: error }) : error;
    });
  }

  /** The site is about to move here. Only the move with this number can say ready(). */
  async expect(turn: string): Promise<void> {
    await this.ask('select bedo_move.expect($1)', [turn]);
  }

  /** Closes it for the site, for the move with this number. The site's sessions go on until endSessions(). */
  async close(seconds: number, turn: string = randomUUID()): Promise<string> {
    return (await this.ask<{ turn: string }>('select bedo_move.close($1, $2) as turn', [seconds, turn])).turn;
  }

  async endSessions(): Promise<void> {
    const last = Date.now() + LAST_SESSIONS_MS;
    while ((await this.ask<{ left: number }>('select bedo_move.end_sessions() as left')).left > 0) {
      if (Date.now() > last) throw new Error(`Sessions of the site do not end in ${this.name}`);
      await pause(200);
    }
  }

  /** From now on the other one has to be asked before this one can be opened again. */
  async give(turn: string): Promise<void> {
    await this.ask('select bedo_move.give($1)', [turn]);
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

  /** The site works with it from now on, if this move is not over yet for it. */
  async goOn(turn: string): Promise<void> {
    const { open } = await this.ask<{ open: boolean }>('select bedo_move.go_on($1) as open', [turn]);
    if (!open) throw new Error(`${this.name} was not opened: it is not as this move left it`);
  }

  /** Whatever it says about itself; or, not `anyway`, only if no server has brought it up to date in the last 15 minutes. */
  async open(anyway = true): Promise<void> {
    await this.ask('select bedo_move.open($1)', [anyway]);
  }

  /**
   * Does in the open database what a move does to it, in a transaction that is taken back, so that the site does not
   * notice. At Supabase nobody has all rights, and what is missing would show only in the middle of a move, or after it.
   */
  async rehearse(): Promise<void> {
    const client = await this.connection();
    try {
      await client.query('begin');
      await client.query('select bedo_move.close(30, gen_random_uuid())');
      await client.query("select bedo_move.clear(one, 1, '{}'), bedo_move.add(one, '{}') from (select 'app.access_settings'::regclass) t(one)");
      await client.query('select bedo_move.open(true)');
    } finally {
      await client.query('rollback').catch(() => undefined);
    }
  }

  /** Gives the other one, which is closed, everything that this one has. */
  async giveTo(other: SiteDatabase): Promise<Equality> {
    return makeEqual(await this.connection(), await other.connection(), this.options.onServer);
  }

  /**
   * Whether this one still knows that it gave what has this number. If not, it is not what it was: its disk was put back to
   * an earlier time, and the other one has what came after that (bedo_move.numbers).
   */
  async gave(number: string): Promise<boolean> {
    return (await this.ask<{ known: boolean }>('select exists (select from bedo_move.numbers where number = $1) as known', [number])).known;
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

  const turn = randomUUID();
  await to.expect(turn);
  await from.close(seconds, turn);
  say(`${from.name} is closed for the site`);
  await from.endSessions();

  const equality = await from.giveTo(to);
  say(`${to.name} has everything: ${equality.rows} rows, ${equality.changes.reduce((sum, { added }) => sum + added, 0)} of them were new or changed`);
  await sameStructure(await to.connection(), await from.connection());
  const [one, other] = await Promise.all([from.describe(compare), to.describe(compare)]);
  const differences = one.filter((line) => !other.includes(line)).concat(other.filter((line) => !one.includes(line)));
  if (differences.length > 0 || one.length === 0) throw new Error(`The two databases are not the same: ${differences.slice(0, 6).join('; ') || 'nothing was described'}`);
  say('Both are the same, value for value');

  await from.give(turn);
  await to.ready(turn, seconds);
  if (!(await from.confirm(turn))) throw new Error(`${from.name} was opened again meanwhile`);
  await to.goOn(turn);
  say(`The site works with ${to.name}`);
  return equality;
}

export interface Settled {
  /** The database that the site works with. */
  open: SiteDatabase;
  /** What had to be done, if anything. */
  done: string | null;
}

/** It is closed for a move that may still be undone. */
const isLeaving = ({ state }: DatabaseStand): boolean => state === 'closing' || state === 'given';

/**
 * Says which of the two databases the site works with. When a move was cut off, it is brought to its end if everything
 * had arrived in the other database, and undone if not. When both are open, because somebody opened the old one by hand,
 * the old one stays. When the server was put back to an earlier time, the old one goes on, which has what came after that.
 *
 * `givesWay` is called before the one on the server is closed although it may have something that the old one has not got.
 * If that fails, everything stays as it is.
 */
export async function settle(old: SiteDatabase, own: SiteDatabase, givesWay: () => void = () => undefined): Promise<Settled> {
  const [first, second] = await Promise.all([old.stand(), own.stand()]);

  if (first.state === 'open') {
    if (second.state === 'closed') return { open: old, done: null };
    // On the way back too: whoever opened the old one did not wait for what was written on the server last.
    if (second.state !== 'ready') givesWay();
    if (second.state === 'open') {
      await own.close(30);
      await own.endSessions();
    }
    await own.stayClosed();
    return { open: old, done: second.state === 'open' ? `both were open, and ${own.name} was closed` : `a move that was cut off is over: the site works with ${old.name}` };
  }
  if (second.state !== 'closed' && first.has && !(await own.gave(first.has))) {
    givesWay();
    if (second.state === 'open') await own.close(60);
    await own.endSessions();
    await old.open();
    await own.stayClosed();
    return { open: old, done: `${own.name} came back as it was at an earlier time, and ${old.name} has what came after that: the site works with ${old.name}` };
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
      await ready.goOn(stand.turn!);
      return { open: ready, done: `a move that was cut off came to its end: the site works with ${ready.name}` };
    }
  }
  for (const [closing, stand, other, otherStand] of [
    [old, first, own, second],
    [own, second, old, first],
  ] as const) {
    if (isLeaving(stand)) {
      // It has to forget this move first. What was sent to it can still be on its way.
      if (otherStand.state !== 'closed' || otherStand.turn === stand.turn) await other.stayClosed();
      await closing.goOn(stand.turn!);
      return { open: closing, done: `a move that was cut off was undone: the site works with ${closing.name}` };
    }
  }

  // Both are closed, and none of them waits for the other: this server is new, or its disk is from before the site moved to
  // it. All that it has came from the old one then. Unless they know the same move, the site can also work on another server.
  await own.stayClosed();
  const sameMove = first.turn !== null && first.turn === second.turn;
  await old.open(sameMove).catch((error: unknown) => {
    if (sameMove || !(error instanceof pg.DatabaseError)) throw error;
    throw new Error(`Both databases are closed, and another server may be at work: ${old.name} was brought up to date less than 15 minutes ago. If that does not happen again, the site goes on with it then`, { cause: error });
  });
  return { open: old, done: `both were closed, and the site did not work with ${own.name}: it goes on with ${old.name}` };
}
