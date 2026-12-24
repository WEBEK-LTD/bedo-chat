import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeEqual, settle, type SiteDatabase, transfer } from '@bedo/db';
import { stateIn } from './state.js';

/**
 * D-76: moves the site between the old database and the one on this server, and keeps the one that it does not work with
 * up to date. The two databases know themselves which one that is (docs/owner-sql/site-move-functions.sql), so every run
 * begins by asking them, and whatever cut the last run off is brought to its end or undone first.
 *
 * One run at a time (the units on the server see to that). It has no part in answering requests: it only tells the
 * program (main.ts) in a file whether this server is the one the site works with.
 */

/** What the site says at /api/health/server: which of its two databases it finds open, from where it is. */
export interface SiteSays {
  site: 'open' | 'closed' | 'away';
  server: 'open' | 'moving' | 'closed' | 'away';
}

export function siteSaysIn(text: string): SiteSays | null {
  try {
    const { site, server } = JSON.parse(text) as Partial<SiteSays>;
    return site && server ? { site, server } : null;
  } catch {
    return null; // a page, or something on the way
  }
}

/** What the last run found, for people (bedo-live status) and for the program. */
export interface KeeperReport {
  /** Which database the site works with. */
  open: 'server' | 'old' | null;
  /** Up to when the other one has everything, and how many rows that are. */
  asOf: string | null;
  rows: number | null;
  /** Why the other one has not got the newest, and since when. */
  problem: string | null;
  since: string | null;
  at: string;
}

export interface KeeperOptions {
  old: SiteDatabase;
  own: SiteDatabase;
  /** The text of deploy/server/compare.sql. */
  compare: string;
  /** Where `state` (state.ts) and `report.json` are. A restart of the server clears it away. */
  folder: string;
  /** A file that stays, for what must not be forgotten: see keepWhatOnlyThisServerHas(). */
  diverged: string;
  askSite(): Promise<SiteSays | null>;
  /** Whether the site answers a question that needs its database. */
  siteWorks(): Promise<boolean>;
  /** Writes the server's database into a file that stays, and says where. */
  saveOwn(): Promise<string>;
  say?: (line: string) => void;
  /** How long the site may stand still at most. After that it opens its own database again, if this server is lost. */
  seconds?: number;
  /** How long to wait for a database or the site that does not answer. Tests wait less. */
  patienceMs?: number;
}

/** Changes that one round may leave to the short stop. */
const FEW_CHANGES = 300;
const MOST_ROUNDS = 5;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const words = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 500);

export class Keeper {
  private readonly say: (line: string) => void;
  private readonly seconds: number;
  private readonly patienceMs: number;

  constructor(private readonly options: KeeperOptions) {
    this.say = options.say ?? (() => undefined);
    this.seconds = options.seconds ?? 180;
    this.patienceMs = options.patienceMs ?? 120_000;
  }

  /** Every few minutes, and when the server starts: puts right what was cut off, and brings the other database up to date. */
  async keep(): Promise<void> {
    const { old, own } = this.options;
    await this.until(() => own.stand(), 'The database on this server does not answer');
    const open = await this.where();
    if (!open) {
      const problem = 'Both databases are closed, and neither of them says that it has the newest data. Nothing was changed.';
      this.report({ open: null, problem });
      throw new Error(problem);
    }
    await this.update(open, open === old ? own : old);
  }

  /** The site moves to this server. If anything goes wrong, it goes on with the old database. */
  async move(): Promise<void> {
    const { old, own } = this.options;
    this.say('1/5 Looking at both databases, and at the way from the site to this server');
    if ((await this.where()) !== old) throw new Error('The site works on this server already, or it is not known where it works: bedo-live status');
    const says = await this.options.askSite();
    if (!says) throw new Error('NOT moved: the site does not say how it finds this server. Is its newest version online?');
    if (says.server === 'away') throw new Error('NOT moved: the site does not reach this server');
    if (says.site !== 'open' || says.server !== 'closed') throw new Error(`NOT moved: the site says that its database is ${says.site} and this server ${says.server}`);
    this.say('  The site finds this server');
    await this.travel(old, own);
    this.say('5/5 The old database goes on as a reserve');
    await this.updateAndSay(own, old);
  }

  /** The site goes back to the old database, with everything that was written on this server. */
  async back(): Promise<void> {
    const { old, own } = this.options;
    this.say('1/5 Looking at both databases');
    if ((await this.where()) !== own) throw new Error('The site does not work on this server: bedo-live status');
    await this.travel(own, old);
    this.say('5/5 The database on this server goes on beside it');
    await this.updateAndSay(old, own);
  }

  private async updateAndSay(open: SiteDatabase, other: SiteDatabase): Promise<void> {
    try {
      await this.update(open, other);
      this.say(`  ${other.name} has everything, and gets what is new every minute`);
    } catch (error) {
      this.say(`  Not yet. It is tried again by itself: ${words(error)}`);
    }
  }

  /** The way itself, the same in both directions. */
  private async travel(from: SiteDatabase, to: SiteDatabase): Promise<void> {
    const { own, compare } = this.options;
    this.say(`2/5 Bringing ${to.name} up to date, while the site goes on`);
    for (let round = 1; round <= MOST_ROUNDS; round += 1) {
      const { rows, changes } = await makeEqual(await from.connection(), await to.connection());
      const added = changes.reduce((sum, change) => sum + change.added, 0);
      this.say(`  ${rows} rows, ${added} of them were new or changed`);
      if (added <= FEW_CHANGES) break;
    }

    this.say('3/5 The short stop: nothing is written now, and what people write waits in their app');
    const began = Date.now();
    let problem = '';
    let open: SiteDatabase | null;
    try {
      this.moving();
      if (to === own && (await this.options.askSite())?.server !== 'moving') throw new Error('the site lost the way to this server');
      await this.inTime(transfer(from, to, { compare, seconds: this.seconds, say: (line) => this.say(`  ${line}`) }));
      this.state(to === own ? 'open' : 'closed');
      open = to;
    } catch (error) {
      problem = words(error);
      this.say(`  ${problem}`);
      open = await this.afterFailure();
    }
    if (open !== to) {
      throw new Error(open ? `NOT moved: ${problem}. The site goes on with ${from.name}, as before.` : `NOT moved: ${problem}. The two databases cannot both be asked now; this is tried again by itself.`);
    }
    this.say(`  The site stood still for ${Math.max(1, Math.round((Date.now() - began) / 1000))} seconds`);

    this.say('4/5 Looking at the site itself');
    if (await this.siteIsThere(to)) {
      this.say(`  It answers, with ${to.name}`);
      return;
    }
    if (to !== own) throw new Error(`The site works with ${to.name} now, but it does not answer yet. Look at it, and at bedo-live status.`);
    this.say('  It does not answer through this server, so it goes back');
    await this.travel(to, from);
    throw new Error(`NOT moved: the site did not answer through this server. It is back at ${from.name}, with everything that was written meanwhile.`);
  }

  /**
   * Which database the site works with, after a move that was cut off was brought to its end or undone. Tells the program.
   * null: both are closed, and nothing says which one has the newest data.
   */
  private async where(): Promise<SiteDatabase | null> {
    try {
      return await this.askBoth();
    } catch (error) {
      return this.withoutTheOldOne(error);
    }
  }

  private async askBoth(): Promise<SiteDatabase | null> {
    const { old, own } = this.options;
    const [first, second] = await Promise.all([old.stand(), own.stand()]);
    // Before the server's own one is closed: whoever comes next has to know, also when this run ends here.
    if (first.state === 'open' && second.state === 'open') writeFileSync(this.options.diverged, `${new Date().toISOString()}\n`);
    const { open, done } = await settle(old, own);
    if (done) this.say(`Found: ${done}`);
    this.state(open === own ? 'open' : 'closed');
    return open;
  }

  /**
   * The old database does not answer. The site goes on with the one on this server if that is open and nobody has opened
   * the old one meanwhile: after a time in which this server was gone, only the site can say that.
   */
  private async withoutTheOldOne(error: unknown): Promise<SiteDatabase | null> {
    const { old, own } = this.options;
    await old.abandon();
    const { state } = await own.stand();
    if (state !== 'open') {
      // In the middle of a move the site may open the old one by itself, once it hears that nobody answers here.
      this.state('closed');
      throw error;
    }
    if (this.programSays() === 'open') return own;
    const last = Date.now() + this.patienceMs;
    for (;;) {
      const says = await this.options.askSite();
      if (says?.site === 'closed') break;
      if (says?.site === 'open') {
        this.state('closed');
        throw new Error(`The site works with the old database, which does not answer here: ${words(error)}`);
      }
      if (Date.now() > last) break;
      await pause(Math.min(5_000, this.patienceMs / 10));
      try {
        return await this.askBoth();
      } catch {
        await old.abandon();
      }
    }
    this.say(`The old database does not answer, and the site goes on with ${own.name}`);
    this.state('open');
    return own;
  }

  /** After a step of a move failed: asks until both databases have said how they are. */
  private async afterFailure(): Promise<SiteDatabase | null> {
    const { old, own } = this.options;
    const last = Date.now() + Math.min(this.patienceMs, this.seconds * 1000);
    for (;;) {
      await Promise.all([old.abandon(), own.abandon()]);
      try {
        return await this.where();
      } catch (error) {
        if (Date.now() > last) return null;
        this.say(`  ${words(error)}`);
        await pause(Math.min(2_000, this.patienceMs / 10));
      }
    }
  }

  /** Gives `other` what `open` has, and writes down how that went. */
  private async update(open: SiteDatabase, other: SiteDatabase): Promise<void> {
    const { own } = this.options;
    const where = open === own ? 'server' : 'old';
    try {
      if (other === own) await this.keepWhatOnlyThisServerHas();
      const { rows, asOf } = await makeEqual(await open.connection(), await other.connection());
      this.report({ open: where, asOf: asOf.toISOString(), rows, problem: null });
    } catch (error) {
      await Promise.all([open.abandon(), other.abandon()]);
      this.report({ open: where, problem: `${other.name} could not be brought up to date: ${words(error)}` });
      throw error;
    }
  }

  /**
   * Somebody opened the old database while this server was gone, or beside it. What was written here last may be only here,
   * so all of it goes into a file before the old one's data takes its place.
   */
  private async keepWhatOnlyThisServerHas(): Promise<void> {
    if (!read(this.options.diverged)) return;
    this.say(`The site went on with the old database. What was on this server is kept in ${await this.options.saveOwn()}`);
    rmSync(this.options.diverged, { force: true });
  }

  /** The site answers for one who asks it from outside, with the database that it has to work with now. */
  private async siteIsThere(to: SiteDatabase): Promise<boolean> {
    const wanted: SiteSays = to === this.options.own ? { site: 'closed', server: 'open' } : { site: 'open', server: 'closed' };
    const last = Date.now() + Math.min(this.patienceMs, 60_000);
    for (;;) {
      const [says, works] = await Promise.all([this.options.askSite(), this.options.siteWorks()]);
      if (works && says?.site === wanted.site && says.server === wanted.server) return true;
      if (Date.now() > last) return false;
      await pause(Math.min(1_000, this.patienceMs / 10));
    }
  }

  /** Not longer than the site waits: then both lines are cut, and the step that waits for an answer fails. */
  private async inTime<T>(work: Promise<T>): Promise<T> {
    const { old, own } = this.options;
    const limit = setTimeout(() => void Promise.all([old.abandon(), own.abandon()]), this.seconds * 1000);
    try {
      return await work;
    } finally {
      clearTimeout(limit);
    }
  }

  private async until<T>(ask: () => Promise<T>, otherwise: string): Promise<T> {
    const last = Date.now() + this.patienceMs;
    for (;;) {
      try {
        return await ask();
      } catch (error) {
        if (Date.now() > last) throw new Error(`${otherwise}: ${words(error)}`, { cause: error });
        await pause(Math.min(1_000, this.patienceMs / 10));
      }
    }
  }

  // --- the files --------------------------------------------------------------------------------------------------------

  private programSays() {
    return stateIn(path.join(this.options.folder, 'state'))();
  }

  private state(word: 'open' | 'closed'): void {
    if (this.programSays() !== word || read(path.join(this.options.folder, 'state')) !== word) this.write('state', `${word}\n`);
  }

  /** Until the site may open its own database again. */
  private moving(): void {
    this.write('state', `moving ${Math.floor(Date.now() / 1000) + this.seconds}\n`);
  }

  private report(now: Partial<KeeperReport> & Pick<KeeperReport, 'open' | 'problem'>): void {
    const at = new Date().toISOString();
    const before = reportIn(this.options.folder);
    const same = before?.open === now.open ? before : null;
    const since = now.problem ? (same?.since ?? at) : null;
    this.write('report.json', `${JSON.stringify({ asOf: same?.asOf ?? null, rows: same?.rows ?? null, ...now, since, at } satisfies KeeperReport)}\n`);
  }

  /** The whole file, or the one before it. */
  private write(name: string, text: string): void {
    const file = path.join(this.options.folder, name);
    writeFileSync(`${file}.new`, text, { mode: 0o644 });
    renameSync(`${file}.new`, file);
  }
}

function read(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

/** What the last run wrote down. null: there was none since the server started. */
export function reportIn(folder: string): KeeperReport | null {
  try {
    return JSON.parse(readFileSync(path.join(folder, 'report.json'), 'utf8')) as KeeperReport;
  } catch {
    return null;
  }
}
