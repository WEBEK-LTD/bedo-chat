import { networkInterfaces } from 'node:os';
import { apiEnvSchema, EnvValidationError, loadEnv } from '@bedo/config';
import { run } from '../server/run.js';
import { createTrial } from './program.js';

/** D-73: the trial on the owner's server (systemd: bedo-trial.service). See program.ts. */
await run(() => {
  const { BEDO_FRONT_PROOF, BEDO_TRIAL_LIST, BEDO_TRIAL_KEPT, BEDO_TRIAL_FOLDER, BEDO_TRIAL_SINCE } = process.env;
  if (!BEDO_FRONT_PROOF || !BEDO_TRIAL_KEPT || !BEDO_TRIAL_FOLDER || !BEDO_TRIAL_SINCE) {
    throw new EnvValidationError([{ variable: 'BEDO_FRONT_PROOF, BEDO_TRIAL_KEPT, BEDO_TRIAL_FOLDER, BEDO_TRIAL_SINCE', problem: 'are required' }]);
  }
  // It works on real people's accounts. Without a network it cannot reach any of them, whatever is wrong in here.
  const network = Object.entries(networkInterfaces()).filter(([, addresses]) => addresses?.some((address) => !address.internal));
  if (network.length > 0) {
    throw new EnvValidationError([{ variable: 'PrivateNetwork', problem: `must be on: the trial may not have a network, and it has ${network.map(([name]) => name).join(', ')}` }]);
  }
  return createTrial({
    env: loadEnv(apiEnvSchema, process.env),
    proof: BEDO_FRONT_PROOF,
    list: BEDO_TRIAL_LIST || null,
    kept: BEDO_TRIAL_KEPT,
    folder: BEDO_TRIAL_FOLDER,
    since: new Date(BEDO_TRIAL_SINCE),
  });
});
