// Plays everybody else whom the site or its server asks, for the tests of the live site (D-76): Supabase's storage and its
// realtime service, WhatsApp (Waabek), Apple's and Google's notifications, and GitHub with the project's source. They
// answer as the real ones do to what is asked here, and only with the right keys. Nothing leaves the test.
//
// Files: it reads source/main (the newest commit) and source/<commit>.tar.gz, and refuses (names of those that do not
// accept the site's keys, one in each line). It writes whatsapp.log, signals.log, notifications.log, source.log.
import { randomBytes, verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
/* global URLSearchParams */

/** What a file is made of: its last name, as often as the number that it begins with (../old-database.sql says the same). */
const content = (name) => {
  const last = name.split('/').at(-1);
  return Buffer.from(`${last}\n`.repeat(Number.parseInt(last, 10) || 1));
};

const BUCKETS = ['profile-photos', 'chat-media', 'stickers'];

export function outside({ there, read, note, folder, keys }) {
  const links = new Map();
  const googleTokens = new Set();
  const refused = (who) => there('refuses') && read('refuses').split('\n').includes(who);
  const service = `Bearer ${keys.site.SUPABASE_SERVICE_ROLE_KEY}`;
  /** Is this JWT made with the key that belongs to this public one? */
  const signed = (token, key, options) => {
    const [head, claims, signature] = String(token).split('.');
    return Boolean(signature) && verify('sha256', Buffer.from(`${head}.${claims}`), { key, ...options }, Buffer.from(signature, 'base64url'));
  };

  const supabase = (request, body, say) => {
    const { pathname, searchParams } = new URL(request.url, 'https://supabase.example.test');
    const link = /^\/storage\/v1\/object\/sign\/([a-z-]+)\/(.+)$/.exec(pathname);
    if (link && request.method === 'GET') {
      const name = `${link[1]}/${decodeURIComponent(link[2])}`;
      return links.get(searchParams.get('token')) === name ? say(200, content(name), 'image/jpeg') : say(400, { statusCode: '400', error: 'InvalidJWT', message: 'jwt expired' });
    }
    if (refused('supabase') || request.headers.authorization !== service || request.headers.apikey !== keys.site.SUPABASE_SERVICE_ROLE_KEY) return say(401, { message: 'Invalid API key' });
    if (request.method === 'GET' && pathname === '/storage/v1/bucket') return say(200, BUCKETS.map((name) => ({ id: name, name, public: name === 'stickers' })));
    const sign = /^\/storage\/v1\/object\/sign\/([a-z-]+)$/.exec(pathname);
    if (sign && request.method === 'POST') {
      return say(200, JSON.parse(body).paths.map((name) => {
        const token = randomBytes(12).toString('hex');
        links.set(token, `${sign[1]}/${name}`);
        return { path: name, signedURL: `/object/sign/${sign[1]}/${name.split('/').map(encodeURIComponent).join('/')}?token=${token}`, error: null };
      }));
    }
    if (request.method === 'POST' && pathname === '/realtime/v1/api/broadcast') {
      note('signals.log', JSON.parse(body).messages.length);
      return say(202, {});
    }
    return say(404, { message: 'not found' });
  };

  const waabek = (request, body, say) => {
    if (request.method !== 'POST') return say(405, { success: false });
    if (refused('waabek') || request.headers['x-api-key'] !== keys.waabek) return say(401, { success: false });
    const { to, message } = JSON.parse(body);
    note('whatsapp.log', `+${to} ${message.replace(/\s+/g, ' ')}`);
    return say(200, { success: true });
  };

  const apple = (request, body, say) => {
    const right = !refused('apple') && signed(String(request.headers.authorization).replace(/^bearer /, ''), keys.apple, { dsaEncoding: 'ieee-p1363' });
    note('notifications.log', `apple ${right} ${request.url.slice(0, 20)}`);
    return right ? say(400, { reason: 'BadDeviceToken' }) : say(403, { reason: 'InvalidProviderToken' });
  };

  const google = (name, request, body, say) => {
    if (name === 'oauth2.googleapis.com') {
      if (refused('google') || !signed(new URLSearchParams(body).get('assertion'), keys.google)) return say(400, { error: 'invalid_grant' });
      const token = randomBytes(16).toString('hex');
      googleTokens.add(token);
      return say(200, { access_token: token, expires_in: 3599, token_type: 'Bearer' });
    }
    if (!googleTokens.has(String(request.headers.authorization).replace('Bearer ', ''))) return say(401, { error: { status: 'UNAUTHENTICATED' } });
    note('notifications.log', `google ${request.url}`);
    return say(400, { error: { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' } });
  };

  /** What git asks first: the commits that the branches are at, in git's own lines. */
  const github = (request, say) => {
    const { pathname, searchParams } = new URL(request.url, 'https://github.example.test');
    note('source.log', pathname);
    const main = read('source/main');
    if (pathname === '/owner/project.git/info/refs' && searchParams.get('service') === 'git-upload-pack' && main) {
      const line = (text) => (text.length + 4).toString(16).padStart(4, '0') + text;
      const other = randomBytes(20).toString('hex');
      const lines = [`${main} HEAD\0multi_ack thin-pack symref=HEAD:refs/heads/main object-format=sha1 agent=git/github\n`, `${other} refs/heads/other/main\n`, `${main} refs/heads/main\n`, `${other} refs/heads/main-old\n`, `${other} refs/pull/9/head\n`];
      return say(200, `${line('# service=git-upload-pack\n')}0000${lines.map(line).join('')}0000`, 'application/x-git-upload-pack-advertisement');
    }
    const archive = /^\/owner\/project\/(archive|download)\/([0-9a-f]{40})\.tar\.gz$/.exec(pathname);
    const file = archive && path.join(folder, 'source', `${archive[2]}.tar.gz`);
    if (!file || !existsSync(file)) return say(404, 'Not Found', 'text/plain');
    if (archive[1] === 'archive') return say(302, '', 'text/html', { location: `https://github.example.test${pathname.replace('/archive/', '/download/')}` });
    return say(200, readFileSync(file), 'application/x-gzip');
  };

  return {
    async answer(name, request, response) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const say = (status, said, type = 'application/json', more = {}) =>
        response.writeHead(status, { 'content-type': type, ...more }).end(typeof said === 'string' || Buffer.isBuffer(said) ? said : JSON.stringify(said));
      if (name === 'supabase.example.test') return supabase(request, body, say);
      if (name === 'waabek.example.test') return waabek(request, body, say);
      if (name === 'api.push.apple.com') return apple(request, body, say);
      if (name.endsWith('.googleapis.com')) return google(name, request, body, say);
      if (name === 'github.example.test') return github(request, say);
      return say(404, { message: `nobody plays ${name}` });
    },
  };
}
