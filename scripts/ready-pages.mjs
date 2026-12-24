// D-75: the student web app's pages, / and /login, as ready files. `next build` makes them once (they are the same for
// everybody); this last part of the web app's build puts them into public/, which Netlify serves from the city nearest to
// the visitor without asking any program. Before, a program made them anew for every visit, and half of the visits waited
// 1.4 seconds for that before anything was on the screen.
//
// The Content-Security-Policy allows script files of the site only (apps/web/csp.mjs). Next.js writes three short scripts
// into every page: the start of the program and the page's data. They go into one file, whose name comes from what is in
// it, and which is loaded where the first of them was. The script for the theme stays: the policy allows it by its hash.
// The "not found" page, which `next build` keeps in two places, gets the same; the web app's server goes on sending it.
//
// It fails the build when a page was not made (something in it asks who is there), has anything in it that the policy
// would block, or needs a file that is not there.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { THEME_SCRIPT } from '../apps/web/csp.mjs';
import { BLOCKED_MARKUP } from './bundle-admin-into-web.mjs';

/** The files that Netlify serves for / and /login. */
export const READY_PAGES = ['index.html', 'login.html'];
/** Every page of the site, in the build's server folder. */
const ALL_PAGES = [...READY_PAGES, '_not-found.html'].map((name) => `app/${name}`).concat('pages/404.html');
/** Under /_next/static, so they are kept by browsers like every other script of the site. */
const INLINE_DIR = 'inline';
const INLINE_SCRIPT = /<script((?:\s+id="[^"]*")?)>([\s\S]*?)<\/script>/g;

/**
 * One page as the policy allows it.
 * @param {string} html As Next.js made it.
 * @param {(code: string) => string} keep Keeps a script as a file and returns its address.
 */
export function readyPage(html, keep) {
  if (html.split(`<script>${THEME_SCRIPT}</script>`).length !== 2) throw new Error('the script for the theme has to be in it once, as the policy allows it');
  const scripts = [...html.matchAll(INLINE_SCRIPT)].filter(([, , code]) => code !== THEME_SCRIPT && code.trim() !== '');
  if (scripts.length === 0) return html;
  // Each is a statement of its own, and stays one.
  const address = keep(`${scripts.map(([, , code]) => code.trim().replace(/;$/, '')).join(';\n')};\n`);
  const [[first, attributes]] = scripts;
  let ready = html;
  for (const [whole] of scripts) ready = ready.replace(whole, () => (whole === first ? `<script${attributes} src="${address}"></script>` : ''));
  return ready;
}

/** What the policy would block in a ready page, or an empty list. */
export function blockedIn(html) {
  const rest = html.replace(`<script>${THEME_SCRIPT}</script>`, '');
  return BLOCKED_MARKUP.filter(([pattern]) => pattern.test(rest)).map(([, what]) => what);
}

/**
 * Makes the pages of the last build ready and puts / and /login into `publicDir`.
 * @param {{ nextDir: string, publicDir: string }} folders
 */
export function makePagesReady({ nextDir, publicDir }) {
  const staticDir = path.join(nextDir, 'static');
  const keep = (code) => {
    const name = `${createHash('sha256').update(code).digest('hex').slice(0, 20)}.js`;
    mkdirSync(path.join(staticDir, INLINE_DIR), { recursive: true });
    writeFileSync(path.join(staticDir, INLINE_DIR, name), code);
    return `/_next/static/${INLINE_DIR}/${name}`;
  };
  const pages = ALL_PAGES.map((name) => {
    const file = path.join(nextDir, 'server', ...name.split('/'));
    const problem = (what) => new Error(`The page ${name} cannot be a ready file (D-75): ${what}`);
    if (!existsSync(file)) throw problem('the build did not make it. Does something in it ask for cookies or headers?');
    let html;
    try {
      html = readyPage(readFileSync(file, 'utf8'), keep);
    } catch (error) {
      throw problem(error.message);
    }
    const blocked = blockedIn(html);
    if (blocked.length > 0) throw problem(`the Content-Security-Policy (D-31) blocks ${blocked.join(' and ')}`);
    for (const [, address] of html.matchAll(/\s(?:src|href)="\/_next\/static\/([^"?]+)/g)) {
      if (!existsSync(path.join(staticDir, ...address.split('/')))) throw problem(`it needs /_next/static/${address}, which is not there`);
    }
    return { name, file, html };
  });
  for (const { file, html } of pages) writeFileSync(file, html);
  for (const name of READY_PAGES) writeFileSync(path.join(publicDir, name), pages.find((page) => page.name === `app/${name}`).html);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const web = fileURLToPath(new URL('../apps/web', import.meta.url));
  try {
    makePagesReady({ nextDir: path.join(web, '.next'), publicDir: path.join(web, 'public') });
    console.log('The pages / and /login are ready files in apps/web/public (D-75).');
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
