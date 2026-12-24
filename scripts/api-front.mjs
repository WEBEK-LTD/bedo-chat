// D-74: puts the front of the API (apps/web/front.mjs) at Netlify's edge, in a build that is given BEDO_API_ORIGIN, the
// address of the API's program on the owner's server. Without that variable the build is what it always was: the API is
// in the site's own server function, and there is no edge function in front of it.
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

export default (request, context) => passOn(request, { origin, secret: Netlify.env.get('ACCESS_TOKEN_SECRET'), address: context.ip });

// If it does not start, the site's own /api route does the same (apps/web/app/api/_on-server).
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const origin = process.env.BEDO_API_ORIGIN || undefined;
  console.log(placeFront(origin) ? `The API runs on ${origin}: this site passes /api on to it.` : 'The API runs inside this site (BEDO_API_ORIGIN is not set).');
}
