import { setTimeout as sleep } from 'node:timers/promises';
import { apiEnvSchema, loadEnv, SITE_KEY_NAMES } from '@bedo/config';
import { copyServerKeysResponseSchema, SERVER_COPY_RULES, SERVER_KEYS_PURPOSE } from '@bedo/contracts';
import { codeOfKey, newSealingKey } from '@bedo/server-crypto';
import type { SiteAnswer } from './site.js';

export interface KeysOptions {
  /** Puts the question to the site, with the token of this server; null: the site did not answer. */
  ask(question: { publicKey: string }): Promise<SiteAnswer | null>;
  /** The site's address for people. */
  site: string;
  say(line: string): void;
  pollMs?: number;
  /** How long the site may be away. */
  patienceMs?: number;
  /** How long somebody has for the answer. */
  limitMs?: number;
}

/**
 * D-76: gets the site's keys for this server. The key that opens them exists only in this program and only while it waits:
 * whatever is on the way, or stays in the site's database, is of no use to anybody. A Super Admin has to say yes in the
 * dashboard, where the same code is shown as here.
 */
export async function askForKeys({ ask, site, say, pollMs = 3_000, patienceMs = 60_000, limitMs = SERVER_COPY_RULES.keysMinutes * 60_000 }: KeysOptions): Promise<Record<string, string>> {
  const { publicKey, open } = newSealingKey();
  const began = Date.now();
  let answered = began;
  let shown = false;
  for (;;) {
    const answer = await ask({ publicKey });
    if (answer?.status === 200) {
      answered = Date.now();
      const said = copyServerKeysResponseSchema.parse(JSON.parse(answer.body));
      if (said.state === 'sealed') return complete(JSON.parse(open(said.keys, SERVER_KEYS_PURPOSE).toString('utf8')) as Record<string, string>);
      if (said.state === 'refused') throw new Error('The answer in the dashboard was no, and nothing was sent.');
      if (!shown) {
        shown = true;
        say(`  Open ${site}/admin, page "Server copies". It asks whether this server may have the site's keys.`);
        say('  Say yes there only if it shows this code:');
        say(`\n      ${codeOfKey(publicKey)}\n`);
        say(`  Waiting for your answer there, for ${Math.round(limitMs / 60_000)} minutes at most.`);
      }
    } else if (answer?.status === 404) {
      throw new Error('The site does not know this server (or it is not the newest version yet). Connect the server on the page "Server copies" of the dashboard, and run this again.');
    }
    if (Date.now() - answered > patienceMs) throw new Error('The site does not answer. Try again in a few minutes.');
    if (Date.now() - began > limitMs) throw new Error('There was no answer in the dashboard. Run this again when you are there.');
    await sleep(pollMs);
  }
}

/** What is encrypted in the database can be read only with the first two, and the website only knows this server by the third. */
const FIXED: ReadonlySet<string> = new Set(['ADMIN_TOTP_KEY', 'SETTINGS_ENCRYPTION_KEY', 'ACCESS_TOKEN_SECRET']);

/** D-76: the site's keys with other values for some of them. Says what is wrong with one, and never what is in it. */
export function withNewValues(keys: Record<string, string>, values: Record<string, string>): Record<string, string> {
  for (const [name, value] of Object.entries(values)) {
    if (!SITE_KEY_NAMES.includes(name)) throw new Error(`The site has no key with the name ${name}. It has: ${SITE_KEY_NAMES.filter((known) => !FIXED.has(known)).join(', ')}`);
    if (FIXED.has(name)) throw new Error(`${name} has to stay as it is: with another one nobody could use the site`);
    if (!value.trim()) throw new Error(`The new value of ${name} is empty`);
  }
  return complete({ ...keys, ...Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value.trim()])) });
}

/** Only keys that the program on this server can really start with. */
function complete(keys: Record<string, string>): Record<string, string> {
  loadEnv(apiEnvSchema, { ...keys, DATABASE_URL: 'postgresql://nobody@localhost/none' });
  return keys;
}
