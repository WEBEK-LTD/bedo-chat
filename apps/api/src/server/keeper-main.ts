import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { promisify } from 'node:util';
import { SiteDatabase } from '@bedo/db';
import type pg from 'pg';
import { Keeper, siteSaysIn } from './keeper.js';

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

function database(name: string, address: string, { pass, ca, refused }: { pass?: string; ca?: string; refused?: string } = {}): SiteDatabase {
  const config: pg.ClientConfig = { connectionString: address };
  if (pass) {
    // The address itself has none, and it would count for more than what is given beside it.
    const url = new URL(address);
    url.password = encodeURIComponent(passwordIn(pass));
    config.connectionString = url.toString();
  }
  if (ca) config.ssl = { ca: readFileSync(ca, 'utf8'), rejectUnauthorized: true };
  return new SiteDatabase(name, config, refused);
}

const SITE_LIMIT_MS = 20_000;
const say = (line: string) => void process.stdout.write(`${line}\n`);

/** Asks the site as anybody does: by its name, and then straight at its address, for a server that takes the name for one of its own websites. */
async function siteAnswer(site: URL, address: string | undefined, question: string): Promise<{ status: number; body: string } | null> {
  for (const place of address ? [undefined, address] : [undefined]) {
    const answer = await new Promise<{ status: number; body: string } | null>((resolve) => {
      const request = (site.protocol === 'https:' ? https : http).request(
        { host: place ?? site.hostname, port: site.port || undefined, servername: site.hostname, path: question, headers: { host: site.host, 'user-agent': 'bedo-live' }, timeout: SITE_LIMIT_MS },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          response.on('error', () => resolve(null));
        },
      );
      const limit = setTimeout(() => request.destroy(new Error('too long')), SITE_LIMIT_MS);
      request.on('close', () => clearTimeout(limit));
      request.on('error', () => resolve(null));
      request.end();
    });
    if (answer && (answer.status === 200 || answer.body.startsWith('{'))) return answer;
  }
  return null;
}

async function main(): Promise<void> {
  const what = process.argv[2];
  if (what !== 'keep' && what !== 'check' && what !== 'move' && what !== 'back') throw new Error('keep, check, move or back?');
  const site = new URL(wanted('BEDO_SITE'));
  const kept = wanted('BEDO_KEPT');
  const ownAddress = wanted('BEDO_OWN');
  const ask = (question: string) => siteAnswer(site, process.env.BEDO_SITE_ADDRESS, question);
  // The copies (bedo-copy) sign in there with the same key, and wait after a refusal too: the file is theirs.
  const old = database('the old database', wanted('BEDO_OLD'), { pass: process.env.BEDO_OLD_PASS, ca: process.env.BEDO_OLD_CA, refused: process.env.BEDO_REFUSED });
  const own = database("this server's database", ownAddress);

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
      await mkdir(kept, { recursive: true, mode: 0o700 });
      await promisify(execFile)(process.env.BEDO_PG_DUMP ?? 'pg_dump', ['--format=custom', '--schema=app', '--schema=audit', '--schema=app_meta', `--file=${file}.part`, ownAddress]);
      await rename(`${file}.part`, file);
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
