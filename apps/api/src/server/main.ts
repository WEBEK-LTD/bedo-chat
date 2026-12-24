import { Logger } from '@nestjs/common';
import { apiEnvSchema, loadEnv } from '@bedo/config';
import { createApiHandler } from '../serverless.js';
import { createProgram, frontProof } from './program.js';
import { run } from './run.js';

/** D-73: the API on a server of the owner's (systemd: bedo-api.service). See program.ts. */
await run(() => {
  const env = loadEnv(apiEnvSchema, process.env);
  const api = createApiHandler(process.env, undefined, { keepConnections: true });
  // Built now, so that the first visitor does not wait for it. If that fails, every request says so and tries again.
  api.start().catch((error: unknown) => new Logger('Server').error(`The API could not start: ${error instanceof Error ? error.message : String(error)}`));
  return createProgram({ api, proof: frontProof(env.ACCESS_TOKEN_SECRET) });
});
