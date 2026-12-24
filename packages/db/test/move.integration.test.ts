import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { isDatabaseClosed } from '../src/index.js';
import { settle, type SiteDatabase, transfer } from '../src/move.js';
import { contentOf, createSitePair, described, fill, type SideOfPair, type SitePair } from './site-pair.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

type Side = 'old' | 'own';
const otherOf = (side: Side): Side => (side === 'old' ? 'own' : 'old');

/** D-76: the site moves to the other database and back. Whatever happens on the way, it has one database, with everything. */
describe.runIf(enabled)('the move between two databases (real Postgres)', () => {
  let pair: SitePair;
  const inUse: SiteDatabase[] = [];

  beforeAll(async () => {
    pair = await createSitePair();
    await fill(pair.old.owner, { people: 12, messages: 4 });
  });

  afterAll(async () => {
    await pair?.drop();
  });

  afterEach(async () => {
    await Promise.all(inUse.splice(0).map((database) => database.disconnect()));
  });

  /** As a new run of the server's program finds them. */
  function databases(): Record<Side, SiteDatabase> {
    const both = { old: pair.old.site('the old database'), own: pair.own.site('the server’s database') };
    inUse.push(both.old, both.own);
    return both;
  }

  async function openOnes(): Promise<Side[]> {
    const { old, own } = databases();
    const [first, second] = [await old.stand(), await own.stand()];
    return [...(first.state === 'open' ? ['old' as const] : []), ...(second.state === 'open' ? ['own' as const] : [])];
  }

  /** The site does some work in the database that it can use. */
  async function work(side: SideOfPair): Promise<void> {
    const site = new pg.Client({ connectionString: side.apiUrl });
    await site.connect();
    try {
      await site.query("insert into app.site_checks (kind, ok, database_ms) values ('heartbeat', true, random())");
      await site.query("update app.users set bio = $1 where phone = '+61400000001'", [randomUUID()]);
    } finally {
      await site.end();
    }
  }

  const move = async (from: Side, options: { seconds?: number; say?: (line: string) => void } = {}) => {
    const both = databases();
    return transfer(both[from], both[otherOf(from)], { compare: pair.compare, ...options });
  };

  it('moves there and back, with everything, and says what it does', async () => {
    const said: string[] = [];
    expect(await openOnes()).toEqual(['old']);
    const first = await move('old', { say: (line) => said.push(line) });
    expect(first.rows).toBeGreaterThan(3000);
    expect(await openOnes()).toEqual(['own']);
    expect(said).toEqual([
      'the old database is closed for the site',
      expect.stringMatching(/^the server’s database has everything: \d+ rows, \d+ of them were new or changed$/),
      'Both are the same, value for value',
      'The site works with the server’s database',
    ]);
    const { old, own } = await described(pair);
    expect(own).toEqual(old);
    expect(await settle(databases().old, databases().own)).toMatchObject({ open: { name: 'the server’s database' }, done: null });

    await work(pair.own);
    await expect(work(pair.old)).rejects.toSatisfy(isDatabaseClosed);
    const back = await move('own');
    expect(back.changes).toEqual([
      { table: 'app.site_checks', removed: 0, added: 1 },
      { table: 'app.users', removed: 1, added: 1 },
    ].map((change) => expect.objectContaining(change)));
    expect(await openOnes()).toEqual(['old']);
    await work(pair.old);
    expect(await settle(databases().old, databases().own)).toMatchObject({ open: { name: 'the old database' }, done: null });
  });

  it('begins only where the site is, and not in the middle of another move', async () => {
    await expect(move('own')).rejects.toThrow('The site does not work with the server’s database');
    const { old, own } = databases();
    await own.ready(randomUUID(), 60);
    await expect(move('old')).rejects.toThrow('An earlier move was not brought to its end: the server’s database is ready');
    expect(await settle(old, own)).toMatchObject({ open: { name: 'the old database' }, done: expect.stringContaining('is over') });
    expect(await openOnes()).toEqual(['old']);
  });

  it('goes back by itself when the two are not the same afterwards', async () => {
    const before = await contentOf(pair.old);
    await pair.own.owner.query('create index one_more on app.users (created_at)');
    try {
      await expect(move('old')).rejects.toThrow(/The two databases are not the same: indexes \d+ [0-9a-f]{32}; /);
    } finally {
      await pair.own.owner.query('drop index app.one_more');
    }
    expect(await settle(databases().old, databases().own)).toMatchObject({ open: { name: 'the old database' }, done: expect.stringContaining('undone') });
    expect(await openOnes()).toEqual(['old']);
    expect(await contentOf(pair.old)).toBe(before);
  });

  it('lets the site open its database again when the server is lost, but not before the time is over', async () => {
    const { old, own } = databases();
    const site = new pg.Client({ connectionString: pair.old.apiUrl });
    await site.connect();
    const abandoned = async () => (await site.query<{ open: boolean }>('select bedo_move.open_if_abandoned() as open')).rows[0]!.open;
    try {
      expect(await abandoned()).toBe(true);
      const turn = await old.close(600);
      expect(await abandoned()).toBe(false);
      await pair.old.owner.query("select bedo_move.note(obj_description('bedo_move'::regnamespace)::jsonb || '{\"until\":\"2026-01-01T00:00:00Z\"}')");
      expect(await abandoned()).toBe(true);
      expect(await openOnes()).toEqual(['old']);
      // The server is back, and wants to go on where it was.
      await own.ready(turn, 60);
      expect(await old.confirm(turn)).toBe(false);
      expect(await settle(old, own)).toMatchObject({ open: { name: 'the old database' } });
      expect(await openOnes()).toEqual(['old']);
    } finally {
      await site.end();
    }
  });

  it('keeps the old one when somebody opened it by hand while the site was on the server', async () => {
    await move('old');
    await expect(pair.old.owner.query('select bedo_move.open()')).rejects.toThrow('To bring the site back: bedo-live back, on the server.');
    await pair.old.owner.query('select bedo_move.open(true)');
    expect(await openOnes()).toEqual(['old', 'own']);
    expect(await settle(databases().old, databases().own)).toMatchObject({ open: { name: 'the old database' }, done: 'both were open, and the server’s database was closed' });
    expect(await openOnes()).toEqual(['old']);
  });

  it('opens neither when nothing says which one has the newest data', async () => {
    const { old, own } = databases();
    const turn = await old.close(60);
    expect(await old.confirm(turn)).toBe(true);
    expect(await settle(old, own)).toEqual({ open: null, done: null });
    expect(await openOnes()).toEqual([]);
    await pair.old.owner.query('select bedo_move.open(true)');
  });

  it('loses nothing that the site was told is written, and writes nothing twice, while people go on writing', async () => {
    const told: string[] = [];
    let writing = true;
    const person = async (who: number) => {
      const sites = { old: null as pg.Client | null, own: null as pg.Client | null };
      const connected = async (side: Side) => {
        if (!sites[side]) {
          const client = new pg.Client({ connectionString: pair[side].apiUrl });
          const lost = () => {
            sites[side] = null;
          };
          client.on('error', lost);
          client.on('end', lost);
          await client.connect();
          sites[side] = client;
        }
        return sites[side];
      };
      for (let n = 0; writing; n += 1) {
        const key = `person ${who}, message ${n}`;
        // As the app does it: the same message, until somebody says that it is written.
        for (let written = false; !written; ) {
          for (const side of ['old', 'own'] as const) {
            try {
              const client = await connected(side);
              await client.query("insert into app.ephemeral (key, value, expires_at) values ($1, '{}', 'infinity') on conflict (key) do nothing", [key]);
              written = true;
              break;
            } catch {
              // closed, or cut off in the middle: then nobody knows whether it was written
            }
          }
          if (!written) await new Promise((resolve) => setTimeout(resolve, 5));
        }
        told.push(key);
      }
      await Promise.all(Object.values(sites).map((client) => client?.end().catch(() => undefined)));
    };
    const people = Promise.all([1, 2, 3, 4].map(person));
    const counts: number[] = [];
    let at: Side = 'old';
    for (let round = 0; round < 4; round += 1) {
      await move(at);
      at = otherOf(at);
      const before = told.length;
      while (told.length < before + 40) await new Promise((resolve) => setTimeout(resolve, 10));
      counts.push(told.length);
    }
    writing = false;
    await people;
    expect(at).toBe('old');
    const { rows } = await pair.old.owner.query<{ key: string }>("select key from app.ephemeral where key like 'person %'");
    expect(rows.map(({ key }) => key).sort()).toEqual([...told].sort());
    expect(counts[0]).toBeGreaterThan(40);
  });
});
