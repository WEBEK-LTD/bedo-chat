import { generateKeyPairSync, randomBytes } from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { apiEnvSchema, loadEnv } from '@bedo/config';
import { SERVER_KEYS_PURPOSE } from '@bedo/contracts';
import { codeOfKey, encryptWaabekApiKey, sealFor } from '@bedo/server-crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptSecret } from '../src/admin/totp.js';
import { checkOutside } from '../src/server/checks.js';
import { askForKeys, withNewValues } from '../src/server/keys.js';
import { askSite, type SiteAnswer } from '../src/server/site.js';

const KEYS = {
  ACCESS_TOKEN_SECRET: 'fake-access-secret-0123456789-0123456789',
  OTP_HMAC_SECRET: 'fake-otp-secret-0123456789-0123456789-01',
  ADMIN_TOTP_KEY: randomBytes(32).toString('base64'),
  SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
};

describe("one of the site's keys gets another value on the server (D-76)", () => {
  it('takes one that the program can start with, and leaves the others as they are', () => {
    const other = 'another-otp-secret-0123456789-0123456789';
    expect(withNewValues(KEYS, { OTP_HMAC_SECRET: `${other}\n` })).toEqual({ ...KEYS, OTP_HMAC_SECRET: other });
    // Two that belong together, at once.
    const supabase = { SUPABASE_URL: 'https://abc.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-role' };
    expect(withNewValues(KEYS, supabase)).toEqual({ ...KEYS, ...supabase });
    expect(() => withNewValues(KEYS, { SUPABASE_URL: supabase.SUPABASE_URL })).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
  });

  it('says what is wrong with one, and never what is in it', () => {
    const wrong = (values: Record<string, string>) => {
      try {
        withNewValues(KEYS, values);
      } catch (error) {
        const { message } = error as Error;
        for (const value of [...Object.values(values), ...Object.values(KEYS)]) if (value.trim()) expect(message).not.toContain(value);
        return message;
      }
      throw new Error('it was taken');
    };
    expect(wrong({ OTP_HMAC_SECRET: 'too-short' })).toContain('OTP_HMAC_SECRET');
    expect(wrong({ FCM_SERVICE_ACCOUNT: ' \n' })).toBe('The new value of FCM_SERVICE_ACCOUNT is empty');
    expect(wrong({ DATABASE_URL: 'postgresql://x@elsewhere/x' })).toMatch(/^The site has no key with the name DATABASE_URL\. It has: .*FCM_SERVICE_ACCOUNT/);
    expect(wrong({ WAABEK_API_KEY: 'a-key-that-belongs-into-the-dashboard' })).toContain('set the Waabek API key from the Admin Dashboard');
    for (const name of ['ADMIN_TOTP_KEY', 'SETTINGS_ENCRYPTION_KEY', 'ACCESS_TOKEN_SECRET']) {
      expect(wrong({ [name]: randomBytes(32).toString('base64') })).toBe(`${name} has to stay as it is: with another one nobody could use the site`);
    }
  });
});

describe("the server asks for the site's keys (D-76)", () => {
  const said: string[] = [];
  const answers = (body: object, status = 200): SiteAnswer => ({ status, body: JSON.stringify(body) });
  const waiting = () => answers({ state: 'waiting', expiresAt: new Date(Date.now() + 900_000).toISOString() });
  /** Runs with these answers, one after the other; the last one goes on. */
  async function run(list: Array<SiteAnswer | null | ((publicKey: string) => SiteAnswer)>, options: { patienceMs?: number; limitMs?: number } = {}) {
    const asked: string[] = [];
    const keys = await askForKeys({
      site: 'https://site.test',
      say: (line) => said.push(line),
      pollMs: 1,
      ...options,
      async ask({ publicKey }) {
        asked.push(publicKey);
        const next = list[Math.min(asked.length, list.length) - 1]!;
        return typeof next === 'function' ? next(publicKey) : next;
      },
    });
    return { keys, asked };
  }
  const sealed = (keys: object) => (publicKey: string) => answers({ state: 'sealed', keys: sealFor(publicKey, Buffer.from(JSON.stringify(keys)), SERVER_KEYS_PURPOSE) });

  beforeEach(() => {
    said.length = 0;
  });

  it('shows the code once, asks with the same key until there is a yes, and takes short failures', async () => {
    const { keys, asked } = await run([waiting(), null, waiting(), answers({ error: {} }, 502), waiting(), sealed(KEYS)]);
    expect(keys).toEqual(KEYS);
    expect(asked).toHaveLength(6);
    expect(new Set(asked).size).toBe(1);
    expect(said.filter((line) => line.includes(codeOfKey(asked[0]!)))).toHaveLength(1);
    expect(said.join('\n')).toContain('https://site.test/admin');
    expect(said.join('\n')).not.toContain(KEYS.ACCESS_TOKEN_SECRET);
  });

  it('stops with a reason that says what to do', async () => {
    await expect(run([waiting(), answers({ state: 'refused' })])).rejects.toThrow('the dashboard was no');
    await expect(run([answers({ error: { code: 'NOT_FOUND' } }, 404)])).rejects.toThrow('does not know this server');
    await expect(run([waiting()], { limitMs: 30 })).rejects.toThrow('no answer in the dashboard');
    await expect(run([null], { patienceMs: 30 })).rejects.toThrow('The site does not answer');
  });

  it('takes only keys with which the program can start, and never shows one', async () => {
    const failure = await run([sealed({ ...KEYS, OTP_HMAC_SECRET: 'short' })]).catch((error: Error) => error);
    expect(String(failure)).toContain('OTP_HMAC_SECRET');
    expect(String(failure)).not.toContain('short\'');
    // Sealed for somebody else: of no use here.
    const other = 'A'.repeat(43);
    await expect(run([() => answers({ state: 'sealed', keys: sealFor(other, Buffer.from('{}'), SERVER_KEYS_PURPOSE) })])).rejects.toThrow();
  });
});

describe('asking the site from the server (D-76)', () => {
  it('goes on at the given address when somebody else answers for the name', async () => {
    const answer = (body: string, status = 200) => (request: http.IncomingMessage, response: http.ServerResponse) => {
      let sent = '';
      request.on('data', (chunk: Buffer) => (sent += chunk.toString()));
      request.on('end', () => response.writeHead(status).end(body.replace('$', `${request.method} ${request.headers['x-token']} ${sent}`)));
    };
    const [wrong, right] = [http.createServer(answer('<html>', 404)), http.createServer(answer('{"said":"$"}'))];
    await new Promise<void>((resolve) => wrong.listen(0, '127.0.0.1', resolve));
    const { port } = wrong.address() as AddressInfo;
    await new Promise<void>((resolve) => right.listen(port, '127.0.0.2', resolve));
    const site = new URL(`http://127.0.0.1:${port}`);
    expect(await askSite(site, undefined, { path: '/' })).toBeNull();
    expect(await askSite(site, '127.0.0.2', { path: '/', headers: { 'x-token': 'abc' }, body: { a: 1 } })).toEqual({ status: 200, body: '{"said":"POST abc {"a":1}"}' });
    await Promise.all([wrong, right].map((server) => new Promise((resolve) => server.close(resolve))));
    expect(await askSite(site, '127.0.0.2', { path: '/' })).toBeNull();
  });
});

describe('what is outside answers this server (D-76)', () => {
  const pem = (key: ReturnType<typeof generateKeyPairSync>['privateKey']) => (key as unknown as { export(options: object): string }).export({ type: 'pkcs8', format: 'pem' }).toString();
  const APNS_KEY = pem(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey);
  const FCM_SERVICE_ACCOUNT = JSON.stringify({ type: 'service_account', project_id: 'test', client_email: 'x@test.iam.gserviceaccount.com', private_key: pem(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey) });
  let apple: http2.Http2Server;
  let rest: http.Server;
  let stage: { apple: string; google: string; googleToken: string };
  let origin: string;
  /** What each of them answers. */
  let play: { apple: [number, string]; google: [number, object]; token: number; buckets: [number, object]; realtime: number };
  const heard: string[] = [];

  beforeAll(async () => {
    apple = http2.createServer();
    apple.on('stream', (stream, headers) => {
      heard.push(String(headers[':path']));
      stream.respond({ ':status': play.apple[0] });
      stream.end(JSON.stringify({ reason: play.apple[1] }));
    });
    rest = http.createServer((request, response) => {
      const send = (status: number, body: object) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      request.resume();
      request.on('end', () => {
        heard.push(`${request.method} ${request.url} ${request.headers.authorization ?? ''}`);
        if (request.url === '/token') send(play.token, { access_token: 'google-token', expires_in: 3600 });
        else if (request.url === '/v1/projects/test/messages:send') send(...play.google);
        else if (request.url === '/storage/v1/bucket') send(...play.buckets);
        else if (request.url === '/realtime/v1/api/broadcast') send(play.realtime, {});
        else send(405, {});
      });
    });
    await Promise.all([new Promise<void>((resolve) => apple.listen(0, '127.0.0.1', resolve)), new Promise<void>((resolve) => rest.listen(0, '127.0.0.1', resolve))]);
    origin = `http://127.0.0.1:${(rest.address() as AddressInfo).port}`;
    stage = { apple: `http://127.0.0.1:${(apple.address() as AddressInfo).port}`, google: origin, googleToken: `${origin}/token` };
  });

  afterAll(async () => {
    await Promise.all([apple, rest].map((server) => new Promise((resolve) => server.close(resolve))));
  });

  beforeEach(() => {
    heard.length = 0;
    play = {
      apple: [400, 'BadDeviceToken'],
      google: [400, { error: { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' } }],
      token: 200,
      buckets: [200, [{ name: 'chat-media' }, { name: 'stickers' }]],
      realtime: 202,
    };
  });

  const env = (more: object = {}) => ({
    ...loadEnv(apiEnvSchema, { ...KEYS, DATABASE_URL: 'postgresql://nobody@localhost/none', APNS_KEY, APNS_KEY_ID: 'ABCDE12345', APNS_TEAM_ID: 'TEAM123456', FCM_SERVICE_ACCOUNT }),
    ...{ SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: 'service-key', SUPABASE_ANON_KEY: 'anon', SUPABASE_JWT_SECRET: 'x'.repeat(40), WAABEK_API_URL: `${origin}/send` },
    ...more,
  });
  const values = {
    totp: encryptSecret(Buffer.from(KEYS.ADMIN_TOTP_KEY, 'base64'), Buffer.from('secret')),
    waabek: encryptWaabekApiKey(Buffer.from(KEYS.SETTINGS_ENCRYPTION_KEY, 'base64'), 'waabek-key'),
  };
  const results = async (more: object = {}, encrypted: Parameters<typeof checkOutside>[1] = values) => (await checkOutside(env(more), encrypted, stage)).map(({ what, result, says }) => `${result}: ${what}: ${says}`);

  it('says that everything works', async () => {
    expect(await results()).toEqual([
      'works: What is encrypted in the database: the keys open it',
      'works: Sign-in codes by WhatsApp: 127.0.0.1 answers',
      'works: Photos and files: the storage accepts the key',
      'works: New messages at once: the realtime service accepts the key',
      'works: Notifications on iPhones: Apple accepts the key',
      'works: Notifications on Android: Google accepts the key',
    ]);
    expect(heard).toContain(`/3/device/${'0'.repeat(64)}`);
    expect(heard).toContain('GET /storage/v1/bucket Bearer service-key');
    // Nothing is sent to WhatsApp, not even with the key.
    expect(heard.filter((line) => line.includes(' /send'))).toEqual(['GET /send ']);
  });

  it('says which one does not', async () => {
    play = { apple: [403, 'InvalidProviderToken'], google: [403, { error: { status: 'PERMISSION_DENIED' } }], token: 200, buckets: [200, []], realtime: 401 };
    const foreign = { totp: encryptSecret(randomBytes(32), Buffer.from('secret')), waabek: null };
    const nobody = http.createServer();
    await new Promise<void>((resolve) => nobody.listen(0, '127.0.0.1', resolve));
    const { port } = nobody.address() as AddressInfo;
    await new Promise((resolve) => nobody.close(resolve));
    expect(await results({ WAABEK_API_URL: `http://127.0.0.1:${port}/send` }, foreign)).toEqual([
      expect.stringMatching(/^fails: What is encrypted in the database: /),
      'fails: Sign-in codes by WhatsApp: fetch failed: ECONNREFUSED',
      'fails: Photos and files: the storage does not accept the key (200)',
      'fails: New messages at once: Realtime broadcast failed: HTTP 401',
      'fails: Notifications on iPhones: APNs answered 403 InvalidProviderToken',
      'fails: Notifications on Android: FCM answered 403 PERMISSION_DENIED',
    ]);
    play.token = 400;
    expect((await results()).at(-1)).toBe('fails: Notifications on Android: FCM answered 400 token request refused (400)');
    expect((await results({ APNS_KEY: 'not a key', FCM_SERVICE_ACCOUNT: '{}' })).slice(-2)).toEqual(['fails: Notifications on iPhones: the key cannot be read', 'fails: Notifications on Android: the key cannot be read']);
  });

  it('takes one lost answer, and says what the site does not use at all', async () => {
    let first = true;
    rest.once('request', (request: http.IncomingMessage) => {
      if (first) request.socket.destroy();
      first = false;
    });
    const all = await results({ APNS_KEY: undefined, FCM_SERVICE_ACCOUNT: undefined, SUPABASE_JWT_SECRET: undefined }, { totp: null, waabek: null });
    expect(all).toEqual([
      'works: What is encrypted in the database: there is nothing yet',
      'works: Sign-in codes by WhatsApp: 127.0.0.1 answers',
      'works: Photos and files: the storage accepts the key',
      'off: New messages at once: the site has no key for it',
      'off: Notifications on iPhones: the site has no key for it',
      'off: Notifications on Android: the site has no key for it',
    ]);
  });
});
