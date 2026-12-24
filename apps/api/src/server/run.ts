import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { EnvValidationError } from '@bedo/config';
import { Logger } from '@nestjs/common';

/** The first socket that systemd hands to a program (sd_listen_fds). */
const FIRST_SOCKET = 3;
/** "Something is wrong in the configuration" (sysexits.h): systemd does not try again (RestartPreventExitStatus). */
const WRONG_CONFIGURATION = 78;

/**
 * Where a program listens: on the socket that systemd opened for it, so that callers wait while it restarts instead of
 * being refused, or at the path or port in BEDO_LISTEN (tests).
 */
export function listeningPlace(env: Record<string, string | undefined>, pid: number): { fd: number } | { path: string } | { host: string; port: number } {
  if (env.LISTEN_PID === String(pid) && Number(env.LISTEN_FDS) >= 1) return { fd: FIRST_SOCKET };
  const place = env.BEDO_LISTEN;
  if (!place) throw new EnvValidationError([{ variable: 'BEDO_LISTEN', problem: 'is required when systemd does not open the socket' }]);
  return /^\d+$/.test(place) ? { host: '127.0.0.1', port: Number(place) } : { path: place };
}

/**
 * Starts a program and ends it when it is told to, after what it is still doing. From the moment that it takes requests
 * its number is in BEDO_READY_FILE: systemd waits for that before it goes on, for example to the next one of two.
 */
export async function run(create: () => { server: Server; close(): Promise<void> } | Promise<{ server: Server; close(): Promise<void> }>): Promise<void> {
  const logger = new Logger('Server');
  try {
    const place = listeningPlace(process.env, process.pid);
    const program = await create();
    program.server.on('error', (error) => {
      logger.error(`The program cannot listen: ${error.message}`);
      process.exit(1);
    });
    program.server.listen(place, () => {
      if (process.env.BEDO_READY_FILE) writeFileSync(process.env.BEDO_READY_FILE, `${process.pid}\n`);
      logger.log('Ready');
    });
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => {
        void program.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      });
    }
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exit(error instanceof EnvValidationError ? WRONG_CONFIGURATION : 1);
  }
}
