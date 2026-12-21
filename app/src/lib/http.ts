import { randomUUID } from 'node:crypto';
import type { Context, ErrorHandler, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { AppError, type ErrorCode, toHttp } from './errors';
import { logger } from './logger';

export type SessionInfo = { address: string; freshUntil: number };

export type Env = {
  Variables: {
    user?: { address: string };
    session?: SessionInfo;
    requestId: string;
  };
};

export const requestId: MiddlewareHandler<Env> = async (c, next) => {
  const incoming = c.req.header('x-request-id');
  const id = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  c.set('requestId', id);
  c.header('x-request-id', id);
  await next();
};

/** App-level onError: renders the dashboard `{ error: { code, message, details } }` shape. */
export const jsonError: ErrorHandler<Env> = (err, c) => {
  let mapped = toHttp(err);
  if (err instanceof HTTPException) {
    const code: ErrorCode =
      err.status === 401 ? 'UNAUTHENTICATED' : err.status === 404 ? 'NOT_FOUND' : 'VALIDATION';
    mapped = toHttp(err.status < 500 ? new AppError(code, err.message, err.status) : err);
  }
  // load shedding (velocity CapacityShed): 503 with Retry-After, logged where it is decided
  const retryAfterSec = (err as { retryAfterSec?: unknown }).retryAfterSec;
  if (err instanceof AppError && typeof retryAfterSec === 'number' && retryAfterSec > 0) {
    c.header('retry-after', String(Math.ceil(retryAfterSec)));
  } else if (mapped.status >= 500) {
    logger.error({ err, requestId: c.get('requestId') }, 'unhandled request error');
  }
  return c.json(mapped.body, mapped.status as 400);
};

export const notFound = (c: Context<Env>) =>
  c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404);
