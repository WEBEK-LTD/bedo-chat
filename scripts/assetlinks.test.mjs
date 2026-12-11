// D-53: the site's Digital Asset Links, which let the Android app (Trusted Web Activity) open bedochat.com full
// screen. Android checks the certificate of the installed app against this list: the Google Play app signing key
// (apps installed from Google Play) and the upload key (the .apk built by the Apps workflow).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const PLAY_APP_SIGNING = 'AE:24:C2:17:29:C3:64:2F:E1:03:77:82:C2:05:8D:34:BF:B7:58:D9:8E:28:09:6A:1B:C1:E6:7B:5C:02:45:67';
const UPLOAD_KEY = 'D4:F8:B6:7E:F8:D2:49:DE:DF:0F:9B:91:F0:3F:36:89:F5:13:C6:E1:AF:79:67:05:9E:0C:FB:6B:46:6E:31:F2';

test('assetlinks.json links com.bedochat.app with both the Google Play signing key and the upload key', () => {
  const links = JSON.parse(readFileSync(new URL('../apps/web/public/.well-known/assetlinks.json', import.meta.url), 'utf8'));
  assert.equal(links.length, 1);
  const [link] = links;
  assert.deepEqual(link.relation, ['delegate_permission/common.handle_all_urls']);
  assert.equal(link.target.namespace, 'android_app');
  assert.equal(link.target.package_name, 'com.bedochat.app');
  const prints = link.target.sha256_cert_fingerprints;
  for (const print of prints) assert.match(print, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/, print);
  assert.ok(prints.includes(PLAY_APP_SIGNING), 'Google Play app signing key');
  assert.ok(prints.includes(UPLOAD_KEY), 'upload key');
  assert.equal(new Set(prints).size, prints.length);
});

test('the Android app is built for the same package name the site links', () => {
  const gradle = readFileSync(new URL('../apps/android/app/build.gradle', import.meta.url), 'utf8');
  assert.match(gradle, /applicationId 'com\.bedochat\.app'/);
  assert.match(gradle, /def siteHost = 'bedochat\.com'/);
});

test('the Android app keeps only the site\'s own file storage in the app (the web app\'s storage origin)', () => {
  const gradle = readFileSync(new URL('../apps/android/app/build.gradle', import.meta.url), 'utf8');
  const toml = readFileSync(new URL('../apps/web/netlify.toml', import.meta.url), 'utf8');
  const storageHost = /def storageHost = '([^']+)'/.exec(gradle)?.[1];
  const origin = /NEXT_PUBLIC_STORAGE_ORIGIN = "([^"]+)"/.exec(toml)?.[1];
  assert.ok(storageHost && origin, 'both are set');
  assert.equal(new URL(origin).host, storageHost);
  const activity = readFileSync(new URL('../apps/android/app/src/main/java/com/bedochat/app/MainActivity.java', import.meta.url), 'utf8');
  assert.doesNotMatch(activity, /endsWith\("\.supabase\.co"\)/, 'no other Supabase project stays in the app');
});

test('the Android app does not back up the web view (its sign-in cookies)', () => {
  const manifest = readFileSync(new URL('../apps/android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.match(manifest, /android:allowBackup="false"/);
});

test('apple-app-site-association lets the iPhone app open bedochat.com links, never the admin pages or the API', () => {
  const aasa = JSON.parse(readFileSync(new URL('../apps/web/public/.well-known/apple-app-site-association', import.meta.url), 'utf8'));
  const [detail] = aasa.applinks.details;
  assert.deepEqual(detail.appIDs, ['ZT5JLY492X.com.bedochat.app']);
  const excluded = detail.components.filter((component) => component.exclude).map((component) => component['/']);
  for (const path of ['/admin', '/admin/*', '/api/*']) assert.ok(excluded.includes(path), path);
  assert.deepEqual(detail.components.at(-1), { '/': '/*' });
  for (const file of ['Release', 'Debug']) {
    const entitlements = readFileSync(new URL(`../apps/ios/BedoChat/${file}.entitlements`, import.meta.url), 'utf8');
    assert.match(entitlements, /<string>applinks:bedochat\.com<\/string>/, file);
  }
  for (const toml of ['web', 'admin']) {
    const rules = readFileSync(new URL(`../apps/${toml}/netlify.toml`, import.meta.url), 'utf8');
    assert.match(rules, /for = "\/\.well-known\/apple-app-site-association"\n {2}\[headers\.values\]\n {4}Content-Type = "application\/json"/, toml);
  }
});
