import 'reflect-metadata';
import type { OutgoingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type ApiEnv, apiEnvSchema, EnvValidationError, loadEnv } from '@bedo/config';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.js';
import { visitorBehindCloudflare } from './common/cloudflare.js';
import { DatabaseService } from './database/database.service.js';
import { DeferredTasks } from './runtime/deferred-tasks.service.js';
import { ScheduledService } from './messaging/scheduled.service.js';
import { MaintenanceService } from './runtime/maintenance.service.js';
import { API_PUBLIC_PATH, FORWARDED_PROTO_HEADER } from './security/csrf.js';

/**
 * The API inside the website (D-36). The Next.js route app/api/[[...path]] hands every request under /api to
 * handleApiRequest(): the API application (NestJS on Fastify) is created once per server instance, never
 * listens on a port, and answers each request in the same process. Nothing runs between requests: work that
 * must not delay the response (one-time codes, push, realtime signals, housekeeping) is returned as a promise
 * for the platform to finish after the response (Next.js after(), Netlify waitUntil).
 */

interface ApiRuntime {
  app: NestFastifyApplication;
  fastify: FastifyInstance;
  deferred: DeferredTasks;
  maintenance: MaintenanceService;
  scheduled: ScheduledService;
  database: DatabaseService;
  /** Requests this instance is answering, including their work after the response. */
  active: number;
}

export interface ApiRequestOptions {
  /**
   * Runs work after the response has been sent, keeping the invocation alive until it ends (Next.js after(),
   * Netlify waitUntil). Without it the work runs before the response is returned.
   */
  after?: (work: () => Promise<void>) => void;
  /**
   * D-76: answers a request that found this API's database closed, because the site moves or has moved to another one,
   * or that did not reach it at all. null: nobody there takes it. If the move was given up, this API opens its database
   * again then, and answers itself. Without this such a request is answered with "temporarily unavailable".
   */
  moved?: (request: Request, why: 'closed' | 'unreachable') => Promise<Response | null>;
}

export interface ApiHandler {
  handle(request: Request, options?: ApiRequestOptions): Promise<Response>;
  /** Builds the application now, and not only with the first request (server/program.ts). */
  start(): Promise<void>;
  /** Waits for work after responses, then closes the application (tests, scripts, server/program.ts). */
  close(): Promise<void>;
}

export interface ApiHandlerOptions {
  /** D-73: a program that runs all the time keeps its database connections from one request to the next. */
  keepConnections?: boolean;
}

/**
 * Header Netlify sets on every request to the client's address as it connected to Netlify's edge. Netlify
 * replaces any value the client sent, so it is the address the per-address limits count against.
 */
export const CLIENT_IP_HEADER = 'x-nf-client-connection-ip';
/** Used when no client address is known (local runs): every such request shares one budget. */
const UNKNOWN_CLIENT_IP = '0.0.0.0';

/** Headers that describe one hop of a connection and must not be passed on. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host', 'content-length']);

function boot(app: NestFastifyApplication): ApiRuntime {
  return {
    app,
    fastify: app.getHttpAdapter().getInstance(),
    deferred: app.get(DeferredTasks),
    maintenance: app.get(MaintenanceService),
    scheduled: app.get(ScheduledService),
    database: app.get(DatabaseService),
    active: 0,
  };
}

export function errorResponse(status: number, code: string, message: string, retryAfterSeconds?: number): Response {
  return new Response(JSON.stringify({ error: { code, message, requestId: crypto.randomUUID(), ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(retryAfterSeconds ? { 'retry-after': String(retryAfterSeconds) } : {}),
    },
  });
}

let warnedNoClientIp = false;

/**
 * The client's address for this request: Netlify's header when it holds an IP address, or the visitor Cloudflare names
 * when the connection comes from its proxy (D-69).
 */
export function clientIp(request: Request): string {
  const value = request.headers.get(CLIENT_IP_HEADER)?.trim();
  if (value && isIP(value)) {
    return visitorBehindCloudflare(value, request.headers) ?? value;
  }
  if (!warnedNoClientIp && process.env.NODE_ENV === 'production') {
    // On Netlify the header is always there; without it every visitor would share one per-address budget.
    warnedNoClientIp = true;
    new Logger('Api').warn(`No client address in ${CLIENT_IP_HEADER}: per-address limits are shared by every such request`);
  }
  return UNKNOWN_CLIENT_IP;
}

/**
 * An API handler for one environment. The application is created on the first request and kept for the next
 * ones; if it fails to start (wrong configuration), the next request tries again.
 */
export function createApiHandler(
  source: Record<string, string | undefined> = process.env,
  /** Builds the application (tests pass one with stand-ins for Waabek, Web Push and Realtime). */
  createApplication: (env: ApiEnv) => Promise<NestFastifyApplication> = (env) => createApp(env),
  { keepConnections = false }: ApiHandlerOptions = {},
): ApiHandler {
  let runtime: Promise<ApiRuntime> | null = null;
  const getRuntime = (): Promise<ApiRuntime> => {
    runtime ??= (async () => boot(await createApplication(loadEnv(apiEnvSchema, source))))().catch((error: unknown) => {
      runtime = null;
      throw error;
    });
    return runtime;
  };
  return {
    handle: (request, options = {}) => answer(getRuntime, request, options, keepConnections),
    async start() {
      await getRuntime();
    },
    async close() {
      const current = await runtime?.catch(() => null);
      runtime = null;
      if (current) {
        await current.deferred.drain();
        await current.app.close();
      }
    },
  };
}

let defaultHandler: ApiHandler | null = null;

/**
 * Answers one API request with the API configured from process.env. `request.url` is the public URL, e.g.
 * https://bedochat.com/api/v1/auth/otp/request.
 */
export function handleApiRequest(request: Request, options: ApiRequestOptions = {}): Promise<Response> {
  defaultHandler ??= createApiHandler(process.env);
  return defaultHandler.handle(request, options);
}

async function answer(getRuntime: () => Promise<ApiRuntime>, request: Request, options: ApiRequestOptions, keepConnections: boolean): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== API_PUBLIC_PATH && !url.pathname.startsWith(`${API_PUBLIC_PATH}/`)) {
    return errorResponse(404, 'NOT_FOUND', 'Not found.');
  }
  let api: ApiRuntime;
  try {
    api = await getRuntime();
  } catch (error) {
    // The configuration is wrong or the application failed to start: named in the logs, never in the response.
    const detail = error instanceof EnvValidationError || error instanceof Error ? error.message : String(error);
    new Logger('Api').error(`The API could not start: ${detail}`);
    return errorResponse(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable. Try again shortly.');
  }

  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name)) {
      headers[name] = value;
    }
  });
  // The site's own host, as the browser addressed it (the Host header; the URL only when there is none): what
  // the same-origin check compares the browser's Origin with.
  headers.host = request.headers.get('host') ?? url.host;
  headers[FORWARDED_PROTO_HEADER] = url.protocol === 'https:' ? 'https' : 'http';
  const method = request.method.toUpperCase();
  const payload = method === 'GET' || method === 'HEAD' ? undefined : Buffer.from(await request.arrayBuffer());

  // After the response: the work it left to do, then the database connections are closed (D-67). The instance is paused
  // until its next request, and what it left open would count against the database's limit all that time.
  const finish = async (background: (() => Promise<void>) | null): Promise<void> => {
    try {
      await background?.();
    } finally {
      api.active -= 1;
      if (api.active === 0 && !keepConnections) {
        await api.database.closeIdle().catch((error: unknown) => new Logger('Api').warn(`Database connections could not be closed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
  };
  api.active += 1;
  const answerHere = () =>
    api.deferred.runRequest(async () => {
      api.maintenance.poke();
      // Phase 6: scheduled messages that are due go out after this response (between the scheduled function's runs).
      api.scheduled.poke();
      return api.fastify.inject({
        method: method as 'GET',
        url: `${url.pathname.slice(API_PUBLIC_PATH.length) || '/'}${url.search}`,
        headers,
        payload,
        remoteAddress: clientIp(request),
      });
    });
  let background: (() => Promise<void>) | null = null;
  let response: Response | null = null;
  try {
    let answered = await answerHere();
    if ((answered.database === 'closed' || answered.database === 'unreachable') && options.moved) {
      // Nothing of it was done here, and what it left for later would only fail. (One that had done a part when the
      // database was closed is not done a second time: the other API answers "busy" as long as the site moves.)
      response = await options.moved(new Request(request.url, { method, headers: request.headers, body: payload && new Uint8Array(payload) }), answered.database);
      if (!response && answered.database === 'closed' && (await api.database.openIfAbandoned())) answered = await answerHere();
    }
    if (!response) {
      background = answered.background;
      response = webResponse(method, answered.result);
    }
  } catch (error) {
    await finish(background);
    throw error;
  }
  if (options.after) {
    options.after(() => finish(background));
  } else {
    await finish(background);
  }
  return response;
}

/** The API's answer as the website's route returns it. */
function webResponse(method: string, result: { statusCode: number; headers: OutgoingHttpHeaders; rawPayload: Buffer }): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(result.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      headers.append(name, String(item));
    }
  }
  const empty = method === 'HEAD' || result.statusCode === 204 || result.statusCode === 304;
  return new Response(empty ? null : new Uint8Array(result.rawPayload), { status: result.statusCode, headers });
}
