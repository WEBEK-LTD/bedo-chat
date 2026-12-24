import { COPY_SERVER_HEADER, SERVER_KEYS_PURPOSE } from '@bedo/contracts';
import { codeOfKey, newSealingKey } from '@bedo/server-crypto';
import { type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PASSWORD, ADMIN_URL, API_URL, createAdmin, launchBrowser, query, type Stack, startStack, totpNow } from './stack.js';

/** Set E2E_SCREENSHOTS=<folder> to save screenshots of the page. */
async function shot(page: Page, name: string) {
  if (process.env.E2E_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.E2E_SCREENSHOTS}/${name}.png`, fullPage: true });
  }
}

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const OWNER = '+201000018100';
const MODERATOR = '+201000018101';

/** The server's name for a copy that began this many seconds ago. */
const attempt = (secondsAgo: number) =>
  new Date(Date.now() - secondsAgo * 1000).toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);

/** The page's own question, which it asks again and again. */
const PAGE_DATA = '**/api/v1/admin/server-copies';

/**
 * D-72: the page "Server copies". The Super Admin connects the server with the line the page shows, presses "Copy now",
 * follows the copy without reloading, and compares the live site with the newest copy. The test plays the server with
 * the calls that deploy/server/bedo-copy makes (that program itself is tested in deploy/server/test).
 */
describe.runIf(enabled)('D-72 server copies in the Admin Dashboard', () => {
  let stack: Stack;
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  const violations: string[] = [];
  let admin: Page;
  let ownerSecret: Buffer;
  let token = '';

  async function signIn(phone: string, secret: Buffer, options: Parameters<Browser['newContext']>[0] = {}) {
    const context = await browser.newContext(options);
    contexts.push(context);
    const page = await context.newPage();
    page.on('console', (message) => {
      if (/Content.Security.Policy|Refused to/i.test(message.text())) violations.push(message.text());
    });
    page.on('pageerror', (error) => violations.push(error.message));
    await page.goto(`${ADMIN_URL}/login`);
    await page.getByLabel('Phone number').fill(phone);
    await page.getByLabel('Password', { exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Authenticator code').fill(totpNow(secret));
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('heading', { name: 'Overview' }).waitFor();
    return page;
  }

  const open = async (page: Page) => {
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'Server copies' }).click();
    await page.getByRole('heading', { name: 'Server copies' }).waitFor();
  };
  const reopen = async () => {
    await admin.reload();
    await open(admin);
  };
  const state = (text: string) => admin.getByTestId('copies-state').getByText(text).waitFor();
  const step = (text: string) => admin.getByRole('list', { name: 'Steps' }).getByRole('listitem').and(admin.locator('[aria-current=step]')).getByText(text).waitFor();
  const copies = () => admin.getByRole('list', { name: 'Last copies' }).getByRole('listitem');
  /** The one-time code in the line that the page shows. On Netlify the build knows its commit, and the line installs the server's programs of that commit too. */
  const shownCode = async () => {
    const line = await admin.getByTestId('connect-line').innerText();
    const code = /(?:^bedo-copy connect |^mkdir -p .+\/bedo-chat\/tar\.gz\/[0-9a-f]{40} \| .+ BEDO_CODE=)((?:[0-9A-Z]{4}-){3}[0-9A-Z]{4})(?: bash \/root\/bedo-server\/install\.sh)?$/.exec(line)?.[1];
    expect(code, line).toBeDefined();
    return { line, code };
  };
  const row = async (label: string) =>
    (await admin.getByRole('row').filter({ has: admin.getByRole('rowheader', { name: label }) }).getByRole('cell').allInnerTexts()).join(' | ');

  /** A call of the server: with its token, as bedo-copy makes it. */
  async function server(what: string, body: object = {}, headers: Record<string, string> = { [COPY_SERVER_HEADER]: token }) {
    const response = await fetch(`${API_URL}/v1/internal/copies/${what}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    expect(response.status, what).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  beforeAll(async () => {
    stack = await startStack();
    browser = await launchBrowser();
    ownerSecret = await createAdmin(stack, OWNER, 'Head Office', 'super_admin');
    admin = await signIn(OWNER, ownerSecret, { permissions: ['clipboard-read', 'clipboard-write'] });
    await query(stack.ownerUrl, "insert into app.users (phone, name) select '+2010000182' || lpad(n::text, 2, '0'), 'Student ' || n from generate_series(1, 12) n");
    await query(
      stack.ownerUrl,
      `create schema storage; create table storage.objects (bucket_id text, name text, metadata jsonb);
       insert into storage.objects select 'chat-media', 'photo-' || n, jsonb_build_object('size', 300000) from generate_series(1, 40) n`,
    );
    // When the API runs on the owner's server (E2E_API), that list is in the other database, and this program looks there.
    stack.move.found({ files: 40, fileBytes: 12_000_000 });
  });

  afterAll(async () => {
    for (const context of contexts) await context.close();
    await browser?.close();
    await stack?.stop();
  });

  it('is not shown to a Moderator', async () => {
    const moderator = await signIn(MODERATOR, await createAdmin(stack, MODERATOR, 'Helper', 'moderator'));
    await moderator.getByRole('button', { name: 'Site monitoring' }).waitFor();
    expect(await moderator.getByRole('button', { name: 'Server copies' }).count()).toBe(0);
  });

  it('connects a server with the line it shows', async () => {
    await open(admin);
    await admin.getByText('No server is connected yet.').waitFor();
    expect(await admin.getByRole('button', { name: 'Copy now' }).count()).toBe(0);
    await admin.getByRole('button', { name: 'Connect a server' }).click();
    const { line, code } = await shownCode();
    await admin.getByRole('button', { name: 'Copy the line' }).click();
    await admin.getByRole('button', { name: 'Copied' }).waitFor();
    expect(await admin.evaluate(() => navigator.clipboard.readText())).toBe(line);
    await shot(admin, '72-copies-1-connect');

    token = String((await server('connect', { code, server: 'host.example.test' }, {})).token);
    // The page notices it by itself, and the line, which works only once, is gone.
    await admin.getByTestId('server-name').getByText('host.example.test').waitFor();
    await admin.getByTestId('connect-line').waitFor({ state: 'detached' });
    await state('No copy on host.example.test yet');
    expect(await row('Accounts')).toBe('12 | — | —');
    expect(await row('Photos and files')).toBe('40 | — | —');
  });

  it('takes a copy with one press and shows how it goes, without a reload', async () => {
    expect(await server('next')).toEqual({ wanted: false });
    await admin.getByRole('button', { name: 'Copy now' }).click();
    await state('Waiting for the server');
    expect(await admin.getByRole('button', { name: 'Copy now' }).isDisabled()).toBe(true);
    expect(await server('next')).toEqual({ wanted: true });

    const name = attempt(95);
    await server('report', { state: 'running', attempt: name, step: 'reading' });
    await state('A copy is being taken');
    await step('Reading the live database');
    await server('report', { state: 'running', attempt: name, step: 'comparing' });
    await step('Comparing every table');
    await shot(admin, '72-copies-2-running');

    const numbers = { tables: 77, rows: 146705, users: 12, chats: 0, messages: 0, files: 40, fileBytes: 12_000_000, missingFiles: 0 };
    await server('report', { state: 'complete', attempt: name, finishedAt: new Date().toISOString(), seconds: 95, ...numbers });
    await state('Complete copy of');
    await admin.getByText('Every table on host.example.test is the same as in the live database at that moment, value for value.').waitFor();
    expect(await row('Accounts')).toBe('12 | 12 | 0');
    expect(await row('Photos and files')).toBe('40 | 40 | 0');
    expect(await copies().innerText()).toMatch(/^Complete · .+\n+146,705 rows in 77 tables: 12 accounts, 0 chats, 0 messages, 40 photos and files\n+Asked for by Head Office · 95 seconds$/);
    expect(await admin.getByRole('button', { name: 'Copy now' }).isEnabled()).toBe(true);

    // Students go on: the page shows what is not in the copy yet.
    await query(stack.ownerUrl, "insert into app.users (phone, name) values ('+201000018299', 'New student')");
    await reopen();
    await admin.getByRole('table').waitFor();
    expect(await row('Accounts')).toBe('13 | 12 | +1');
    await shot(admin, '72-copies-3-complete');
  });

  it('says why a copy was not kept, and that nothing was lost', async () => {
    await server('report', { state: 'failed', attempt: attempt(30), finishedAt: new Date().toISOString(), seconds: 30, reason: 'reading the old database was cut off: SSL connection has been closed' });
    await reopen();
    await state('The last copy was not kept');
    const banner = admin.getByRole('region', { name: 'State of the copies' });
    await banner.getByText('reading the old database was cut off: SSL connection has been closed').waitFor();
    await banner.getByText(/^The earlier copies are as they were; the newest one is of .+ Nothing was changed on the live site\./).waitFor();
    await admin.getByRole('list', { name: 'Last copies' }).getByText('Taken by the server itself · 30 seconds').waitFor();
    expect(await row('Accounts')).toBe('13 | 12 | +1');
    await shot(admin, '72-copies-4-failed');
  });

  /** The newest copy, as its server told of it. */
  let newest: object = {};
  const complete = async (secondsAgo: number, files: object) => {
    newest = { state: 'complete', attempt: attempt(secondsAgo), finishedAt: new Date().toISOString(), seconds: 9, tables: 77, rows: 5, users: 13, chats: 0, messages: 0, ...files };
    await server('report', newest);
  };

  it('says how many photos could not be fetched, and when a copy has none', async () => {
    await complete(20, { files: null, fileBytes: null, missingFiles: null });
    await reopen();
    await admin.getByText('Photos and files are not in this copy yet').waitFor();
    expect(await row('Photos and files')).toBe('40 | — | —');
    await complete(10, { files: 37, fileBytes: 11_000_000, missingFiles: 3 });
    await reopen();
    await admin.getByText('3 photos and files could not be fetched. The next copy tries again.').waitFor();
    expect(await row('Photos and files')).toBe('40 | 37 | +3');
  });

  it('shows how it goes on a slow connection too', async () => {
    // Every answer takes longer than the time between two questions of the page.
    await admin.route(PAGE_DATA, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3_600));
      await route.continue();
    });
    const name = attempt(4);
    await server('report', { state: 'running', attempt: name, step: 'reading' });
    await reopen();
    await step('Reading the live database');
    await server('report', { state: 'running', attempt: name, step: 'files' });
    await step('Fetching new photos and files');
    await admin.unrouteAll({ behavior: 'ignoreErrors' });
    await server('report', { ...newest, attempt: name });
    await state('Complete copy of');
  });

  it('is not misled by an answer from before a press', async () => {
    // With the line on the page it asks every few seconds. One answer is what the site said before "Copy now" was pressed,
    // and it arrives after that.
    await admin.getByRole('button', { name: 'Connect another server' }).click();
    await admin.getByTestId('connect-line').waitFor();
    const answered = await admin.waitForResponse((response) => response.url().endsWith('/api/v1/admin/server-copies') && response.request().method() === 'GET');
    const before = await answered.text();
    expect(JSON.parse(before)).toMatchObject({ current: null });
    let release = () => {};
    const pressed = new Promise<void>((resolve) => (release = resolve));
    const held = new Promise<void>((resolve) => {
      let first = true;
      void admin.route(PAGE_DATA, async (route) => {
        if (route.request().method() !== 'GET' || !first) return route.continue();
        first = false;
        resolve();
        await pressed;
        await route.fulfill({ contentType: 'application/json', body: before });
      });
    });
    await held;
    await admin.getByRole('button', { name: 'Copy now' }).click();
    await state('Waiting for the server');
    release();
    await admin.waitForTimeout(500);
    expect(await admin.getByTestId('copies-state').innerText()).toBe('Waiting for the server');
    await admin.unrouteAll({ behavior: 'ignoreErrors' });
    await complete(3, { files: 40, fileBytes: 12_000_000, missingFiles: 0 });
    await state('Complete copy of');
  });

  it('says which copies are on the server that is connected now', async () => {
    const card = admin.getByRole('region', { name: 'Server', exact: true });
    const elsewhere = () => copies().filter({ hasText: 'on a server that was connected before' });
    expect(await elsewhere().count()).toBe(0);
    // The line of the test before is still there; a new one takes its place.
    const { line: before } = await shownCode();
    await card.getByRole('button', { name: 'Make a new line' }).click();
    await admin.getByTestId('connect-line').filter({ hasNotText: before }).waitFor();
    const { code } = await shownCode();
    token = String((await server('connect', { code, server: 'new.example.test' }, {})).token);
    // Nothing is on this one, whatever the one before had.
    await state('No copy on new.example.test yet');
    await admin.getByText('The copies below are of a server that was connected before.').waitFor();
    expect(await row('Accounts')).toBe('13 | — | —');
    const all = await copies().count();
    expect(await elsewhere().count()).toBe(all);
    await shot(admin, '72-copies-6-another-server');

    // A server tells what it has once it is connected: this one was the same one, it turns out.
    await server('report', newest);
    await reopen();
    await state('Complete copy of');
    await admin.getByText('Every table on new.example.test is the same').waitFor();
    expect(await row('Accounts')).toBe('13 | 13 | 0');
    expect(await elsewhere().count()).toBe(all - 1);
  });

  const keysSection = () => admin.locator('section').filter({ has: admin.locator('#keys-title') });
  const keysTitle = (text: string) => admin.locator('#keys-title').getByText(text, { exact: true }).waitFor();

  it("D-76: gives the server the site's keys after a yes with the authenticator app", async () => {
    const reader = newSealingKey();
    const ask = () => server('keys', { publicKey: reader.publicKey });
    expect(await ask()).toMatchObject({ state: 'waiting' });
    await reopen();
    await keysTitle("new.example.test asks for the site's keys");
    expect(await admin.getByTestId('keys-code').innerText()).toBe(codeOfKey(reader.publicKey));
    const send = keysSection().getByRole('button', { name: 'Send the keys' });
    expect(await send.isDisabled()).toBe(true);
    await shot(admin, '76-keys-1-question');

    const answer = async (code: string) => {
      await query(stack.ownerUrl, 'update app.admin_accounts set totp_last_step = null');
      await keysSection().getByLabel('Authenticator code').fill(code);
      await send.click();
    };
    const right = totpNow(ownerSecret);
    await answer(right === '000000' ? '000001' : '000000');
    await admin.getByText('The authenticator code is incorrect.').waitFor();
    expect(await ask()).toMatchObject({ state: 'waiting' });

    await answer(totpNow(ownerSecret));
    await keysTitle('The keys are on their way to new.example.test');
    const sealed = await ask();
    const keys = JSON.parse(reader.open(String(sealed.keys), SERVER_KEYS_PURPOSE).toString('utf8')) as Record<string, string>;
    expect(Object.keys(keys)).toEqual(expect.arrayContaining(['ACCESS_TOKEN_SECRET', 'OTP_HMAC_SECRET', 'ADMIN_TOTP_KEY', 'SETTINGS_ENCRYPTION_KEY']));
    // The page notices by itself that they were fetched.
    await keysTitle("new.example.test has the site's keys");
    await shot(admin, '76-keys-2-taken');
    expect(await admin.content()).not.toContain(keys.ACCESS_TOKEN_SECRET!);
  });

  it('D-76: sends nothing after a no, nor to a server that asks with another code by now', async () => {
    const [one, two] = [newSealingKey(), newSealingKey()];
    await server('keys', { publicKey: one.publicKey });
    await reopen();
    await keysTitle("new.example.test asks for the site's keys");
    // Another question took its place, and the page still shows the one before.
    await admin.route(PAGE_DATA, () => {});
    await server('keys', { publicKey: two.publicKey });
    await query(stack.ownerUrl, 'update app.admin_accounts set totp_last_step = null');
    await keysSection().getByLabel('Authenticator code').fill(totpNow(ownerSecret));
    await keysSection().getByRole('button', { name: 'Send the keys' }).click();
    await admin.getByText('The server does not ask with this code any more. Compare the code again.').waitFor();
    await admin.unrouteAll({ behavior: 'ignoreErrors' });
    await reopen();
    await admin.getByTestId('keys-code').getByText(codeOfKey(two.publicKey)).waitFor();
    expect(await server('keys', { publicKey: two.publicKey })).toMatchObject({ state: 'waiting' });

    const context = admin.context();
    const phone = await context.newPage();
    await phone.setViewportSize({ width: 360, height: 780 });
    await phone.goto(ADMIN_URL);
    await phone.getByRole('button', { name: 'Menu' }).click();
    await open(phone);
    await phone.getByTestId('keys-code').waitFor();
    expect(await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await shot(phone, '76-keys-3-phone');
    await phone.close();

    await keysSection().getByRole('button', { name: 'Refuse' }).click();
    await keysTitle('The server did not get the keys');
    expect(await server('keys', { publicKey: two.publicKey })).toEqual({ state: 'refused' });
  });

  it('says when the server does not call any more', async () => {
    await query(stack.ownerUrl, "update app.copy_server set last_seen_at = now() - interval '20 minutes'");
    await reopen();
    await admin.getByText(/^Not answering, last call /).waitFor();
    await admin.getByRole('button', { name: 'Copy now' }).click();
    await state('The server is not answering');
    await admin.getByText('bedo-copy status').waitFor();
    await server('next');
    await state('Waiting for the server');
  });

  it('fits a phone, light and dark', async () => {
    const context = admin.context();
    const phone = await context.newPage();
    await phone.setViewportSize({ width: 360, height: 780 });
    await phone.goto(ADMIN_URL);
    for (const theme of ['light', 'dark'] as const) {
      await phone.emulateMedia({ colorScheme: theme });
      await phone.getByRole('button', { name: 'Menu' }).click();
      await open(phone);
      await phone.getByRole('table').waitFor();
      expect(await phone.getByRole('table').evaluate((table) => table.parentElement!.scrollWidth - table.parentElement!.clientWidth)).toBe(0);
      // The line for the server is long: it wraps inside its box.
      await phone.getByRole('button', { name: /^(Connect another server|Make a new line)$/ }).click();
      await phone.getByTestId('connect-line').waitFor();
      expect(await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      await shot(phone, `72-copies-5-phone-${theme}`);
    }
    await phone.close();
  });

  it('disconnects after a second press, and keeps the copies on the page', async () => {
    const card = admin.getByRole('region', { name: 'Server', exact: true });
    await card.getByRole('button', { name: 'Disconnect' }).click();
    await card.getByText('every copy on it stays').waitFor();
    await card.getByRole('button', { name: 'Cancel' }).click();
    await admin.getByTestId('server-name').waitFor();
    await card.getByRole('button', { name: 'Disconnect' }).click();
    await card.getByRole('button', { name: 'Disconnect' }).click();
    await admin.getByText('No server is connected yet.').waitFor();
    expect(await admin.getByRole('button', { name: 'Copy now' }).count()).toBe(0);
    await admin.getByRole('list', { name: 'Last copies' }).getByText('The server was disconnected in the dashboard.').waitFor();
    const refused = await fetch(`${API_URL}/v1/internal/copies/next`, { method: 'POST', headers: { [COPY_SERVER_HEADER]: token } });
    expect(refused.status).toBe(404);
  });

  it('says so when its database update has not been run', async () => {
    await query(stack.ownerUrl, 'alter table app.copy_server rename to copy_server_away');
    await reopen();
    await admin.getByText('This is not available right now.').waitFor();
    await admin.getByText(/^This page works once its database update has been run/).waitFor();
    await query(stack.ownerUrl, 'alter table app.copy_server_away rename to copy_server');
    expect(violations).toEqual([]);
  });
});
