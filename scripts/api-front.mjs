// D-74, D-76: puts the front of the API (apps/web/front.mjs) at Netlify's edge, in a build that is told that the API runs on
// the owner's server: BEDO_API_ORIGIN is its address, and BEDO_API_EDGE = "yes" sends every request straight there, from the
// city nearest to the visitor. That second line belongs to the time after the move. Without it there is no edge function,
// and the site's own /api route finds the server by itself (apps/web/app/api/_on-server).
//
// Netlify takes the edge functions that a build makes from .netlify/v1/edge-functions in the site's Package directory
// (Frameworks API). That can be either app's folder (D-28); the other one is not looked at.
//
// It runs as a part of the web app's build (apps/web/package.json).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiOrigin } from '../apps/web/front.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export const PLACES = ['apps/web', 'apps/admin'].map((app) => path.join(app, '.netlify', 'v1', 'edge-functions'));
const FILE = 'bedo-api.mjs';

/**
 * The edge function, in one file.
 * @param {string} origin
 */
export function edgeFunction(origin) {
  const front = readFileSync(path.join(root, 'apps', 'web', 'front.mjs'), 'utf8');
  return `// Made by scripts/api-front.mjs from apps/web/front.mjs (D-74).
${front}
const origin = ${JSON.stringify(apiOrigin(origin))};

export default (request, context) => atEdge(request, context, { origin, secret: Netlify.env.get('ACCESS_TOKEN_SECRET') });

// If it does not start, the site's own /api route finds the server (apps/web/app/api/_on-server).
export const config = { name: 'The API on the server', generator: 'Bedo Family', path: ['/api', '/api/*'], onError: 'bypass' };
`;
}

/**
 * Writes the edge function, or takes away what an earlier build left.
 * @param {string | undefined} origin
 * @param {string} [into] The repository's folder.
 */
export function placeFront(origin, into = root) {
  const content = origin ? edgeFunction(origin) : null;
  for (const place of PLACES) {
    const folder = path.join(into, place);
    rmSync(path.join(folder, FILE), { force: true });
    if (content === null) continue;
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, FILE), content);
  }
  return content !== null;
}

/**
 * What a build is told.
 * @param {Record<string, string | undefined>} env
 * @returns {{ edge: string | undefined, says: string }} The address for the edge function, if there is to be one.
 */
export function wanted({ BEDO_API_ORIGIN: origin, BEDO_API_EDGE: edge }) {
  if (edge && edge !== 'yes') throw new Error(`BEDO_API_EDGE is "yes" or not there at all (got "${edge}")`);
  if (edge && !origin) throw new Error('BEDO_API_EDGE needs BEDO_API_ORIGIN, the address of the server');
  if (!origin) return { edge: undefined, says: 'The API runs inside this site (BEDO_API_ORIGIN is not set).' };
  return edge
    ? { edge: origin, says: `The API runs on ${origin}: the edge sends /api there.` }
    : { edge: undefined, says: `The API runs inside this site, and on ${origin} once the site's own database is closed for the move.` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { edge, says } = wanted(process.env);
  placeFront(edge);
  console.log(says);
}
