import { apiEnvSchema, loadEnv } from '@bedo/config';
import { createApiHandler } from '../serverless.js';
import { serverSettings } from './settings.js';
import { stateIn } from './state.js';

/**
 * D-76: does this version of the program work on this server, with its keys and its database? It is asked before the
 * version takes the place of the one that works (bedo-live update). It listens nowhere and changes nothing.
 */
const say = (line: string) => void process.stdout.write(`${line}\n`);

try {
  const settings = serverSettings(process.env);
  loadEnv(apiEnvSchema, settings);
  const api = createApiHandler(settings, undefined, { keepConnections: true });
  await api.start();
  // As long as the site works with the old database, this server's own one lets nobody in.
  const questions = process.env.BEDO_STATE_FILE && stateIn(process.env.BEDO_STATE_FILE)() === 'open' ? ['live', 'ready'] : ['live'];
  for (const question of questions) {
    const { status } = await api.handle(new Request(`https://this-server.invalid/api/health/${question}`));
    if (status !== 200) throw new Error(`it says that it is not ${question} (${status})`);
  }
  await api.close();
  say('It starts and answers');
  process.exit(0);
} catch (error) {
  say(`It does not work here: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
