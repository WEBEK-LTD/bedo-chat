import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { type ApiEnv, siteKeys } from '@bedo/config';
import { ADMIN_BOOTSTRAP_RULES, type AdminServerCopies, type CopyServerKeys, SERVER_COPY_RULES, SERVER_KEYS_PURPOSE, TOKEN_RULES } from '@bedo/contracts';
import type { Database } from '@bedo/db';
import { codeOfKey, parseAes256Key, sealFor } from '@bedo/server-crypto';
import { sql, type Transaction } from 'kysely';
import { AuditService, type Executor } from '../audit/audit.service.js';
import { AppError } from '../common/app-error.js';
import type { RequestInfo } from '../common/request-info.js';
import { API_ENV } from '../config/tokens.js';
import { DatabaseService } from '../database/database.service.js';
import { inMs } from '../state/ephemeral.store.js';
import { RateLimitService } from '../state/rate-limit.service.js';
import type { AdminContext } from './admin-auth.service.js';
import { confirmTotp } from './confirm-totp.js';
import { type ConnectedServer, ServerCopiesService } from './server-copies.service.js';

const MINUTE_MS = 60_000;
/** The one question that can be open, in app.ephemeral. */
const PLACE = 'server-keys';

type Server = Pick<ConnectedServer, 'name' | 'connected_at'>;
interface Question {
  publicKey: string;
  /** Which connection of a server it came through: with the next one it is over. */
  connectedAt: string;
  state: NonNullable<AdminServerCopies['keys']>['state'];
  askedAt: string;
  /** sealed, taken: the site's keys, which only the server that asked can open. */
  keys?: string;
}

/**
 * D-76: the site's keys go to the owner's server, before the site can run there. The server asks with a public key that
 * exists only while it waits. The page "Server copies" shows a short code of that key, and the window on the server shows
 * the same one; a Super Admin compares the two and says yes with a code of the authenticator app. Only then the keys are
 * sealed, for that one key, and wait for the server a few minutes: neither the database nor anything on the way can open
 * them. What they are is never shown, logged or written down here.
 */
@Injectable()
export class ServerKeysService {
  private readonly totpKey: Buffer;

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
    @Inject(ServerCopiesService) private readonly copies: ServerCopiesService,
  ) {
    this.totpKey = parseAes256Key(env.ADMIN_TOTP_KEY);
  }

  /** The server's question, which it asks again until there is an answer. */
  async ask(token: string | undefined, publicKey: string, info: RequestInfo): Promise<CopyServerKeys> {
    return this.copies.asServer(token, async (trx, server) => {
      const open = await this.read(trx, server);
      if (open?.question.publicKey === publicKey) {
        const { question, expiresAt } = open;
        if (question.state === 'waiting') return { state: 'waiting', expiresAt };
        if (question.state === 'refused' || !question.keys) return { state: 'refused' };
        // They stay until their time is over: an answer can be lost on the way, and nobody else can open them.
        if (question.state === 'sealed') await this.write(trx, { ...question, state: 'taken' });
        return { state: 'sealed', keys: question.keys };
      }
      const asked: Question = { publicKey, connectedAt: iso(server.connected_at), state: 'waiting', askedAt: new Date().toISOString() };
      await this.write(trx, asked, SERVER_COPY_RULES.keysMinutes);
      await this.audit.system(trx, { action: 'server_keys.asked', ip: info.ip, userAgent: info.userAgent, metadata: { server: server.name, code: codeOfKey(publicKey) } });
      return { state: 'waiting', expiresAt: (await this.read(trx, server))!.expiresAt };
    });
  }

  /** For the page. */
  async question(): Promise<AdminServerCopies['keys']> {
    const { db } = this.database;
    const open = await this.read(db, await db.selectFrom('app.copy_server').select(['name', 'connected_at']).executeTakeFirstOrThrow());
    return open && { state: open.question.state, code: codeOfKey(open.question.publicKey), askedAt: open.question.askedAt, expiresAt: open.expiresAt };
  }

  /** Yes: seals the keys for the server that shows this code. */
  async allow(admin: AdminContext, { code, totpCode }: { code: string; totpCode: string }, info: RequestInfo): Promise<void> {
    const attempt = await this.rateLimit.reserveAttempt(`rl:server-keys-totp:${admin.adminId}`, ADMIN_BOOTSTRAP_RULES.testMessageWindowSeconds * 1000);
    if (attempt.count > TOKEN_RULES.maxTwoStepPasswordAttempts) throw new AppError(HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED', attempt.retryAfterSeconds);
    const allowed = await this.copies.change('admin', async (trx, server) => {
      const question = await this.waiting(trx, server, code);
      if (!(await confirmTotp(trx, this.audit, this.totpKey, admin, { code: totpCode, context: 'server_keys', attempts: attempt.count, info }))) return false;
      const keys = sealFor(question.publicKey, Buffer.from(JSON.stringify(siteKeys(this.env)), 'utf8'), SERVER_KEYS_PURPOSE);
      await this.write(trx, { ...question, state: 'sealed', keys }, SERVER_COPY_RULES.sealedKeysMinutes);
      const place = { ip: info.ip, userAgent: info.userAgent };
      await this.audit.admin(trx, { adminId: admin.adminId, action: 'server_keys.allowed', ...place, metadata: { server: server.name, code } });
      await this.audit.security(trx, { subjectType: 'admin', subjectId: admin.adminId, event: 'server_keys_allowed', sessionId: admin.sessionId, ...place, details: { server: server.name, code } });
      return true;
    });
    if (!allowed) throw new AppError(HttpStatus.BAD_REQUEST, 'TOTP_INVALID');
  }

  /** No, also after a yes, as long as the server has not fetched them. */
  async refuse(admin: AdminContext, info: RequestInfo): Promise<void> {
    await this.copies.change('admin', async (trx, server) => {
      const open = await this.read(trx, server);
      if (!open || open.question.state === 'taken' || open.question.state === 'refused') return;
      const { publicKey, connectedAt, askedAt } = open.question;
      await this.write(trx, { publicKey, connectedAt, askedAt, state: 'refused' });
      await this.audit.admin(trx, { adminId: admin.adminId, action: 'server_keys.refused', ip: info.ip, userAgent: info.userAgent, metadata: { server: server.name, code: codeOfKey(publicKey) } });
    });
  }

  private async waiting(trx: Transaction<Database>, server: Server, code: string): Promise<Question> {
    const question = (await this.read(trx, server))?.question;
    if (question?.state !== 'waiting' || codeOfKey(question.publicKey) !== code) throw new AppError(HttpStatus.CONFLICT, 'CONFLICT');
    return question;
  }

  private async read(db: Executor, server: Server): Promise<{ question: Question; expiresAt: string } | null> {
    const row = await db.selectFrom('app.ephemeral').select(['value', 'expires_at']).where('key', '=', PLACE).where('expires_at', '>', sql<Date>`now()`).executeTakeFirst();
    const question = row && (JSON.parse(row.value) as Question);
    return question && server.connected_at !== null && question.connectedAt === iso(server.connected_at) ? { question, expiresAt: iso(row.expires_at) } : null;
  }

  /** For so many minutes from now, or as long as the one that is there. */
  private async write(trx: Transaction<Database>, question: Question, minutes?: number): Promise<void> {
    const value = JSON.stringify(question);
    if (minutes === undefined) {
      await trx.updateTable('app.ephemeral').set({ value }).where('key', '=', PLACE).execute();
      return;
    }
    const expiresAt = inMs(minutes * MINUTE_MS);
    await trx
      .insertInto('app.ephemeral')
      .values({ key: PLACE, value, expires_at: expiresAt })
      .onConflict((conflict) => conflict.column('key').doUpdateSet({ value, expires_at: expiresAt }))
      .execute();
  }
}

const iso = (value: Date | string | null): string => new Date(value ?? 0).toISOString();
