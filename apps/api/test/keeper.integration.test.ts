import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runMigrations, SiteDatabase } from '@bedo/db';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentOf, createSitePair, fill, type SitePair } from '../../../packages/db/test/site-pair.js';
import { Keeper, type KeeperOptions, siteSaysIn, type SiteSays } from '../src/server/keeper.js';
import { type KeeperReport, reportIn } from '../src/server/report.js';
import { stateIn } from '../src/server/state.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

/** The long way to the old database: it can be cut, or go dead without a word. */
class Line {
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;
  works = true;
  port = 0;

  constructor(target: URL) {
    this.server = net.createServer((near) => {
      this.sockets.add(near);
      near.on('error', () => undefined);
      if (!this.works) return void near.destroy();
      const far = net.connect(Number(target.port || 5432), target.hostname);
      this.sockets.add(far);
      far.on('error', () => near.destroy());
      near.on('close', () => far.destroy());
      far.on('close', () => near.destroy());
      near.pipe(far);
      far.pipe(near);
    });
  }

  async open(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }

  cut(): void {
    this.works = false;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }

  /** Nothing comes through any more, and nobody is told. */
  goDead(): void {
    for (const socket of this.sockets) {
      socket.unpipe();
      socket.pause();
    }
  }

  async close(): Promise<void> {
    this.cut();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/** D-76: the program on the owner's server that moves the site and keeps the reserve. */
describe.runIf(enabled)('the keeper of the two databases (D-76)', () => {
  let pair: SitePair;
  let line: Line;
  let folder: string;
  /** The updates of the site that the server's program knows. */
  let migrations: string;
  let said: string[] = [];
  /** Where the site stands: what it sees of the two, and what is wrong with it. */
  let site: { serverAway: boolean; silent: boolean; databaseAway: boolean; broken: boolean };
  const asked = vi.fn<(says: SiteSays | null) => void>();

  const programSays = () => stateIn(path.join(folder, 'state'))();
  const isOpen = async (side: 'old' | 'own') => (await pair[side].owner.query<{ state: string }>('select state from bedo_move.state()')).rows[0]!.state === 'open';
  const report = () => reportIn(folder);
  const writeReport = (other: Partial<KeeperReport>) => writeFileSync(path.join(folder, 'report.json'), JSON.stringify({ ...report()!, ...other }));
  const diverged = () => path.join(folder, 'diverged');

  async function askSite(): Promise<SiteSays | null> {
    const says: SiteSays | null = site.silent ? null : { site: site.databaseAway ? 'away' : (await isOpen('old')) ? 'open' : 'closed', server: site.serverAway ? 'away' : programSays() };
    asked(says);
    return says;
  }

  /** What anybody who asks the site gets: from its own database, or from the server. */
  async function siteWorks(): Promise<boolean> {
    return !site.broken && ((await isOpen('old')) || (!site.serverAway && programSays() === 'open' && (await isOpen('own'))));
  }

  /** As a new run of the program. */
  function keeper(options: Partial<KeeperOptions> = {}): Keeper {
    const oldAddress = new URL(pair.old.copyUrl);
    oldAddress.hostname = '127.0.0.1';
    oldAddress.port = String(line.port);
    const old = new SiteDatabase('the old database', { connectionString: oldAddress.toString() });
    const own = new SiteDatabase("this server's database", { connectionString: pair.own.copyUrl });
    const made = new Keeper({
      old,
      own,
      compare: pair.compare,
      migrations,
      folder,
      diverged: diverged(),
      askSite,
      siteWorks,
      saveOwn: () => Promise.reject(new Error('nobody asked for this')),
      say: (text) => said.push(text.trim()),
      seconds: 60,
      patienceMs: 400,
      restMs: 0,
      restTimes: 0,
      ...options,
    });
    const run = (what: 'keep' | 'check' | 'move' | 'back') => async () => {
      try {
        await Keeper.prototype[what].call(made);
      } finally {
        await Promise.all([old.disconnect(), own.disconnect()]);
      }
    };
    return Object.assign(Object.create(made) as Keeper, { keep: run('keep'), check: run('check'), move: run('move'), back: run('back') });
  }

  /** Somebody uses the site, wherever it is. */
  async function write(text: string): Promise<void> {
    const side = (await isOpen('own')) ? 'own' : 'old';
    const client = new pg.Client({ connectionString: pair[side].apiUrl });
    await client.connect();
    try {
      await client.query("insert into app.ephemeral (key, value, expires_at) values ($1, '{}', 'infinity')", [text]);
    } finally {
      await client.end();
    }
  }
  const has = async (side: 'old' | 'own', text: string) => (await pair[side].owner.query('select from app.ephemeral where key = $1', [text])).rowCount === 1;
  const same = async () => expect(await contentOf(pair.own)).toBe(await contentOf(pair.old));

  beforeAll(async () => {
    pair = await createSitePair();
    migrations = pair.migrations;
    await fill(pair.old.owner, { people: 12, messages: 4 });
    line = await new Line(new URL(pair.old.copyUrl)).open();
    folder = mkdtempSync(path.join(tmpdir(), 'bedo-keeper-'));
  });

  afterAll(async () => {
    await line?.close();
    await pair?.drop();
    if (folder) rmSync(folder, { recursive: true, force: true });
  });

  beforeEach(() => {
    said = [];
    asked.mockClear();
    line.works = true;
    site = { serverAway: false, silent: false, databaseAway: false, broken: false };
  });

  it('brings the database on the server up to date while the site works with the old one', async () => {
    await write('before the move');
    await keeper().keep();
    await same();
    expect(programSays()).toBe('closed');
    expect(report()).toMatchObject({ open: 'old', problem: null, since: null, rows: expect.any(Number) });
    expect(said).toEqual([]);
    const first = report()!.asOf!;
    await keeper().keep();
    expect(Date.parse(report()!.asOf!)).toBeGreaterThan(Date.parse(first));
  });

  it('says it when the old database does not have the functions yet', async () => {
    await pair.old.owner.query('alter schema bedo_move rename to not_yet');
    try {
      await expect(keeper().keep()).rejects.toThrow('the old database does not have the functions for the move yet (docs/owner-sql/site-move-functions.sql)');
    } finally {
      await pair.old.owner.query('alter schema not_yet rename to bedo_move');
    }
    expect(report()).toMatchObject({ open: 'old', problem: expect.stringContaining('does not have the functions'), rows: expect.any(Number) });
    await keeper({ restMs: 60_000 }).keep();
    expect(report()).toMatchObject({ open: 'old', problem: null });
  });

  it('leaves the old database in peace for an hour then, but looks every minute where the site is', async () => {
    const before = report()!;
    await write('within the hour');
    await keeper({ restMs: 60_000 }).keep();
    expect(await has('own', 'within the hour')).toBe(false);
    expect(report()).toMatchObject({ open: 'old', asOf: before.asOf, rows: before.rows, problem: null });
    expect(Date.parse(report()!.at)).toBeGreaterThan(Date.parse(before.at));
    expect(programSays()).toBe('closed');

    // Not when the last try went wrong, or when the hour is over.
    writeReport({ problem: 'the line was cut', since: before.at });
    await keeper({ restMs: 60_000 }).keep();
    expect(await has('own', 'within the hour')).toBe(true);
    writeReport({ asOf: new Date(Date.now() - 61_000).toISOString() });
    await write('after the hour');
    await keeper({ restMs: 60_000 }).keep();
    expect(await has('own', 'after the hour')).toBe(true);
  });

  it('looks at everything that a move needs, and closes nothing', async () => {
    await write('while it looks');
    await keeper({ restMs: 60_000 }).check();
    expect(said).toEqual(['The site finds this server, 30 times out of 30', "Both databases are made in the same way, and this server's database has everything"]);
    await same();
    await pair.own.owner.query('create index one_more on app.users (created_at)');
    try {
      await expect(keeper().check()).rejects.toThrow(/^The two databases are not made in the same way: indexes \d+ /);
      await expect(keeper().move()).rejects.toThrow(/^NOT moved: The two databases are not made in the same way: .* The site goes on as before\.$/);
    } finally {
      await pair.own.owner.query('drop index app.one_more');
    }
    expect((await pair.old.owner.query('select state, turn from bedo_move.state()')).rows[0]).toEqual({ state: 'open', turn: null });
    expect(programSays()).toBe('closed');
  });

  it('does not ask the old database again for ten minutes when that did not let it in', async () => {
    const wrong = new URL(pair.old.copyUrl);
    wrong.password = 'another';
    const refused = path.join(folder, 'refused');
    const run = async (url: URL) => {
      const old = new SiteDatabase('the old database', { connectionString: url.toString() }, refused);
      await keeper({ old }).keep().finally(() => old.disconnect());
    };
    await expect(run(wrong)).rejects.toThrow('password authentication failed');
    // Also with the right one: whoever is refused again and again is shut out for longer.
    await expect(run(new URL(pair.old.copyUrl))).rejects.toThrow(/the old database refused this server a moment ago; the next try is possible after \d\d:\d\d UTC/);
    expect(programSays()).toBe('closed');
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60_000);
    utimesSync(refused, elevenMinutesAgo, elevenMinutesAgo);
    await run(new URL(pair.old.copyUrl));
    expect(report()).toMatchObject({ open: 'old', problem: null });
    expect(statSync(refused).mtimeMs).toBe(elevenMinutesAgo.getTime());
  });

  it('moves nothing when the site does not find the server, and closes nothing for that', async () => {
    await write('while there is no way');
    const refused = async (wrong: Partial<typeof site>, why: string) => {
      Object.assign(site, { serverAway: false, silent: false, databaseAway: false }, wrong);
      await expect(keeper().move()).rejects.toThrow(why);
      expect((await pair.old.owner.query('select state, turn from bedo_move.state()')).rows[0]).toEqual({ state: 'open', turn: null });
      expect(programSays()).toBe('closed');
    };
    await refused({ silent: true }, 'NOT moved: The site does not say how it finds this server');
    await refused({ serverAway: true }, 'NOT moved: The site does not reach this server');
    await refused({ databaseAway: true }, 'NOT moved: The site says that its database is away and this server closed');
    await expect(keeper().back()).rejects.toThrow('The site does not work on this server');
  });

  it('moves nothing when only some of the questions of the site get through to the server', async () => {
    let questions = 0;
    const why = 'answered with 403 by cloudflare on the way, not by the server';
    const some = async (): Promise<SiteSays> => ({ site: 'open', ...((questions += 1) % 10 === 0 ? { server: 'away', why } : { server: 'closed' }) });
    await expect(keeper({ askSite: some }).move()).rejects.toThrow(`NOT moved: The site reached this server only 27 of 30 times: ${why}. The site goes on as before.`);
    questions = 0;
    await expect(keeper({ askSite: async () => ((questions += 1) === 9 ? null : { site: 'open', server: 'closed' }) }).move()).rejects.toThrow('NOT moved: The site reached this server only 29 of 30 times: it did not answer in time. The site goes on as before.');
    expect((await pair.old.owner.query('select state, turn from bedo_move.state()')).rows[0]).toEqual({ state: 'open', turn: null });
    expect(programSays()).toBe('closed');
  });

  it('is back at once when the site loses the way to the server in the last moment', async () => {
    const lost = async (): Promise<SiteSays> => ({ site: 'open', server: programSays() === 'moving' ? 'away' : 'closed' });
    await expect(keeper({ askSite: lost }).move()).rejects.toThrow('NOT moved: the site lost the way to this server. The site goes on with the old database, as before.');
    expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([true, false, 'closed']);
  });

  it('undoes the move when the two are not the same in the end', async () => {
    // Somebody changes the one on the server in the last moment.
    const own = new SiteDatabase("this server's database", { connectionString: pair.own.copyUrl });
    const describeIt = own.describe.bind(own);
    let looks = 0;
    own.describe = async (compare) => {
      if ((looks += 1) === 2) await pair.own.owner.query('create index one_more on app.users (created_at)');
      return describeIt(compare);
    };
    try {
      await expect(keeper({ own }).move()).rejects.toThrow(/NOT moved: The two databases are not the same: .* The site goes on with the old database, as before\.$/);
    } finally {
      await own.disconnect();
      await pair.own.owner.query('drop index app.one_more');
    }
    expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([true, false, 'closed']);
    expect(said).toContain('Found: a move that was cut off was undone: the site works with the old database');
    await write('after a move that was undone');
  });

  it('moves the site, tells what it does, and keeps the old database up to date from then on', async () => {
    await write('just before');
    const until: number[] = [];
    await keeper({
      askSite: async () => {
        const word = readFileSync(path.join(folder, 'state'), 'utf8');
        if (word.startsWith('moving')) until.push(Number(word.split(' ')[1]) - Date.now() / 1000);
        return askSite();
      },
    }).move();
    expect(until).toHaveLength(1);
    expect(until[0]).toBeGreaterThan(55);
    expect(until[0]).toBeLessThanOrEqual(60);
    expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([false, true, 'open']);
    await same();
    expect(await has('own', 'just before')).toBe(true);
    expect(said).toEqual([
      '1/5 Looking at both databases, and at the way from the site to this server',
      'The site finds this server, 30 times out of 30',
      "Both databases are made in the same way, and this server's database has everything",
      "2/5 Bringing this server's database up to date, while the site goes on",
      expect.stringMatching(/^\d+ rows, \d+ of them were new or changed$/),
      '3/5 The short stop: nothing is written now, and what people write waits in their app',
      'the old database is closed for the site',
      expect.stringMatching(/^this server's database has everything: \d+ rows, 0 of them were new or changed$/),
      'Both are the same, value for value',
      "The site works with this server's database",
      expect.stringMatching(/^The site stood still for \d+ seconds$/),
      '4/5 Looking at the site itself',
      "It answers, with this server's database",
      '5/5 The old database goes on as a reserve',
      'the old database has everything, and gets what is new every minute',
    ]);
    await expect(keeper().move()).rejects.toThrow('The site works on this server already');

    await write('on the server');
    expect(await has('old', 'on the server')).toBe(false);
    // The photos and files stay at Supabase, and only the old database has the list of them.
    expect(report()).toMatchObject({ files: null, fileBytes: null, freeBytes: expect.any(Number) });
    await pair.old.owner.query(`create schema storage; create table storage.objects (bucket_id text, name text, metadata jsonb);
      insert into storage.objects values ('chat-media', 'a/1', '{"size": 1000}'), ('stickers', 'b/2', '{"size": 24}'), ('stickers', 'b/3', null)`);
    await keeper().keep();
    expect(await has('old', 'on the server')).toBe(true);
    await same();
    expect(report()).toMatchObject({ open: 'server', problem: null, files: 3, fileBytes: 1024 });
    expect(report()!.freeBytes).toBeGreaterThan(1_000_000);
    // Without an answer the last numbers stay, and the two databases are the same all the same.
    await pair.old.owner.query('alter table storage.objects rename column metadata to other');
    await keeper().keep();
    expect(report()).toMatchObject({ problem: null, files: 3, fileBytes: 1024 });
    await pair.old.owner.query('drop schema storage cascade');
  });

  it('says since when the reserve is behind, and why', async () => {
    await pair.own.owner.query("insert into app_meta.schema_migrations (version, name, checksum) values ('29991231000000', 'later', 'x')");
    const before = report()!;
    const why = 'The two databases are not made in the same way: only in the first: update 29991231000000_later, which this server does not know yet';
    await expect(keeper().keep()).rejects.toThrow(why);
    const first = report()!;
    expect(first).toMatchObject({ open: 'server', asOf: before.asOf, rows: before.rows, problem: `the old database could not be brought up to date: ${why}` });
    expect(first.since).toBe(first.at);
    await expect(keeper().keep()).rejects.toThrow();
    expect(report()).toMatchObject({ since: first.since, asOf: before.asOf });
    expect(programSays()).toBe('open');
    await pair.own.owner.query("delete from app_meta.schema_migrations where version = '29991231000000'");
    await keeper().keep();
    expect(report()).toMatchObject({ problem: null, since: null });
  });

  it('brings an update that the server got to the old database, and rests the longer the more there is to read', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'bedo-updates-'));
    cpSync(migrations, folder, { recursive: true });
    writeFileSync(path.join(folder, '29991231000000_later.sql'), "create table app.later (id int primary key, note text not null default 'from the update'); insert into app.later values (1);");
    await runMigrations({ connectionString: pair.own.temp.url, migrationsDir: folder });
    await pair.own.owner.query("insert into app.later values (2, 'on the server')");
    const known = migrations;
    migrations = folder;
    try {
      await keeper().keep();
      expect(said).toEqual(['the old database got the update 29991231000000_later']);
      expect((await pair.old.owner.query('select note from app.later order by id')).rows).toEqual([{ note: 'from the update' }, { note: 'on the server' }]);
      await same();

      const { milliseconds } = report()!;
      expect(milliseconds).toBeGreaterThan(0);
      const lastTime = (secondsAgo: number, took: number) => writeReport({ asOf: new Date(Date.now() - secondsAgo * 1000).toISOString(), milliseconds: took });
      lastTime(60, 5_000);
      await write('while it rests');
      await keeper({ restTimes: 20 }).keep();
      expect(await has('old', 'while it rests')).toBe(false);
      lastTime(101, 5_000);
      await keeper({ restTimes: 20 }).keep();
      expect(await has('old', 'while it rests')).toBe(true);
    } finally {
      migrations = known;
      for (const side of ['own', 'old'] as const) await pair[side].owner.query("drop table app.later; delete from app_meta.schema_migrations where version = '29991231000000'");
    }
  });

  describe('when the old database does not answer', () => {
    it('goes on with the open one on the server', async () => {
      line.cut();
      await expect(keeper().keep()).rejects.toThrow();
      expect(programSays()).toBe('open');
      expect(asked).not.toHaveBeenCalled();
      expect(report()).toMatchObject({ open: 'server', problem: expect.stringContaining('the old database could not be brought up to date') });
    });

    it('asks the site after a restart, and opens when that says that its own one is closed, or nobody knows more', async () => {
      for (const how of [{}, { databaseAway: true }, { silent: true }]) {
        Object.assign(site, { databaseAway: false, silent: false }, how);
        rmSync(path.join(folder, 'state'));
        line.cut();
        await expect(keeper().keep()).rejects.toThrow();
        expect(programSays(), JSON.stringify(how)).toBe('open');
        expect(said).toContain("The old database does not answer, and the site goes on with this server's database");
        expect(asked).toHaveBeenCalled();
      }
    });

    it('stays closed after a restart when somebody has opened the old one meanwhile, and keeps what only the server has', async () => {
      await write('the last words on the server');
      rmSync(path.join(folder, 'state'));
      line.cut();
      await pair.old.owner.query('select bedo_move.open(true)');
      await expect(keeper().keep()).rejects.toThrow('The site works with the old database, which does not answer here');
      expect(programSays()).toBe('closed');

      // It answers again: both are open, and only one stays. Its data does not take the other's place before that is kept.
      line.works = true;
      await expect(keeper({ saveOwn: () => Promise.reject(new Error('the disk is full')) }).keep()).rejects.toThrow('the disk is full');
      expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([true, false, 'closed']);
      expect([await has('own', 'the last words on the server'), await has('old', 'the last words on the server')]).toEqual([true, false]);
      expect(existsSync(diverged())).toBe(true);
      const saved = vi.fn(async () => {
        expect(await has('own', 'the last words on the server')).toBe(true);
        return '/somewhere/kept.dump';
      });
      await keeper({ saveOwn: saved }).keep();
      expect(saved).toHaveBeenCalledTimes(1);
      expect(said).toContain('The site went on with the old database. What was on this server is kept in /somewhere/kept.dump');
      await same();
      await keeper({ saveOwn: saved }).keep();
      expect(saved).toHaveBeenCalledTimes(1);
    });

    it('says that this server is closed when the line is cut in the middle of a move, so that the site can go on, and undoes the move later', async () => {
      const cutAt = (words: string) => keeper({ say: (text) => (said.push(text.trim()), text.includes(words) && line.cut()) });
      await expect(cutAt('is closed for the site').move()).rejects.toThrow(/NOT moved: .* The two databases cannot both be asked now; this is tried again by itself\.$/);
      expect(programSays()).toBe('closed');
      expect([await isOpen('old'), await isOpen('own')]).toEqual([false, false]);
      line.works = true;
      await keeper().keep();
      expect(said).toContain('Found: a move that was cut off was undone: the site works with the old database');
      expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([true, false, 'closed']);
      await same();
    });

    it('brings a move to its end when only the last answer was lost', async () => {
      const own = new SiteDatabase("this server's database", { connectionString: pair.own.copyUrl });
      const open = own.open.bind(own);
      own.open = async () => {
        await open();
        throw new Error('no answer');
      };
      await keeper({ own }).move();
      await own.disconnect();
      expect(said).toContain('no answer');
      expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([false, true, 'open']);
    });
  });

  it('goes back with everything', async () => {
    await write('the last on the server');
    await keeper().back();
    expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([true, false, 'closed']);
    expect(await has('old', 'the last on the server')).toBe(true);
    await same();
    expect(report()).toMatchObject({ open: 'old', problem: null });
    await write('and here it goes on');
  });

  it('goes back by itself, with what was written meanwhile, when the site does not answer through the server', async () => {
    let wrote = false;
    await expect(
      keeper({
        siteWorks: async () => {
          if (await isOpen('old')) return true;
          if (!wrote) await write('in the minute on the server');
          wrote = true;
          return false;
        },
      }).move(),
    ).rejects.toThrow('NOT moved: the site did not answer through this server. It is back at the old database, with everything that was written meanwhile.');
    expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([true, false, 'closed']);
    expect(await has('old', 'in the minute on the server')).toBe(true);
  });

  it('gives up when the line goes dead, no later than the site does', async () => {
    const began = Date.now();
    await expect(
      keeper({ seconds: 30, patienceMs: 1_000, say: (text) => (said.push(text.trim()), text.includes('is closed for the site') && line.goDead()) }).move(),
    ).rejects.toThrow('The site goes on with the old database, as before.');
    expect(Date.now() - began).toBeGreaterThan(29_000);
    expect(Date.now() - began).toBeLessThan(40_000);
    expect([await isOpen('old'), await isOpen('own'), programSays()]).toEqual([true, false, 'closed']);
  }, 60_000);

  it('does nothing when neither database says that it has the newest data', async () => {
    await pair.old.owner.query('select bedo_move.close(60)');
    await pair.old.owner.query('select bedo_move.stay_closed()');
    await write('nobody can').catch(() => undefined);
    await expect(keeper().keep()).rejects.toThrow('Both databases are closed, and neither of them says that it has the newest data');
    expect(programSays()).toBe('closed');
    expect(report()).toMatchObject({ open: null, problem: expect.stringContaining('Both databases are closed') });
    await pair.old.owner.query('select bedo_move.open(true)');
    await keeper().keep();
    expect(report()).toMatchObject({ open: 'old', problem: null });
  });

  it('understands only the site itself', () => {
    expect(siteSaysIn('{"site":"open","server":"closed","milliseconds":3}')).toEqual({ site: 'open', server: 'closed' });
    expect(siteSaysIn('{"site":"open","server":"away","why":"TimeoutError","milliseconds":3}')).toEqual({ site: 'open', server: 'away', why: 'TimeoutError' });
    for (const text of ['<!doctype html>', '{}', '', '{"error":{"code":"NOT_FOUND"}}']) expect(siteSaysIn(text), text).toBeNull();
    writeFileSync(path.join(folder, 'report.json'), 'half of i');
    expect(report()).toBeNull();
  });
});
