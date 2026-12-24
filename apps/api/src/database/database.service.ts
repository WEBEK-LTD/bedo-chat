import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { ApiEnv } from '@bedo/config';
import { createDb, type Database, type DbHandle } from '@bedo/db/runtime';
import { type Kysely, sql } from 'kysely';
import { API_ENV } from '../config/tokens.js';
import { markDatabaseClosed, markDatabaseConnection } from '../runtime/request-scope.js';
import { RunningRequests } from './running-requests.js';

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  readonly db: Kysely<Database>;
  private readonly handle: DbHandle;

  constructor(@Inject(API_ENV) env: ApiEnv, @Inject(RunningRequests) requests: RunningRequests) {
    this.handle = createDb({
      connectionString: env.DATABASE_URL,
      poolMax: env.DATABASE_POOL_MAX,
      // D-67: one connection for each request, so the pooler's limit is not used up when many arrive at once.
      poolUsual: () => requests.count,
      onExtraConnection: (inUse) => this.logger.warn(`A query waited too long for this request's database connection: now using ${inUse}`),
      statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
      applicationName: 'bedo-api',
      // Server functions can be paused between requests; connections left idle are closed soon after.
      idleTimeoutMs: 10_000,
      // A dropped idle connection must never crash the process; the pool replaces it.
      onPoolError: (error) => this.logger.warn(`Idle database connection failed: ${error.message}`),
      onClosed: markDatabaseClosed,
      onConnect: markDatabaseConnection,
    });
    this.db = this.handle.db;
  }

  /**
   * Round trip to Postgres, abandoned client-side after `timeoutMs` so a probe never pins a connection. A database that
   * is closed for this API counts as not there (D-76).
   */
  async ping(timeoutMs: number): Promise<void> {
    await this.handle.ping(timeoutMs);
  }

  /**
   * D-76: for a database that is closed while nobody else answers. The server closes it for a time only, and has to
   * confirm the move before that is over; if it did not, because it was lost on the way, the database is opened again
   * here. Says whether it is open.
   */
  async openIfAbandoned(): Promise<boolean> {
    try {
      const { rows } = await sql<{ open: boolean }>`select bedo_move.open_if_abandoned() as open`.execute(this.db);
      return rows[0]?.open === true;
    } catch (error) {
      this.logger.warn(`The database is closed, and could not be asked whether the move was given up: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * Closes the connections nobody is using (D-67). A server instance is paused between requests, and a connection left
   * open would then count against the pooler's limit until the instance runs again or is removed, minutes later.
   */
  async closeIdle(): Promise<void> {
    await this.handle.closeIdle();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.db.destroy();
  }
}
