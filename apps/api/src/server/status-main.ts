import { readFileSync } from 'node:fs';
import path from 'node:path';
import { reportIn } from './report.js';
import { stateIn } from './state.js';
import { statusLines, type UpdatesReport } from './status.js';

/** D-76: status.ts as a program: status-main.js <the keeper's folder> <the file of the updates>. */
const [, , folder, file] = process.argv;
if (!folder || !file) throw new Error('Use: status-main.js <folder> <file>');
let updates: UpdatesReport | null = null;
try {
  updates = JSON.parse(readFileSync(file, 'utf8')) as UpdatesReport;
} catch {
  // It has not looked yet.
}
const lines = statusLines({ report: reportIn(folder), state: stateIn(path.join(folder, 'state'))(), updates, now: new Date() });
process.stdout.write(`${lines.map((line) => `  ${line}`).join('\n')}\n`);
