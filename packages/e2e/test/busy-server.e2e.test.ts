import { type Browser, type BrowserContext, type Page, type Route } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchBrowser, query, type Stack, startStack, waitForCode, WEB_URL } from './stack.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);

const ANA = '+201000067001';
const BEN = '+201000067002';

/**
 * D-67: what a device does while the server is slow or busy. On 2026-12-21 one phone sent about a hundred "read"
 * requests in three seconds (one per scroll event, because the first had not been answered yet), which used up the
 * database's connections and failed everyone's requests for eight minutes.
 */
describe.runIf(enabled)('D-67 a slow or busy server', () => {
  let stack: Stack;
  let browser: Browser;
  let ana: Page;
  let ben: Page;
  const contexts: BrowserContext[] = [];

  async function signIn(phone: string, name: string): Promise<Page> {
    const context = await browser.newContext({ viewport: { width: 390, height: 640 } });
    contexts.push(context);
    const page = await context.newPage();
    await stack.clearCooldown(phone);
    const previous = await stack.latestCode(phone);
    await page.goto(`${WEB_URL}/login`);
    await page.getByLabel('Phone number').fill(phone);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Verification code').fill(await waitForCode(stack, phone, previous));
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
  /** Scrolls a little up and down again at the newest message; returns how many scroll events the page had. */
  const scrollAtBottom = (page: Page, times: number) =>
    messages(page).evaluate(async (element, count) => {
      if (element.scrollHeight <= element.clientHeight) throw new Error('there is nothing to scroll');
      let events = 0;
      const counted = () => (events += 1);
      element.addEventListener('scroll', counted);
      for (let index = 0; index < count; index += 1) {
        element.scrollTop = element.scrollHeight - element.clientHeight - (index % 2 === 0 ? 20 : 0);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      element.removeEventListener('scroll', counted);
      return events;
    }, times);

  beforeAll(async () => {
    stack = await startStack();
    browser = await launchBrowser();
    for (const phone of [ANA, BEN]) {
      await query(stack.ownerUrl, 'insert into app.academy_phone_list (phone, added_by) values ($1, gen_random_uuid())', [phone]);
    }
    ana = await signIn(ANA, 'Ana Lopez');
    ben = await signIn(BEN, 'Ben Carter');
    await ana.getByRole('searchbox', { name: 'Search' }).fill('Ben C');
    await ana.getByRole('button', { name: /^Ben Carter/ }).click();
    // Enough to scroll through on a phone (and few enough for the limit of 30 messages a minute).
    for (let index = 1; index <= 12; index += 1) await write(ana, `Lesson ${index}: ${'read the chapter and answer the questions at the end. '.repeat(3)}`);
    await ben.getByRole('button', { name: /^Ana Lopez/ }).click();
    await messages(ben).getByText(/^Lesson 12:/).waitFor({ timeout: 20_000 });
  });

  afterAll(async () => {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser?.close();
    await stack?.stop();
  });

  /** The most messages anyone in the chat has not read, as the server knows it. */
  const unread = async () =>
    (await query<{ unread: number }>(stack.ownerUrl, 'select max(c.last_seq - m.read_seq)::int as unread from app.conversation_members m join app.conversations c on c.id = m.conversation_id')).rows[0]!.unread;

  it('sends "read" once while the server is slow, however much the person scrolls', async () => {
    const isRead = (url: string) => /\/api\/v1\/chats\/[^/]+\/read$/.test(url);
    const isDelivered = (url: string) => /\/api\/v1\/chats\/[^/]+\/delivered$/.test(url);
    // Everything so far has been read before the count starts.
    await expect.poll(unread, { timeout: 15_000 }).toBe(0);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads: number[] = [];
    let delivered = 0;
    await ben.route('**/api/v1/chats/*/read', async (route: Route) => {
      reads.push((route.request().postDataJSON() as { seq: number }).seq);
      await held;
      await route.continue();
    });
    ben.on('request', (request) => {
      if (isDelivered(request.url())) delivered += 1;
    });
    try {
      await write(ana, 'One more lesson');
      await messages(ben).getByText('One more lesson').waitFor({ timeout: 15_000 });
      await expect.poll(() => reads.length).toBe(1);
      // The person scrolls up and down at the newest message while the server has not answered.
      expect(await scrollAtBottom(ben, 60)).toBeGreaterThanOrEqual(50);
      expect(reads).toHaveLength(1);
      // A message that arrives meanwhile waits for the answer, then goes as one more request.
      await write(ana, 'And another');
      await messages(ben).getByText('And another').waitFor({ timeout: 15_000 });
      expect(reads).toHaveLength(1);
      const answered = ben.waitForResponse((response) => isRead(response.url()) && (response.request().postDataJSON() as { seq: number }).seq > reads[0]!);
      release();
      expect((await answered).status()).toBe(200);
      await ben.waitForTimeout(2_000);
      expect(reads).toEqual([reads[0], reads[0]! + 1]);
      // On screen, "read" also says "received": no second request for that.
      expect(delivered).toBe(0);
    } finally {
      release();
      await ben.unroute('**/api/v1/chats/*/read');
    }
    await expect.poll(unread, { timeout: 15_000 }).toBe(0);
  });

  it('waits after a failure instead of asking again and again, and catches up by itself', async () => {
    let failing = true;
    const reads: number[] = [];
    await ben.route('**/api/v1/chats/*/read', async (route: Route) => {
      reads.push(Date.now());
      if (!failing) return route.continue();
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable.', requestId: 'test' } }) });
    });
    try {
      await write(ana, 'While the server is busy');
      await messages(ben).getByText('While the server is busy').waitFor({ timeout: 15_000 });
      await expect.poll(() => reads.length).toBe(1);
      const until = Date.now() + 5_000;
      while (Date.now() < until) await scrollAtBottom(ben, 20);
      // Hundreds of scroll events: at most the first attempt and two later ones (after about 2 and 4 seconds).
      expect(reads.length).toBeLessThanOrEqual(3);
      failing = false;
      // Without another scroll event: the next heartbeat (every 25 s) sends it.
      await expect.poll(unread, { timeout: 40_000, interval: 500 }).toBe(0);
    } finally {
      await ben.unroute('**/api/v1/chats/*/read');
    }
  });

  it('sends messages a busy server could not take again by itself, in the order they were written', async () => {
    let refusals = 2;
    const sent: string[] = [];
    await ana.route('**/api/v1/chats/*/messages', async (route: Route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const { text } = route.request().postDataJSON() as { text: string };
      if (refusals > 0) {
        refusals -= 1;
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable.', requestId: 'test' } }) });
      }
      sent.push(text);
      // The first ones take longest: sent side by side they would arrive in the wrong order.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 900 - sent.length * 300)));
      return route.continue();
    });
    try {
      for (const text of ['First', 'Second', 'Third']) await write(ana, text);
      await messages(ana).getByText('Not sent yet. Trying again soon.').first().waitFor({ timeout: 5_000 });
      for (const text of ['First', 'Second', 'Third']) await messages(ben).getByText(text, { exact: true }).waitFor({ timeout: 30_000 });
      expect(sent).toEqual(['First', 'Second', 'Third']);
      const stored = await query<{ text: string }>(stack.ownerUrl, `select text from app.messages where text in ('First', 'Second', 'Third') order by seq`);
      expect(stored.rows.map((row) => row.text)).toEqual(['First', 'Second', 'Third']);
      await expect.poll(() => messages(ana).getByText(/^Not sent/).count()).toBe(0);
    } finally {
      await ana.unroute('**/api/v1/chats/*/messages');
    }
  });

  it('keeps the newest message in view while a long one is written, and goes to it when it is sent', async () => {
    const area = (page: Page) => messages(page).evaluate((element) => ({ height: element.clientHeight, below: Math.round(element.scrollHeight - element.scrollTop - element.clientHeight) }));
    const below = async () => (await area(ana)).below;
    await expect.poll(below).toBeLessThan(5);
    const { height } = await area(ana);
    // The writing box grows by several lines in the same moment as the chat reports a scroll: the view stays at the end.
    await messages(ana).evaluate((element) => (element.scrollTop -= 10));
    await composer(ana).fill('A long answer, over several lines of a phone. '.repeat(8));
    await expect.poll(async () => (await area(ana)).height).toBeLessThan(height - 48);
    await expect.poll(below).toBeLessThan(5);
    // Written while looking at older messages: sending goes to the newest message, and the chat counts as read.
    await messages(ana).evaluate((element) => (element.scrollTop = element.scrollHeight - element.clientHeight - 500));
    await ana.getByRole('button', { name: 'Go to the newest message' }).waitFor();
    await composer(ana).press('Enter');
    await expect.poll(below).toBeLessThan(5);
    await expect.poll(async () => (await area(ana)).height).toBe(height);
    await expect.poll(below).toBeLessThan(5);
    await expect.poll(unread, { timeout: 15_000 }).toBe(0);
    expect(await ana.getByRole('button', { name: 'Go to the newest message' }).count()).toBe(0);
  });

  /** Opens the app on a device that has kept nothing of its chats, as on a first visit. */
  async function forget(page: Page) {
    // From a page without the app, which would keep what it has in its memory again a moment later.
    await page.goto(`${WEB_URL}/privacy`);
    await page.evaluate(() => new Promise((resolve) => (indexedDB.deleteDatabase('bedo-chat').onsuccess = resolve)));
    await page.goto(WEB_URL);
  }

  it('shows a message that arrives while the chat is still opening', async () => {
    await forget(ben);
    // The app has loaded what it loads at its start, so the chat's messages are asked for by opening it.
    await ben.waitForLoadState('networkidle');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = false;
    await ben.route(/\/api\/v1\/chats\/[^/]+\/messages\?/, async (route: Route) => {
      // Read before the message below is written, and on its way until after it arrived.
      const response = await route.fetch();
      asked = true;
      await held;
      await route.fulfill({ response });
    });
    try {
      await ben.getByRole('button', { name: /^Ana Lopez/ }).click();
      await expect.poll(() => asked, { timeout: 15_000 }).toBe(true);
      const synced = ben.waitForResponse(
        async (response) => /\/api\/v1\/sync\?/.test(response.url()) && response.status() === 200 && (await response.text()).includes('Just in time'),
      );
      await write(ana, 'Just in time');
      await synced;
      await ben.waitForTimeout(300);
      release();
      await messages(ben).getByText('Just in time').waitFor({ timeout: 10_000 });
    } finally {
      release();
      await ben.unroute(/\/api\/v1\/chats\/[^/]+\/messages\?/);
    }
  });

  it('shows a message at once that arrives while the app loads everything for the first time', async () => {
    const gate = () => {
      let open: () => void = () => undefined;
      return { opened: new Promise<void>((resolve) => (open = resolve)), open: () => open() };
    };
    const [list, page] = [gate(), gate()];
    /** Answers the second request only when the gate opens, with what the server had when it was asked. */
    const second = (held: ReturnType<typeof gate>, reads: () => void) => {
      let requests = 0;
      return async (route: Route) => {
        const isSecond = (requests += 1) === 2;
        const response = await route.fetch();
        if (isSecond) {
          reads();
          await held.opened;
        }
        await route.fulfill({ response });
      };
    };
    let pageRead = false;
    // The list of chats comes twice: at once, to be shown, and again when the device knows how far the server is. With
    // that one it begins to follow what is new. It loads the messages of the open chat again too.
    await ben.route(/\/api\/v1\/chats$/, second(list, () => undefined));
    await ben.route(/\/api\/v1\/chats\/[^/]+\/messages\?/, second(page, () => (pageRead = true)));
    try {
      await forget(ben);
      await ben.getByRole('button', { name: /^Ana Lopez/ }).click();
      await messages(ben).getByText('Just in time').waitFor({ timeout: 10_000 });
      list.open();
      await expect.poll(() => pageRead, { timeout: 15_000 }).toBe(true);
      await write(ana, 'Right at the start');
      const stored = async () => (await query<{ n: number }>(stack.ownerUrl, `select count(*)::int as n from app.messages where text = 'Right at the start'`)).rows[0]!.n;
      await expect.poll(stored, { timeout: 15_000 }).toBe(1);
      await ben.waitForTimeout(1_000);
      expect(await messages(ben).getByText('Right at the start').count()).toBe(0);
      page.open();
      // At once, and not with the next heartbeat, which can be 25 seconds away.
      await messages(ben).getByText('Right at the start').waitFor({ timeout: 5_000 });
    } finally {
      list.open();
      page.open();
      await ben.unroute(/\/api\/v1\/chats$/);
      await ben.unroute(/\/api\/v1\/chats\/[^/]+\/messages\?/);
    }
  });

  it('leaves nothing out above the loaded messages when an old one changes', async () => {
    // Sixty more messages, so a device that opens the chat now loads only the newest fifty.
    const { id, last } = (await query<{ id: string; last: number }>(stack.ownerUrl, 'select id, last_seq::int as last from app.conversations')).rows[0]!;
    await query(
      stack.ownerUrl,
      `insert into app.messages (conversation_id, seq, sender_id, client_id, text)
       select $1, $2::int + n, (select id from app.users where phone = $3), gen_random_uuid(), 'Exercise ' || n from generate_series(1, 60) n`,
      [id, last, ANA],
    );
    await query(stack.ownerUrl, 'update app.conversations set last_seq = last_seq + 60, last_message_at = now() where id = $1', [id]);
    await forget(ben);
    await ben.getByRole('button', { name: /^Ana Lopez/ }).click();
    await messages(ben).getByText('Exercise 60', { exact: true }).waitFor({ timeout: 15_000 });
    expect(await messages(ben).getByText('Exercise 10', { exact: true }).count()).toBe(0);
    // Ana's device still shows the first message; she pins it, which reaches Ben's device as a change to it.
    const first = messages(ana).getByTestId('message-bubble').filter({ hasText: /^Lesson 1:/ });
    await first.click({ button: 'right' });
    await ana.getByRole('menuitem', { name: 'Pin' }).click();
    await ben.getByText(/Pinned/).first().waitFor({ timeout: 15_000 });
    expect(await messages(ben).getByText(/^Lesson 1:/).count()).toBe(0);
    // Scrolling up brings everything in between.
    await expect
      .poll(
        async () => {
          await messages(ben).evaluate((element) => (element.scrollTop = 0));
          return messages(ben).getByText(/^Lesson 1:/).count();
        },
        { timeout: 15_000, interval: 300 },
      )
      .toBe(1);
    for (const text of ['Exercise 1', 'Exercise 10', 'Just in time', 'Third', 'One more lesson']) expect(await messages(ben).getByText(text, { exact: true }).count()).toBe(1);
  });

  it('still tells the sender at once that a message was received while its chat is not open', async () => {
    await ben.getByRole('button', { name: 'Back to chats' }).click();
    const delivered = ben.waitForRequest((request) => /\/api\/v1\/chats\/[^/]+\/delivered$/.test(request.url()), { timeout: 15_000 });
    await write(ana, 'Are you there?');
    const request = await delivered;
    expect((await request.response())!.status()).toBe(200);
  });
});
