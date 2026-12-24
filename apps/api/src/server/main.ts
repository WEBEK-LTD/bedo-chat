import { apiEnvSchema, EnvValidationError, loadEnv } from '@bedo/config';
import { createApiHandler } from '../serverless.js';
import { createProgram, frontProof } from './program.js';
import { run } from './run.js';
import { serverSettings } from './settings.js';
import { stateIn, updatesIn } from './state.js';

/** D-73, D-76: the API on a server of the owner's (systemd: bedo-live@.service). See program.ts. */
await run(async () => {
  const settings = serverSettings(process.env);
  const env = loadEnv(apiEnvSchema, settings);
  const { BEDO_STATE_FILE: stateFile, BEDO_UPDATES_FILE: updatesFile } = process.env;
  if (!stateFile) throw new EnvValidationError([{ variable: 'BEDO_STATE_FILE', problem: 'is required: it says whether this server is the one the site works with' }]);
  const api = createApiHandler(settings, undefined, { keepConnections: true });
  // Before anybody is let in: one that cannot start does not take the place of one that works.
  await api.start();
  return createProgram({ api, proof: frontProof(env.ACCESS_TOKEN_SECRET), state: stateIn(stateFile), updates: updatesFile ? updatesIn(updatesFile) : undefined });
});
