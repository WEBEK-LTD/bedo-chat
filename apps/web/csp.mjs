// D-31: the Content-Security-Policy of the one Bedo Chat site (student web app and Admin Dashboard on one
// origin). It allows exactly what the current architecture needs and nothing else:
// - scripts and styles only from the site itself, as files: the pages of both apps are ready files (D-75, D-26) without
//   scripts of their own in them (scripts/ready-pages.mjs and scripts/bundle-admin-into-web.mjs move those into files),
//   except one short script of the web app's pages that is allowed by its hash (THEME_SCRIPT);
// - the API, which is this same site (D-36: https://bedochat.com/api);
// - the Supabase project (NEXT_PUBLIC_STORAGE_ORIGIN, https://<project>.supabase.co), when set: profile
//   pictures from its private Storage through short-lived signed URLs (download, and the web app's direct
//   upload), chat photos, videos, voice and video messages and files (Phase 4: signed links to the private
//   bucket, direct upload with progress, public sticker images), and each device's realtime channel on its
//   Realtime WebSocket (wss://<project>.supabase.co, D-36); no other storage or realtime host;
// - pictures, sound and video the page made itself (blob:): previews of a file before it is sent, a recording;
// - GIF previews through the site's own API (Phase 4, O-09): GIPHY is never contacted by the browser;
// - the push service worker (/sw.js);
// - no frames, plugins, other sites' scripts, fonts or forms, and the pages cannot be framed.
// Netlify sends the policies with the ready files: they are written in both netlify.toml files (D-28) and must equal the
// values here (scripts/csp.test.mjs). What the web app's server answers itself, such as "not found", gets the web app's
// policy from next.config.ts.
import { createHash } from 'node:crypto';

/**
 * Checks the storage origin for profile pictures (P-07, P-15): an https origin with no path and no wildcard,
 * e.g. https://abcdefghijklmnop.supabase.co. Returns it normalised, or throws.
 * @param {string} value
 * @returns {string}
 */
export function storageOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`NEXT_PUBLIC_STORAGE_ORIGIN must be an https origin such as https://<project>.supabase.co (got "${value}")`);
  }
  if (url.protocol !== 'https:' || url.origin !== value.replace(/\/$/, '') || value.includes('*') || url.username || url.password) {
    throw new Error(`NEXT_PUBLIC_STORAGE_ORIGIN must be an https origin with no path or wildcard, such as https://<project>.supabase.co (got "${value}")`);
  }
  return url.origin;
}

/** The Admin Dashboard's static pages (D-26): same-origin scripts, styles and API calls only. */
export const ADMIN_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

/**
 * The static information pages (D-57: /privacy, /support and their stylesheet under /info): no scripts at all, styles,
 * pictures and fonts from the site only, no forms, cannot be framed. Set in both netlify.toml files; must be equal.
 */
export const INFO_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

/**
 * D-48: puts the theme that the person chose on this device (a cookie, app/_lib/theme.ts) on the page before anything of
 * it is painted (app/layout.tsx). The only script inside the pages; the policy allows exactly this text and no other.
 */
export const THEME_SCRIPT =
  '(function(){var t=/(?:^|; )bedo_theme=(light|dark)(?:;|$)/.exec(document.cookie);if(t)document.documentElement.dataset.theme=t[1]})()';

/** The other security headers of the student web app's pages (next.config.ts and both netlify.toml files). */
export const WEB_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // Camera, microphone and screen capture stay available to this origin for calls (spec §5, §16).
  'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=()',
};

/**
 * How long the web app's two ready pages (D-75) are kept, in both netlify.toml files. In browsers not at all: one that goes
 * back to a page that it kept, or a phone that opens a tab again, shows it without asking, and after a publish the scripts
 * that it names are gone. It would stay at "Loading…". The second line is for Netlify alone, which keeps the files in every
 * city until the next publish. It says what Netlify does with a file by itself, so that the first line changes nothing there.
 */
export const READY_PAGE_HEADERS = {
  'Cache-Control': 'no-store',
  'Netlify-CDN-Cache-Control': 'public, s-maxage=31536000, must-revalidate',
};

/**
 * The student web app's policy.
 * @param {{ storage?: string, dev?: boolean, https?: boolean }} [options]
 * @returns {string}
 */
export function webCsp({ storage, dev = false, https = false } = {}) {
  const storageSources = storage ? [storageOrigin(storage)] : [];
  // The project's Realtime WebSocket is on the same host as its Storage.
  const realtimeSources = storageSources.map((origin) => `wss://${new URL(origin).host}`);
  const connect = ["'self'", ...storageSources, ...realtimeSources];
  const theme = `'sha256-${createHash('sha256').update(THEME_SCRIPT).digest('base64')}'`;
  const directives = [
    ['default-src', ["'none'"]],
    // Development (next dev) only: Next.js's scripts are inside the page there, React needs eval for its debugging aids,
    // and the dev overlay has its own styles.
    ['script-src', dev ? ["'self'", "'unsafe-inline'", "'unsafe-eval'"] : ["'self'", theme]],
    ['style-src', dev ? ["'self'", "'unsafe-inline'"] : ["'self'"]],
    ['img-src', ["'self'", 'data:', 'blob:', ...storageSources]],
    ['media-src', ["'self'", 'blob:', ...storageSources]],
    ['font-src', ["'self'"]],
    ['connect-src', [...new Set(connect)]],
    ['worker-src', ["'self'"]],
    ['manifest-src', ["'self'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
    ['object-src', ["'none'"]],
  ];
  const policy = directives.map(([name, sources]) => `${name} ${sources.join(' ')}`).join('; ');
  return https ? `${policy}; upgrade-insecure-requests` : policy;
}
