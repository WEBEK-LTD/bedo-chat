import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { type SessionInfo, TOKEN_RULES } from '@bedo/contracts';
import type { Platform, SessionRevokeReason } from '@bedo/db';
import { sql } from 'kysely';
import { AppError } from '../common/app-error.js';
import { hashToken, randomToken } from '../common/crypto.js';
import type { RequestInfo } from '../common/request-info.js';
import { AuditService, type Executor } from '../audit/audit.service.js';
import { DatabaseService } from '../database/database.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Browser tabs can refresh with the same cookie at the same moment. A token presented again within this window after it
 * was exchanged is treated as that race (no new token, no revocation). Later, the token just before the current one is
 * a device that never stored its newest token (recovered, see rotate()); any other, as theft. The window is as long as
 * a request can take on the server at most (D-70): one that a page sent before it had the next token, and that is
 * handled late, is never taken for either of the two. The apps give a renewal up sooner (RENEWAL_LIMIT_MS in the web
 * app), so an answer that comes very late never replaces a newer token.
 */
const ROTATION_GRACE_MS = 60_000;
/**
 * D-70: a device can miss several answers, but two parties that go on using the same copied token look the same: neither
 * ever uses a newer one. So the same token is answered with a new one in at most this many different hours. How often
 * within one hour does not count: every device misses many answers while the server hardly answers.
 */
const MAX_RECOVERY_HOURS = 10;

const justNow = (time: Date | string) => Date.now() - new Date(time).getTime() <= ROTATION_GRACE_MS;

export interface NewSession {
  sessionId: string;
  refreshToken: string;
}

export type RotateResult =
  | { kind: 'rotated'; userId: string; sessionId: string; refreshToken: string }
  | { kind: 'concurrent'; userId: string; sessionId: string };

@Injectable()
export class SessionsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private expiry(): Date {
    return new Date(Date.now() + TOKEN_RULES.refreshTokenIdleDays * DAY_MS);
  }

  async create(
    trx: Executor,
    input: { userId: string; platform: Platform; deviceName: string | null; info: RequestInfo },
  ): Promise<NewSession> {
    const refreshToken = randomToken();
    const row = await trx
      .insertInto('app.sessions')
      .values({
        user_id: input.userId,
        refresh_hash: hashToken(refreshToken),
        platform: input.platform,
        device_name: input.deviceName,
        ip: input.info.ip,
        user_agent: input.info.userAgent,
        expires_at: this.expiry(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { sessionId: row.id, refreshToken };
  }

  /**
   * Rotates a refresh token (P-02). Every rotated-out token is remembered for its session; presenting one
   * again ends the whole session (reuse detection), except within the short grace window after it was rotated out,
   * which is tabs refreshing at the same moment, and except the one just before the current one (D-64), which is a
   * device that missed the answer.
   */
  async rotate(refreshToken: string, info: RequestInfo): Promise<RotateResult> {
    const hash = hashToken(refreshToken);
    return this.database.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('app.sessions')
        .innerJoin('app.users', 'app.users.id', 'app.sessions.user_id')
        .select([
          'app.sessions.id',
          'app.sessions.user_id',
          'app.sessions.expires_at',
          'app.sessions.revoked_at',
          'app.sessions.revoke_reason',
          'app.sessions.last_used_at',
          'app.sessions.previous_refresh_hash',
          'app.users.status',
        ])
        .where('app.sessions.refresh_hash', '=', hash)
        .forUpdate()
        .executeTakeFirst();

      if (current) {
        this.assertUsable(current);
        if (current.previous_refresh_hash && justNow(current.last_used_at)) {
          // D-70: another page of the same browser was given this token a moment ago. It is not exchanged again while a
          // request with the one before may still be on its way: that one would then look like a stolen token.
          return { kind: 'concurrent' as const, userId: current.user_id, sessionId: current.id };
        }
        const next = randomToken();
        await trx
          .updateTable('app.sessions')
          .set({
            refresh_hash: hashToken(next),
            previous_refresh_hash: hash,
            last_used_at: sql`now()`,
            expires_at: this.expiry(),
            ip: info.ip,
          })
          .where('id', '=', current.id)
          .execute();
        await trx.insertInto('app.retired_refresh_tokens').values({ token_hash: hash, session_id: current.id }).execute();
        return { kind: 'rotated' as const, userId: current.user_id, sessionId: current.id, refreshToken: next };
      }

      const retired = await trx.selectFrom('app.retired_refresh_tokens').select('session_id').where('token_hash', '=', hash).executeTakeFirst();
      // Records of old tokens are removed after 30 days; the session itself still knows the one just before the current
      // one, so a device that missed its newest token may also come back after months.
      const sessionId = retired?.session_id ?? (await trx.selectFrom('app.sessions').select('id').where('previous_refresh_hash', '=', hash).executeTakeFirst())?.id;
      if (!sessionId) {
        throw new AppError(HttpStatus.UNAUTHORIZED, 'SESSION_INVALID');
      }
      const reused = await trx
        .selectFrom('app.sessions')
        .innerJoin('app.users', 'app.users.id', 'app.sessions.user_id')
        .select([
          'app.sessions.id',
          'app.sessions.user_id',
          'app.sessions.expires_at',
          'app.sessions.revoked_at',
          'app.sessions.revoke_reason',
          'app.sessions.last_used_at',
          'app.sessions.previous_refresh_hash',
          'app.sessions.refresh_hash',
          'app.users.status',
        ])
        .where('app.sessions.id', '=', sessionId)
        .forUpdate()
        .executeTakeFirstOrThrow();

      this.assertUsable(reused);
      const previous = reused.previous_refresh_hash === hash;
      if (previous && justNow(reused.last_used_at)) {
        return { kind: 'concurrent' as const, userId: reused.user_id, sessionId: reused.id };
      }
      if (previous && (await this.mayRecover(trx, reused.id, hash))) {
        // D-64: the token just before the current one, and the current one was never used: the device did not keep the
        // token it was last given (the answer was lost on a weak connection, or the app was closed by the phone
        // before it stored it). It gets a new one instead of being signed out, also when that answer is lost too
        // (D-68). The token it never got is retired: if it turns up, someone has a copy and the session ends; and once
        // a new token is used, this one ends the session as well.
        const next = randomToken();
        await trx.insertInto('app.retired_refresh_tokens').values({ token_hash: reused.refresh_hash, session_id: reused.id }).execute();
        await trx
          .updateTable('app.sessions')
          .set({ refresh_hash: hashToken(next), previous_refresh_hash: hash, last_used_at: sql`now()`, expires_at: this.expiry(), ip: info.ip })
          .where('id', '=', reused.id)
          .execute();
        await this.audit.security(trx, {
          subjectType: 'user',
          subjectId: reused.user_id,
          event: 'refresh_recovered',
          sessionId: reused.id,
          ip: info.ip,
          userAgent: info.userAgent,
        });
        return { kind: 'rotated' as const, userId: reused.user_id, sessionId: reused.id, refreshToken: next };
      }
      // A token that was already exchanged is being used again: someone has a copy. End the session.
      await this.revoke(trx, reused.id, 'refresh_reuse');
      await this.audit.security(trx, {
        subjectType: 'user',
        subjectId: reused.user_id,
        event: 'refresh_reuse_detected',
        sessionId: reused.id,
        ip: info.ip,
        userAgent: info.userAgent,
      });
      return null;
    }).then((result) => {
      if (!result) {
        throw new AppError(HttpStatus.UNAUTHORIZED, 'SESSION_INVALID');
      }
      return result;
    });
  }

  /** Whether the token just before the current one gets a new one again (MAX_RECOVERY_HOURS): each earlier time retired the token given before. */
  private async mayRecover(trx: Executor, sessionId: string, tokenHash: string): Promise<boolean> {
    const earlier = await trx
      .selectFrom('app.retired_refresh_tokens')
      .select(sql<string>`count(distinct date_trunc('hour', retired_at))`.as('hours'))
      .where('session_id', '=', sessionId)
      .where('retired_at', '<', sql<Date>`date_trunc('hour', now())`)
      .where('retired_at', '>', (eb) =>
        eb.fn.coalesce(
          eb.selectFrom('app.retired_refresh_tokens as presented').select('presented.retired_at').where('presented.token_hash', '=', tokenHash),
          sql<Date>`'-infinity'::timestamptz`,
        ),
      )
      .executeTakeFirstOrThrow();
    return Number(earlier.hours) < MAX_RECOVERY_HOURS;
  }

  private assertUsable(session: {
    expires_at: Date | string;
    revoked_at: Date | null;
    revoke_reason: SessionRevokeReason | null;
    status: string;
  }): void {
    if (session.revoked_at) {
      if (session.revoke_reason === 'account_deleted') {
        throw new AppError(HttpStatus.UNAUTHORIZED, 'ACCOUNT_DELETED');
      }
      if (session.revoke_reason === 'account_blocked') {
        throw new AppError(HttpStatus.FORBIDDEN, 'ACCOUNT_BLOCKED');
      }
      throw new AppError(HttpStatus.UNAUTHORIZED, 'SESSION_INVALID');
    }
    if (new Date(session.expires_at).getTime() <= Date.now()) {
      throw new AppError(HttpStatus.UNAUTHORIZED, 'SESSION_INVALID');
    }
    if (session.status === 'suspended' || session.status === 'banned') {
      throw new AppError(HttpStatus.FORBIDDEN, 'ACCOUNT_BLOCKED');
    }
  }

  async revoke(db: Executor, sessionId: string, reason: SessionRevokeReason): Promise<void> {
    await db
      .updateTable('app.sessions')
      .set({ revoked_at: sql`now()`, revoke_reason: reason })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .execute();
    await db.deleteFrom('app.push_subscriptions').where('session_id', '=', sessionId).execute();
  }

  /** Ends every active session of a user, optionally keeping one. Returns the ended session ids. */
  async revokeAll(db: Executor, userId: string, reason: SessionRevokeReason, keepSessionId?: string): Promise<string[]> {
    let query = db
      .updateTable('app.sessions')
      .set({ revoked_at: sql`now()`, revoke_reason: reason })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null);
    if (keepSessionId) {
      query = query.where('id', '<>', keepSessionId);
    }
    const ended = await query.returning('id').execute();
    const ids = ended.map((row) => row.id);
    if (ids.length > 0) {
      await db.deleteFrom('app.push_subscriptions').where('session_id', 'in', ids).execute();
    }
    return ids;
  }

  /** The session a current or retired refresh token belongs to (used by logout). */
  async findByRefresh(refreshToken: string) {
    const hash = hashToken(refreshToken);
    return this.database.db
      .selectFrom('app.sessions')
      .select(['id', 'user_id', 'revoked_at'])
      .where((eb) =>
        eb.or([
          eb('refresh_hash', '=', hash),
          eb('previous_refresh_hash', '=', hash),
          eb('id', 'in', eb.selectFrom('app.retired_refresh_tokens').select('session_id').where('token_hash', '=', hash)),
        ]),
      )
      .executeTakeFirst();
  }

  /** Session and account check on every authenticated request (logout and revocation take effect at once). */
  async loadActive(sessionId: string, userId: string) {
    return this.database.db
      .selectFrom('app.sessions')
      .innerJoin('app.users', 'app.users.id', 'app.sessions.user_id')
      .select([
        'app.sessions.id as session_id',
        'app.sessions.revoked_at',
        'app.sessions.revoke_reason',
        'app.sessions.expires_at',
        'app.users.id as user_id',
        'app.users.status',
      ])
      .where('app.sessions.id', '=', sessionId)
      .where('app.sessions.user_id', '=', userId)
      .executeTakeFirst();
  }

  async list(userId: string, currentSessionId: string): Promise<SessionInfo[]> {
    const rows = await this.database.db
      .selectFrom('app.sessions')
      .select(['id', 'device_name', 'platform', 'ip', 'created_at', 'last_used_at'])
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .orderBy('last_used_at', 'desc')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      deviceName: row.device_name,
      platform: row.platform,
      ip: row.ip,
      createdAt: new Date(row.created_at).toISOString(),
      lastUsedAt: new Date(row.last_used_at).toISOString(),
      current: row.id === currentSessionId,
    }));
  }
}
