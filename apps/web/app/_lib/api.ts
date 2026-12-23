import { refreshSession, setTransport } from '@bedo/api-client';
import { API_BASE_PATH, type AuthenticatedResponse, CSRF_HEADER, CSRF_HEADER_VALUE, type ErrorCode, type ErrorEnvelope } from '@bedo/contracts';

/** An error answer from the API (or a network failure, code NETWORK). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | 'NETWORK',
    message: string,
    readonly retryAfterSeconds?: number,
    readonly fields?: Array<{ path: string; message: string }>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** A failure that may be gone in a moment: no connection, too many requests at once, or a busy or restarting server. */
export function isTemporary(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 'NETWORK' || error.status === 429 || error.status >= 500);
}

const unreachable = () => new ApiError(0, 'NETWORK', 'Cannot reach Bedo Family. Check your connection.');

/**
 * A request that others wait for (D-67). Without an answer in time it is given up and counts as a lost connection, so
 * one request that never ends (a phone that changed networks) does not hold up those after it.
 */
export async function answeredWithin<T>(ms: number, request: (options: { signal: AbortSignal }) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(unreachable());
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([request({ signal: controller.signal }), late]);
  } finally {
    clearTimeout(timer);
  }
}

export type SignedOutReason = 'signed_out' | 'account_deleted' | 'account_blocked' | 'session_ended';

/** D-36: the API is served by this same site at /api (https://bedochat.com/api). */
const API_URL = API_BASE_PATH;

/** Path prefixes of requests that need the signed-in user's access token (Phase 3 added messaging, D-36 realtime, Phase 4 files, stickers and GIFs). */
const USER_ROUTES = ['/v1/me', '/v1/chats', '/v1/messages', '/v1/users', '/v1/folders', '/v1/reports', '/v1/sync', '/v1/realtime', '/v1/files', '/v1/stickers', '/v1/gifs', '/v1/groups', '/v1/invites', '/v1/channels', '/v1/scheduled', '/v1/search', '/v1/comments'];
const isUserRoute = (path: string) => USER_ROUTES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`));

/**
 * D-70: a renewal without an answer after this long is given up, because every other request waits for it. Sooner than
 * the minute in which the server takes the same token again for the same device (ROTATION_GRACE_MS): an answer that
 * comes even later could put an older token in place of a newer one.
 */
const RENEWAL_LIMIT_MS = 15_000;

/** Answers to a refresh that mean the session has really ended (anything else may be temporary). */
const SESSION_OVER = new Set<string>(['UNAUTHENTICATED', 'SESSION_INVALID', 'ACCOUNT_DELETED', 'ACCOUNT_BLOCKED']);

/**
 * The web app's transport for the generated API client (@bedo/api-client). The access token lives only in
 * memory (never in storage); the refresh token is an httpOnly cookie the browser sends to /v1/auth only.
 * Every request carries the CSRF header.
 */
class Session {
  private accessToken: string | null = null;
  /** When the access token runs out, by the device's clock (which goes on while the phone sleeps). */
  private accessTokenEnds = 0;
  private refreshing: Promise<AuthenticatedResponse> | null = null;
  /** The account this page works for: the one it shows, from this device's storage or from the first answer on. */
  private userId: string | null = null;
  private signedOutListener: ((reason: SignedOutReason) => void) | null = null;
  private otherAccountListener: (() => void) | null = null;

  onSignedOut(listener: ((reason: SignedOutReason) => void) | null): void {
    this.signedOutListener = listener;
  }

  /** Another account has signed in on this browser, in another tab: this page still shows the one before. */
  onOtherAccount(listener: (() => void) | null): void {
    this.otherAccountListener = listener;
  }

  /** The page shows an account kept on this device, before the server has said whose session this browser has. */
  shows(userId: string): void {
    this.userId ??= userId;
  }

  setSession(response: AuthenticatedResponse): void {
    this.userId = response.user.id;
    this.accessToken = response.accessToken;
    // A little early, so it does not run out on its way to the server.
    this.accessTokenEnds = Date.now() + response.accessTokenExpiresIn * 950;
  }

  clear(): void {
    this.userId = null;
    this.accessToken = null;
  }

  async send<T>(path: string, init: RequestInit): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set(CSRF_HEADER, CSRF_HEADER_VALUE);
    if (this.accessToken && isUserRoute(path)) {
      headers.set('authorization', `Bearer ${this.accessToken}`);
    }
    let response: Response;
    try {
      response = await fetch(`${API_URL}${path}`, { ...init, headers, credentials: 'include', cache: 'no-store' });
    } catch {
      throw unreachable();
    }
    if (response.ok) {
      try {
        return (await response.json()) as T;
      } catch {
        // The connection was lost in the middle of the answer (or something else on the way answered instead).
        throw unreachable();
      }
    }
    const error = ((await response.json().catch(() => null)) as ErrorEnvelope | null)?.error;
    throw new ApiError(response.status, error?.code ?? 'INTERNAL', error?.message ?? 'Request failed', error?.retryAfterSeconds, error?.fields);
  }

  /** Exchanges the refresh cookie for a new access token. Concurrent callers share one request. */
  refresh(): Promise<AuthenticatedResponse> {
    this.refreshing ??= answeredWithin(RENEWAL_LIMIT_MS, (options) => refreshSession(options))
      .then((response) => {
        if (this.userId && this.userId !== response.user.id) {
          // The cookie belongs to the whole browser. Nothing of this page (a message still waiting) goes on in the name
          // of the other account (D-70).
          this.otherAccountListener?.();
          throw unreachable();
        }
        this.setSession(response);
        return response;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  private signedOut(error: ApiError): never {
    this.clear();
    const reason: SignedOutReason =
      error.code === 'ACCOUNT_DELETED' ? 'account_deleted' : error.code === 'ACCOUNT_BLOCKED' ? 'account_blocked' : 'session_ended';
    this.signedOutListener?.(reason);
    throw error;
  }

  /**
   * Signed-in requests: an access token that has run out is exchanged first; one the server refuses is exchanged once
   * and the request tried again. If the session is over, it ends here too.
   */
  async transport<T>(path: string, init: RequestInit): Promise<T> {
    if (!isUserRoute(path)) {
      return this.send<T>(path, init);
    }
    let used: string | null = null;
    try {
      if (!this.accessToken || Date.now() >= this.accessTokenEnds) await this.refresh();
      used = this.accessToken;
      return await this.send<T>(path, init);
    } catch (caught) {
      if (!(caught instanceof ApiError)) throw caught;
      if (caught.code === 'ACCOUNT_DELETED' || caught.code === 'ACCOUNT_BLOCKED' || caught.code === 'SESSION_INVALID') {
        this.signedOut(caught);
      }
      if (caught.code !== 'UNAUTHENTICATED') throw caught;
      try {
        // D-68: when several requests are refused together, the first one exchanges the token for all of them. Doing it
        // again for the others would use up the new one at once, and a phone that then loses the answers (the app is
        // closed) is left with a token two steps behind, which looks like a stolen one and ends the session.
        if (this.accessToken === used) await this.refresh();
      } catch (refreshError) {
        // Only an answer that the session is over ends it. A network failure, a busy or failing server (5xx, 429) is
        // passed on and the next request tries again, so a moment without signal never signs the user out (or wipes
        // the messages kept on this device, including those not sent yet).
        if (refreshError instanceof ApiError && !SESSION_OVER.has(refreshError.code)) throw refreshError;
        this.signedOut(refreshError instanceof ApiError ? refreshError : caught);
      }
      try {
        return await this.send<T>(path, init);
      } catch (retryError) {
        if (retryError instanceof ApiError && ['UNAUTHENTICATED', 'ACCOUNT_DELETED', 'ACCOUNT_BLOCKED'].includes(retryError.code)) {
          this.signedOut(retryError);
        }
        throw retryError;
      }
    }
  }
}

export const session = new Session();
setTransport((path, init) => session.transport(path, init));

function formatWait(seconds: number): string {
  if (seconds < 60) {
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** A sentence for the user describing what went wrong. */
export function errorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return 'Something went wrong. Try again.';
  }
  switch (error.code) {
    case 'NETWORK':
      return error.message;
    case 'RATE_LIMITED':
      return error.retryAfterSeconds ? `Too many attempts. Try again in ${formatWait(error.retryAfterSeconds)}.` : 'Too many attempts. Try again later.';
    case 'OTP_INVALID':
      return 'The code is incorrect or has expired.';
    case 'OTP_LOCKED':
      return 'Too many incorrect codes. Request a new code.';
    case 'TWO_STEP_INVALID':
      return 'Incorrect password.';
    case 'TWO_STEP_REQUIRED':
      return 'Enter your 2-Step Verification password.';
    case 'ACCOUNT_DELETED':
      return 'This account has been deleted.';
    case 'ACCOUNT_BLOCKED':
      return 'This account is blocked. Contact the academy.';
    case 'USERNAME_TAKEN':
      return 'This username is already taken.';
    case 'SERVICE_UNAVAILABLE':
      return 'This is temporarily unavailable. Try again later.';
    case 'CONFLICT':
      return 'This has already been done.';
    case 'CANNOT_MESSAGE':
      return "You can't message this user";
    case 'USER_BLOCKED':
      return 'Unblock this user to send messages.';
    case 'LIMIT_REACHED':
      return 'You have reached the limit for this.';
    case 'FILE_INVALID':
      return 'This file could not be sent. Check its type and size.';
    case 'FEATURE_UNAVAILABLE':
      return 'This is not available right now.';
    case 'NOT_ALLOWED':
      return 'The group admins do not allow this.';
    case 'NOT_FOUND':
      return 'This is no longer available.';
    case 'VALIDATION_FAILED':
      return error.fields?.[0]?.message ? `Please check the details: ${error.fields[0].message}.` : 'Please check the details and try again.';
    default:
      return 'Something went wrong. Try again.';
  }
}

/** A short, readable device name sent with sign-in, e.g. "Chrome on Windows". */
export function browserDeviceName(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const system = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'unknown system';
  return `${browser} on ${system}`;
}
