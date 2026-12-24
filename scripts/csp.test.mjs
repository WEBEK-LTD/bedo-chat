// D-31: the Content-Security-Policy of the one site (student web app and Admin Dashboard).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ADMIN_CSP, INFO_CSP, READY_PAGE_HEADERS, storageOrigin, THEME_SCRIPT, WEB_HEADERS, webCsp } from '../apps/web/csp.mjs';
import { externalizeInlineScripts, INLINE_SCRIPT_DIR } from './bundle-admin-into-web.mjs';
import { headersFor, readSiteRules, resolveStatic } from './netlify-site-rules.mjs';

const directives = (policy) =>
  Object.fromEntries(
    policy.split(';').map((part) => {
      const [name, ...sources] = part.trim().split(/\s+/);
      return [name, sources];
    }),
  );

test('the admin pages get a strict policy from both netlify.toml files, equal to ADMIN_CSP', () => {
  for (const file of ['apps/web/netlify.toml', 'apps/admin/netlify.toml']) {
    const rules = readSiteRules(new URL(`../${file}`, import.meta.url));
    for (const pathname of ['/admin', '/admin/', '/admin/login', '/admin/_next/static/chunks/a.js']) {
      assert.equal(headersFor(rules, pathname)['Content-Security-Policy'], ADMIN_CSP, `${file} ${pathname}`);
    }
  }
  const policy = directives(ADMIN_CSP);
  assert.deepEqual(policy['default-src'], ["'none'"]);
  for (const name of ['script-src', 'style-src', 'connect-src', 'font-src']) {
    assert.deepEqual(policy[name], ["'self'"], name);
  }
  assert.deepEqual(policy['frame-ancestors'], ["'none'"]);
  assert.deepEqual(policy['object-src'], ["'none'"]);
  assert.deepEqual(policy['base-uri'], ["'none'"]);
  assert.doesNotMatch(ADMIN_CSP, /unsafe-|\*|https?:|wss?:/);
});

test('D-57: the information pages are static files with a no-script policy from both netlify.toml files', () => {
  const publicDir = new URL('../apps/web/public', import.meta.url).pathname;
  for (const [request, file] of [['/privacy', 'privacy.html'], ['/privacy.html', 'privacy.html'], ['/support', 'support.html'], ['/support/', 'support.html'], ['/info/info.css', 'info/info.css']]) {
    assert.equal(path.relative(publicDir, resolveStatic(publicDir, request) ?? ''), file, request);
  }
  for (const file of ['apps/web/netlify.toml', 'apps/admin/netlify.toml']) {
    const rules = readSiteRules(new URL(`../${file}`, import.meta.url));
    for (const pathname of ['/privacy', '/privacy.html', '/support', '/support.html', '/info/info.css']) {
      const headers = headersFor(rules, pathname);
      assert.equal(headers['Content-Security-Policy'], INFO_CSP, `${file} ${pathname}`);
      assert.equal(headers['X-Frame-Options'], 'DENY', `${file} ${pathname}`);
      assert.equal(headers['X-Content-Type-Options'], 'nosniff', `${file} ${pathname}`);
    }
  }
  const policy = directives(INFO_CSP);
  assert.deepEqual(policy['default-src'], ["'none'"]);
  assert.equal(policy['script-src'], undefined);
  for (const name of ['style-src', 'img-src', 'font-src']) assert.deepEqual(policy[name], ["'self'"], name);
  assert.deepEqual(policy['frame-ancestors'], ["'none'"]);
  assert.deepEqual(policy['form-action'], ["'none'"]);
  assert.doesNotMatch(INFO_CSP, /unsafe-|\*|https?:|wss?:/);
});

test("D-75: the web app's pages are files with its policy from both netlify.toml files, for the one Supabase project", () => {
  for (const file of ['apps/web/netlify.toml', 'apps/admin/netlify.toml']) {
    const toml = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    // The project that the build is made for (NEXT_PUBLIC_STORAGE_ORIGIN) and the one that the policy allows are the same.
    const storage = /^\s*NEXT_PUBLIC_STORAGE_ORIGIN = "([^"]+)"$/m.exec(toml)?.[1];
    assert.match(storage ?? '', /^https:\/\/[a-z]{20}\.supabase\.co$/, file);
    const rules = readSiteRules(new URL(`../${file}`, import.meta.url));
    for (const pathname of ['/', '/index.html', '/login', '/login/', '/login.html']) {
      assert.deepEqual(headersFor(rules, pathname), { ...WEB_HEADERS, ...READY_PAGE_HEADERS, 'Content-Security-Policy': webCsp({ storage, https: true }) }, `${file} ${pathname}`);
    }
  }
  // What the web app's server answers itself has the same headers: next.config.ts takes them from the same place.
  const config = readFileSync(new URL('../apps/web/next.config.ts', import.meta.url), 'utf8');
  assert.match(config, /import \{ storageOrigin, WEB_HEADERS, webCsp \} from '\.\/csp\.mjs';/);
  // Nothing runs before a page any more.
  for (const name of ['proxy.ts', 'middleware.ts']) assert.ok(!existsSync(new URL(`../apps/web/${name}`, import.meta.url)), name);
});

test('D-57: the information pages hold no script, inline style or placeholder, and name the Academy and a contact address', () => {
  for (const name of ['privacy.html', 'support.html']) {
    const html = readFileSync(new URL(`../apps/web/public/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(html, /<script|\son[a-z]+=|style=|<style/i, name);
    assert.doesNotMatch(html, /\{\{|\}\}/, `${name} still has a placeholder`);
    assert.match(html, /Australian Dental Academy/, name);
    const emails = [...html.matchAll(/mailto:([^"]+)"/g)].map((match) => match[1]);
    assert.ok(emails.length > 0, `${name} has no contact address`);
    for (const email of emails) assert.match(email, /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i, name);
    assert.match(html, /href="\/info\/info\.css"/, name);
    // Every page and file it links to on this site exists.
    for (const [, href] of html.matchAll(/(?:href|src|srcset)="(\/[^"]*)"/g)) {
      const target = href === '/' ? null : href;
      if (target) assert.ok(resolveStatic(new URL('../apps/web/public', import.meta.url).pathname, target), `${name} links to ${href}`);
    }
  }
});

test('the web app policy allows only the site (with its API, D-36) and the one Supabase project (Storage and Realtime)', () => {
  const STORAGE = 'https://abcdefghijklmnop.supabase.co';
  const policy = directives(webCsp({ storage: STORAGE, https: true }));
  assert.deepEqual(policy['default-src'], ["'none'"]);
  // D-75: script files of the site and the one short script inside the pages, by its hash; style files only.
  assert.deepEqual(policy['script-src'], ["'self'", `'sha256-${createHash('sha256').update(THEME_SCRIPT).digest('base64')}'`]);
  assert.deepEqual(policy['style-src'], ["'self'"]);
  assert.deepEqual(policy['connect-src'], ["'self'", STORAGE, 'wss://abcdefghijklmnop.supabase.co']);
  assert.deepEqual(policy['img-src'], ["'self'", 'data:', 'blob:', STORAGE]);
  // Phase 4: chat videos, voice and video messages from the private bucket, and the page's own recordings.
  assert.deepEqual(policy['media-src'], ["'self'", 'blob:', STORAGE]);
  assert.deepEqual(policy['worker-src'], ["'self'"]);
  assert.deepEqual(policy['frame-ancestors'], ["'none'"]);
  assert.deepEqual(policy['object-src'], ["'none'"]);
  assert.deepEqual(policy['form-action'], ["'self'"]);
  assert.ok('upgrade-insecure-requests' in policy);
  const production = webCsp({ storage: STORAGE });
  assert.doesNotMatch(production, /unsafe-inline|unsafe-eval|\*/);
  // Without the Supabase project set, only the site itself (which includes the API) is allowed.
  const noStorage = directives(webCsp());
  assert.deepEqual(noStorage['img-src'], ["'self'", 'data:', 'blob:']);
  assert.deepEqual(noStorage['media-src'], ["'self'", 'blob:']);
  assert.deepEqual(noStorage['connect-src'], ["'self'"]);
  assert.doesNotMatch(webCsp(), /wss?:|https?:/);
  // Local browser tests: plain http on localhost, no upgrade.
  const local = directives(webCsp({ storage: 'https://localhost:3400' }));
  assert.deepEqual(local['connect-src'], ["'self'", 'https://localhost:3400', 'wss://localhost:3400']);
  assert.ok(!('upgrade-insecure-requests' in local));
  // next dev only: Next.js's scripts inside the page (a hash would switch 'unsafe-inline' off), eval for React's debugging
  // aids and inline styles of the dev overlay.
  const dev = directives(webCsp({ dev: true }));
  assert.deepEqual(dev['script-src'], ["'self'", "'unsafe-inline'", "'unsafe-eval'"]);
  assert.deepEqual(dev['style-src'], ["'self'", "'unsafe-inline'"]);
});

test('the storage origin must be one exact https origin', () => {
  assert.equal(storageOrigin('https://abcdefghijklmnop.supabase.co'), 'https://abcdefghijklmnop.supabase.co');
  assert.equal(storageOrigin('https://abcdefghijklmnop.supabase.co/'), 'https://abcdefghijklmnop.supabase.co');
  for (const bad of ['https://*.supabase.co', 'http://abc.supabase.co', 'https://abc.supabase.co/storage/v1', 'abc.supabase.co', 'https://user:pw@abc.supabase.co']) {
    assert.throws(() => storageOrigin(bad), /NEXT_PUBLIC_STORAGE_ORIGIN/, bad);
  }
});

test('what the web app\'s server answers itself gets the policy, except the API', () => {
  const config = readFileSync(new URL('../apps/web/next.config.ts', import.meta.url), 'utf8');
  const source = /source: '([^']+)', headers: \[\{ key: 'Content-Security-Policy'/.exec(config)?.[1];
  assert.ok(source);
  // The source is a path pattern with one regular-expression group, as Next.js compiles it.
  const pattern = new RegExp(`^${source}$`);
  for (const page of ['/', '/login', '/missing-page', '/admin/missing-page', '/apis']) assert.match(page, pattern, page);
  for (const other of ['/api', '/api/v1/me']) assert.doesNotMatch(other, pattern, other);
});

test("the theme's script sets the chosen theme, and nothing for anything else", () => {
  const themeFor = (cookie) => {
    const document = { cookie, documentElement: { dataset: {} } };
    new Function('document', THEME_SCRIPT)(document);
    return document.documentElement.dataset.theme;
  };
  assert.equal(themeFor('bedo_theme=dark'), 'dark');
  assert.equal(themeFor('a=1; bedo_theme=light; b=2'), 'light');
  for (const cookie of ['', 'bedo_theme=', 'bedo_theme=darker', 'bedo_theme="><script>', 'x_bedo_theme=dark', 'a=bedo_theme=dark']) {
    assert.equal(themeFor(cookie), undefined, cookie);
  }
  // It is inside every page, so nothing in it may end the script or need escaping.
  assert.doesNotMatch(THEME_SCRIPT, /[<>&]/);
});

test('bundling moves the admin pages\' inline scripts into files and refuses markup the policy blocks', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'bedo-csp-'));
  try {
    const page =
      '<html><head><script src="/admin/_next/static/chunks/a.js" async=""></script></head><body>' +
      '<script>(self.__next_f=self.__next_f||[]).push([0])</script><script>self.__next_f.push([1,"x"])</script></body></html>';
    writeFileSync(path.join(root, 'index.html'), page);
    mkdirSync(path.join(root, 'login'), { recursive: true });
    writeFileSync(path.join(root, 'login', 'x.html'), page);
    assert.equal(externalizeInlineScripts(root), 4);
    const html = readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /<script>/);
    const sources = [...html.matchAll(/src="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(sources.length, 3);
    for (const src of sources.slice(1)) {
      assert.match(src, new RegExp(`^/admin/${INLINE_SCRIPT_DIR}/[0-9a-f]{20}\\.js$`));
      assert.ok(existsSync(path.join(root, src.replace(/^\/admin\//, ''))));
    }
    // Order is kept: the first moved script is the page-data initialiser.
    assert.equal(readFileSync(path.join(root, sources[1].replace(/^\/admin\//, '')), 'utf8'), '(self.__next_f=self.__next_f||[]).push([0])');
    for (const blocked of ['<div style="color:red">x</div>', '<button onclick="x()">x</button>', '<style>a{}</style>', '<script nomodule>x()</script>']) {
      writeFileSync(path.join(root, 'index.html'), `<html><body>${blocked}</body></html>`);
      assert.throws(() => externalizeInlineScripts(root), /Content-Security-Policy/, blocked);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
