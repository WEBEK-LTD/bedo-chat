import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { SiteDatabase, type SiteDatabaseOptions } from '@bedo/db';
import type pg from 'pg';
import { Keeper, siteSaysIn } from './keeper.js';
import { askSite } from './site.js';

/**
 * D-76: keeper.ts as a program of the owner's server (deploy/server/live). It works as the user of the copies, who may
 * read the old database, and write into one of the two only while the site does not work with it.
 *
 *   keeper-main.js keep | check | move | back
 */

const wanted = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};

/** The password from a file of PostgreSQL's own kind (one line: host:port:database:user:password). */
const passwordIn = (file: string): string => {
  const line = readFileSync(file, 'utf8').split('\n', 1)[0]!;
  return line.slice(line.lastIndexOf(':') + 1).trim();
};

function database(name: string, address: string, { pass, ca, ...options }: { pass?: string; ca?: string } & SiteDatabaseOptions): SiteDatabase {
  const config: pg.ClientConfig = { connectionString: address };
  if (pass) {
    // The address itself has none, and it would count for more than what is given beside it.
    const url = new URL(address);
    url.password = encodeURIComponent(passwordIn(pass));
    config.connectionString = url.toString();
  }
  if (ca) config.ssl = { ca: readFileSync(ca, 'utf8'), rejectUnauthorized: true };
  return new SiteDatabase(name, config, options);
}

const say = (line: string) => void process.stdout.write(`${line}\n`);

async function main(): Promise<void> {
  const what = process.argv[2];
  if (what !== 'keep' && what !== 'check' && what !== 'move' && what !== 'back') throw new Error('keep, check, move or back?');
  const site = new URL(wanted('BEDO_SITE'));
  const kept = wanted('BEDO_KEPT');
  const ownAddress = wanted('BEDO_OWN');
  const ask = (question: string) => askSite(site, process.env.BEDO_SITE_ADDRESS, { path: question });
  // The copies (bedo-copy) sign in there with the same key, and wait after a refusal too: the file is theirs.
  const old = database('the old database', wanted('BEDO_OLD'), { pass: process.env.BEDO_OLD_PASS, ca: process.env.BEDO_OLD_CA, refused: process.env.BEDO_REFUSED });
  const own = database("this server's database", ownAddress, { onServer: true });

  const keeper = new Keeper({
    old,
    own,
    compare: await readFile(wanted('BEDO_COMPARE_SQL'), 'utf8'),
    migrations: wanted('BEDO_MIGRATIONS'),
    folder: wanted('BEDO_STATE_FOLDER'),
    diverged: path.join(kept, 'diverged'),
    async askSite() {
      const answer = await ask('/api/health/server');
      return answer?.status === 200 ? siteSaysIn(answer.body) : null;
    },
    siteWorks: async () => (await ask('/api/health/ready'))?.status === 200,
    async saveOwn() {
      const file = path.join(kept, `kept-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.dump`);
      const part = path.join(kept, 'part');
      await mkdir(kept, { recursive: true, mode: 0o700 });
      try {
        await promisify(execFile)(process.env.BEDO_PG_DUMP ?? 'pg_dump', ['--format=custom', '--schema=app', '--schema=audit', '--schema=app_meta', `--file=${part}`, ownAddress]);
        await rename(part, file);
      } finally {
        await rm(part, { force: true }); // one that did not become whole takes no space
      }
      // It is on the disk before the old database's data takes the place of what is in it.
      const folder = await open(kept);
      await folder.sync().finally(() => folder.close());
      return file;
    },
    say,
    ...(process.env.BEDO_MOVE_SECONDS ? { seconds: Number(process.env.BEDO_MOVE_SECONDS) } : {}),
    ...(process.env.BEDO_PATIENCE_MS ? { patienceMs: Number(process.env.BEDO_PATIENCE_MS) } : {}),
  });
  try {
    await keeper[what]();
  } finally {
    await Promise.all([old.disconnect(), own.disconnect()]);
  }
}

try {
  await main();
} catch (error) {
  say(`\nSTOPPED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
