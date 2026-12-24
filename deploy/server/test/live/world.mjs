// The world around the owner's server for the tests of the live site (D-76), under names that only the containers of a
// test know:
//
//   <part>.site.example.test       the website: its own way to the server (apps/web/app/api/_on-server) with the real API,
//                                  on the old database
//   api.<part>.site.example.test   Cloudflare, which leads to the server through the connection that the server opened
//                                  (cloudflare.mjs)
//   everybody else                 photos and files, WhatsApp, Apple, Google and the project's source (outside.mjs)
//
//   node world.mjs prepare <folder>   makes the site's keys, and prints what has to be in the old database for them
//   node world.mjs <folder>           plays
//
// The folder has the certificate (site.crt, site.key) and database (the address of the old database for the site). A test
// talks to it with files in there. It writes: away (the website is down), other-time (seconds by which its clock is
// wrong), and those of the other two. It reads: requests.log and those of the other two.
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import process from 'node:process';
import { setInterval } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { cloudflare } from './cloudflare.mjs';
import { outside } from './outside.mjs';
/* global fetch, Headers, Request */

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const [first, second] = process.argv.slice(2);
const folder = path.resolve(first === 'prepare' ? second : first);
const place = (name) => path.join(folder, name);
const keysFile = place('keys.json');
const site = `${path.basename(folder).replaceAll('_', '-')}.site.example.test`;

if (first === 'prepare') {
  await prepare();
  process.exit();
}

/** What the live site's functions get at Netlify, and what is written into its build. */
const keys = JSON.parse(readFileSync(keysFile, 'utf8'));
Object.assign(process.env, keys.site, {
  NODE_ENV: 'production',
  LOG_LEVEL: 'warn',
  DATABASE_URL: readFileSync(place('database'), 'utf8').trim(),
  BEDO_API_ORIGIN: `https://api.${site}`,
});
const { answerHereOrThere } = await import(path.join(repo, 'apps/web/app/api/_on-server/site-or-server.ts'));

const files = {
  there: (name) => existsSync(place(name)),
  read: (name) => (existsSync(place(name)) ? readFileSync(place(name), 'utf8').trim() : null),
  write: (name, text) => writeFileSync(place(name), text),
  note: (name, text) => appendFileSync(place(name), `${text}\n`),
};
const edge = cloudflare(files);
const others = outside({ ...files, folder, keys });

const server = http2.createSecureServer({ allowHTTP1: true, cert: readFileSync(place('site.crt')), key: readFileSync(place('site.key')) }, (request, response) => {
  const name = String(request.headers[':authority'] ?? request.headers.host).split(':')[0];
  const answered = name === site ? website(request, response) : edge.names(name) ? edge.answer(name, request, response) : others.answer(name, request, response);
  Promise.resolve(answered).catch((error) => {
    files.note('problems.log', `${name}${request.url}: ${error.stack}`);
    response.destroy();
  });
});
server.listen(443);
edge.listen(7844);

/** The website as Netlify runs it: the visitor's address in a header of Netlify's, and the work after an answer goes on. */
async function website(request, response) {
  if (files.there('away')) return void response.writeHead(502, { 'content-type': 'text/html' }).end('<html><body>Bad gateway</body></html>');
  const { pathname } = new URL(request.url, `https://${site}`);
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return void response.writeHead(200, { 'content-type': 'text/html' }).end('<html>The page of the site</html>');
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const headers = new Headers();
  for (const [header, value] of Object.entries(request.headers)) if (!header.startsWith(':')) headers.set(header, String(value));
  headers.set('host', site);
  headers.set('x-nf-client-connection-ip', String(request.headers['x-test-address'] ?? request.socket.remoteAddress).replace('::ffff:', ''));
  const asked = new Request(`https://${site}${request.url}`, { method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : Buffer.concat(chunks) });
  const answer = await answerHereOrThere(asked, { after: (work) => void work().catch((error) => files.note('problems.log', `after ${pathname}: ${error.stack}`)) });
  const cookies = answer.headers.getSetCookie();
  response.writeHead(answer.status, {
    ...Object.fromEntries([...answer.headers].filter(([header]) => header !== 'set-cookie')),
    ...(cookies.length > 0 ? { 'set-cookie': cookies } : {}),
    date: new Date(Date.now() + Number(files.read('other-time') ?? 0) * 1000).toUTCString(),
  });
  response.end(Buffer.from(await answer.arrayBuffer()));
  if (pathname === '/api/health/server') files.note('health.log', new Date().toISOString());
}

// Netlify calls this every minute (apps/web/netlify/functions/scheduler.mts).
setInterval(() => {
  const proof = createHmac('sha256', keys.site.ACCESS_TOKEN_SECRET).update('bedo scheduled dispatch v1').digest('hex');
  fetch(`https://${site}/api/v1/internal/dispatch`, { method: 'POST', headers: { 'x-bedo-dispatch': proof } }).then(
    async (answer) => files.note('minutes.log', `${answer.status} ${await answer.text()}`),
    (error) => files.note('minutes.log', String(error)),
  );
}, 60_000).unref();

/** A site of its own for every part, with the kinds of keys that the live one has. */
async function prepare() {
  const { encryptWaabekApiKey } = await import(path.join(repo, 'packages/server-crypto/dist/index.js'));
  const { encryptSecret, generateTotpSecret } = await import(path.join(repo, 'apps/api/dist/admin/totp.js'));
  const secret = () => randomBytes(32).toString('base64');
  const pem = (key) => key.export({ type: 'pkcs8', format: 'pem' });
  const apple = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const totp = generateTotpSecret();
  const waabek = `waabek-${randomBytes(12).toString('hex')}`;
  const settings = {
    ACCESS_TOKEN_SECRET: secret(),
    OTP_HMAC_SECRET: secret(),
    ADMIN_TOTP_KEY: secret(),
    SETTINGS_ENCRYPTION_KEY: secret(),
    WAABEK_API_URL: 'https://waabek.example.test/api/v1/send',
    SUPABASE_URL: 'https://supabase.example.test',
    SUPABASE_SERVICE_ROLE_KEY: `sb_secret_${randomBytes(16).toString('hex')}`,
    SUPABASE_ANON_KEY: `sb_publishable_${randomBytes(16).toString('hex')}`,
    SUPABASE_JWT_SECRET: secret(),
    APNS_KEY: pem(apple.privateKey),
    APNS_KEY_ID: 'ABCDE12345',
    APNS_TEAM_ID: 'TEAM123456',
    FCM_SERVICE_ACCOUNT: JSON.stringify({ type: 'service_account', project_id: 'test', client_email: 'site@test.iam.gserviceaccount.com', private_key: pem(google.privateKey) }),
  };
  const spki = (key) => key.export({ type: 'spki', format: 'pem' });
  writeFileSync(keysFile, JSON.stringify({ site: settings, waabek, admin: { phone: '+61400000002', password: 'the password of the admin', totp: totp.toString('hex') }, apple: spki(apple.publicKey), google: spki(google.publicKey) }), { mode: 0o600 });
  const text = (value) => `'${value.replaceAll("'", "''")}'`;
  process.stdout.write(`
insert into app.admin_accounts (phone, name, role, totp_confirmed_at, totp_secret_enc, password_hash)
values ('+61400000002', 'Admin', 'super_admin', now(), ${text(encryptSecret(Buffer.from(settings.ADMIN_TOTP_KEY, 'base64'), totp))},
  extensions.crypt(encode(extensions.digest('the password of the admin', 'sha256'), 'base64'), extensions.gen_salt('bf', 12)));
update app.otp_settings set waabek_api_key_enc = ${text(encryptWaabekApiKey(Buffer.from(settings.SETTINGS_ENCRYPTION_KEY, 'base64'), waabek))};
`);
}
