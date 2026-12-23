import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { CSRF_HEADER, CSRF_HEADER_VALUE, REFRESH_COOKIE } from '@bedo/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHandler, CLIENT_IP_HEADER, createApiHandler } from '../src/serverless.js';
import { type IntegrationEnv, latestCode, query, setupIntegrationEnv, startApp } from './integration-env.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const SITE = 'https://bedochat.test';
const INSTANCES = 10;

/**
 * D-67: every server function instance has its own database connections, and the database's pooler accepts a fixed number
 * from all of them together (200). On 2026-12-21 a burst of requests used them up and everyone's requests failed for
 * eight minutes. Here the API's login may have only a few connections, fewer than there are instances.
 */
describe.runIf(enabled)('database connections of the server functions (D-67)', () => {
  let ctx: IntegrationEnv;
  let login: string;
  const instances: ApiHandler[] = [];
  const tokens: string[] = [];
  const cookies: string[] = [];

  /** One request to one instance, finished with its work after the response, as Netlify runs it. */
  async function call(instance: number, method: string, path: string, options: { body?: unknown; token?: string; cookie?: string } = {}): Promise<{ status: number; headers: Headers; body: unknown }> {
    const after: Array<Promise<void>> = [];
    const response = await instances[instance]!.handle(
      new Request(`${SITE}/api${path}`, {
        method,
        headers: {
          origin: SITE,
          'sec-fetch-site': 'same-origin',
          [CSRF_HEADER]: CSRF_HEADER_VALUE,
          [CLIENT_IP_HEADER]: `198.51.100.${instance + 1}`,
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(options.cookie ? { cookie: options.cookie } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      }),
      { after: (work) => void after.push(work()) },
    );
    await Promise.all(after);
    return { status: response.status, headers: response.headers, body: await response.json() };
  }

  async function signIn(phone: string, name: string): Promise<{ id: string; token: string; cookie: string }> {
    await query(ctx.ownerUrl, 'insert into app.academy_phone_list (phone, added_by) values ($1, gen_random_uuid())', [phone]);
    expect((await call(0, 'POST', '/v1/auth/otp/request', { body: { phone } })).status).toBe(200);
    const verified = await call(0, 'POST', '/v1/auth/otp/verify', { body: { phone, code: await latestCode(ctx.waabek, phone) } });
    expect(verified.status).toBe(200);
    const { accessToken, user } = verified.body as { accessToken: string; user: { id: string } };
    expect((await call(0, 'PATCH', '/v1/me', { body: { name }, token: accessToken })).status).toBe(200);
    return { id: user.id, token: accessToken, cookie: refreshCookie(verified.headers)! };
  }

  /** The sign-in cookie an answer sets, as the browser sends it back (empty when the answer takes it away). */
  const refreshCookie = (headers: Headers) => headers.getSetCookie().find((item) => item.startsWith(`${REFRESH_COOKIE}=`))?.split(';')[0];

  const allow = (connections: number) => query(process.env.TEST_DATABASE_URL!, `alter role ${login} connection limit ${connections}`);
  const open = async () => (await query<{ n: number }>(process.env.TEST_DATABASE_URL!, 'select count(*)::int as n from pg_stat_activity where usename = $1', [login])).rows[0]!.n;

  beforeAll(async () => {
    ctx = await setupIntegrationEnv();
    login = new URL(ctx.runtimeUrl).username;
    for (let index = 0; index < INSTANCES; index += 1) {
      instances.push(createApiHandler(ctx.env as unknown as Record<string, string>, (): Promise<NestFastifyApplication> => startApp(ctx.env)));
    }
    // Every instance is running before the first test (creating one needs no connection).
    await Promise.all(instances.map((_, index) => call(index, 'GET', '/health/live')));
  });

  afterAll(async () => {
    await Promise.all(instances.map((instance) => instance.close()));
    await ctx?.teardown();
  });

  it('answers every request with one connection, and leaves none open afterwards', async () => {
    await allow(1);
    const ana = await signIn('+201500670001', 'Ana');
    const ben = await signIn('+201500670002', 'Ben');
    tokens.push(ana.token, ben.token);
    cookies.push(ana.cookie, ben.cookie);
    const opened = await call(1, 'POST', '/v1/chats', { body: { userId: ben.id }, token: ana.token });
    expect(opened.status).toBe(200);
    const { id } = opened.body as { id: string };
    const sent = await call(2, 'POST', `/v1/chats/${id}/messages`, { body: { clientId: crypto.randomUUID(), text: 'One connection is enough' }, token: ana.token });
    expect(sent.status).toBe(200);
    // Other instances answer too: the ones before kept nothing open.
    for (const [index, [method, path, body]] of (
      [
        ['GET', '/v1/chats'],
        ['GET', '/v1/sync?since=0'],
        ['GET', `/v1/chats/${id}/messages?limit=50`],
        ['POST', `/v1/chats/${id}/read`, { seq: 1 }],
        ['GET', '/v1/me'],
        ['GET', '/health/ready'],
      ] as Array<[string, string, unknown?]>
    ).entries()) {
      const answer = await call(3 + index, method, path, { body, token: ben.token });
      expect(answer.status, path).toBe(200);
      await expect.poll(open, { timeout: 5_000 }).toBe(0);
    }
    // A reply in a group, from an instance that has done nothing yet: what it looks up while sending needs no second
    // connection (D-70).
    const group = (await call(1, 'POST', '/v1/groups', { body: { title: 'Class', memberIds: [ben.id] }, token: ana.token })).body as { id: string };
    const first = (await call(1, 'POST', `/v1/chats/${group.id}/messages`, { body: { clientId: crypto.randomUUID(), text: 'Any questions?' }, token: ana.token })).body as { id: string };
    const reply = await call(INSTANCES - 1, 'POST', `/v1/chats/${group.id}/messages`, { body: { clientId: crypto.randomUUID(), text: 'One', replyToId: first.id }, token: ben.token });
    expect(reply).toMatchObject({ status: 200, body: { text: 'One' } });
  });

  it('answers all requests of a burst with fewer connections than instances', async () => {
    await allow(3);
    for (let round = 0; round < 3; round += 1) {
      const answers = await Promise.all(instances.map((_, index) => call(index, 'GET', index % 2 === 0 ? '/v1/sync?since=0' : '/v1/chats', { token: tokens[index % 2]! })));
      expect(answers.map((answer) => answer.status)).toEqual(instances.map(() => 200));
    }
    await expect.poll(open, { timeout: 5_000 }).toBe(0);
  });

  it('keeps a device signed in when the database has no room just as its sign-in is renewed (D-68)', async () => {
    await allow(0);
    const failed = await call(0, 'POST', '/v1/auth/refresh', { cookie: cookies[0]! });
    expect(failed.status).toBe(503);
    // The answer does not take the sign-in cookie away: the device tries again with it.
    expect(refreshCookie(failed.headers)).toBeUndefined();
    await allow(3);
    const renewed = await call(0, 'POST', '/v1/auth/refresh', { cookie: cookies[0]! });
    expect(renewed.status).toBe(200);
    expect(refreshCookie(renewed.headers)).toMatch(/=.{20,}/);
    // A session that is really over does take it away.
    const over = await call(0, 'POST', '/v1/auth/refresh', { cookie: `${REFRESH_COOKIE}=nobody-ever-had-this-one` });
    expect(over.status).toBe(401);
    expect(refreshCookie(over.headers)).toBe(`${REFRESH_COOKIE}=`);
  });

  it('says "try again" when the database has no room for several seconds, and works again as soon as it has', async () => {
    await allow(1);
    const other = new pg.Client({ connectionString: ctx.runtimeUrl });
    await other.connect();
    try {
      const started = performance.now();
      const refused = await call(0, 'GET', '/v1/chats', { token: tokens[0]! });
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE', retryAfterSeconds: 3 } });
      expect(refused.headers.get('retry-after')).toBe('3');
      expect(performance.now() - started).toBeGreaterThan(3_000);
      // Room again while a request is still trying: it is answered as usual.
      const waiting = call(1, 'GET', '/v1/chats', { token: tokens[0]! });
      await new Promise((resolve) => setTimeout(resolve, 700));
      await other.end();
      expect((await waiting).status).toBe(200);
    } finally {
      await other.end().catch(() => undefined);
      await allow(-1);
    }
  });
});
