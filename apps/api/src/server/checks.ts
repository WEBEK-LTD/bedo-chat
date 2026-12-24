import { randomUUID } from 'node:crypto';
import type { ApiEnv } from '@bedo/config';
import { decryptWaabekApiKey, parseAes256Key } from '@bedo/server-crypto';
import { decryptSecret } from '../admin/totp.js';
import { ApnsClient, ApnsError } from '../delivery/apns.js';
import { FcmClient, FcmError } from '../delivery/fcm.js';
import { SupabaseBroadcaster } from '../messaging/realtime-broadcaster.js';
import { CHAT_MEDIA_BUCKET } from '../storage/media-storage.js';

const LIMIT_MS = 10_000;

/** Two encrypted values out of the database; null where it has none. Whatever opens them is the site's own key. */
export interface EncryptedValues {
  /** Of an admin's authenticator app (ADMIN_TOTP_KEY). */
  totp: string | null;
  /** The key for sending WhatsApp messages (SETTINGS_ENCRYPTION_KEY). */
  waabek: string | null;
}

export interface Check {
  what: string;
  /** off: the site has no key for it, here or elsewhere. */
  result: 'works' | 'off' | 'fails';
  /** Never with a key or with an answer that could hold one. */
  says: string;
}

/** Tests only: where Apple and Google are played. */
export interface Stage {
  apple?: string;
  google?: string;
  googleToken?: string;
}

/**
 * D-76: does everything outside that the site needs answer this server too, with the site's own keys? With the same code
 * that the site uses. Nobody gets anything: the notifications go to devices that do not exist, which Apple and Google say
 * only to somebody with a right key, and the realtime message to a channel that nobody can hear.
 */
export async function checkOutside(env: ApiEnv, encrypted: EncryptedValues, stage: Stage = {}): Promise<Check[]> {
  const apple = new ApnsClient({ key: env.APNS_KEY, keyId: env.APNS_KEY_ID, teamId: env.APNS_TEAM_ID, bundleId: env.APNS_BUNDLE_ID, ...(stage.apple ? { origin: stage.apple } : {}) });
  const google = new FcmClient({ serviceAccount: env.FCM_SERVICE_ACCOUNT, ...(stage.google ? { origin: stage.google } : {}), ...(stage.googleToken ? { tokenUrl: stage.googleToken } : {}) });
  const realtime = new SupabaseBroadcaster(env);
  const notification = JSON.stringify({ title: 'Check', body: '' });
  try {
    return await Promise.all([
      check('What is encrypted in the database', true, async () => {
        const opened = [
          encrypted.totp !== null && decryptSecret(parseAes256Key(env.ADMIN_TOTP_KEY), encrypted.totp),
          encrypted.waabek !== null && decryptWaabekApiKey(parseAes256Key(env.SETTINGS_ENCRYPTION_KEY), encrypted.waabek),
        ].filter(Boolean).length;
        return opened > 0 ? 'the keys open it' : 'there is nothing yet';
      }),
      check('Sign-in codes by WhatsApp', true, () => answers(env.WAABEK_API_URL)),
      check('Photos and files', Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY), async () => {
        const key = env.SUPABASE_SERVICE_ROLE_KEY!;
        const response = await fetch(`${env.SUPABASE_URL!.replace(/\/$/, '')}/storage/v1/bucket`, { headers: { apikey: key, authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(LIMIT_MS) });
        // Only the service key sees the places for files.
        const places = response.ok ? ((await response.json()) as Array<{ name?: string }>) : [];
        if (!places.some(({ name }) => name === CHAT_MEDIA_BUCKET)) throw new Error(`the storage does not accept the key (${response.status})`);
        return 'the storage accepts the key';
      }),
      check('New messages at once', realtime.enabled, async () => {
        await realtime.send([{ topic: `check:${randomUUID()}`, event: 'check', payload: {} }]);
        return 'the realtime service accepts the key';
      }),
      check('Notifications on iPhones', Boolean(env.APNS_KEY), async () => {
        if (!apple.enabled) throw new Error('the key cannot be read');
        return refusedDevice(() => apple.send(`https://api.push.apple.com/3/device/${'0'.repeat(64)}`, notification), ApnsError, 'Apple accepts the key');
      }),
      check('Notifications on Android', Boolean(env.FCM_SERVICE_ACCOUNT), async () => {
        if (!google.enabled) throw new Error('the key cannot be read');
        return refusedDevice(() => google.send(`https://fcm.googleapis.com/v1/bedochat-android/${'check-'.repeat(8)}`, notification), FcmError, 'Google accepts the key');
      }),
    ]);
  } finally {
    apple.close();
  }
}

/** Once more after a failure: one lost answer is no reason to stop. */
async function check(what: string, wanted: boolean, attempt: () => Promise<string>): Promise<Check> {
  if (!wanted) return { what, result: 'off', says: 'the site has no key for it' };
  try {
    return { what, result: 'works', says: await attempt().catch(() => attempt()) };
  } catch (error) {
    return { what, result: 'fails', says: reason(error) };
  }
}

/** Apple and Google look at the key first, and then say that there is no such device. */
async function refusedDevice(send: () => Promise<void>, refusal: typeof ApnsError | typeof FcmError, says: string): Promise<string> {
  try {
    await send();
  } catch (error) {
    if (!(error instanceof refusal && error.statusCode === 410)) throw error;
  }
  return says;
}

async function answers(address: string): Promise<string> {
  const response = await fetch(address, { redirect: 'manual', signal: AbortSignal.timeout(LIMIT_MS) });
  await response.body?.cancel();
  return `${new URL(address).hostname} answers`;
}

function reason(error: unknown): string {
  if (!(error instanceof Error)) return 'it does not work';
  if (error.name === 'TimeoutError') return 'no answer within 10 seconds';
  // What fetch says itself is only "fetch failed".
  const { cause } = error;
  return cause instanceof Error ? `${error.message}: ${(cause as NodeJS.ErrnoException).code ?? cause.message}` : error.message;
}
