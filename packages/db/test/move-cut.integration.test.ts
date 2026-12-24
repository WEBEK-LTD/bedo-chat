import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { settle, type SiteDatabase, transfer } from '../src/move.js';
import { contentOf, createSitePair, fill, type SitePair } from './site-pair.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

type Side = 'old' | 'own';

/** The program that moves the site is gone from one moment to the next, before a statement or after it. */
class Cut {
  private count = 0;
  private readonly clients = new Set<pg.Client>();
  readonly statements: string[] = [];
  constructor(
    private readonly at: number,
    private readonly after: boolean,
  ) {}

  databases(pair: SitePair): Record<Side, SiteDatabase> {
    const both = { old: pair.old.site(), own: pair.own.site() };
    for (const database of Object.values(both)) {
      const connect = database.connection.bind(database);
      const known = new WeakSet<pg.Client>();
      database.connection = async () => {
        const client = await connect();
        if (!known.has(client)) {
          known.add(client);
          this.watch(client, database.name);
        }
        return client;
      };
    }
    return both;
  }

  private watch(client: pg.Client, name: string): void {
    this.clients.add(client);
    client.on('error', () => undefined);
    const query = client.query.bind(client) as (...given: unknown[]) => Promise<unknown>;
    client.query = (async (...given: unknown[]) => {
      this.count += 1;
      const mine = this.count;
      this.statements.push(`${name}: ${String(given[0]).slice(0, 400)}`);
      if (mine > this.at) return this.gone();
      if (mine === this.at) {
        if (this.after) await query(...given).catch(() => undefined);
        return this.gone();
      }
      return query(...given);
    }) as typeof client.query;
  }

  private gone(): Promise<never> {
    for (const client of this.clients) (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
    return Promise.reject(new Error('cut off'));
  }
}

/** What the next run of the server's program finds and does, and where the site is then. */
async function settled(pair: SitePair): Promise<Side> {
  const both = { old: pair.old.site('old'), own: pair.own.site('own') };
  try {
    const { open } = await settle(both.old, both.own);
    const states = [(await both.old.stand()).state, (await both.own.stand()).state];
    expect(states.toSorted()).toEqual(['closed', 'open']);
    expect(open?.name).toBe(states[0] === 'open' ? 'old' : 'own');
    return states[0] === 'open' ? 'old' : 'own';
  } finally {
    await both.old.disconnect();
    await both.own.disconnect();
  }
}

/** From the moment that the other database has everything until the site works with it. */
const LAST_STEPS = 18;

/**
 * Moves the site there and back, each time cut off one statement later than the last time in that direction, until one is
 * not cut off. How many statements a move has depends on what is new. So its last steps are done again.
 */
async function cutEverywhere(after: boolean): Promise<void> {
  const pair = await createSitePair();
  try {
    await fill(pair.old.owner, { people: 6, messages: 2 });
    let at: Side = 'old';
    let stayed = 0;
    let moved = 0;
    const cutAt = { old: new Set<string>(), own: new Set<string>() };
    // The first way back is not cut off. That tells how many steps it has, and the last ones are looked at.
    const next = { old: 1, own: Infinity };
    const whole = { old: 0, own: 0 };
    for (let n = 1; whole.old < 2 || whole.own < 2; n += 1) {
      // Something new each time, so that there is something to carry over.
      const { owner } = pair[at];
      await owner.query("update app.users set bio = $1 where phone < '+61400000004'", [`${after} ${n}`]);
      await owner.query("insert into app.site_checks (kind, ok) values ('heartbeat', true)");
      const before = await contentOf(pair[at]);
      const from: Side = at;
      const cut = new Cut(next[from], after);
      const both = cut.databases(pair);
      await transfer(both[from], both[from === 'old' ? 'own' : 'old'], { compare: pair.compare }).catch(() => undefined);
      await Promise.all([both.old.disconnect(), both.own.disconnect()]);
      at = await settled(pair);
      expect(await contentOf(pair[at]), `from ${from}, cut off at ${next[from]}: ${cut.statements.at(-1)}`).toBe(before);
      if (at === from) stayed += 1;
      else moved += 1;
      if (cut.statements.length >= next[from]) {
        cutAt[from].add(/bedo_move\.(\w+)/.exec(cut.statements[next[from] - 1]!)?.[1] ?? 'other');
        next[from] += 1;
        continue;
      }
      whole[from] += 1;
      next[from] = cut.statements.length - LAST_STEPS;
    }
    // Most of the moments are before the other database had everything. At the last ones it did, and the move came to its end.
    expect(stayed).toBeGreaterThan(20);
    expect(moved).toBeGreaterThan(4);
    const last = ['equal_as_of', 'structure', 'give', 'ready', 'confirm', 'go_on'];
    expect([...cutAt.old]).toEqual(expect.arrayContaining(['expect', 'close', 'end_sessions', 'sums', 'add', ...last]));
    expect([...cutAt.own]).toEqual(expect.arrayContaining(['next_number', ...last]));
  } finally {
    await pair.drop();
  }
}

describe.runIf(enabled).concurrent('a move that is cut off has one database with everything in it, wherever it was cut off (real Postgres)', () => {
  it('before a statement', () => cutEverywhere(false), 120_000);
  it('after a statement, whose answer is lost', () => cutEverywhere(true), 120_000);
});
