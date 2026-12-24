import { readFileSync } from 'node:fs';
import { CSRF_HEADER, CSRF_HEADER_VALUE, REFRESH_COOKIE } from '@bedo/contracts';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHandler, type ApiRequestOptions, CLIENT_IP_HEADER, createApiHandler } from '../src/serverless.js';
import { adminClient, createTestAdmin } from './admin-helpers.js';
import { type IntegrationEnv, latestCode, query, setupIntegrationEnv, startApp } from './integration-env.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const SITE = 'https://bedochat.test';

/**
 * D-76: the site moves to another database by taking the API's rights in this one away. From then on the API does
 * nothing here, and says so to the site's route, which passes the same request on.
 */
describe.runIf(enabled)('a database that is closed because the site moves (D-76)', () => {
  let ctx: IntegrationEnv;
  let app: NestFastifyApplication;
  let api: ApiHandler;
  let login: string;
  let token: string;
  let cookie: string;
  let chat: string;

  const moved = vi.fn(
    async (request: Request, _why: 'closed' | 'unreachable'): Promise<Response | null> => new Response(JSON.stringify({ by: 'the server', method: request.method, url: request.url, body: await request.text() }), { status: 201 }),
  );

  async function call(method: string, path: string, { body, signedIn = true, passOn = false }: { body?: unknown; signedIn?: boolean; passOn?: boolean } = {}) {
    const after: Array<Promise<void>> = [];
    const response = await api.handle(
      new Request(`${SITE}/api${path}`, {
        method,
        headers: {
          origin: SITE,
          'sec-fetch-site': 'same-origin',
          [CSRF_HEADER]: CSRF_HEADER_VALUE,
          [CLIENT_IP_HEADER]: '198.51.100.7',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(signedIn ? { authorization: `Bearer ${token}`, cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { after: (work) => void after.push(work()), ...(passOn ? { moved } : {}) },
    );
    await Promise.all(after);
    return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, unknown> };
  }

  const admin = (sql: string) => query(process.env.TEST_DATABASE_URL!, sql);
  const rows = async () => (await query<{ count: number }>(ctx.ownerUrl, `select ((select count(*) from app.messages) + (select count(*) from app.users) + (select count(*) from app.ephemeral))::int as count`)).rows[0]!.count;

  beforeAll(async () => {
    ctx = await setupIntegrationEnv();
    login = new URL(ctx.runtimeUrl).username;
    api = createApiHandler(ctx.env as unknown as Record<string, string>, async () => (app = await startApp(ctx.env)));
    const people: string[] = [];
    for (const phone of ['+201500760002', '+201500760001']) {
      await query(ctx.ownerUrl, 'insert into app.academy_phone_list (phone, added_by) values ($1, gen_random_uuid())', [phone]);
      expect((await call('POST', '/v1/auth/otp/request', { body: { phone }, signedIn: false })).status).toBe(200);
      const verified = await call('POST', '/v1/auth/otp/verify', { body: { phone, code: await latestCode(ctx.waabek, phone) }, signedIn: false });
      ({ accessToken: token } = verified.body as { accessToken: string });
      cookie = verified.headers.getSetCookie().find((item) => item.startsWith(`${REFRESH_COOKIE}=`))!.split(';')[0]!;
      people.push((verified.body as { user: { id: string } }).user.id);
      expect((await call('PATCH', '/v1/me', { body: { name: 'Ana' } })).status).toBe(200);
    }
    chat = ((await call('POST', '/v1/chats', { body: { userId: people[0] } })).body as { id: string }).id;
    cookie = `${cookie}; ${(await adminClient(app, await createTestAdmin(ctx, app, 'super_admin'))).cookie}`;
  });

  afterAll(async () => {
    await api?.close();
    await ctx?.teardown();
  });

  const REQUESTS = (newcomer = '+201500760003'): Array<[string, string, unknown?]> => [
    ['GET', '/v1/me'],
    ['GET', '/v1/chats'],
    ['GET', '/v1/sync?since=0'],
    ['POST', `/v1/chats/${chat}/messages`, { clientId: crypto.randomUUID(), text: 'مرحبا' }],
    ['POST', `/v1/chats/${chat}/read`, { seq: 1 }],
    ['POST', '/v1/auth/refresh'],
    ['POST', '/v1/auth/otp/request', { phone: newcomer }],
    ['GET', '/v1/stickers'],
    ['GET', '/health/ready'],
  ];

  it('answers by itself, and asks nobody else, as long as its database is open', async () => {
    for (const [method, path, body] of REQUESTS()) {
      const answer = await call(method, path, { body, passOn: true });
      expect(answer.status, path).toBeLessThan(400);
      if (path === '/v1/auth/refresh') {
        ({ accessToken: token } = answer.body as { accessToken: string });
        cookie = cookie.replace(/^[^;]+/, answer.headers.getSetCookie().find((item) => item.startsWith(`${REFRESH_COOKIE}=`))!.split(';')[0]!);
      }
    }
    expect(moved).not.toHaveBeenCalled();
  });

  it('passes every request on, whole and once, when its database is closed, and does nothing here', async () => {
    await admin(`revoke bedo_runtime from ${login}`);
    await query(process.env.TEST_DATABASE_URL!, 'select pg_terminate_backend(pid, 5000) from pg_stat_activity where usename = $1', [login]);
    const before = await rows();
    for (const [method, path, body] of REQUESTS()) {
      moved.mockClear();
      const answer = await call(method, path, { body, passOn: true });
      expect(moved, path).toHaveBeenCalledTimes(1);
      expect(answer, path).toMatchObject({ status: 201, body: { by: 'the server', method, url: `${SITE}/api${path}`, body: body === undefined ? '' : JSON.stringify(body) } });
      const [{ headers: passed }, why] = moved.mock.calls[0]!;
      expect(why).toBe('closed');
      expect([passed.get('authorization'), passed.get('cookie'), passed.get(CLIENT_IP_HEADER), passed.get(CSRF_HEADER)]).toEqual([`Bearer ${token}`, cookie, '198.51.100.7', CSRF_HEADER_VALUE]);
    }
    expect(await rows()).toBe(before);
  });

  it('does so for every route there is', async () => {
    const { paths } = JSON.parse(readFileSync(new URL('../openapi/openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, unknown>> };
    const answeredHere: string[] = [];
    let count = 0;
    for (const [path, methods] of Object.entries(paths)) {
      for (const method of Object.keys(methods).map((name) => name.toUpperCase())) {
        moved.mockClear();
        const { status } = await call(method, path.replace(/\{[^}]+\}/g, () => crypto.randomUUID()), { body: method === 'GET' || method === 'DELETE' ? undefined : {}, passOn: true });
        count += 1;
        // A request that is wrong in itself is refused before anything is looked up.
        if (moved.mock.calls.length === 0 && status !== 400) answeredHere.push(`${method} ${path} ${status}`);
      }
    }
    expect(count).toBeGreaterThan(180);
    // What needs no database: that this API runs, the key for notifications (here the tests' own), and refusals of
    // machines that show no key.
    expect(answeredHere).toEqual(['GET /health/live 200', 'GET /v1/push/config 200', 'POST /v1/internal/dispatch 404', 'POST /v1/internal/copies/next 404']);
  });

  it('is only "temporarily unavailable" for a site that knows no other one, and signs nobody out', async () => {
    for (const [method, path, body] of REQUESTS()) {
      const answer = await call(method, path, { body });
      expect(answer.status, path).toBe(503);
      expect(answer.headers.getSetCookie(), path).toEqual([]);
      if (path !== '/health/ready') {
        expect(answer.body.error, path).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryAfterSeconds: 3 });
        expect(answer.headers.get('retry-after')).toBe('3');
      }
    }
    // What needs no database is answered as always.
    moved.mockClear();
    expect((await call('GET', '/health/live', { passOn: true })).status).toBe(200);
    expect(moved).not.toHaveBeenCalled();
  });

  it('answers by itself again as soon as its database is open again', async () => {
    await admin(`grant bedo_runtime to ${login}`);
    moved.mockClear();
    for (const [method, path, body] of REQUESTS('+201500760004')) expect((await call(method, path, { body, passOn: true })).status, path).toBeLessThan(400);
    expect(moved).not.toHaveBeenCalled();
  });

  it('passes a request on when its database cannot be reached at all, and answers by itself when nobody takes it', async () => {
    // Nothing listens there, as when the old database is gone after the move.
    const env = { ...ctx.env, DATABASE_URL: 'postgresql://nobody:x@127.0.0.1:1/nothing' };
    const lost = createApiHandler(env as unknown as Record<string, string>, () => startApp(env));
    const ask = (path: string, options: ApiRequestOptions) => lost.handle(new Request(`${SITE}/api${path}`, { headers: { authorization: `Bearer ${token}`, cookie } }), options);
    try {
      moved.mockClear();
      const [taken, refused, live] = await Promise.all([ask('/v1/me', { moved }), ask('/v1/chats', { moved: async () => null }), ask('/health/live', { moved })]);
      expect([taken.status, refused.status, live.status]).toEqual([201, 503, 200]);
      expect(await taken.json()).toMatchObject({ by: 'the server', url: `${SITE}/api/v1/me` });
      expect(await refused.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE', retryAfterSeconds: 3 } });
      expect(moved).toHaveBeenCalledTimes(1);
      expect(moved.mock.calls[0]![1]).toBe('unreachable');
    } finally {
      await lost.close();
    }
  }, 30_000);

  describe('when nobody is there to pass a request on to', () => {
    let copy: string;
    const owner = (sql: string) => query<{ state: string }>(ctx.ownerUrl, sql);
    const state = async () => (await owner('select state from bedo_move.state()')).rows[0]!.state;
    const close = async () => {
      await owner('select bedo_move.close(30, gen_random_uuid())');
      await owner('select bedo_move.end_sessions()');
    };
    const timeIsOver = () => owner(`select bedo_move.note(obj_description('bedo_move'::regnamespace)::jsonb || '{"until":"2026-01-01T00:00:00Z"}')`);
    const busy = async () => {
      moved.mockResolvedValueOnce(null);
      const answer = await call('GET', '/v1/me', { passOn: true });
      expect(answer).toMatchObject({ status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE', retryAfterSeconds: 3 } } });
    };

    beforeAll(() => {
      copy = `${login}_copy`;
    });

    afterAll(async () => {
      await query(ctx.ownerUrl, 'drop schema if exists bedo_move cascade');
      await admin(`drop role if exists ${copy}`);
    });

    it('is only busy, also in a database that knows of no move', async () => {
      await admin(`revoke bedo_runtime from ${login}`);
      await busy();
      await admin(`grant bedo_runtime to ${login}`);
    });

    it('waits for the server until the time for the move is over, and then opens its database and answers itself', async () => {
      const functions = readFileSync(new URL('../../../docs/owner-sql/site-move-functions.sql', import.meta.url), 'utf8');
      await admin(`create role ${copy}`);
      await owner(functions.replaceAll('bedo_api', login).replaceAll('bedo_copy', copy));
      await close();
      await busy();
      expect(await state()).toBe('closing');
      await timeIsOver();
      // The server does answer, only late.
      expect((await call('GET', '/v1/me', { passOn: true })).status).toBe(201);
      expect(await state()).toBe('closing');
      moved.mockClear();
      moved.mockResolvedValue(null);
      for (const [method, path, body] of REQUESTS('+201500760005')) expect((await call(method, path, { body, passOn: true })).status, path).toBeLessThan(400);
      expect(moved).toHaveBeenCalledTimes(1);
      expect(await state()).toBe('open');
    });

    it('does not open a database that is not the newest one any more', async () => {
      await owner('select bedo_move.close(30, gen_random_uuid())');
      await owner(`select bedo_move.confirm((select turn from bedo_move.state()))`);
      await owner('select bedo_move.end_sessions()');
      await busy();
      await busy();
      expect(await state()).toBe('closed');
      await owner('select bedo_move.open(true)');
    });
  });
});
