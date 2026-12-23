import { Inject, Injectable, Logger } from '@nestjs/common';
import { isDatabaseBusy } from '@bedo/db/runtime';
import { sql } from 'kysely';
import { DatabaseService } from '../database/database.service.js';

/** While the update is missing, each server instance looks again this often (the owner may run it at any time). */
export const COMMENT_REPORTS_RECHECK_MISSING_MS = 60_000;
/** Once seen, it is confirmed again now and then (cheap: one catalogue query per instance). */
export const COMMENT_REPORTS_RECHECK_PRESENT_MS = 15 * 60_000;

/** Postgres: undefined table, undefined column (the database update for comment reports has not been run). */
const MISSING_SCHEMA_CODES = new Set(['42P01', '42703']);

/** Whether an error says the comment tables, app.reports.comment_id or app.channel_comments.removed_by_admin are missing. */
export function isMissingCommentReportsSchema(error: unknown): boolean {
  return MISSING_SCHEMA_CODES.has((error as { code?: string } | null)?.code ?? '');
}

/**
 * D-65: whether the database can hold reports about comments (update 20261212120000: app.reports.comment_id and
 * app.channel_comments.removed_by_admin, on top of the comment tables of D-62). The site is deployed before the owner
 * runs the update, so nothing may name the new columns until they exist: reporting a comment answers "not available"
 * and the Admin Dashboard's reports read only what they read before. The answer is cached per server instance (one
 * catalogue query, shared by concurrent requests) and looked up again every minute while missing, so the feature
 * appears within a minute of the update without a new deploy. A query that still finds the schema missing (42P01 /
 * 42703) marks it missing again.
 */
@Injectable()
export class CommentReportsSchemaService {
  private readonly logger = new Logger(CommentReportsSchemaService.name);
  private known: { available: boolean; until: number } | null = null;
  private probing: Promise<boolean> | null = null;

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** Whether comment reports can be used now (cached; see the class comment). Throws only while the database has no connection. */
  async available(): Promise<boolean> {
    const known = this.known;
    if (known && Date.now() < known.until) return known.available;
    this.probing ??= this.probe().finally(() => {
      this.probing = null;
    });
    return this.probing;
  }

  /** A query found the schema missing after all: treat comment reports as unavailable until the next look. */
  markMissing(): void {
    this.known = { available: false, until: Date.now() + COMMENT_REPORTS_RECHECK_MISSING_MS };
  }

  /** Forgets the cached answer (tests, and right after the update in a test run). */
  forget(): void {
    this.known = null;
  }

  private async probe(): Promise<boolean> {
    try {
      // to_regclass never fails, and an unknown table gives a null attrelid that matches no column.
      const { rows } = await sql<{ ok: boolean }>`
        select (
          to_regclass('app.channel_comments') is not null
          and to_regclass('audit.channel_comment_revisions') is not null
          and exists (
            select 1 from pg_catalog.pg_attribute
            where attrelid = to_regclass('app.reports') and attname = 'comment_id' and not attisdropped
          )
          and exists (
            select 1 from pg_catalog.pg_attribute
            where attrelid = to_regclass('app.channel_comments') and attname = 'removed_by_admin' and not attisdropped
          )
        ) as ok
      `.execute(this.database.db);
      const available = rows[0]?.ok === true;
      this.known = { available, until: Date.now() + (available ? COMMENT_REPORTS_RECHECK_PRESENT_MS : COMMENT_REPORTS_RECHECK_MISSING_MS) };
      return available;
    } catch (error) {
      // D-67: no connection for several seconds. The request fails and is tried again.
      if (isDatabaseBusy(error)) throw error;
      // The database is briefly unreachable: not available for this request, and no long-lived answer either.
      this.logger.warn(`Could not check for the comment reports update: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
