import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { ErrorCode, ErrorEnvelope } from '@bedo/contracts';
import { isDatabaseBusy, isDatabaseClosed } from '@bedo/db/runtime';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './app-error.js';
import { RequestValidationException } from './zod-validation.pipe.js';

const CODE_BY_STATUS: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: 'VALIDATION_FAILED',
  [HttpStatus.UNAUTHORIZED]: 'UNAUTHENTICATED',
  [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
  [HttpStatus.METHOD_NOT_ALLOWED]: 'NOT_FOUND',
  [HttpStatus.CONFLICT]: 'CONFLICT',
  [HttpStatus.GONE]: 'NOT_FOUND',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'VALIDATION_FAILED',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'VALIDATION_FAILED',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'VALIDATION_FAILED',
  [HttpStatus.TOO_MANY_REQUESTS]: 'RATE_LIMITED',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'SERVICE_UNAVAILABLE',
};

const SAFE_MESSAGES: Record<ErrorCode, string> = {
  VALIDATION_FAILED: 'The request is not valid.',
  UNAUTHENTICATED: 'Authentication is required.',
  FORBIDDEN: 'You do not have permission to do this.',
  NOT_FOUND: 'Not found.',
  CONFLICT: 'The request conflicts with the current state.',
  RATE_LIMITED: 'Too many requests. Try again later.',
  SERVICE_UNAVAILABLE: 'The service is temporarily unavailable.',
  INTERNAL: 'Something went wrong.',
  OTP_INVALID: 'The code is incorrect or has expired.',
  OTP_LOCKED: 'Too many incorrect codes. Request a new code.',
  TWO_STEP_INVALID: 'The password is incorrect.',
  TWO_STEP_REQUIRED: 'Your 2-Step Verification password is required.',
  TOTP_INVALID: 'The authenticator code is incorrect.',
  SESSION_INVALID: 'Your session has ended. Sign in again.',
  ACCOUNT_DELETED: 'This account has been deleted.',
  ACCOUNT_BLOCKED: 'This account cannot be used. Contact the academy.',
  USERNAME_TAKEN: 'This username is already taken.',
  CSRF_REJECTED: 'The request was rejected.',
  SETUP_UNAVAILABLE: 'The initial setup is not available.',
  SETUP_TOKEN_INVALID: 'The setup token is incorrect.',
  RECOVERY_UNAVAILABLE: 'No Waabek key recovery is open.',
  RECOVERY_TOKEN_INVALID: 'The recovery token is incorrect.',
  RECOVERY_TOKEN_USED: 'This recovery token has already saved a key.',
  CREDENTIALS_INVALID: 'The phone number or password is incorrect.',
  PASSWORD_SETUP_INVALID: 'The phone number or password setup token is not valid.',
  PASSWORD_IS_PHONE: 'The password cannot be your phone number.',
  PASSWORD_TOO_COMMON: 'This password is too common. Choose a different one.',
  CANNOT_MESSAGE: "You can't message this user",
  USER_BLOCKED: 'Unblock this user to send messages.',
  LIMIT_REACHED: 'You have reached the limit for this.',
  FILE_INVALID: 'The file could not be accepted.',
  FEATURE_UNAVAILABLE: 'This is not available right now.',
  NOT_ALLOWED: 'You are not allowed to do this in this group.',
  GIPHY_KEY_INVALID: 'GIPHY did not accept this API key.',
};

/** Told to a client whose request found no database connection, or a closed one (Retry-After). */
const DATABASE_BUSY_RETRY_SECONDS = 3;

/**
 * Converts every error into the shared ErrorEnvelope. Messages are fixed per error code so
 * internal details (SQL, stack traces, other users' data) never reach a client.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(caught: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') {
      throw caught;
    }
    // D-67: no database connection could be had for several seconds. Nothing was changed: the app tries again.
    // D-76: the same goes for a database that is closed while the site moves to another one.
    const busy = isDatabaseBusy(caught) || isDatabaseClosed(caught);
    const exception = busy ? new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'SERVICE_UNAVAILABLE', DATABASE_BUSY_RETRY_SECONDS) : caught;
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    if (exception instanceof HttpException) {
      status = exception.getStatus();
    } else if (isFastifyClientError(exception)) {
      status = exception.statusCode;
    }
    const code: ErrorCode =
      exception instanceof AppError
        ? exception.code
        : (CODE_BY_STATUS[status] ?? (status >= 500 ? 'INTERNAL' : 'VALIDATION_FAILED'));

    if (busy) {
      this.logger.error(`The database had no connection for ${request.method} ${request.url} [${request.id}]: ${(caught as Error).message}`);
    } else if (status >= 500) {
      this.logger.error(
        `Unhandled error on ${request.method} ${request.url} [${request.id}]`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    const body: ErrorEnvelope = {
      error: {
        code,
        message: SAFE_MESSAGES[code],
        requestId: String(request.id),
        ...(exception instanceof RequestValidationException ? { fields: exception.fields } : {}),
        ...(exception instanceof AppError && exception.retryAfterSeconds
          ? { retryAfterSeconds: exception.retryAfterSeconds }
          : {}),
      },
    };
    if (exception instanceof AppError && exception.retryAfterSeconds) {
      void reply.header('retry-after', String(exception.retryAfterSeconds));
    }
    void reply.status(status).send(body);
  }
}

function isFastifyClientError(error: unknown): error is { statusCode: number } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof (error as { statusCode: unknown }).statusCode === 'number' &&
    (error as { statusCode: number }).statusCode >= 400 &&
    (error as { statusCode: number }).statusCode < 500
  );
}
