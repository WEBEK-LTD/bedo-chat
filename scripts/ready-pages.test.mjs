// D-75: the student web app's pages as ready files.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { THEME_SCRIPT } from '../apps/web/csp.mjs';
import { blockedIn, makePagesReady, READY_PAGES, readyPage } from './ready-pages.mjs';

const THEME = `<script>${THEME_SCRIPT}</script>`;
const START = '(globalThis["TURBOPACK"] || (globalThis["TURBOPACK"] = [])).push({"runtimeModuleIds":[1]});';
const FLIGHT = '(self.__next_f=self.__next_f||[]).push([0])';
/** A page as `next build` makes it. */
const made = (title, data = `self.__next_f.push([1,"${title}: $& $1 \\u003c/script>"])`) =>
  `<!DOCTYPE html><html><head><link rel="stylesheet" href="/_next/static/chunks/a.css"/><script src="/_next/static/chunks/a.js" async=""></script>` +
  `<title>${title}</title>${THEME}<script src="/_next/static/chunks/old.js" noModule=""></script></head><body><p>Loading…</p>` +
  `<script id="_R_">${START}</script><script src="/_next/static/chunks/a.js" async=""></script><script>${FLIGHT}</script><script>${data}</script></body></html>`;

/** The pages of a build, by their place in its server folder. */
const PAGES = { 'app/index.html': made('Chats'), 'app/login.html': made('Sign in'), 'app/_not-found.html': made('Not found'), 'pages/404.html': made('Not found') };

function build(root, pages) {
  const nextDir = path.join(root, '.next');
  const publicDir = path.join(root, 'public');
  for (const folder of ['app', 'pages']) mkdirSync(path.join(nextDir, 'server', folder), { recursive: true });
  mkdirSync(path.join(nextDir, 'static', 'chunks'), { recursive: true });
  mkdirSync(publicDir, { recursive: true });
  for (const file of ['a.css', 'a.js', 'old.js']) writeFileSync(path.join(nextDir, 'static', 'chunks', file), '');
  for (const [name, html] of Object.entries(pages)) writeFileSync(path.join(nextDir, 'server', name), html);
  return { nextDir, publicDir };
}
const inFolder = (work) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bedo-pages-'));
  try {
    work(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("a page's scripts go into one file of the site, in their order, and the theme's stays in the page", () => {
  inFolder((root) => {
    const folders = build(root, PAGES);
    makePagesReady(folders);
    assert.deepEqual(READY_PAGES, ['index.html', 'login.html']);
    for (const [name, original] of Object.entries(PAGES)) {
      const title = /<title>([^<]*)/.exec(original)[1];
      const page = readFileSync(path.join(folders.nextDir, 'server', name), 'utf8');
      const inside = [...page.matchAll(/<script>([^<]*)<\/script>/g)].map((match) => match[1]);
      assert.deepEqual(inside, [THEME_SCRIPT], name);
      const [, address] = /<script id="_R_" src="(\/_next\/static\/inline\/[0-9a-f]{20}\.js)"><\/script>/.exec(page) ?? [];
      assert.ok(address, name);
      const code = readFileSync(path.join(folders.nextDir, 'static', address.slice('/_next/static/'.length)), 'utf8');
      // The three statements in their order, exactly as they were ("$&" and "$1" are nothing special).
      assert.equal(code, `${START.slice(0, -1)};\n${FLIGHT};\nself.__next_f.push([1,"${title}: $& $1 \\u003c/script>"]);\n`, name);
      assert.deepEqual(blockedIn(page), [], name);
      // The rest of the page is as it was made.
      const rest = original
        .replace(`<script id="_R_">${START}</script>`, `<script id="_R_" src="${address}"></script>`)
        .replace(`<script>${FLIGHT}</script>`, '')
        .replace(/<script>self\.__next_f\.push\(\[1,.*?<\/script>/, '');
      assert.equal(page, rest, name);
      // "Not found" is the server's to send; the other two are what Netlify serves.
      const published = path.join(folders.publicDir, path.basename(name));
      if (title === 'Not found') assert.ok(!existsSync(published), name);
      else assert.equal(readFileSync(published, 'utf8'), page, name);
    }
    // Pages with other data have other files, so none is ever kept for the wrong page or an old build.
    const addresses = ['index.html', 'login.html'].map((name) => /inline\/[0-9a-f]+/.exec(readFileSync(path.join(folders.publicDir, name), 'utf8'))[0]);
    assert.notEqual(addresses[0], addresses[1]);
    // Once more over the same build changes nothing.
    const before = readFileSync(path.join(folders.publicDir, 'index.html'), 'utf8');
    makePagesReady(folders);
    assert.equal(readFileSync(path.join(folders.publicDir, 'index.html'), 'utf8'), before);
  });
});

test('the build fails when a page cannot be a ready file, and then publishes none', () => {
  const without = (name) => Object.fromEntries(Object.entries(PAGES).filter(([key]) => key !== name));
  const changed = (name, from, to) => ({ ...PAGES, [name]: PAGES[name].replaceAll(from, to) });
  for (const [pages, message] of [
    // Made for each visitor (cookies, headers): then the build leaves no file.
    [without('app/login.html'), /app\/login\.html cannot be a ready file \(D-75\): the build did not make it/],
    [without('pages/404.html'), /pages\/404\.html .*did not make it/],
    [changed('app/index.html', THEME, ''), /index\.html .*the script for the theme/],
    [changed('app/index.html', '<p>', '<p style="color:red">'), /index\.html .*blocks a style attribute/],
    [changed('app/_not-found.html', '<p>', '<style>p{}</style><p>'), /_not-found\.html .*blocks an inline <style>/],
    [changed('app/login.html', '<p>', '<p onclick="x()">'), /login\.html .*blocks an inline event handler/],
    [changed('app/login.html', '<p>', '<script type="module">x()</script><p>'), /login\.html .*blocks an inline script/],
    [changed('app/login.html', 'chunks/a.js', 'chunks/b.js'), /login\.html .*needs \/_next\/static\/chunks\/b\.js/],
  ]) {
    inFolder((root) => {
      const folders = build(root, pages);
      assert.throws(() => makePagesReady(folders), message);
      for (const name of READY_PAGES) assert.ok(!existsSync(path.join(folders.publicDir, name)), name);
    });
  }
});

test('a page without scripts of its own needs no file', () => {
  const page = `<html><head>${THEME}</head><body></body></html>`;
  assert.equal(readyPage(page, () => assert.fail('nothing to keep')), page);
});
