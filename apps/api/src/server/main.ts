import { Logger } from '@nestjs/common';
import { apiEnvSchema, EnvValidationError, loadEnv } from '@bedo/config';
import { createApiHandler } from '../serverless.js';
import { createProgram, frontProof } from './program.js';
import { run } from './run.js';
import { stateIn } from './state.js';

/** D-73, D-76: the API on a server of the owner's (systemd: bedo-live@.service). See program.ts. */
await run(() => {
  const env = loadEnv(apiEnvSchema, process.env);
  const { BEDO_STATE_FILE: stateFile } = process.env;
  if (!stateFile) throw new EnvValidationError([{ variable: 'BEDO_STATE_FILE', problem: 'is required: it says whether this server is the one the site works with' }]);
  const api = createApiHandler(process.env, undefined, { keepConnections: true });
  // Built now, so that the first visitor does not wait for it. If that fails, every request says so and tries again.
  api.start().catch((error: unknown) => new Logger('Server').error(`The API could not start: ${error instanceof Error ? error.message : String(error)}`));
  return createProgram({ api, proof: frontProof(env.ACCESS_TOKEN_SECRET), state: stateIn(stateFile) });
});
