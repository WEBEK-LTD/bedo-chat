import { readFileSync } from 'node:fs';
import type { ServerState } from './program.js';

/**
 * D-76: the state of this server, one word in a file that bedo-live writes (deploy/server/live). It is read for every
 * request, so all processes of the program know at once. No file, or anything else in it: this server is not the one the
 * site works with.
 */
export function stateIn(file: string): () => ServerState {
  return () => {
    let word: string;
    try {
      word = readFileSync(file, 'utf8').trim();
    } catch {
      return 'closed';
    }
    return word === 'open' || word === 'moving' ? word : 'closed';
  };
}
