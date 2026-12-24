import { describe, expect, it } from 'vitest';
import type { KeeperReport } from '../src/server/report.js';
import { howLong, statusLines, type UpdatesReport } from '../src/server/status.js';

const now = new Date('2026-12-24T14:05:52.000Z');
const report = (more: Partial<KeeperReport> = {}): KeeperReport => ({
  open: 'server',
  asOf: '2026-12-24T14:05:12.345Z',
  rows: 129379,
  milliseconds: 900,
  problem: null,
  since: null,
  files: 816,
  fileBytes: 68_312_866,
  freeBytes: 200 * 1024 ** 3,
  found: null,
  at: '2026-12-24T14:05:13.000Z',
  ...more,
});
const say = (given: Partial<Parameters<typeof statusLines>[0]> = {}) => statusLines({ report: report(), state: 'open', updates: null, now, ...given });

describe('bedo-live status (D-76)', () => {
  it('says where the site works, and up to when the other database has everything', () => {
    expect(say()).toEqual(['The site works on this server.', 'The old database has everything up to 2026-12-24 14:05:12 UTC, 40 seconds ago (129,379 rows).']);
    expect(say({ report: report({ open: 'old', asOf: '2026-12-24T13:10:00.000Z' }), state: 'closed' })).toEqual([
      'The site works with the old database. This server is ready beside it.',
      "This server's database has everything up to 2026-12-24 13:10:00 UTC, 56 minutes ago (129,379 rows).",
    ]);
  });

  it('says it when something is not well, and since when', () => {
    expect(say({ report: report({ asOf: '2026-12-24T12:00:00.000Z', problem: 'the old database does not answer', since: '2026-12-24T12:01:00.000Z' }) })).toEqual([
      'The site works on this server.',
      'NOT WELL: The old database has everything up to 2026-12-24 12:00:00 UTC, 2 hours ago (129,379 rows).',
      'NOT WELL since 2026-12-24 12:01:00 UTC: the old database does not answer',
    ]);
    expect(say({ report: report({ open: null, problem: 'Both databases are closed.' }), state: 'closed' })).toEqual(['NOT WELL: Both databases are closed.']);
    expect(say({ report: report({ at: '2026-12-24T13:00:00.000Z' }) }).at(-1)).toBe('NOT WELL: nothing was looked at since 2026-12-24 13:00:00 UTC. See: systemctl status bedo-live-keep.timer');
    expect(say({ report: report({ freeBytes: 3.21 * 1024 ** 3 }) }).at(-1)).toBe("NOT WELL: only 3.2 GB are free on the disk with this server's database. When it is full, the database stops.");
    // The clock was ahead, and somebody has put it right.
    expect(say({ report: report({ asOf: '2026-12-24T15:00:00.000Z' }) })[1]).toMatch(/^NOT WELL: The old database has everything up to 2026-12-24 15:00:00 UTC/);
    // Before the move this server's database gets what is new only about once an hour: that is nothing to worry about.
    expect(say({ report: report({ open: 'old', asOf: '2026-12-24T13:00:00.000Z' }), state: 'closed' }).join()).not.toContain('NOT WELL');
  });

  it('says what was put right without anybody', () => {
    const what = 'both were open, and this server’s database was closed';
    expect(say({ report: report({ open: 'old', found: { at: '2026-12-24T13:59:00.000Z', what } }), state: 'closed' }).at(-1)).toBe(`Something was wrong, and was put right at 2026-12-24 13:59:00 UTC: ${what}.`);
  });

  it('knows a move that goes on, and a server that has just started', () => {
    expect(say({ state: 'moving' })).toEqual(['The site is moving at this moment.']);
    expect(say({ report: null, state: 'closed' })).toEqual(['It is not known yet where the site works: this server has only just started, and looks once a minute.']);
  });

  it('says which version the program is', () => {
    const [one, two] = ['5c100b73a80103535b9f8638550585b5beff45bf', '1f2e11f0000000000000000000000000000000aa'];
    const updates = (more: Partial<UpdatesReport>): UpdatesReport => ({ running: one, main: one, looked: '2026-12-24T14:05:32.000Z', failed: null, why: null, ...more });
    expect(say({ updates: updates({}) }).at(-1)).toBe('Its program is the newest one (5c100b7, looked 20 seconds ago).');
    expect(say({ updates: updates({ looked: '2026-12-24T09:05:52.000Z' }) }).at(-1)).toBe('NOT WELL: GitHub does not answer. Its program is the newest one (5c100b7, looked 5 hours ago).');
    expect(say({ updates: updates({ main: two }) }).at(-1)).toBe('There is a newer program (1f2e11f), and it is on its way.');
    expect(say({ updates: updates({ main: two, failed: two, why: 'It does not start' }) }).at(-1)).toBe('NOT WELL: There is a newer program (1f2e11f), but it does not work here: It does not start. It is tried again every hour. All that it said: journalctl -u bedo-live-update');
    expect(say({ updates: updates({ running: null, main: null, looked: null }) })).toHaveLength(2);
  });

  it('rounds times as people say them', () => {
    expect([0, 1_000, 61_000, 119_000, 150_000, 119 * 60_000, 5 * 3_600_000, 47 * 3_600_000, 72 * 3_600_000].map(howLong)).toEqual([
      '0 seconds',
      '1 second',
      '61 seconds',
      '119 seconds',
      '3 minutes',
      '119 minutes',
      '5 hours',
      '47 hours',
      '3 days',
    ]);
    // The clocks of the two databases are not the same to the second.
    expect(howLong(-3_000)).toBe('0 seconds');
  });
});
