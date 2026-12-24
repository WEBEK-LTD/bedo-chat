import { text } from 'node:stream/consumers';
import { apiEnvSchema, loadEnv } from '@bedo/config';
import { Logger } from '@nestjs/common';
import { type Check, checkOutside, type EncryptedValues } from './checks.js';
import { serverSettings } from './settings.js';

/**
 * D-76: checks.ts as a program of the owner's server (deploy/server/live). The two encrypted values come on the standard
 * input. With the name of a file it tries the keys in that one, before they are used.
 */
const SIGNS: Record<Check['result'], string> = { works: 'OK', off: '--', fails: 'NO' };

try {
  Logger.overrideLogger(false);
  const env = loadEnv(apiEnvSchema, serverSettings({ ...process.env, ...(process.argv[2] ? { BEDO_KEYS_FILE: process.argv[2] } : {}) }));
  const checks = await checkOutside(env, JSON.parse(await text(process.stdin)) as EncryptedValues);
  for (const { what, result, says } of checks) process.stdout.write(`  ${SIGNS[result]}  ${what}: ${says}\n`);
  if (checks.some(({ result }) => result === 'fails')) process.exitCode = 1;
} catch (error) {
  process.stdout.write(`  NO  ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
