import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { withNewValues } from './keys.js';

/**
 * D-76: some of the site's keys get another value on the owner's server (bedo-live key). It reads the keys that are there
 * from BEDO_KEYS_FILE and the new values from the standard input (a name, a value, and so on, each one ended by a zero byte),
 * and writes all of them as JSON to the standard output, which its caller leads into a file that only the site's program can
 * read. On the standard error it says which key is wrong and why, and never what is in one.
 */
try {
  const parts = (await text(process.stdin)).split('\0').slice(0, -1);
  const values = Object.fromEntries(parts.flatMap((part, index) => (index % 2 === 0 ? [[part, parts[index + 1] ?? '']] : [])));
  process.stdout.write(`${JSON.stringify(withNewValues(JSON.parse(readFileSync(process.env.BEDO_KEYS_FILE ?? '', 'utf8')) as Record<string, string>, values))}\n`);
} catch (error) {
  process.stderr.write(`  NO  ${error instanceof SyntaxError ? "the site's keys on this server are not complete. Get them again: bedo-live keys" : error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
