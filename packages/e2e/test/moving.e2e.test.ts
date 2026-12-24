import { type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PASSWORD, ADMIN_URL, API_URL, createAdmin, launchBrowser, query, type Stack, startStack, totpNow, waitForCode, WEB_URL } from './stack.js';

/** Set E2E_SCREENSHOTS=<folder> to save screenshots of the dashboard's pages about the server. */
async function shot(page: Page, name: string) {
  if (process.env.E2E_SCREENSHOTS) await page.screenshot({ path: `${process.env.E2E_SCREENSHOTS}/${name}.png`, fullPage: true });
}

const enabled = Boolean(process.env.TEST_DATABASE_URL);

const ANA = '+201000074001';
const BEN = '+201000074002';
const CARL = '+201000074003';
const HEAD = '+201000074009';

/**
 * D-76: the day of the move, seen from two open apps. The site's own database is closed, its data is copied to the
 * owner's server, and the server goes on; then the whole way back. Nobody signs in again or loads anything again, and
 * what is written meanwhile arrives once, in the order it was written. Nothing of the site is built or started for it.
 */
describe.runIf(enabled).each([
  { front: 'route' as const, name: 'the site finds the server by itself' },
  { front: 'edge' as const, name: "with the front at Netlify's edge" },
])('D-76 the move to the server and back: $name', ({ front }) => {
  let stack: Stack;
  let browser: Browser;
  let ana: Page;
  let ben: Page;
  /** Of the Super Admin's authenticator. */
  let headSecret: Buffer;
  const contexts: BrowserContext[] = [];

  async function newPage(): Promise<Page> {
    const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
    contexts.push(context);
    return context.newPage();
  }

  async function signIn(phone: string, name: string): Promise<Page> {
    const page = await newPage();
    await page.goto(`${WEB_URL}/login`);
    await page.getByLabel('Phone number').fill(phone);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Verification code').fill(await waitForCode(stack, phone));
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByLabel('Name').fill(name);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.waitForURL(`${WEB_URL}/`);
    return page;
  }

  const messages = (page: Page) => page.getByRole('log', { name: 'Messages' });
  const composer = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });
  async function write(page: Page, text: string) {
    await composer(page).fill(text);
    await composer(page).press('Enter');
  }
  const shown = (page: Page, text: string) => messages(page).getByText(text, { exact: true }).waitFor({ timeout: 30_000 });
  /** Every message of the chat in a database, in its order. */
  const stored = async (url: string) => {
    const { rows } = await query<{ seq: string; text: string }>(url, 'select seq, text from app.messages order by seq');
    expect(rows.map(({ seq }) => Number(seq))).toEqual(rows.map((_, index) => index + 1));
    return rows.map(({ text }) => text);
  };
  /** What the site says to someone who has no account there. */
  const health = async () => (await fetch(`${API_URL}/health/ready`)).status;
  const unread = async (url: string) =>
    (await query<{ unread: number }>(url, 'select max(c.last_seq - m.read_seq)::int as unread from app.conversation_members m join app.conversations c on c.id = m.conversation_id')).rows[0]!.unread;

  beforeAll(async () => {
    stack = await startStack({ move: front });
    browser = await launchBrowser();
    headSecret = await createAdmin(stack, HEAD, 'Head Office', 'super_admin');
    for (const phone of [ANA, BEN, CARL]) {
      await query(stack.ownerUrl, 'insert into app.academy_phone_list (phone, added_by) values ($1, gen_random_uuid())', [phone]);
    }
    ana = await signIn(ANA, 'Ana Lopez');
    ben = await signIn(BEN, 'Ben Carter');
    await ana.getByRole('searchbox', { name: 'Search' }).fill('Ben C');
    await ana.getByRole('button', { name: /^Ben Carter/ }).click();
    await write(ana, 'Before the move');
    await ben.getByRole('button', { name: /^Ana Lopez/ }).click();
    await shown(ben, 'Before the move');
    // Loaded once: whoever loads a page again from here on takes the mark away.
    for (const page of [ana, ben]) await page.evaluate(() => Object.assign(window, { sameApp: true }));
  });

  afterAll(async () => {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser?.close();
    await stack?.stop();
  });

  it('works with its own database, however ready the server is', async () => {
    expect(await stored(stack.ownerUrl)).toEqual(['Before the move']);
    expect(await stored(stack.move.serverUrl)).toEqual([]);
    expect(await health()).toBe(200);
  });

  it('keeps what is written while its database is closed, and nobody is signed out', async () => {
    stack.move.state('moving');
    await stack.move.close('site');
    await write(ana, 'Written while the site moves 1');
    await write(ana, 'Written while the site moves 2');
    await messages(ana).getByText('Not sent yet. Trying again soon.').first().waitFor({ timeout: 10_000 });
    expect(await health()).toBe(503);

    // Someone who opens the app now has the chats that the device knows.
    const carl = await newPage();
    await carl.goto(`${WEB_URL}/login`);
    await carl.getByLabel('Phone number').fill(CARL);
    await carl.getByRole('button', { name: 'Continue' }).click();
    await carl.getByText('This is temporarily unavailable. Try again later.').waitFor({ timeout: 10_000 });
    const again = await ben.context().newPage();
    await again.goto(`${WEB_URL}/`);
    await again.getByRole('button', { name: /^Ana Lopez/ }).click();
    await shown(again, 'Before the move');
    await again.close();

    // Longer than the app tries a message that a broken server does not take.
    await new Promise((resolve) => setTimeout(resolve, 25_000));
    expect(await messages(ana).getByText('Not sent yet. Trying again soon.').count()).toBe(2);
    expect(await stored(stack.ownerUrl)).toEqual(['Before the move']);
    expect(await stack.latestCode(CARL)).toBeNull();
  });

  it('goes on with the server, without a build, a new page or a new sign-in', async () => {
    await stack.move.copy('site');
    await stack.move.open('server');
    stack.move.state('open');
    await shown(ben, 'Written while the site moves 1');
    await shown(ben, 'Written while the site moves 2');
    await write(ben, 'Answered on the server');
    await shown(ana, 'Answered on the server');
    await expect.poll(() => messages(ana).getByText(/^Not sent/).count()).toBe(0);
    await expect.poll(() => unread(stack.move.serverUrl), { timeout: 10_000 }).toBe(0);
    expect(await stored(stack.move.serverUrl)).toEqual(['Before the move', 'Written while the site moves 1', 'Written while the site moves 2', 'Answered on the server']);
    // The old database is as it was when it was closed.
    expect(await stored(stack.ownerUrl)).toEqual(['Before the move']);
    expect(await health()).toBe(200);
    for (const page of [ana, ben]) expect(await page.evaluate(() => 'sameApp' in window)).toBe(true);
  });

  it('takes new people and does its work of every minute there', async () => {
    const carl = await newPage();
    await carl.goto(`${WEB_URL}/login`);
    await carl.getByLabel('Phone number').fill(CARL);
    await carl.getByRole('button', { name: 'Continue' }).click();
    await carl.getByLabel('Verification code').fill(await waitForCode(stack, CARL));
    await carl.getByRole('button', { name: 'Sign in' }).click();
    await carl.getByLabel('Name').fill('Carl Dent');
    await carl.getByRole('button', { name: 'Continue' }).click();
    await carl.waitForURL(`${WEB_URL}/`);
    const people = async (url: string) => (await query<{ count: number }>(url, 'select count(*)::int as count from app.users where phone = $1', [CARL])).rows[0]!.count;
    expect(await people(stack.move.serverUrl)).toBe(1);
    expect(await people(stack.ownerUrl)).toBe(0);

    const checks = async (url: string) => (await query<{ count: number }>(url, 'select count(*)::int as count from app.site_checks')).rows[0]!.count;
    const before = { server: await checks(stack.move.serverUrl), site: await checks(stack.ownerUrl) };
    expect(await stack.minuteCall()).toBe(200);
    await expect.poll(() => checks(stack.move.serverUrl)).toBe(before.server + 1);
    expect(await checks(stack.ownerUrl)).toBe(before.site);
  });

  it('shows the owner where the site works now, and whether the old database goes on as a reserve', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    contexts.push(context);
    const admin = await context.newPage();
    const open = async (page: string) => {
      await admin.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: page }).click();
      await admin.getByRole('heading', { name: page, exact: true }).waitFor();
    };
    const tile = (label: string) => admin.getByText(label, { exact: true }).locator('xpath=..').innerText();
    await admin.goto(`${ADMIN_URL}/login`);
    await admin.getByLabel('Phone number').fill(HEAD);
    await admin.getByLabel('Password', { exact: true }).fill(ADMIN_PASSWORD);
    await admin.getByRole('button', { name: 'Continue' }).click();
    await admin.getByLabel('Authenticator code').fill(totpNow(headSecret));
    await admin.getByRole('button', { name: 'Sign in' }).click();
    await admin.getByRole('heading', { name: 'Overview' }).waitFor();
    await admin.getByText('Both run on your own server.').waitFor();

    // The program that keeps the reserve has not run here yet, and then it has.
    await open('Site monitoring');
    expect(await tile('Reserve at Supabase')).toContain('Not known yet');
    const kept = await stack.move.run('keep');
    expect(kept, kept.said).toMatchObject({ worked: true });
    expect(await stored(stack.ownerUrl)).toEqual(await stored(stack.move.serverUrl));
    await admin.reload();
    await open('Site monitoring');
    expect(await tile('Reserve at Supabase')).toMatch(/Up to date\s+Has everything up to /);
    expect(await tile("Free on the server's disk")).toMatch(/\d GB/);
    expect(await admin.getByTestId('server-warnings').count()).toBe(0);
    await shot(admin, `61-admin-monitoring-own-server-${front}`);

    stack.move.found({ asOf: new Date(Date.now() - 125 * 60_000).toISOString(), problem: 'the old database could not be brought up to date: connect ETIMEDOUT', freeBytes: 3.2 * 1024 ** 3 });
    await admin.reload();
    await open('Site monitoring');
    expect(await tile('Reserve at Supabase')).toContain('2 h 5 min behind');
    expect(await tile("Free on the server's disk")).toContain('3.2 GB');
    const warnings = admin.getByTestId('server-warnings');
    await warnings.getByText('The reserve gets nothing new.').waitFor();
    await warnings.getByText('connect ETIMEDOUT').waitFor();
    await warnings.getByText('The disk of the server is nearly full.').waitFor();
    await shot(admin, `62-admin-monitoring-own-server-warnings-${front}`);
  });

  it('comes back in the same way, with everything that was written on the server', async () => {
    stack.move.state('moving');
    await stack.move.close('server');
    await write(ben, 'Written on the way back 1');
    await write(ben, 'Written on the way back 2');
    await messages(ben).getByText('Not sent yet. Trying again soon.').first().waitFor({ timeout: 10_000 });
    await stack.move.copy('server');
    await stack.move.open('site');
    stack.move.state('closed');
    await shown(ana, 'Written on the way back 1');
    await shown(ana, 'Written on the way back 2');
    await write(ana, 'At home again');
    await shown(ben, 'At home again');

    const onServer = ['Before the move', 'Written while the site moves 1', 'Written while the site moves 2', 'Answered on the server'];
    expect(await stored(stack.move.serverUrl)).toEqual(onServer);
    expect(await stored(stack.ownerUrl)).toEqual([...onServer, 'Written on the way back 1', 'Written on the way back 2', 'At home again']);
    expect(await health()).toBe(200);
    for (const page of [ana, ben]) {
      expect(await page.evaluate(() => 'sameApp' in window)).toBe(true);
      expect(await messages(page).getByText(/^Not sent/).count()).toBe(0);
    }
  });

  it("is moved there and back by the server's own program, while two people write all the time", async () => {
    const sent: Record<string, string[]> = { Ana: [], Ben: [] };
    let writing = true;
    const chatter = async (page: Page, name: string) => {
      for (let n = 1; writing; n += 1) {
        const text = `${name} ${n}`;
        await write(page, text);
        sent[name]!.push(text);
        await page.waitForTimeout(500); // nobody may write more than 30 a minute
      }
    };
    const both = Promise.all([chatter(ana, 'Ana'), chatter(ben, 'Ben')]);
    const later = (count: number) => {
      const wanted = sent.Ana!.length + count;
      return expect.poll(() => sent.Ana!.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(wanted);
    };
    await later(2);
    const there = await stack.move.run('move');
    expect(there, there.said).toMatchObject({ worked: true });
    expect(there.said).toContain("It answers, with this server's database");
    await later(4);
    const back = await stack.move.run('back');
    expect(back, back.said).toMatchObject({ worked: true });
    expect(back.said).toContain('It answers, with the old database');
    await later(2);
    writing = false;
    await both;

    const all = await expect
      .poll(async () => (await stored(stack.ownerUrl)).filter((text) => /^(?:Ana|Ben) \d+$/.test(text)).length, { timeout: 30_000 })
      .toBe(sent.Ana!.length + sent.Ben!.length)
      .then(() => stored(stack.ownerUrl));
    for (const name of ['Ana', 'Ben']) expect(all.filter((text) => text.startsWith(`${name} `) && /\d$/.test(text))).toEqual(sent[name]);
    for (const page of [ana, ben]) {
      for (const text of [sent.Ana!.at(-1)!, sent.Ben!.at(-1)!]) await shown(page, text);
      await expect.poll(() => messages(page).getByText(/^Not sent/).count()).toBe(0);
      expect(await page.evaluate(() => 'sameApp' in window)).toBe(true);
    }
    // On the way both databases were used. With the look before the next move they have the same again.
    expect(there.said + back.said).not.toContain('Found:');
    const look = await stack.move.run('check');
    expect(look, look.said).toMatchObject({ worked: true });
    expect(await stored(stack.move.serverUrl)).toEqual(await stored(stack.ownerUrl));
  });
});
