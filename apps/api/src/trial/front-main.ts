import { EnvValidationError } from '@bedo/config';
import { run } from '../server/run.js';
import { createFront } from './front.js';

/** D-73: the front of the trial on the owner's server (systemd: bedo-trial-front.service). See front.ts. */
await run(() => {
  const { BEDO_TRIAL_SOCKET, BEDO_FRONT_PROOF, BEDO_TRIAL_KEY, BEDO_SITE_HOST, BEDO_SITE_ADDRESS } = process.env;
  if (!BEDO_TRIAL_SOCKET || !BEDO_FRONT_PROOF || !BEDO_TRIAL_KEY || BEDO_TRIAL_KEY.length < 20 || !BEDO_SITE_HOST) {
    throw new EnvValidationError([{ variable: 'BEDO_TRIAL_SOCKET, BEDO_FRONT_PROOF, BEDO_TRIAL_KEY, BEDO_SITE_HOST', problem: 'are required' }]);
  }
  const server = createFront({
    program: BEDO_TRIAL_SOCKET,
    proof: BEDO_FRONT_PROOF,
    key: BEDO_TRIAL_KEY,
    pages: { host: BEDO_SITE_HOST, address: BEDO_SITE_ADDRESS || undefined },
  });
  return {
    server,
    async close() {
      server.close();
      server.closeAllConnections();
    },
  };
});
