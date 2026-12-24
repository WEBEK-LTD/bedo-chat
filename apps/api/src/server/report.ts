import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * D-76: what the program that keeps the site's two databases the same (keeper.ts) found last. It is there for people
 * (bedo-live status), for that program itself, and for the site's own pages about the server.
 */
export interface KeeperReport {
  /** Which database the site works with. */
  open: 'server' | 'old' | null;
  /** Up to when the other one has everything, how many rows that are, and how long the databases worked to look at them. */
  asOf: string | null;
  rows: number | null;
  milliseconds: number | null;
  /** Why the other one has not got the newest, and since when. */
  problem: string | null;
  since: string | null;
  /** The stored photos and files, and their size. They stay where they are, and only the old database has the list. */
  files: number | null;
  fileBytes: number | null;
  /** Free space on the disk with this server's database. */
  freeBytes: number | null;
  /** What was wrong between the two databases last, and was put right without anybody. */
  found: { at: string; what: string } | null;
  at: string;
}

/** After so long the other database is late. After a long look it rests longer, and before the move it is looked at about once an hour. */
export const LATE_MS = { server: 15 * 60_000, old: 90 * 60_000 } as const;
/** Also when the clock was put right meanwhile, and that time is still to come. */
export const isLate = (asOf: string, open: keyof typeof LATE_MS, now: Date): boolean => Math.abs(now.getTime() - Date.parse(asOf)) > LATE_MS[open];
/** A database stops when its disk is full. With less than this there is still time to make room. */
export const LOW_SPACE_BYTES = 5 * 1024 ** 3;

/** What the last run wrote down. null: there was none since the server started. */
export function reportIn(folder: string): KeeperReport | null {
  try {
    return JSON.parse(readFileSync(path.join(folder, 'report.json'), 'utf8')) as KeeperReport;
  } catch {
    return null;
  }
}

/**
 * For the site's API: on the owner's server, the report about the database that it works with there. null: this API runs
 * on the website, or in a trial.
 */
export function ownServer(): { report: KeeperReport | null } | null {
  // The report is beside the file in which the program finds whether this server is the one the site works with.
  const { BEDO_STATE_FILE: stateFile } = process.env;
  return stateFile ? { report: reportIn(path.dirname(stateFile)) } : null;
}
