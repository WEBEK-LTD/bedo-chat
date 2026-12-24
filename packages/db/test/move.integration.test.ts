import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { isDatabaseClosed } from '../src/index.js';
import { settle, type SiteDatabase, transfer } from '../src/move.js';
import { contentOf, createSitePair, described, fill, imageOf, type SideOfPair, type SitePair } from './site-pair.js';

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
    // A copy is accepted only when the site has nothing outside its own schemas: the move keeps nothing in a table.
    expect(own).toContain('tables of the site in other schemas 0');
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
    const turn = randomUUID();
    await own.expect(turn);
    await own.ready(turn, 60);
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
      await own.expect(turn);
      await own.ready(turn, 60);
      expect(await old.confirm(turn)).toBe(false);
      expect(await settle(old, own)).toMatchObject({ open: { name: 'the old database' } });
      expect(await openOnes()).toEqual(['old']);
    } finally {
      await site.end();
    }
  });

  it('does nothing that belongs to another move, however late it is told', async () => {
    const { old, own } = databases();
    const first = await old.close(60);
    await own.expect(first);
    expect(await settle(old, own)).toMatchObject({ open: { name: 'the old database' }, done: expect.stringContaining('undone') });
    // The line was cut, and what was sent before that arrives now.
    const late = 'does not wait for the move with this number';
    await expect(own.ready(first, 60)).rejects.toThrow(late);
    await expect(own.goOn(first)).rejects.toThrow('the server’s database was not opened: it is not as this move left it');
    await expect(old.give(first)).rejects.toThrow('This database does not give anything away with this number: it is open');
    expect(await old.confirm(first)).toBe(false);
    expect(await openOnes()).toEqual(['old']);

    // Also in the middle of the next one.
    const second = randomUUID();
    await own.expect(second);
    await old.close(60, second);
    await expect(own.ready(first, 60)).rejects.toThrow(late);
    await expect(old.give(first)).rejects.toThrow('it is closing');
    await expect(old.goOn(first)).rejects.toThrow('was not opened');
    expect(await old.confirm(first)).toBe(false);
    await old.give(second);
    await own.ready(second, 60);
    await expect(own.goOn(first)).rejects.toThrow('was not opened');
    expect([(await old.stand()).state, (await own.stand()).state]).toEqual(['given', 'ready']);
    // Everything had arrived, so this one comes to its end.
    expect(await settle(old, own)).toMatchObject({ open: { name: 'the server’s database' }, done: expect.stringContaining('came to its end') });
    expect(await openOnes()).toEqual(['own']);
    await move('own');
    expect(await openOnes()).toEqual(['old']);
  });

  it('keeps the old one when somebody opened it by hand while the site was on the server', async () => {
    await move('old');
    await expect(pair.old.owner.query('select bedo_move.open()')).rejects.toThrow('To bring the site back: bedo-live back, on the server.');
    await pair.old.owner.query('select bedo_move.open(true)');
    expect(await openOnes()).toEqual(['old', 'own']);
    const { old, own } = databases();
    await expect(settle(old, own, () => { throw new Error('the disk is full'); })).rejects.toThrow('the disk is full'); // prettier-ignore
    expect(await openOnes()).toEqual(['old', 'own']);
    let told = 0;
    const givesWay = () => void (told += 1);
    expect(await settle(old, own, givesWay)).toMatchObject({ open: { name: 'the old database' }, done: 'both were open, and the server’s database was closed' });
    expect(await openOnes()).toEqual(['old']);
    expect(told).toBe(1);

    // Or while it was on its way back, and what was written on the server last has not arrived yet.
    await move('old');
    for (const gave of [false, true]) {
      const turn = randomUUID();
      await old.expect(turn);
      await own.close(60, turn);
      if (gave) await own.give(turn);
      await pair.old.owner.query('select bedo_move.open(true)');
      expect(await settle(old, own, givesWay)).toMatchObject({ open: { name: 'the old database' } });
      expect([await openOnes(), told]).toEqual([['old'], gave ? 3 : 2]);
      if (!gave) await move('old');
    }
    // Before the move the one on the server has nothing of its own.
    const turn = randomUUID();
    await own.expect(turn);
    await own.ready(turn, 60);
    expect(await settle(old, own, givesWay)).toMatchObject({ open: { name: 'the old database' } });
    expect([await openOnes(), told]).toEqual([['old'], 3]);
  });

  it('goes on with the old one when the server comes back with its disk of an earlier time', async () => {
    const { old, own } = databases();
    await move('old');
    let told = 0;
    const lookAgain = () => settle(old, own, () => void (told += 1));
    await work(pair.own);
    await own.giveTo(old);
    expect(await lookAgain()).toMatchObject({ open: { name: 'the server’s database' }, done: null });

    // What only the server had is gone with its disk, and nobody can say more than that.
    let putBack = await imageOf(pair.own);
    await work(pair.own);
    await putBack();
    expect(await lookAgain()).toMatchObject({ open: { name: 'the server’s database' }, done: null });
    expect(told).toBe(0);

    // The image can also be from the stop of a way back that was undone.
    for (const state of ['open', 'closing', 'given'] as const) {
      const turn = randomUUID();
      if (state !== 'open') await own.close(60, turn);
      if (state === 'given') await own.give(turn);
      putBack = await imageOf(pair.own);
      if (state !== 'open') await own.goOn(turn);
      await work(pair.own);
      await own.giveTo(old);
      const newest = await contentOf(pair.old);
      await putBack();
      if (state === 'open') {
        // It goes on by itself, and does as much as it has forgotten.
        await work(pair.own);
        await expect(own.giveTo(old)).rejects.toThrow('The other database has something that this one never had, so it stays as it is');
      }
      expect(await lookAgain()).toMatchObject({
        open: { name: 'the old database' },
        done: 'the server’s database came back as it was at an earlier time, and the old database has what came after that: the site works with the old database',
      });
      expect(await openOnes()).toEqual(['old']);
      expect(await contentOf(pair.old)).toBe(newest);
      await move('old');
    }
    expect(told).toBe(3);
    await move('own');
  });

  it('tries at the open one whether everything may be done that a move needs, and leaves no trace', async () => {
    const { old, own } = databases();
    const site = new pg.Client({ connectionString: pair.old.apiUrl });
    await site.connect();
    const before = [await contentOf(pair.old), await old.stand()];
    let answers = 0;
    let over = false;
    const people = (async () => {
      while (!over) answers += (await site.query('select 1 from app.access_settings')).rowCount!;
    })();
    await old.rehearse();
    over = true;
    await people;
    await site.end();
    expect(answers).toBeGreaterThan(0);
    expect([await contentOf(pair.old), await old.stand()]).toEqual(before);
    expect(await openOnes()).toEqual(['old']);

    // A step that is not possible there.
    await pair.old.owner.query('alter function bedo_move.begin_writing() rename to not_here');
    try {
      await expect(old.rehearse()).rejects.toThrow('bedo_move.begin_writing() does not exist');
    } finally {
      await pair.old.owner.query('alter function bedo_move.not_here() rename to begin_writing');
    }
    expect(await old.stand()).toEqual(before[1]);
    await expect(own.rehearse()).rejects.toThrow('This database is closed already');
    await old.rehearse();
  });

  it('goes on with the old one when both are closed and no move is at work, unless another server has the site', async () => {
    const { old, own } = databases();
    const lookAgain = () => settle(old, own, () => expect.fail('nothing is only on the server'));
    const done = 'both were closed, and the site did not work with the server’s database: it goes on with the old database';
    const upToDate = (ago: string) => pair.old.owner.query("select bedo_move.note(jsonb_build_object('state', 'closed', 'as_of', now() - $1::interval))", [ago]);

    // The server's disk is from the middle of the move.
    const turn = randomUUID();
    await own.expect(turn);
    await old.close(60, turn);
    expect(await old.confirm(turn)).toBe(true);
    expect(await lookAgain()).toMatchObject({ open: { name: 'the old database' }, done });
    expect(await openOnes()).toEqual(['old']);

    // It is from before the move, or it is another server.
    await old.confirm(await old.close(60));
    await upToDate('14 minutes');
    await expect(lookAgain()).rejects.toThrow('Both databases are closed, and another server may be at work: the old database was brought up to date less than 15 minutes ago.');
    expect(await openOnes()).toEqual([]);
    await upToDate('16 minutes');
    expect(await lookAgain()).toMatchObject({ open: { name: 'the old database' }, done });
    expect(await openOnes()).toEqual(['old']);

    // The old one had everything already when the server came back with a disk from before that.
    await old.confirm(await old.close(60));
    const back = randomUUID();
    await old.expect(back);
    await old.ready(back, 60);
    expect(await lookAgain()).toMatchObject({ open: { name: 'the old database' }, done });
    expect(await openOnes()).toEqual(['old']);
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
