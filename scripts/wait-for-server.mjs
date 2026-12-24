// D-76: the last step of the live site's build at Netlify. Once the site works on the owner's server, a new version comes
// to two places: the pages to Netlify, and the API to the server, which looks for it every minute and makes it by itself
// (deploy/server/live/update.sh). New pages may need what only the new API has, so they go online after it: this waits
// until the server has this version, or a newer one. Usually it has it already when the pages are made.
//
// It asks the site that is online now, because only that one knows which database is open and finds the way to the server.
// It does not wait when the site works with its own database, as before the move, and in builds that are not for the live
// site. When the server cannot take the version the build fails, and pages and server both stay as they are.
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
/* global AbortSignal, fetch */

/** The same path as SERVER_PATH in apps/web/front.mjs. The server is asked only when the site's own database is closed. */
export const QUESTION = '/api/health/server?unless=open';
/** Longer than the server needs for a version, also when it has to try it twice. Netlify ends a build after 18 minutes. */
const LIMIT_MS = 10 * 60_000;
/** For so long no answer, or one that will not stay as it is, counts as nothing. After that the pages do not wait for it. */
const UNCLEAR_MS = 60_000;
const EVERY_MS = 5_000;

const short = (commit) => (commit ? commit.slice(0, 7) : 'none');

/**
 * What an answer of the site means for this build.
 * @param {any} answer What the site says, or null when it did not answer.
 * @param {string} commit The version that this build is made from.
 * @param {number} began When this step began. The branch had this version long before that.
 * @returns {{ go?: string, fail?: string, wait?: string, unclear?: string }} One of them, with the reason.
 */
export function verdict(answer, commit, began) {
  if (!answer) return { unclear: 'The site that is online does not answer' };
  // Before the first version that knows of a server there is no such path.
  if (!('server' in answer)) return { go: 'The site that is online knows of no server.' };
  const { site, server, updates } = answer;
  if (site === 'open') return { go: 'The site works with its own database, so nobody waits for the server.' };
  if (server !== 'open') return { unclear: `The site says that its own database is ${site} and the server ${server}` };
  if (!updates) return { wait: 'The server does not say yet which version it has' };
  const { running, main, looked, failed } = updates;
  if (running === commit) return { go: `The server has this version (${short(commit)}).` };
  // Whatever is on the branch since this step began has this version in it: they follow each other in one line.
  const newer = main && looked && Date.parse(looked) > began;
  if (newer && running === main) return { go: `The server has a newer version (${short(main)}), which has this one in it.` };
  if (failed === commit || (newer && failed === main)) return { fail: `The server could not take the version ${short(failed)}. Why: bedo-live status, on the server` };
  return { wait: `The server has the version ${short(running)} and is not ready with ${short(commit)} yet` };
}

/**
 * Waits until the pages may go online, and says why they may. Throws when they may not.
 * @param {{ commit: string, ask: () => Promise<any>, say?: (line: string) => void, now?: () => number, pause?: (ms: number) => Promise<unknown> }} options
 * @returns {Promise<string>}
 */
export async function waitForServer({ commit, ask, say = () => undefined, now = Date.now, pause = sleep }) {
  const began = now();
  let behind = false;
  let said = '';
  for (;;) {
    const { go, fail, wait, unclear } = verdict(await ask().catch(() => null), commit, began);
    if (go) return go;
    if (fail) throw new Error(fail);
    if (wait) behind = true;
    // Nobody can use the site then, and new pages may be what is missing. But a server that was there a moment ago without
    // this version comes back without it.
    else if (!behind && now() - began >= UNCLEAR_MS) return `${unclear}. The pages do not wait for that.`;
    const reason = wait ?? unclear;
    if (now() - began >= LIMIT_MS) throw new Error(`${reason}. This build does not wait any longer. Start it again when the server has it: bedo-live status`);
    if (reason !== said) say(`${reason}. Waiting.`);
    said = reason;
    await pause(EVERY_MS);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { BEDO_API_ORIGIN: origin, CONTEXT: context, COMMIT_REF: commit, URL: site } = process.env;
  if (!origin || context !== 'production' || !commit || !site) {
    console.log('This build does not wait for a server.');
  } else {
    const ask = async () => {
      const response = await fetch(new URL(QUESTION, site), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
      return response.json();
    };
    try {
      console.log(await waitForServer({ commit, ask, say: console.log }));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
