import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { enforceLimit, ipKey } from '../../lib/ratelimit';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '../accounts/webauthn';
import {
  AUTH_LIMIT,
  authSettings,
  clearedCookie,
  createSession,
  loadSession,
  type Principal,
  sessionCookie,
  sessionTokenOf,
  sha256Hex,
} from './service';

// Shared HTTP pieces for the auth and orgs routes: the context they add (the signed-in principal, the acting org
// member or API key), request schemas for passkey and wallet proofs, and how a session is handed back.

export type Actor = {
  orgId: string;
  memberId: string;
  role: 'owner' | 'approver' | 'buyer' | 'viewer' | 'api';
  via: 'session' | 'api_key';
  scopes: string[];
  keyId?: string;
};

export type AuthEnv = {
  Variables: Env['Variables'] & { principal?: Principal; actor?: Actor; sessionHash?: string };
};

/** Reads the session (cookie or `Authorization: Bearer kss_...`) when there is one; never refuses by itself. */
export const readSession: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const token = sessionTokenOf({
    authorization: c.req.header('authorization'),
    cookie: c.req.header('cookie'),
  });
  const principal = await loadSession(token);
  if (principal && token) {
    c.set('principal', principal);
    // a step-up proof is bound to the session that asked for it
    c.set('sessionHash', sha256Hex(token));
  }
  await next();
};

/** Sign-in and sign-up endpoints: 10 a minute per client IP (/64 for IPv6). */
export async function authLimit(c: Context<AuthEnv>): Promise<void> {
  await enforceLimit(c, 'auth', ipKey(c as unknown as Context<Env>), AUTH_LIMIT.points, AUTH_LIMIT.windowSec);
}

const JSON_TYPE = /^application\/json\s*(;|$)/i;

/**
 * The request's JSON body (null when there is none). A body must be sent as `Content-Type: application/json`: any
 * other type is refused with 415, so a cross-site form or `text/plain` POST (no CORS preflight) never reaches a
 * route. A request with no body at all reads as null.
 */
export async function rawJsonBody(c: Context): Promise<unknown> {
  const type = c.req.header('content-type') ?? '';
  if (!JSON_TYPE.test(type)) {
    if (c.req.raw.body === null && type === '') return null;
    const text = await c.req.text().catch(() => '');
    if (text === '' && type === '') return null;
    throw new AppError('VALIDATION', 'Send the body as application/json.', 415);
  }
  return c.req.json().catch(() => null);
}

/** Parses the JSON body with `schema`. `stepUp: true` leaves a top-level `stepUp` proof out (see auth/stepup.ts). */
export async function jsonBody<T>(
  c: Context,
  schema: z.ZodType<T>,
  message: string,
  opts: { stepUp?: boolean } = {},
): Promise<T> {
  let raw = await rawJsonBody(c);
  if (opts.stepUp && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const { stepUp: _proof, ...rest } = raw as Record<string, unknown>;
    raw = rest;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new AppError('VALIDATION', message);
  return parsed.data;
}

const b64u = z
  .string()
  .regex(/^[A-Za-z0-9_-]*={0,2}$/)
  .max(16_384);

export const assertionSchema = z
  .object({
    id: b64u,
    rawId: b64u,
    type: z.literal('public-key'),
    response: z.object({ clientDataJSON: b64u, authenticatorData: b64u, signature: b64u }).passthrough(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()
  .transform((v) => v as unknown as AuthenticationResponseJSON);

export const registrationSchema = z
  .object({
    id: b64u,
    rawId: b64u,
    type: z.literal('public-key'),
    response: z.object({ clientDataJSON: b64u, attestationObject: b64u }).passthrough(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough()
  .transform((v) => v as unknown as RegistrationResponseJSON);

export const Signature = z.string().regex(/^0x[0-9a-fA-F]{130}$/);
export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

/** A new member's proof of who they are: a fresh passkey, or a signed wallet sign-in message. */
export const credentialSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('passkey'), registration: registrationSchema }),
  z.object({ kind: z.literal('wallet'), message: z.string().max(4096), signature: Signature }),
]);

/** Starts a session for a principal: an HttpOnly cookie, or (bearer: true) the token in the body for API clients. */
export async function startSession(
  c: Context<AuthEnv>,
  principal: Principal,
  bearer: boolean,
): Promise<{ token?: string; expiresAt: string }> {
  const { token, expiresAt } = await createSession(principal);
  if (bearer) return { token, expiresAt: expiresAt.toISOString() };
  c.header('set-cookie', sessionCookie(token, authSettings.sessionHours() * 3600), { append: true });
  return { expiresAt: expiresAt.toISOString() };
}

export function endSessionCookie(c: Context): void {
  c.header('set-cookie', clearedCookie(), { append: true });
}
