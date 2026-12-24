import { text } from 'node:stream/consumers';
import { askForKeys } from './keys.js';
import { askSite } from './site.js';

/**
 * D-76: keys.ts as a program of the owner's server (deploy/server/live). It reads the header line with this server's token,
 * writes the keys as JSON where its caller put the standard output (a file that only the site's program can read), and tells
 * people everything else on the standard error.
 */
const say = (line: string) => void process.stderr.write(`${line}\n`);

try {
  const { BEDO_SITE, BEDO_SITE_ADDRESS } = process.env;
  if (!BEDO_SITE) throw new Error('BEDO_SITE is missing');
  const site = new URL(BEDO_SITE);
  const line = (await text(process.stdin)).trim();
  const [name, token] = [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()];
  if (!name || !token) throw new Error('This server is not connected with the site. Connect it on the page "Server copies" of the dashboard first.');
  const keys = await askForKeys({
    ask: (body) => askSite(site, BEDO_SITE_ADDRESS, { path: '/api/v1/internal/copies/keys', headers: { [name]: token }, body }),
    site: site.origin,
    say,
  });
  process.stdout.write(`${JSON.stringify(keys)}\n`);
} catch (error) {
  say(`\nSTOPPED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
