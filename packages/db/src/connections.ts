import type pg from 'pg';

/** Postgres and network errors that say "not now" while a connection is being opened: nothing was sent yet. */
const NOT_NOW_CODES = new Set([
  '53300', // too_many_connections
  '57P03', // cannot_connect_now (starting up)
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
]);
/** The same said in words: Supabase's pooler answers "(EMAXCONN) max client connections reached, limit: 200". */
const NOT_NOW_TEXT = /EMAXCONN|max client connections|too many (clients|connections)|remaining connection slots|connection terminated/i;
/** pg.Pool's own answer when every connection of this process stayed in use. */
const POOL_FULL_TEXT = /timeout exceeded when trying to connect/i;

/** No connection to the database could be had in time. Nothing was read or changed: the request may be tried again. */
export class DatabaseBusyError extends Error {
  override readonly name = 'DatabaseBusyError';
}

export function isDatabaseBusy(error: unknown): error is DatabaseBusyError {
  return error instanceof DatabaseBusyError || (error instanceof Error && error.name === 'DatabaseBusyError');
}

/**
 * Whether a query failed because the user this program signs in as has no rights in the database any more: the database
 * was closed, because the site moves to another one (D-76). PostgreSQL looks the schema up before it does anything
 * else, so the query read and changed nothing.
 */
export function isDatabaseClosed(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === '42501' && /^permission denied for schema /.test(error.message);
}

/** Whether opening a connection failed in a way that may work a moment later. */
export function refusedForNow(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as { code?: unknown };
  return (typeof code === 'string' && NOT_NOW_CODES.has(code)) || NOT_NOW_TEXT.test(error.message);
}

export interface ConnectionLimits {
  /** Connections this process may use at a time without anyone waiting (at least 1 and at most `max` count). */
  usual: () => number;
  /** One more than usual, up to `max`, is for a query that has waited `patienceMs`. */
  max: number;
  patienceMs: number;
  /** A query that has waited this long for a connection fails with DatabaseBusyError. */
  waitMs: number;
  /** While the server refuses new connections, no new attempt starts after this long. */
  retryMs: number;
  /** A connection beyond the usual number is about to be used. */
  onExtra?: (inUse: number) => void;
  /** Whether a connection could be had, told where it was asked for. */
  onConnect?: (had: boolean) => void;
}

interface Waiter {
  /** It has waited `patienceMs`: it may have a connection beyond the usual number. */
  tired: boolean;
  admit(): void;
  fail(error: Error): void;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits for something to happen, but no longer than `ms`. */
async function within(ms: number, happened: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([happened, new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]);
  clearTimeout(timer);
}

/** The queries on a broken connection fail by themselves, and the pool throws it away when it is given back. */
const brokenInUse = (): void => undefined;

/**
 * The connections of one server function instance (D-67), as the pool Kysely takes its connections from.
 *
 * The database's pooler accepts a fixed number of connections from all instances together (200 on Supabase's free
 * plan), and there are as many instances as requests at the same moment. So a request uses one connection: its
 * queries that are started side by side take turns (a few milliseconds each). A second one is only for code that asks
 * for it while it holds the first, which would otherwise wait for itself: after `patienceMs`. When the server refuses
 * connections for a moment, opening one is tried again for a few seconds instead of failing the request. After its
 * request the instance closes what it has open (closeIdle): a paused instance would keep it for minutes.
 *
 * A connection that breaks while it is used fails the queries on it, and nothing else (D-70): pg also reports it as an
 * 'error' event of the client, which ends the whole process when nobody listens, and pg.Pool listens only while the
 * connection is idle.
 */
export class LimitedPool {
  private inUse = 0;
  private opening = 0;
  private readonly queue: Waiter[] = [];
  /** Told when no connection is in use any more, and no query waits for one. */
  private readonly whenUnused = new Set<() => void>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly limits: ConnectionLimits,
  ) {}

  get options(): pg.PoolOptions {
    return this.pool.options;
  }

  async connect(): Promise<pg.PoolClient> {
    try {
      const client = await this.take();
      this.limits.onConnect?.(true);
      return client;
    } catch (error) {
      this.limits.onConnect?.(false);
      throw error;
    }
  }

  private async take(): Promise<pg.PoolClient> {
    await this.enter();
    let client: pg.PoolClient;
    this.opening += 1;
    try {
      client = await this.open();
    } catch (error) {
      this.opening -= 1;
      // The others waiting here would only be refused too, one after the other: they fail now, before one of them is next.
      if (isDatabaseBusy(error)) for (const waiter of this.queue.splice(0)) waiter.fail(error);
      this.leave();
      throw error;
    }
    this.opening -= 1;
    const release = client.release;
    client.on('error', brokenInUse);
    client.release = (destroy?: Error | boolean) => {
      // Back in the pool first (it closes a broken one itself), so the next in line takes this one instead of opening
      // another.
      release.call(client, destroy);
      // Only now: the pool listens again.
      client.removeListener('error', brokenInUse);
      this.leave();
    };
    return client;
  }

  async end(): Promise<void> {
    await this.pool.end();
  }

  /**
   * Closes every connection and waits until they are gone. Queries still running are waited for, at most `unusedMs`:
   * those of a request that was answered early, because another of its queries failed. (Closing before they end would
   * leave their connection open.) What is in use after that stays open.
   */
  async closeIdle(unusedMs = 2_000, goneMs = 500): Promise<void> {
    const until = performance.now() + unusedMs;
    do {
      await within(until - performance.now(), this.unused());
      const closed: Promise<unknown>[] = [];
      while (this.pool.idleCount > 0 && !this.pool.ending) {
        const client = await this.pool.connect();
        closed.push(new Promise((resolve) => client.once('end', resolve)));
        client.release(true);
      }
      if (closed.length > 0) await within(goneMs, Promise.all(closed));
      // A query may have followed the one that ended.
    } while (this.inUse > 0 && performance.now() < until);
  }

  /** Until no connection is in use and no query waits for one. */
  private async unused(): Promise<void> {
    if (this.inUse > 0) await new Promise<void>((resolve) => this.whenUnused.add(resolve));
  }

  private async open(): Promise<pg.PoolClient> {
    const started = performance.now();
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.pool.connect();
      } catch (error) {
        if (error instanceof Error && POOL_FULL_TEXT.test(error.message)) throw new DatabaseBusyError(error.message, { cause: error });
        if (!refusedForNow(error)) throw error;
        // At random moments, so the instances refused together do not all come back together.
        const wait = Math.min(800, 60 * 2 ** attempt) * (0.5 + Math.random());
        if (performance.now() - started + wait > this.limits.retryMs) {
          throw new DatabaseBusyError(`No database connection after ${attempt + 1} attempts: ${(error as Error).message}`, { cause: error });
        }
        await pause(wait);
      }
    }
  }

  private get usual(): number {
    return Math.min(this.limits.max, Math.max(1, this.limits.usual()));
  }

  private enter(): Promise<void> {
    if (this.inUse < this.usual) {
      this.inUse += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(patience);
        clearTimeout(limit);
      };
      const waiter: Waiter = {
        tired: false,
        admit: () => {
          done();
          this.inUse += 1;
          if (this.inUse > this.usual) this.limits.onExtra?.(this.inUse);
          resolve();
        },
        fail: (error) => {
          done();
          reject(error);
        },
      };
      const tire = () => {
        // A connection is just being opened, which takes longer while the server is busy: more of them would not help.
        if (this.opening > 0) {
          patience = setTimeout(tire, this.limits.patienceMs);
          return;
        }
        waiter.tired = true;
        this.next();
      };
      let patience = setTimeout(tire, this.limits.patienceMs);
      const limit = setTimeout(() => {
        this.queue.splice(this.queue.indexOf(waiter), 1);
        waiter.fail(new DatabaseBusyError(`No database connection became free in ${this.limits.waitMs} ms`));
      }, this.limits.waitMs);
      this.queue.push(waiter);
    });
  }

  private leave(): void {
    this.inUse -= 1;
    this.next();
    if (this.inUse > 0) return;
    for (const tell of this.whenUnused) tell();
    this.whenUnused.clear();
  }

  private next(): void {
    while (this.queue.length > 0) {
      const index = this.inUse < this.usual ? 0 : this.inUse < this.limits.max ? this.queue.findIndex((waiter) => waiter.tired) : -1;
      if (index < 0) return;
      this.queue.splice(index, 1)[0]!.admit();
    }
  }
}
