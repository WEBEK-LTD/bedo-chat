import { maskPhone } from '@bedo/contracts';
import { currentStep, decryptSecret, encryptSecret, generateTotpSecret, hotp } from '../admin/totp.js';
import type { DatabaseService } from '../database/database.service.js';
import { type PushTarget, PushSender } from '../delivery/push.service.js';
import { WaabekSender } from '../delivery/waabek.client.js';

/**
 * D-73: what the trial on the owner's server would send to people. Nothing is sent: a sign-in code becomes a line for the
 * terminal of the person who runs the trial, and notifications are off.
 *
 * The trial works on a copy with real accounts in it. A code opens an account, so only codes that open none of the
 * students' accounts are shown: those of admins, who are the people the trial is for, and those of numbers that had no
 * account when the trial began.
 */
export class TrialCodes extends WaabekSender {
  private database: Pick<DatabaseService, 'db'> | null = null;

  constructor(
    private readonly show: (line: string) => Promise<void>,
    /** When the trial began. */
    private readonly since: Date,
    private readonly totpKey: Buffer,
  ) {
    super();
  }

  /**
   * The database, once there is one. The copy's authenticator codes were taken out of the trial (trial.sql), because
   * only the live site can read them: every admin gets one that belongs to the trial.
   */
  async use(database: Pick<DatabaseService, 'db'>): Promise<void> {
    this.database = database;
    await database.db
      .updateTable('app.admin_accounts')
      .set({ totp_secret_enc: encryptSecret(this.totpKey, generateTotpSecret()) })
      .where('totp_secret_enc', 'is', null)
      .execute();
  }

  async send(_apiKey: string, phone: string, message: string): Promise<void> {
    if (await this.opensAStudentsAccount(phone)) {
      await this.show(`A code for ${maskPhone(phone)} was asked for. It is not shown: only admins and new numbers can sign in to the trial.`);
      return;
    }
    await this.show(`WhatsApp to ${phone}: ${message}`);
  }

  private async opensAStudentsAccount(phone: string): Promise<boolean> {
    if (!this.database) return true;
    const { db } = this.database;
    const admin = await db.selectFrom('app.admin_accounts').select('id').where('phone', '=', phone).where('status', '=', 'active').executeTakeFirst();
    if (admin) return false;
    const account = await db.selectFrom('app.users').select('id').where('phone', '=', phone).where('created_at', '<', this.since).executeTakeFirst();
    return account !== undefined;
  }

  /** An admin's password was right: shows the code that the authenticator app would show, good for a minute or more. */
  async showAuthenticatorCode(phone: string): Promise<void> {
    const admin = await this.database?.db.selectFrom('app.admin_accounts').select('totp_secret_enc').where('phone', '=', phone).executeTakeFirst();
    if (!admin?.totp_secret_enc) return;
    await this.show(`Authenticator code for the Admin Dashboard: ${hotp(decryptSecret(this.totpKey, admin.totp_secret_enc), currentStep(Date.now()) + 1)}`);
  }
}

export class NoPush extends PushSender {
  readonly enabled = false;

  async publicKey(): Promise<null> {
    return null;
  }

  async send(_target: PushTarget, _payload: string): Promise<void> {
    // Nobody gets a notification from the trial.
  }
}
