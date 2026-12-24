import type { ServerState } from './program.js';
import { isLate, type KeeperReport, LOW_SPACE_BYTES } from './report.js';

/** What `bedo-live update` wrote down, in a file beside the program. The numbers are commits of the project. */
export interface UpdatesReport {
  /** The version that this server's program was made of. */
  running: string | null;
  /** The newest one, and when GitHub was asked for it. */
  main: string | null;
  looked: string | null;
  /** One that could not be made or did not start here, and why. It is tried again every hour. */
  failed: string | null;
  why: string | null;
}

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;

/** "40 seconds", "3 minutes", "5 hours", "2 days". */
export function howLong(milliseconds: number): string {
  const whole = Math.max(0, milliseconds);
  const [size, unit] = whole < 2 * minute ? [second, 'second'] : whole < 2 * hour ? [minute, 'minute'] : whole < 48 * hour ? [hour, 'hour'] : [24 * hour, 'day'];
  const count = Math.round(whole / size);
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** 2026-12-24 14:05:12 UTC */
const at = (time: string): string => `${time.slice(0, 10)} ${time.slice(11, 19)} UTC`;

/** The keeper looks every minute, also when there is nothing new. */
const SILENT_MS = 5 * minute;
/** GitHub is asked every minute too, and may be away for a while. */
const NOT_LOOKED_MS = 2 * hour;

/** `bedo-live status`, for people: where the site works, and up to when the other database has everything. */
export function statusLines({ report, state, updates, now }: { report: KeeperReport | null; state: ServerState; updates: UpdatesReport | null; now: Date }): string[] {
  const ago = (time: string) => `${howLong(now.getTime() - Date.parse(time))} ago`;
  const lines: string[] = [];

  if (state === 'moving') {
    lines.push('The site is moving at this moment.');
  } else if (!report) {
    lines.push('It is not known yet where the site works: this server has only just started, and looks once a minute.');
  } else if (report.open === null) {
    lines.push(`NOT WELL: ${report.problem ?? 'it is not known where the site works.'}`);
  } else {
    lines.push(report.open === 'server' ? 'The site works on this server.' : 'The site works with the old database. This server is ready beside it.');
    const other = report.open === 'server' ? 'The old database' : "This server's database";
    if (report.asOf) {
      const late = isLate(report.asOf, report.open, now);
      lines.push(`${late ? 'NOT WELL: ' : ''}${other} has everything up to ${at(report.asOf)}, ${ago(report.asOf)}${report.rows === null ? '' : ` (${report.rows.toLocaleString('en-US')} rows)`}.`);
    }
    if (report.problem) lines.push(`NOT WELL since ${at(report.since ?? report.at)}: ${report.problem}`);
  }
  if (report?.found) lines.push(`Something was wrong, and was put right at ${at(report.found.at)}: ${report.found.what}.`);
  if (report && now.getTime() - Date.parse(report.at) > SILENT_MS) lines.push(`NOT WELL: nothing was looked at since ${at(report.at)}. See: systemctl status bedo-live-keep.timer`);

  if (report?.freeBytes != null && report.freeBytes < LOW_SPACE_BYTES) {
    lines.push(`NOT WELL: only ${(report.freeBytes / 1024 ** 3).toFixed(1)} GB are free on the disk with this server's database. When it is full, the database stops.`);
  }

  if (updates?.running && updates.running === updates.main) {
    const late = updates.looked !== null && now.getTime() - Date.parse(updates.looked) > NOT_LOOKED_MS;
    lines.push(`${late ? 'NOT WELL: GitHub does not answer. ' : ''}Its program is the newest one (${updates.running.slice(0, 7)}${updates.looked ? `, looked ${ago(updates.looked)}` : ''}).`);
  } else if (updates?.main) {
    const failed = updates.failed === updates.main;
    lines.push(`${failed ? 'NOT WELL: ' : ''}There is a newer program (${updates.main.slice(0, 7)})${failed ? `, but it does not work here: ${updates.why ?? 'no reason is known'}. It is tried again every hour. All that it said: journalctl -u bedo-live-update` : ', and it is on its way.'}`);
  }
  return lines;
}
