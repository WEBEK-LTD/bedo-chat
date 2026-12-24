import { readFileSync } from 'node:fs';
import type { ServerState } from './program.js';

/**
 * D-76: the state of this server, in a file that the program which moves the site writes (keeper.ts): `open`, `closed`,
 * or `moving` and the second at which that is over (Unix time). It is read for every request, so all processes of this
 * program know at once.
 *
 * Whatever else is there, or nothing: this server is not the one the site works with. The same goes for a move that is
 * not over in time, because whoever moved the site is gone. Then the site may open its own database again, and must not
 * be told that this server is about to answer.
 */
export function stateIn(file: string): () => ServerState {
  return () => {
    let said: string;
    try {
      said = readFileSync(file, 'utf8').trim();
    } catch {
      return 'closed';
    }
    if (said === 'open') return 'open';
    const until = /^moving (\d{1,12})$/.exec(said)?.[1];
    return until && Date.now() < Number(until) * 1000 ? 'moving' : 'closed';
  };
}

/**
 * Which version of the program this server runs, and which one is the newest (deploy/server/live/update.sh writes it), as
 * the text of a header: the site's build waits until the server has the version that the new pages need. Without the
 * reason of a failure, which is for people on the server.
 */
export function updatesIn(file: string): () => string | null {
  return () => {
    try {
      const said = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const shown = Object.fromEntries(['running', 'main', 'looked', 'failed'].map((name) => [name, /^[\w:-]{1,40}$/.test(String(said[name])) ? said[name] : null]));
      return JSON.stringify(shown);
    } catch {
      return null;
    }
  };
}
