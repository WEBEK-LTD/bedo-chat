import { type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchBrowser, query, type Stack, startStack, waitForCode, WEB_URL } from './stack.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

const ANA = '+201000070001';
const BEN = '+201000070002';

/**
 * D-70: several tabs of one browser share its storage and its sign-in, and a device that comes back after a long time
 * loads everything again while a chat is on screen.
 */
describe.runIf(enabled)('D-70 two tabs of one browser, and coming back after a long time', () => {
  let stack: Stack;
  let browser: Browser;
  let anaContext: BrowserContext;
  let ana: Page;
  let ben: Page;
  const contexts: BrowserContext[] = [];

  async function fillLogin(page: Page, phone: string): Promise<void> {
    await stack.clearCooldown(phone);
    const previous = await stack.latestCode(phone);
    await page.goto(`${WEB_URL}/login`);
    await page.getByLabel('Phone number').fill(phone);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Verification code').fill(await waitForCode(stack, phone, previous));
    await page.getByRole('button', { name: 'Sign in' }).click();
  }

  async function signIn(phone: string, name: string): Promise<Page> {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    await fillLogin(page, phone);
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
  const stored = async (pattern: string) =>
    (await query<{ text: string; phone: string }>(stack.ownerUrl, 'select m.text, u.phone from app.messages m join app.users u on u.id = m.sender_id where m.text like $1 order by m.seq', [pattern])).rows;
  /** Another tab of the same browser, with the chat with Ben open. */
  async function anotherTab(): Promise<Page> {
    const page = await anaContext.newPage();
    await page.goto(`${WEB_URL}/`);
    await page.getByRole('button', { name: /^Ben Carter/ }).click();
    await messages(page).getByText('Hello Ben').waitFor();
    return page;
  }

  beforeAll(async () => {
    stack = await startStack();
    browser = await launchBrowser();
    for (const phone of [ANA, BEN]) {
      await query(stack.ownerUrl, 'insert into app.academy_phone_list (phone, added_by) values ($1, gen_random_uuid())', [phone]);
    }
    ana = await signIn(ANA, 'Ana Lopez');
    anaContext = contexts[0]!;
    ben = await signIn(BEN, 'Ben Carter');
    await ana.getByRole('searchbox', { name: 'Search' }).fill('Ben C');
    await ana.getByRole('button', { name: /^Ben Carter/ }).click();
    await write(ana, 'Hello Ben');
    await ben.getByRole('button', { name: /^Ana Lopez/ }).click();
    await messages(ben).getByText('Hello Ben').waitFor({ timeout: 20_000 });
  });

  afterAll(async () => {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser?.close();
    await stack?.stop();
  });

  it('sends what was written in a tab closed before it could be sent, although another tab has saved its own since', async () => {
    const second = await anotherTab();
    await anaContext.setOffline(true);
    await write(ana, 'Waiting in the first tab');
    await messages(ana).getByText(/^Not sent\./).waitFor({ timeout: 10_000 });
    // The other tab saves what it knows after that, and both are closed.
    await write(second, 'Waiting in the second tab');
    await messages(second).getByText(/^Not sent\./).waitFor({ timeout: 10_000 });
    await second.waitForTimeout(1_000);
    await ana.close();
    await second.close();
    expect(await stored('Waiting in%')).toEqual([]);
    await anaContext.setOffline(false);
    ana = await anotherTab();
    await expect.poll(async () => (await stored('Waiting in%')).map((row) => row.text), { timeout: 20_000 }).toEqual(['Waiting in the first tab', 'Waiting in the second tab']);
    await expect.poll(() => messages(ana).getByText(/^Not sent/).count()).toBe(0);
    // Nothing is left to be sent on the next visit.
    await expect.poll(() => waitingKeys(ana)).toEqual([]);
  });

  /** What this browser keeps to be sent. */
  const waitingKeys = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<string[]>((resolve, reject) => {
          const open = indexedDB.open('bedo-chat', 1);
          open.onerror = () => reject(new Error('storage'));
          open.onsuccess = () => {
            const keys = open.result.transaction('state', 'readonly').objectStore('state').getAllKeys();
            keys.onsuccess = () => {
              open.result.close();
              resolve((keys.result as string[]).filter((key) => key.startsWith('pending:')));
            };
          };
        }),
    );

  it('lets an open tab send what a closed one left behind', async () => {
    const second = await anotherTab();
    await anaContext.setOffline(true);
    await write(second, 'Left behind');
    await messages(second).getByText(/^Not sent\./).waitFor({ timeout: 10_000 });
    await second.close();
    const [key] = await waitingKeys(ana);
    expect(key).toBeTruthy();
    // As if it had been written two minutes ago (younger ones may still belong to an open tab).
    await ana.evaluate(
      (name) =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('bedo-chat', 1);
          open.onsuccess = () => {
            const transaction = open.result.transaction('state', 'readwrite');
            const store = transaction.objectStore('state');
            const request = store.get(name);
            request.onsuccess = () => {
              const entry = request.result as { item: { createdAt: string } };
              entry.item.createdAt = new Date(Date.now() - 120_000).toISOString();
              store.put(entry, name);
            };
            transaction.oncomplete = () => {
              open.result.close();
              resolve();
            };
            transaction.onerror = () => reject(new Error('storage'));
          };
        }),
      key!,
    );
    expect(await stored('Left behind')).toEqual([]);
    // Back online, the open tab's next heartbeat finds it.
    await anaContext.setOffline(false);
    await expect.poll(async () => (await stored('Left behind')).length, { timeout: 30_000 }).toBe(1);
    await expect.poll(() => waitingKeys(ana)).toEqual([]);
    await messages(ana).getByText('Left behind').waitFor();
    expect(await messages(ana).getByText(/^Not sent/).count()).toBe(0);
  });

  it('keeps the open chat, its pinned message and its older messages when everything is loaded again', async () => {
    // Ben has 24 more chats and opens each of them, then his chat with Ana, where a message is pinned.
    await query(
      stack.ownerUrl,
      `with me as (select id from app.users where phone = $1),
       people as (insert into app.users (phone, name) select '+2010000709' || lpad(n::text, 2, '0'), 'Student ' || lpad(n::text, 2, '0') from generate_series(1, 24) n returning id, name),
       chats as (
         insert into app.conversations (type, private_low, private_high, created_by, last_seq, last_message_at)
         select 'private', least(p.id, me.id), greatest(p.id, me.id), p.id, 1, now() - interval '1 day' from people p, me returning id, created_by
       ),
       members as (insert into app.conversation_members (conversation_id, user_id) select c.id, u.id from chats c cross join lateral (select c.created_by as id union all select id from me) u returning 1)
       insert into app.messages (conversation_id, seq, sender_id, client_id, text)
       select c.id, 1, c.created_by, gen_random_uuid(), 'Greetings from ' || p.name from chats c join people p on p.id = c.created_by`,
      [BEN],
    );
    // The device learns of them on a first visit.
    await ben.evaluate(() => new Promise((resolve) => (indexedDB.deleteDatabase('bedo-chat').onsuccess = resolve)));
    await ben.reload();
    for (let index = 1; index <= 24; index += 1) {
      const name = `Student ${String(index).padStart(2, '0')}`;
      await ben.getByRole('button', { name: new RegExp(`^${name}`) }).click();
      await messages(ben).getByText(`Greetings from ${name}`).waitFor();
    }
    await ben.getByRole('button', { name: /^Ana Lopez/ }).click();
    const first = messages(ben).getByTestId('message-bubble').filter({ hasText: /^Hello Ben/ });
    await first.click({ button: 'right' });
    await ben.getByRole('menuitem', { name: 'Pin' }).click();
    const pinned = ben.getByRole('button', { name: 'Pinned message' });
    await pinned.waitFor({ timeout: 10_000 });
    await ben.waitForTimeout(700);

    // The updates since his last visit are no longer kept (after 30 days), and a message has arrived.
    const { id, last } = (await query<{ id: string; last: number }>(stack.ownerUrl, "select c.id, c.last_seq::int as last from app.conversations c join app.messages m on m.conversation_id = c.id where m.text = 'Hello Ben'")).rows[0]!;
    await query(
      stack.ownerUrl,
      "insert into app.messages (conversation_id, seq, sender_id, client_id, text) values ($1, $2, (select id from app.users where phone = $3), gen_random_uuid(), 'While you were away')",
      [id, last + 1, ANA],
    );
    await query(stack.ownerUrl, 'update app.conversations set last_seq = last_seq + 1, last_message_at = now() where id = $1', [id]);
    await query(stack.ownerUrl, 'update app.user_sync_state set last_seq = last_seq + 50, pruned_through_seq = last_seq + 50 where user_id = (select id from app.users where phone = $1)', [BEN]);
    let empty = 0;
    await ben.exposeFunction('emptied', () => (empty += 1));
    await ben.evaluate(() => {
      const log = document.querySelector('[role="log"]')!;
      new MutationObserver(() => {
        if (/No messages yet/.test(log.textContent ?? '')) void (window as unknown as { emptied(): void }).emptied();
      }).observe(log, { childList: true, subtree: true });
    });
    const again = ben.waitForResponse((response) => /\/api\/v1\/sync\?/.test(response.url()) && response.status() === 200, { timeout: 40_000 });
    await ben.evaluate(() => window.dispatchEvent(new Event('online')));
    expect((await (await again).json()).resync).toBe(true);
    await messages(ben).getByText('While you were away').waitFor({ timeout: 10_000 });
    await messages(ben).getByText('Hello Ben').first().waitFor();
    await ben.waitForTimeout(500);
    expect(await pinned.count()).toBe(1);
    expect(empty).toBe(0);
  });

  it('never goes on in the name of someone who signed in in another tab', async () => {
    // A shared computer: Ana's tab stays open, she signs out in another one, and Ben signs in there.
    const second = await anaContext.newPage();
    await second.goto(`${WEB_URL}/`);
    await second.getByRole('button', { name: /^Ben Carter/ }).waitFor();
    // Ana's own tab does not learn of it by itself before she writes there.
    await ana.route('**/api/v1/realtime/heartbeat', (route) => route.abort());
    await second.evaluate(() => fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'x-bedo-csrf': '1' } }).then((response) => response.status));
    await fillLogin(second, BEN);
    await second.getByRole('button', { name: /^Ana Lopez/ }).waitFor({ timeout: 15_000 });
    const reloaded = ana.waitForEvent('load', { timeout: 20_000 });
    await write(ana, 'Written by Ana');
    await reloaded;
    await ana.unroute('**/api/v1/realtime/heartbeat');
    // The tab is Ben's now, like the browser; nothing was written in his name.
    await ana.getByRole('button', { name: /^Ana Lopez/ }).waitFor({ timeout: 15_000 });
    await ana.getByRole('button', { name: /^Ana Lopez/ }).click();
    await messages(ana).getByText('Hello Ben').first().waitFor();
    await ana.waitForTimeout(1_000);
    expect(await stored('Written by Ana')).toEqual([]);
    expect(await waitingKeys(ana)).toEqual([]);
    // Both tabs go on as Ben.
    await write(ana, 'Now Ben writes here');
    await expect.poll(() => stored('Now Ben%')).toEqual([{ text: 'Now Ben writes here', phone: BEN }]);
    await second.close();
  });

  it('nor in the name of the next one from a page opened without a connection, which shows the account kept on this device', async () => {
    // The browser is Ben's now. This page opens with what is kept here and has not heard from the server yet.
    const offline = await anaContext.newPage();
    await offline.route('**/api/**', (route) => route.abort());
    await offline.goto(`${WEB_URL}/`);
    await offline.getByRole('button', { name: /^Ana Lopez/ }).click();
    await write(offline, 'Written by Ben without a connection');
    await messages(offline).getByText(/^Not sent\./).waitFor({ timeout: 10_000 });
    // Meanwhile he signs out in the other tab, and Ana signs in there.
    await ana.evaluate(() => fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'x-bedo-csrf': '1' } }).then((response) => response.status));
    await fillLogin(ana, ANA);
    await ana.getByRole('button', { name: /^Ben Carter/ }).waitFor({ timeout: 15_000 });
    const reloaded = offline.waitForEvent('load', { timeout: 20_000 });
    await offline.unroute('**/api/**');
    await offline.evaluate(() => window.dispatchEvent(new Event('online')));
    await reloaded;
    await offline.getByRole('button', { name: /^Ben Carter/ }).waitFor({ timeout: 15_000 });
    await offline.waitForTimeout(1_000);
    expect(await stored('Written by Ben without%')).toEqual([]);
    await offline.close();
  });
});
