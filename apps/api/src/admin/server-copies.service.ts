import { randomBytes } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { type AdminServerCopies, type AdminServerCopy, type AdminServerCopyCode, type CopyServerReport, SERVER_COPY_RULES } from '@bedo/contracts';
import type { Database } from '@bedo/db';
import { CODE_LETTERS } from '@bedo/server-crypto';
import { type Kysely, type Selectable, sql, type Transaction } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { AppError } from '../common/app-error.js';
import { hashToken, randomToken, safeEqualHex } from '../common/crypto.js';
import type { RequestInfo } from '../common/request-info.js';
import { DatabaseService } from '../database/database.service.js';
import { missingTable } from '../groups/channel-comments.feature.js';
import { ownServer } from '../server/report.js';
import { ipBucket, RateLimitService } from '../state/rate-limit.service.js';
import { MediaStorage } from '../storage/media-storage.js';
import type { AdminContext } from './admin-auth.service.js';

const OPEN_STATES = ['waiting', 'running'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Copies that ended, on the page. */
const LAST_COPIES = 20;
/** While it takes a copy the server only calls between the steps, and a step can take a while. */
const BUSY_SILENT_MINUTES = 60;

const notFound = () => new AppError(HttpStatus.NOT_FOUND, 'NOT_FOUND');

/** 80 random bits, as 7K3M-9XQD-VT2P-B6WR. */
function newCode(): string {
  return Array.from(randomBytes(16), (byte) => CODE_LETTERS[byte % 32])
    .join('')
    .replace(/(.{4})(?=.)/g, '$1-');
}

function codeHash(code: string): string {
  return hashToken(code.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1'));
}

/** When the copy began: the server names every copy after it (20261224_015907, UTC). */
function beganAt(attempt: string): Date {
  return new Date(attempt.replace(/^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3T$4:$5:$6Z'));
}

/** The database's clock, read while the lock is held: what a server tells is always later than its own connection. */
const databaseNow = sql<Date>`clock_timestamp()`;

/** The one row of app.copy_server. */
export type ConnectedServer = Selectable<Database['app.copy_server']>;

const iso = (value: Date | string) => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));
const numberOrNull = (value: string | number | null) => (value === null ? null : Number(value));

/**
 * D-72: the copies on the owner's own server. A Super Admin asks for one in the dashboard; the server calls every
 * minute, takes the copy (deploy/server, D-71) and reports how it goes. The site only writes down what it is told: it
 * has no way to reach that server, and copies only read here.
 *
 * Everything that changes the copies first takes the lock of the one row of app.copy_server, so the button, the calls of
 * the server and a second open page never act on half of each other's changes.
 */
@Injectable()
export class ServerCopiesService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
    @Inject(MediaStorage) private readonly storage: MediaStorage,
  ) {}

  // ---------------------------------------------------------------------------------------------- the dashboard

  async overview(): Promise<Omit<AdminServerCopies, 'keys'>> {
    return this.whenInstalled('admin', async () => {
      const db = this.database.db;
      const server = await db
        .selectFrom('app.copy_server as s')
        .leftJoin('app.admin_accounts as a', 'a.id', 's.connected_by')
        .select(['s.name', 's.connected_at', 's.last_seen_at', 'a.name as admin'])
        .executeTakeFirstOrThrow();
      const live = await sql<Record<'users' | 'chats' | 'messages' | 'files' | 'bytes', string>>`
        select (select count(*) from app.users) as users, (select count(*) from app.conversations) as chats,
          (select count(*) from app.messages) as messages, stored.files, stored.bytes
        from app.stored_files() as stored
      `.execute(db);
      const numbers = live.rows[0]!;
      // The photos and files are still at Supabase when the site runs on the owner's server, and its own database has no
      // list of them. The program that keeps both databases the same asks the old one (keeper.ts).
      const here = ownServer();
      const files = here ? { files: here.report?.files ?? null, fileBytes: here.report?.fileBytes ?? null } : { files: Number(numbers.files), fileBytes: Number(numbers.bytes) };
      // A copy is on the connected server when that one has told of it since it was connected.
      const copies = db
        .selectFrom('app.server_copies as c')
        .innerJoin('app.copy_server as s', (join) => join.onTrue())
        .leftJoin('app.admin_accounts as a', 'a.id', 'c.requested_by')
        .selectAll('c')
        .select(['a.name as admin', sql<boolean>`coalesce(c.told_at >= s.connected_at, false)`.as('on_server')]);
      type Row = Awaited<ReturnType<typeof copies.executeTakeFirstOrThrow>>;
      const view = (row: Row): AdminServerCopy => ({
        id: String(row.id),
        state: row.state,
        requestedBy: row.admin,
        requestedAt: iso(row.requested_at),
        startedAt: isoOrNull(row.started_at),
        finishedAt: isoOrNull(row.finished_at),
        step: row.step,
        tables: row.table_count,
        rows: numberOrNull(row.row_count),
        users: numberOrNull(row.user_count),
        chats: numberOrNull(row.chat_count),
        messages: numberOrNull(row.message_count),
        files: numberOrNull(row.file_count),
        fileBytes: numberOrNull(row.file_bytes),
        missingFiles: numberOrNull(row.missing_files),
        seconds: row.seconds,
        reason: row.reason,
      });
      const current = await copies.where('c.state', 'in', OPEN_STATES).executeTakeFirst();
      const newest = await copies
        .where('c.state', '=', 'complete')
        .where((eb) => eb.or([eb('s.connected_at', 'is', null), eb('c.told_at', '>=', eb.ref('s.connected_at'))]))
        .orderBy('c.started_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      const ended = await copies.where('c.state', 'in', ['complete', 'failed']).orderBy('c.finished_at', 'desc').orderBy('c.id', 'desc').limit(LAST_COPIES).execute();

      const silentMinutes = current?.state === 'running' ? BUSY_SILENT_MINUTES : SERVER_COPY_RULES.silentAfterMinutes;
      return {
        server:
          server.name === null || server.connected_at === null || server.last_seen_at === null
            ? null
            : {
                name: server.name,
                connectedAt: iso(server.connected_at),
                connectedBy: server.admin,
                lastSeenAt: iso(server.last_seen_at),
                answering: Date.now() - new Date(server.last_seen_at).getTime() < silentMinutes * 60_000,
              },
        siteIsHere: here !== null,
        live: { users: Number(numbers.users), chats: Number(numbers.chats), messages: Number(numbers.messages), ...files },
        current: current ? view(current) : null,
        newest: newest ? view(newest) : null,
        copies: ended.map((row) => ({ ...view(row), onServer: row.on_server })),
      };
    });
  }

  /** "Copy now". When a copy is waiting or being taken already, that is the one. */
  async request(admin: AdminContext, info: RequestInfo): Promise<void> {
    await this.change('admin', async (trx, server) => {
      if (server.token_hash === null) throw new AppError(HttpStatus.CONFLICT, 'CONFLICT');
      if (await trx.selectFrom('app.server_copies').select('id').where('state', 'in', OPEN_STATES).executeTakeFirst()) return;
      const asked = await trx
        .selectFrom('app.server_copies')
        .select('requested_at')
        .where('requested_by', 'is not', null)
        .where('requested_at', '>', new Date(Date.now() - DAY_MS))
        .orderBy('requested_at', 'desc')
        .limit(SERVER_COPY_RULES.perDay)
        .execute();
      if (asked.length >= SERVER_COPY_RULES.perDay) {
        const free = new Date(asked.at(-1)!.requested_at).getTime() + DAY_MS;
        throw new AppError(HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED', Math.max(1, Math.ceil((free - Date.now()) / 1000)));
      }
      const copy = await trx.insertInto('app.server_copies').values({ state: 'waiting', requested_by: admin.adminId }).returning('id').executeTakeFirstOrThrow();
      await this.audit.admin(trx, { adminId: admin.adminId, action: 'server_copies.requested', targetType: 'server_copy', targetId: String(copy.id), ip: info.ip, userAgent: info.userAgent });
    });
  }

  /** A one-time code for `bedo-copy connect`. An earlier code stops working; a connected server stays connected. */
  async createCode(admin: AdminContext, info: RequestInfo): Promise<AdminServerCopyCode> {
    const code = newCode();
    const expiresAt = new Date(Date.now() + SERVER_COPY_RULES.codeMinutes * 60_000);
    await this.change('admin', async (trx) => {
      await trx.updateTable('app.copy_server').set({ code_hash: codeHash(code), code_expires_at: expiresAt, code_by: admin.adminId }).execute();
      await this.audit.admin(trx, { adminId: admin.adminId, action: 'server_copies.code_created', ip: info.ip, userAgent: info.userAgent });
    });
    return { code, expiresAt: expiresAt.toISOString() };
  }

  /** The server's token stops working at once. Its copies stay on it. */
  async disconnect(admin: AdminContext, info: RequestInfo): Promise<void> {
    await this.change('admin', async (trx, server) => {
      await trx
        .updateTable('app.copy_server')
        .set({ code_hash: null, code_expires_at: null, code_by: null, token_hash: null, name: null, connected_by: null, connected_at: null, last_seen_at: null })
        .execute();
      if (server.token_hash === null) return;
      await this.endOpen(trx, OPEN_STATES, 'The server was disconnected in the dashboard.');
      await this.audit.admin(trx, { adminId: admin.adminId, action: 'server_copies.disconnected', ip: info.ip, userAgent: info.userAgent, metadata: { server: server.name } });
    });
  }

  // ---------------------------------------------------------------------------------------------- the owner's server

  /** Exchanges the one-time code for the server's token, which replaces the token of a server connected before. */
  async connect(code: string, name: string, info: RequestInfo): Promise<{ token: string }> {
    const attempt = await this.rateLimit.reserveAttempt(`rl:copies-connect:ip:${ipBucket(info.ip ?? 'unknown')}`, SERVER_COPY_RULES.codeMinutes * 60_000);
    if (attempt.count > SERVER_COPY_RULES.codeAttempts) {
      throw new AppError(HttpStatus.TOO_MANY_REQUESTS, 'RATE_LIMITED', attempt.retryAfterSeconds);
    }
    const token = randomToken();
    const connected = await this.change('server', async (trx, server) => {
      const open = server.code_hash !== null && server.code_expires_at !== null && new Date(server.code_expires_at).getTime() > Date.now();
      if (!open || !safeEqualHex(codeHash(code), server.code_hash!)) {
        await this.audit.security(trx, { subjectType: 'admin', subjectId: null, event: 'copy_server_refused', ip: info.ip, userAgent: info.userAgent, details: { reason: open ? 'wrong_code' : 'no_open_code' } });
        return false;
      }
      await trx
        .updateTable('app.copy_server')
        .set({ code_hash: null, code_expires_at: null, code_by: null, token_hash: hashToken(token), name, connected_by: server.code_by, connected_at: databaseNow, last_seen_at: new Date() })
        .execute();
      await this.audit.system(trx, { action: 'server_copies.connected', targetType: 'admin', targetId: server.code_by, ip: info.ip, userAgent: info.userAgent, metadata: { server: name, replaced: server.name } });
      return true;
    });
    if (!connected) throw notFound();
    return { token };
  }

  /** The server has nothing to do and asks whether a copy is wanted. */
  async next(token: string | undefined): Promise<{ wanted: boolean }> {
    return this.asServer(token, async (trx) => {
      await this.endStopped(trx);
      const waiting = await trx.selectFrom('app.server_copies').select('id').where('state', '=', 'waiting').executeTakeFirst();
      return { wanted: waiting !== undefined };
    });
  }

  /**
   * How a copy goes, and how it ended. The server sends what it could not deliver again, so the same report may come
   * twice, late or without the ones before it. What it says about the end of a copy always counts: it knows best.
   */
  async report(token: string | undefined, report: CopyServerReport): Promise<void> {
    await this.asServer(token, async (trx) => {
      const known = await trx.selectFrom('app.server_copies').select(['id', 'state']).where('attempt', '=', report.attempt).executeTakeFirst();
      const waiting = known ? undefined : await trx.selectFrom('app.server_copies').select(['id', 'requested_at']).where('state', '=', 'waiting').executeTakeFirst();
      const began = { attempt: report.attempt, started_at: beganAt(report.attempt) };

      if (report.state === 'running') {
        if (known) {
          if (known.state === 'running') await trx.updateTable('app.server_copies').set({ step: report.step }).where('id', '=', known.id).execute();
          return;
        }
        await this.endStopped(trx);
        const running = { ...began, state: 'running' as const, step: report.step };
        if (waiting) await trx.updateTable('app.server_copies').set(running).where('id', '=', waiting.id).execute();
        else await trx.insertInto('app.server_copies').values({ ...running, requested_at: began.started_at }).execute();
        return;
      }

      const finishedAt = new Date(report.finishedAt);
      const ended = {
        ...began,
        state: report.state,
        step: null,
        finished_at: finishedAt,
        told_at: databaseNow,
        seconds: report.seconds,
        ...(report.state === 'complete'
          ? {
              reason: null,
              table_count: report.tables,
              row_count: report.rows,
              user_count: report.users,
              chat_count: report.chats,
              message_count: report.messages,
              file_count: report.files,
              file_bytes: report.fileBytes,
              missing_files: report.missingFiles,
            }
          : { reason: report.reason }),
      };
      // The site heard nothing of it before. If it ended after a copy was asked for, it is the one that was asked for.
      const row = known ?? (waiting && finishedAt > new Date(waiting.requested_at) ? waiting : undefined);
      if (row) await trx.updateTable('app.server_copies').set(ended).where('id', '=', row.id).execute();
      else await trx.insertInto('app.server_copies').values({ ...ended, requested_at: began.started_at }).execute();
    });
  }

  /** Short-lived links to stored photos and files, in the order asked for; null for a file that is not there any more. */
  async files(token: string | undefined, files: Array<{ bucket: string; name: string }>): Promise<{ links: Array<string | null> }> {
    await this.asServer(token, async () => undefined);
    if (!this.storage.enabled) throw new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'FEATURE_UNAVAILABLE');
    const links: Array<string | null> = files.map(() => null);
    for (const bucket of new Set(files.map((file) => file.bucket))) {
      const places = files.flatMap((file, index) => (file.bucket === bucket ? [index] : []));
      const signed = await this.storage.signedLinks(
        bucket,
        places.map((index) => files[index]!.name),
        SERVER_COPY_RULES.linkMinutes * 60,
      );
      places.forEach((index, position) => {
        links[index] = signed[position] ?? null;
      });
    }
    return { links };
  }

  // ---------------------------------------------------------------------------------------------- inside

  /** Runs `work` for the connected server. Without its token the answer is 404, as if there was nothing here. */
  asServer<T>(token: string | undefined, work: (trx: Transaction<Database>, server: Pick<ConnectedServer, 'name' | 'connected_at'>) => Promise<T>): Promise<T> {
    if (!token) throw notFound();
    return this.whenInstalled('server', () =>
      this.database.db.transaction().execute(async (trx) => {
        // Also the lock that change() takes.
        const server = await trx.updateTable('app.copy_server').set({ last_seen_at: new Date() }).where('token_hash', '=', hashToken(token)).returning(['name', 'connected_at']).executeTakeFirst();
        if (!server) throw notFound();
        return work(trx, server);
      }),
    );
  }

  /** Runs `work` while nobody else changes anything here. */
  change<T>(caller: 'admin' | 'server', work: (trx: Transaction<Database>, server: ConnectedServer) => Promise<T>): Promise<T> {
    return this.whenInstalled(caller, () => this.database.db.transaction().execute(async (trx) => work(trx, await this.lock(trx))));
  }

  private lock(trx: Transaction<Database>): Promise<ConnectedServer> {
    return trx.selectFrom('app.copy_server').selectAll().forUpdate().executeTakeFirstOrThrow();
  }

  /** The server is free or begins another copy: one that still counts as running has died there without a word. */
  private endStopped(trx: Transaction<Database>): Promise<void> {
    return this.endOpen(trx, ['running'], 'It stopped on the server before it was complete. Nothing of it was kept.');
  }

  private async endOpen(db: Kysely<Database>, states: ReadonlyArray<(typeof OPEN_STATES)[number]>, reason: string): Promise<void> {
    await db.updateTable('app.server_copies').set({ state: 'failed', step: null, finished_at: new Date(), told_at: databaseNow, reason }).where('state', 'in', states).execute();
  }

  /** The site is deployed before the database update is run: until then this does not exist yet. */
  private async whenInstalled<T>(caller: 'admin' | 'server', work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!missingTable(error)) throw error;
      throw caller === 'server' ? notFound() : new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'FEATURE_UNAVAILABLE');
    }
  }
}
