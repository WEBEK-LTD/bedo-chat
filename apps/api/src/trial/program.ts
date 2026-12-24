import { appendFile } from 'node:fs/promises';
import { phoneInputSchema } from '@bedo/contracts';
import type { ApiEnv } from '@bedo/config';
import { createApp } from '../app.js';
import { normalizePhone } from '../common/phone.js';
import { DatabaseService } from '../database/database.service.js';
import { type ApiHandler, createApiHandler } from '../serverless.js';
import { ScheduledService } from '../messaging/scheduled.service.js';
import { createProgram, FRONT_SITE_HEADER, type Program } from '../server/program.js';
import { NoPush, TrialCodes } from './codes.js';
import { TRIAL_FILES_PATH, TrialFiles, TrialMediaStorage, TrialPhotoStorage, visitorOrigin } from './files.js';
import { TRIAL_REALTIME_PATH, TrialRealtime } from './realtime.js';

export interface TrialOptions {
  env: ApiEnv;
  /** Shared with the trial's front (front.ts). */
  proof: string;
  /** The copy's list of photos and files; null when it has none. */
  list: string | null;
  /** Where bedo-copy keeps them. */
  kept: string;
  /** The trial's own folder. */
  folder: string;
  /** When the trial began. */
  since: Date;
}

/** Settings of the live site that lead to people or to Supabase. The trial has nothing to do with them. */
const LIVE_SETTINGS = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'SUPABASE_JWT_SECRET', 'VAPID_PRIVATE_KEY', 'APNS_KEY', 'FCM_SERVICE_ACCOUNT'] as const;

const ADMIN_PASSWORD_PATH = '/api/v1/admin/auth/password/login';
const MINUTE_MS = 60_000;

/**
 * D-73: the whole site on a copy, on the owner's server. The API is the same program as the real one (server/program.ts),
 * with everything outside of it replaced: codes are shown in the terminal, notifications are off, photos and files come
 * from the copy, and realtime signals stay in this program. It needs no network at all, and main.ts insists on that.
 */
export async function createTrial(options: TrialOptions): Promise<Program> {
  const { env } = options;
  const live = LIVE_SETTINGS.filter((name) => env[name]);
  if (live.length > 0) throw new Error(`The trial must not have the live site's settings: ${live.join(', ')}`);
  if (!/^\/bedo_trial/.test(new URL(env.DATABASE_URL).pathname)) throw new Error('The trial only works on a database of its own (bedo_trial).');

  const files = new TrialFiles({ list: options.list, kept: options.kept, uploads: `${options.folder}/files`, secret: env.ACCESS_TOKEN_SECRET });
  await files.load();
  const codes = new TrialCodes(
    (line) => appendFile(`${options.folder}/codes.log`, `${new Date().toISOString().slice(11, 19)}  ${line}\n`, { mode: 0o600 }),
    options.since,
    Buffer.from(env.ADMIN_TOTP_KEY, 'base64'),
  );
  const realtime = new TrialRealtime();
  let minute: NodeJS.Timeout | undefined;
  const inner = createApiHandler(
    env as unknown as Record<string, string | undefined>,
    async (settings) => {
      const app = await createApp(settings, {
        waabek: codes,
        waabekKey: { currentKey: async () => 'trial', cachedVersion: null },
        push: new NoPush(),
        realtime,
        photos: new TrialPhotoStorage(files),
        media: new TrialMediaStorage(files),
      });
      await codes.use(app.get(DatabaseService));
      // The website's scheduled function does this for the live site.
      minute = setInterval(() => void app.get(ScheduledService).dispatchDue().catch(() => undefined), MINUTE_MS);
      return app;
    },
    { keepConnections: true },
  );
  const api: ApiHandler = {
    ...inner,
    // Links in an answer lead back to the address that the visitor is using.
    handle: (request, { after } = {}) =>
      visitorOrigin.run(new URL(request.url).origin, async () => {
        const signIn = request.method === 'POST' && new URL(request.url).pathname === ADMIN_PASSWORD_PATH ? request.clone() : null;
        const response = await inner.handle(request, { after });
        if (signIn && response.ok) {
          const phone = normalizePhone(phoneInputSchema.parse(((await signIn.json()) as { phone: unknown }).phone));
          if (phone) await codes.showAuthenticatorCode(phone);
        }
        return response;
      }),
  };
  await api.start();

  const program = createProgram({
    api,
    proof: options.proof,
    async other(request, response) {
      if (!request.url?.startsWith(TRIAL_FILES_PATH)) return false;
      await visitorOrigin.run(String(request.headers[FRONT_SITE_HEADER] ?? `https://${request.headers.host}`), () => files.serve(request, response));
      return true;
    },
  });
  program.server.on('upgrade', (request, socket, head) => {
    if (!program.isFront(request) || !request.url?.startsWith(TRIAL_REALTIME_PATH)) {
      socket.destroy();
      return;
    }
    realtime.connect(request, socket, head);
  });
  return {
    ...program,
    async close() {
      clearInterval(minute);
      realtime.close();
      await program.close();
    },
  };
}
