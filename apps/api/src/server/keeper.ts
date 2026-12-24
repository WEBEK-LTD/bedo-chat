import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Equality, sameUpdates, settle, type SiteDatabase, transfer } from '@bedo/db';
import { type KeeperReport, reportIn } from './report.js';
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
  /** away: what came instead of an answer of the server. */
  why?: string;
}

export function siteSaysIn(text: string): SiteSays | null {
  try {
    const { site, server, why } = JSON.parse(text) as Partial<SiteSays>;
    return site && server ? { site, server, ...(why ? { why } : {}) } : null;
  } catch {
    return null; // a page, or something on the way
  }
}

export interface KeeperOptions {
  old: SiteDatabase;
  own: SiteDatabase;
  /** The text of deploy/server/compare.sql. */
  compare: string;
  /** The folder of the site's updates (supabase/migrations). */
  migrations: string;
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
  /** As long as the site works with the old database, the one on this server is brought up to date only this often. */
  restMs?: number;
  /**
   * To see what is new both databases read everything they have. The more that is, the longer they rest: after a second
   * of work for so many. (The long way to the old one is no work. With it, a look every minute would be one every two.)
   */
  restTimes?: number;
}

/** Changes that one round may leave to the short stop. */
const FEW_CHANGES = 300;
const MOST_ROUNDS = 5;
/**
 * Before the site moves it has to reach this server so often, all at once. Cloudflare is on that way and looks at every
 * request on its own: what it let through once, it can hold up when it comes from another of Netlify's many addresses.
 */
const MANY = 30;

/** Nobody can open the old database by hand within 15 minutes of the last look (bedo_move.open()). */
const SURELY_CLOSED_MS = 14 * 60_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const words = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 500);

/** This server cannot write down what it has to: its disk is full, or a folder is missing. Neither database is to blame. */
class FileError extends Error {
  override readonly name = 'FileError';
}

export class Keeper {
  private readonly say: (line: string) => void;
  private readonly seconds: number;
  private readonly patienceMs: number;
  private readonly restMs: number;
  private readonly restTimes: number;
  /** What this run put right, for people. */
  private found: string | null = null;

  constructor(private readonly options: KeeperOptions) {
    this.say = options.say ?? (() => undefined);
    this.seconds = options.seconds ?? 180;
    this.patienceMs = options.patienceMs ?? 120_000;
    this.restMs = options.restMs ?? 55 * 60_000;
    this.restTimes = options.restTimes ?? 20;
  }

  /** Every minute, and when the server starts: puts right what was cut off, and brings the other database up to date. */
  async keep(): Promise<void> {
    const { old, own } = this.options;
    await this.until(() => own.stand(), 'The database on this server does not answer');
    const open = await this.where().catch((error: unknown) => {
      this.report({ open: reportIn(this.options.folder)?.open ?? null, problem: words(error) });
      throw error;
    });
    if (!this.isRecent(open)) await this.update(open, open === old ? own : old);
  }

  /** Everything that has to be right before the site can move to this server. Nothing is closed, and the site goes on. */
  async check(): Promise<void> {
    const { old, own, compare } = this.options;
    const open = await this.where();
    if (open === own) throw new Error('The site works on this server already');
    const says = await this.options.askSite();
    if (!says) throw new Error('The site does not say how it finds this server. Is its newest version online?');
    if (says.server === 'away') throw new Error(`The site does not reach this server${says.why ? `: ${says.why}` : ''}`);
    if (says.site !== 'open' || says.server !== 'closed') throw new Error(`The site says that its database is ${says.site} and this server ${says.server}`);
    const many = await Promise.all(Array.from({ length: MANY }, () => this.options.askSite()));
    const lost = many.filter((one) => one?.server !== 'closed');
    if (lost.length > 0) throw new Error(`The site reached this server only ${MANY - lost.length} of ${MANY} times: ${lost.find((one) => one?.why)?.why ?? 'it did not answer in time'}`);
    this.say(`  The site finds this server, ${MANY} times out of ${MANY}`);
    await old.rehearse().catch((error: unknown) => {
      throw new Error(`${old.name} does not let this server do what a move needs: ${words(error)}`, { cause: error });
    });
    this.say(`  ${old.name} can be closed, written into and opened again: that was tried, and taken back`);
    await this.update(old, own);
    const [one, other] = await Promise.all([old.describe(compare), own.describe(compare)]);
    // People go on writing, so the rows are not compared before the site stands still.
    const differences = [...new Set([...one, ...other])].filter((line) => !line.startsWith('table ') && !(one.includes(line) && other.includes(line)));
    if (differences.length > 0) throw new Error(`The two databases are not made in the same way: ${differences.slice(0, 6).join('; ')}`);
    this.say(`  Both databases are made in the same way, and ${own.name} has everything`);
  }

  /** The site moves to this server. If anything goes wrong, it goes on with the old database. */
  async move(): Promise<void> {
    const { old, own } = this.options;
    this.say('1/5 Looking at both databases, and at the way from the site to this server');
    await this.check().catch((error: unknown) => {
      throw new Error(`NOT moved: ${words(error)}. The site goes on as before.`, { cause: error });
    });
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

  /** The old database has a site to run as long as it is the live one, so it is not read every minute then. */
  private isRecent(open: SiteDatabase): boolean {
    const where = this.nameOf(open);
    const last = reportIn(this.options.folder);
    if (last?.open !== where || last.problem || !last.asOf) return false;
    const rest = Math.max(this.restTimes * (last.milliseconds ?? 0), where === 'old' ? this.restMs : 0);
    const age = Date.now() - Date.parse(last.asOf);
    // Before zero: the clock was ahead then, and somebody has put it right.
    if (age < 0 || age >= rest) return false;
    this.report({ open: where, problem: null });
    return true;
  }

  private nameOf(database: SiteDatabase): 'server' | 'old' {
    return database === this.options.own ? 'server' : 'old';
  }

  /** Gives `to` the updates and the rows that only `from` has. */
  private async equalize(from: SiteDatabase, to: SiteDatabase): Promise<Equality> {
    const updates = await sameUpdates(await from.connection(), await to.connection(), this.options.migrations);
    if (updates.length > 0) this.say(`  ${to.name} got ${updates.length === 1 ? 'the update' : 'the updates'} ${updates.join(', ')}`);
    return from.giveTo(to);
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
      const { rows, changes } = await this.equalize(from, to);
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

  /** Which database the site works with, after a move that was cut off was brought to its end or undone. Tells the program. */
  private async where(): Promise<SiteDatabase> {
    try {
      return await this.askBoth();
    } catch (error) {
      return this.withoutTheOldOne(error);
    }
  }

  private async askBoth(): Promise<SiteDatabase> {
    const { old, own } = this.options;
    const { open, done } = await settle(old, own, () => this.givesWay());
    if (done) {
      this.say(`Found: ${done}`);
      this.found = done;
    }
    this.state(open === own ? 'open' : 'closed');
    return open;
  }

  /**
   * The database on this server is about to be closed, and may have something that the old one has not got. Whoever comes
   * next has to know, also when this run ends here: see keepWhatOnlyThisServerHas().
   */
  private givesWay(): void {
    this.state('closed');
    this.write(this.options.diverged, `${new Date().toISOString()}\n`);
  }

  /**
   * The old database does not answer. The site goes on with the one on this server if nobody has opened the old one
   * meanwhile. After a time in which this server was gone or cut off, only the site can say that.
   */
  private async withoutTheOldOne(error: unknown): Promise<SiteDatabase> {
    // Nothing about the databases went wrong then.
    if (error instanceof FileError) throw error;
    const { old, own } = this.options;
    await old.abandon();
    const { state, turn } = await own.stand();
    if (state !== 'open' && state !== 'closing') {
      // In the middle of a move the site may open the old one by itself, once it hears that nobody answers here.
      this.state('closed');
      throw error;
    }
    const wasOpen = this.programSays() === 'open';
    const last = Date.now() + this.patienceMs;
    for (let sure = this.sawTheOldOne() && (wasOpen || state === 'closing'); !sure; ) {
      const says = await this.options.askSite();
      if (says?.site === 'open') {
        this.state('closed');
        throw new Error(`The site works with the old database, which does not answer here: ${words(error)}`);
      }
      sure = says?.site === 'closed' || Date.now() > last;
      if (sure) break;
      await pause(Math.min(5_000, this.patienceMs / 10));
      try {
        return await this.askBoth();
      } catch (again) {
        if (again instanceof FileError) throw again;
        await old.abandon();
      }
    }
    // It was closed for the way back, and the old one has not heard that it is ready. So nothing opens that one.
    if (state === 'closing') await own.goOn(turn!);
    if (!wasOpen) this.say(`The old database does not answer, and the site goes on with ${own.name}`);
    this.state('open');
    return own;
  }

  /** So short a time ago that it is still closed. */
  private sawTheOldOne(): boolean {
    const last = reportIn(this.options.folder);
    return last?.open === 'server' && last.asOf !== null && Math.abs(Date.now() - Date.parse(last.asOf)) < SURELY_CLOSED_MS;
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
    const where = this.nameOf(open);
    try {
      if (other === this.options.own) await this.keepWhatOnlyThisServerHas();
      const { rows, asOf, milliseconds } = await this.equalize(open, other);
      // Of the photos and files only the site's pages want to know, once it works here. Without an answer the last one stays.
      const stored = where === 'server' ? await this.options.old.storedFiles().catch(() => null) : null;
      this.report({ open: where, asOf: asOf.toISOString(), rows, milliseconds, problem: null, ...(stored && { files: stored.files, fileBytes: stored.bytes }) });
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
    if (!existsSync(this.options.diverged)) return;
    this.say(`The site went on with the old database. What was on this server is kept in ${await this.options.saveOwn()}`);
    rmSync(this.options.diverged, { force: true });
  }

  /** The site answers for one who asks it from outside, with the database that it has to work with now. */
  private async siteIsThere(to: SiteDatabase): Promise<boolean> {
    // Whether the site reaches the one that it does not work with is of no importance: that can be why it moved.
    const isRight = ({ site, server }: SiteSays) => (to === this.options.own ? site !== 'open' && server === 'open' : site === 'open' && server !== 'open');
    const last = Date.now() + Math.min(this.patienceMs, 60_000);
    for (;;) {
      const [says, works] = await Promise.all([this.options.askSite(), this.options.siteWorks()]);
      if (works && says && isRight(says)) return true;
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
    const file = path.join(this.options.folder, 'state');
    if (this.programSays() !== word || read(file) !== word) this.write(file, `${word}\n`);
  }

  /** Until the site may open its own database again. */
  private moving(): void {
    this.write(path.join(this.options.folder, 'state'), `moving ${Math.floor(Date.now() / 1000) + this.seconds}\n`);
  }

  private report(now: Partial<KeeperReport> & Pick<KeeperReport, 'open' | 'problem'>): void {
    const at = new Date().toISOString();
    const before = reportIn(this.options.folder);
    const same = before?.open === now.open ? before : null;
    const found = this.found ? { at, what: this.found } : (before?.found ?? null);
    const report: KeeperReport = {
      asOf: same?.asOf ?? null,
      rows: same?.rows ?? null,
      milliseconds: same?.milliseconds ?? null,
      files: same?.files ?? null,
      fileBytes: same?.fileBytes ?? null,
      ...now,
      since: now.problem ? (same?.since ?? at) : null,
      freeBytes: freeSpace(path.dirname(this.options.diverged)),
      found,
      at,
    };
    this.write(path.join(this.options.folder, 'report.json'), `${JSON.stringify(report)}\n`);
  }

  /** The whole file, or the one before it. It is on the disk before anything follows, also when the power fails then. */
  private write(file: string, text: string): void {
    try {
      writeFileSync(`${file}.new`, text, { mode: 0o644, flush: true });
      renameSync(`${file}.new`, file);
      const folder = openSync(path.dirname(file), 'r');
      try {
        fsyncSync(folder);
      } finally {
        closeSync(folder);
      }
    } catch (error) {
      throw new FileError(`This server cannot write ${file}: ${words(error)}`, { cause: error });
    }
  }
}

/** On the disk of this folder, for a user without special rights. */
function freeSpace(folder: string): number | null {
  try {
    const { bavail, bsize } = statfsSync(folder);
    return bavail * bsize;
  } catch {
    return null;
  }
}

function read(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}
