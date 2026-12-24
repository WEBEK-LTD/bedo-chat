import type { Database } from '@bedo/db';
import type { Transaction } from 'kysely';
import type { AuditService } from '../audit/audit.service.js';
import type { RequestInfo } from '../common/request-info.js';
import type { AdminContext } from './admin-auth.service.js';
import { decryptSecret, verifyTotp } from './totp.js';

/**
 * Asks a signed-in admin for a code of the authenticator app once more, so that a stolen session alone is not enough. The
 * code is used up like one for signing in. A wrong one is written down: the caller commits that, and refuses afterwards.
 */
export async function confirmTotp(
  trx: Transaction<Database>,
  audit: AuditService,
  totpKey: Buffer,
  admin: AdminContext,
  { code, context, attempts, info }: { code: string; context: string; attempts: number; info: RequestInfo },
): Promise<boolean> {
  const account = await trx.selectFrom('app.admin_accounts').select(['totp_secret_enc', 'totp_last_step']).where('id', '=', admin.adminId).forUpdate().executeTakeFirstOrThrow();
  const lastStep = account.totp_last_step === null ? null : Number(account.totp_last_step);
  const step = account.totp_secret_enc ? verifyTotp(decryptSecret(totpKey, account.totp_secret_enc), code, Date.now(), lastStep) : null;
  if (step === null) {
    await audit.security(trx, {
      subjectType: 'admin',
      subjectId: admin.adminId,
      event: 'admin_totp_failed',
      sessionId: admin.sessionId,
      ip: info.ip,
      userAgent: info.userAgent,
      details: { context, attempts },
    });
    return false;
  }
  await trx.updateTable('app.admin_accounts').set({ totp_last_step: step }).where('id', '=', admin.adminId).execute();
  return true;
}
