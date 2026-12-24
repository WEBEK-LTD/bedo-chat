import { readFileSync } from 'node:fs';
import { EnvValidationError } from '@bedo/config';

/**
 * D-76: what the program on the owner's server works with. The site's keys come from a file that only the program's user
 * can read (bedo-live keys puts them there); so they are in no unit, no command and no log. What the unit itself says, such as
 * the address of this server's own database, counts for more than what is in the file.
 */
export function serverSettings(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const file = env.BEDO_KEYS_FILE;
  if (!file) return env;
  let keys: unknown;
  try {
    keys = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    // Never with a part of what is in it, which an error of JSON.parse shows.
    const why = error instanceof SyntaxError ? 'is not complete' : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'is not there' : 'cannot be read';
    throw new EnvValidationError([{ variable: 'BEDO_KEYS_FILE', problem: `${why}: the keys of the site have to come to this server first (bedo-live keys)` }]);
  }
  if (typeof keys !== 'object' || keys === null || Array.isArray(keys) || Object.values(keys).some((value) => typeof value !== 'string')) {
    throw new EnvValidationError([{ variable: 'BEDO_KEYS_FILE', problem: 'is not a list of names and texts' }]);
  }
  return { ...(keys as Record<string, string>), ...env };
}
