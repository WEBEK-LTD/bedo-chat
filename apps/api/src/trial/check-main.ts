import { apiEnvSchema, loadEnv } from '@bedo/config';
import { checkTrial } from './check.js';
import { TrialFiles } from './files.js';

/** D-73: checks the trial on the owner's server (systemd: bedo-trial-check.service). See check.ts. */
const env = loadEnv(apiEnvSchema, process.env);
const { BEDO_FRONT_PROOF, BEDO_TRIAL_SOCKET, BEDO_TRIAL_LIST, BEDO_TRIAL_KEPT, BEDO_TRIAL_FOLDER } = process.env;
if (!BEDO_FRONT_PROOF || !BEDO_TRIAL_SOCKET || !BEDO_TRIAL_KEPT || !BEDO_TRIAL_FOLDER) throw new Error('BEDO_FRONT_PROOF, BEDO_TRIAL_SOCKET, BEDO_TRIAL_KEPT and BEDO_TRIAL_FOLDER are required');
const files = new TrialFiles({ list: BEDO_TRIAL_LIST || null, kept: BEDO_TRIAL_KEPT, uploads: `${BEDO_TRIAL_FOLDER}/files`, secret: env.ACCESS_TOKEN_SECRET });
await files.load();
const { problems } = await checkTrial({
  env,
  proof: BEDO_FRONT_PROOF,
  program: BEDO_TRIAL_SOCKET,
  codes: `${BEDO_TRIAL_FOLDER}/codes.log`,
  files,
  say: (line) => void process.stdout.write(`${line}\n`),
});
process.exit(problems.length > 0 ? 1 : 0);
