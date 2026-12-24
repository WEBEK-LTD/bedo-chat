import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ConnectionLimits, DatabaseBusyError, isDatabaseBusy, LimitedPool, refusedForNow } from './connections.js';

/** pg.Pool as LimitedPool uses it: opens at most what it is asked for, and fails as told. */
class FakePool {
  readonly options = { max: 3 };
  readonly ending = false;
  readonly idle: EventEmitter[] = [];
  opened = 0;
  closed = 0;
  attempts = 0;
  /** Errors for the next attempts to open a connection, in order. */
  refusals: Error[] = [];
  openMs = 0;

  /** The pool's own listener: like pg.Pool, only while the connection is not in use. */
  readonly listener = () => undefined;

  get idleCount(): number {
    return this.idle.length;
  }

  async connect(): Promise<pg.PoolClient> {
    const client = this.idle.pop() ?? (await this.open());
    client.removeListener('error', this.listener);
    return Object.assign(client, {
      release: (destroy?: Error | boolean) => {
        client.on('error', this.listener);
        if (!destroy) {
          this.idle.push(client);
          return;
        }
        this.closed += 1;
        setTimeout(() => client.emit('end'), 1);
      },
    }) as unknown as pg.PoolClient;
  }

  private async open(): Promise<EventEmitter> {
    this.attempts += 1;
    if (this.openMs > 0) await new Promise((resolve) => setTimeout(resolve, this.openMs));
    const refusal = this.refusals.shift();
    if (refusal) throw refusal;
    this.opened += 1;
    return new EventEmitter();
  }
}

const EMAXCONN = () => new Error('(EMAXCONN) max client connections reached, limit: 200');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function limited(limits: Partial<ConnectionLimits> = {}) {
  const fake = new FakePool();
  const extra: number[] = [];
  const pool = new LimitedPool(fake as unknown as pg.Pool, {
    usual: () => 1,
    max: 3,
    patienceMs: 40,
    waitMs: 1_000,
    retryMs: 1_000,
    onExtra: (inUse) => extra.push(inUse),
    ...limits,
  });
  /** One query: takes a connection for `ms`. */
  const query = async (ms = 1) => {
    const client = await pool.connect();
    await pause(ms);
    client.release();
  };
  return { fake, pool, extra, query };
}

/** Lets time pass, a millisecond at a time, until the work is done: a busy machine makes no difference. */
async function done<T>(work: Promise<T>): Promise<T> {
  let running = true;
  const watched = work.finally(() => (running = false));
  watched.catch(() => undefined);
  while (running) await vi.advanceTimersByTimeAsync(1);
  return watched;
}

describe('the connections of one server instance (D-67)', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => vi.useRealTimers());

  it('uses one connection for queries started side by side, in their order', async () => {
    const { fake, pool, extra } = limited();
    const order: number[] = [];
    await done(
      Promise.all(
        Array.from({ length: 10 }, async (_, index) => {
          const client = await pool.connect();
          order.push(index);
          await pause(1);
          client.release();
        }),
      ),
    );
    expect(fake.opened).toBe(1);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(extra).toEqual([]);
  });

  it('uses as many as there are requests at the moment, never more than the maximum', async () => {
    let requests = 2;
    const { fake, query } = limited({ usual: () => requests });
    await done(Promise.all(Array.from({ length: 6 }, () => query(5))));
    expect(fake.opened).toBe(2);
    requests = 50;
    await done(Promise.all(Array.from({ length: 12 }, () => query(5))));
    expect(fake.opened).toBe(3);
  });

  it('gives code that asks while it holds a connection a second one, after a while', async () => {
    const { fake, pool, extra } = limited();
    const transaction = await pool.connect();
    const started = performance.now();
    const nested = await done(pool.connect());
    expect(performance.now() - started).toBe(40);
    expect(extra).toEqual([2]);
    nested.release();
    transaction.release();
    // Back to one.
    await done(Promise.all([1, 2, 3].map(async () => (await pool.connect()).release())));
    expect(fake.opened).toBe(2);
    expect(extra).toEqual([2]);
  });

  it('does not open more connections because opening the first one takes long', async () => {
    const { fake, query, extra } = limited({ patienceMs: 15 });
    fake.openMs = 80;
    await done(Promise.all([query(), query(), query()]));
    expect(fake.opened).toBe(1);
    expect(extra).toEqual([]);
  });

  it('tries again while the server has no room, and the request never notices', async () => {
    const { fake, query } = limited();
    fake.refusals = [EMAXCONN(), Object.assign(new Error('sorry, too many clients already'), { code: '53300' }), Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })];
    await done(Promise.all([query(), query()]));
    expect(fake.attempts).toBe(4);
    expect(fake.opened).toBe(1);
  });

  it('gives up after a while, for everyone who waits, and works again afterwards', async () => {
    const { fake, query } = limited({ retryMs: 150 });
    fake.refusals = Array.from({ length: 50 }, EMAXCONN);
    const started = performance.now();
    const results = await done(Promise.allSettled([query(), query(), query()]));
    expect(performance.now() - started).toBeLessThanOrEqual(150);
    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { name: 'DatabaseBusyError' } });
    fake.refusals = [];
    await done(query());
    expect(fake.opened).toBe(1);
  });

  it('passes on other errors at once', async () => {
    const { fake, query } = limited();
    fake.refusals = [Object.assign(new Error('password authentication failed for user "bedo"'), { code: '28P01' })];
    await expect(done(query())).rejects.toThrow('password authentication failed');
    expect(fake.attempts).toBe(1);
    await done(query());
  });

  it('says where a connection is asked for whether there was one (D-76)', async () => {
    const who = new AsyncLocalStorage<string>();
    const told: string[] = [];
    const { fake, query } = limited({ retryMs: 150, waitMs: 200, onConnect: (had) => told.push(`${who.getStore()}: ${had}`) });
    const asked = (name: string, ms?: number) => who.run(name, () => query(ms));
    fake.refusals = [EMAXCONN()];
    await done(Promise.all([asked('first'), asked('second')]));
    expect(told.splice(0)).toEqual(['first: true', 'second: true']);
    fake.idle.splice(0);
    fake.refusals = Array.from({ length: 50 }, EMAXCONN);
    await done(Promise.allSettled([asked('opens'), asked('waits')]));
    expect(told.splice(0).sort()).toEqual(['opens: false', 'waits: false']);
    fake.refusals = [];
    await done(Promise.allSettled([asked('holds', 500), asked('holds', 500), asked('holds', 500), asked('too late')]));
    expect(told).toEqual(['holds: true', 'holds: true', 'holds: true', 'too late: false']);
  });

  it('fails a query that waits too long for a connection in use', async () => {
    const { pool } = limited({ max: 1, waitMs: 60 });
    const busy = await pool.connect();
    await expect(done(pool.connect())).rejects.toBeInstanceOf(DatabaseBusyError);
    busy.release();
    (await pool.connect()).release();
  });

  it('survives a connection that breaks while it is used (D-70)', async () => {
    const { fake, pool } = limited();
    const client = await pool.connect();
    // pg reports it as an event; one that nobody listens to ends the process.
    expect(() => client.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
    client.release(new Error('Connection terminated unexpectedly'));
    // Given back, the pool listens, and only the pool: used a hundred times, a connection has no hundred listeners.
    expect(client.listeners('error')).toEqual([fake.listener]);
    for (let index = 0; index < 100; index += 1) (await pool.connect()).release();
    expect(fake.idle[0]!.listeners('error')).toEqual([fake.listener]);
    expect(fake.opened).toBe(2);
  });

  it('waits for queries that still run after the answer, then leaves nothing open (D-70)', async () => {
    const { fake, pool, query } = limited();
    // One of several queries failed, which answered the request; the others are still running or waiting their turn.
    const left = [query(15), query(15), query(15)];
    const started = performance.now();
    await done(pool.closeIdle());
    expect(performance.now() - started).toBeLessThan(100);
    expect(fake.opened).toBe(1);
    expect(fake.closed).toBe(1);
    await Promise.all(left);
    // One that starts another when it ends, while the connection is being closed.
    const chain = (async () => {
      await query(10);
      await pause(0);
      await query(10);
    })();
    await done(pool.closeIdle());
    await done(chain);
    expect(fake.closed).toBe(fake.opened);
  });

  it('closes what is not in use, however long the rest takes', async () => {
    const { fake, pool, query } = limited({ usual: () => 3 });
    await done(Promise.all([query(3), query(3), query(3)]));
    const inUse = await pool.connect();
    const started = performance.now();
    await done(pool.closeIdle());
    expect(performance.now() - started).toBeLessThan(2_100);
    expect(fake.opened).toBe(3);
    expect(fake.closed).toBe(2);
    inUse.release();
    await done(pool.closeIdle());
    expect(fake.closed).toBe(3);
    await done(pool.closeIdle());
    await done(query());
    expect(fake.opened).toBe(4);
  });

  it('knows which errors say "not now"', () => {
    expect(refusedForNow(EMAXCONN())).toBe(true);
    expect(refusedForNow(new Error('Connection terminated due to connection timeout'))).toBe(true);
    expect(refusedForNow(new Error('syntax error at or near "slect"'))).toBe(false);
    expect(refusedForNow('EMAXCONN')).toBe(false);
    expect(isDatabaseBusy(new DatabaseBusyError('busy'))).toBe(true);
    expect(isDatabaseBusy(EMAXCONN())).toBe(false);
  });
});
