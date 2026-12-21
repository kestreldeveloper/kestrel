import { Hono } from 'hono';
import { z } from 'zod';
import { config } from '../../config';
import type { Env } from '../../lib/http';
import {
  type AuthEnv,
  assertionSchema,
  authLimit,
  endSessionCookie,
  jsonBody,
  readSession,
  Signature,
  startSession,
} from './http';
import {
  createSiweNonce,
  loginWithPasskey,
  loginWithWallet,
  membershipsOf,
  passkeyLoginOptions,
  passkeyRegistrationOptions,
  revokeSession,
  SIWE_STATEMENT,
  sessionTokenOf,
} from './service';

// /v1/auth: passkey and wallet sign-in for organization members. Every endpoint is no-store; the sign-in endpoints
// are rate limited per IP.

const LabelBody = z.object({ label: z.string().max(64).default('') }).default({ label: '' });
const LoginOptionsBody = z
  .object({
    credentialId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{16,512}$/)
      .optional(),
  })
  .default({});
const PasskeyLogin = z.object({ assertion: assertionSchema, bearer: z.boolean().default(false) });
const WalletLogin = z.object({
  message: z.string().max(4096),
  signature: Signature,
  bearer: z.boolean().default(false),
});

export function authRoutes(app: Hono<Env>): void {
  const r = new Hono<AuthEnv>();
  r.use('/v1/auth/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });

  r.post('/v1/auth/passkey/register-options', async (c) => {
    await authLimit(c);
    const b = await jsonBody(c, LabelBody, 'Invalid passkey request.');
    return c.json(await passkeyRegistrationOptions(b.label));
  });

  r.post('/v1/auth/passkey/login-options', async (c) => {
    await authLimit(c);
    const b = await jsonBody(c, LoginOptionsBody, 'Invalid sign-in request.');
    return c.json(await passkeyLoginOptions(b.credentialId ? [b.credentialId] : []));
  });

  r.post('/v1/auth/passkey/login', async (c) => {
    await authLimit(c);
    const b = await jsonBody(c, PasskeyLogin, 'Send the passkey response.');
    const principal = await loginWithPasskey(b.assertion);
    const session = await startSession(c, principal, b.bearer);
    return c.json({ ...session, principal, memberships: await membershipsOf(principal) });
  });

  r.post('/v1/auth/wallet/nonce', async (c) => {
    await authLimit(c);
    return c.json({ nonce: await createSiweNonce(), statement: SIWE_STATEMENT, chainId: config.CHAIN_ID });
  });

  r.post('/v1/auth/wallet/login', async (c) => {
    await authLimit(c);
    const b = await jsonBody(c, WalletLogin, 'Send the signed sign-in message.');
    const principal = await loginWithWallet(b.message, b.signature as `0x${string}`);
    const session = await startSession(c, principal, b.bearer);
    return c.json({ ...session, principal, memberships: await membershipsOf(principal) });
  });

  r.post('/v1/auth/logout', async (c) => {
    await revokeSession(
      sessionTokenOf({ authorization: c.req.header('authorization'), cookie: c.req.header('cookie') }),
    );
    endSessionCookie(c);
    return c.json({ ok: true });
  });

  r.get('/v1/auth/session', readSession, async (c) => {
    const principal = c.get('principal');
    if (!principal) return c.json({ signedIn: false, principal: null, memberships: [] });
    return c.json({ signedIn: true, principal, memberships: await membershipsOf(principal) });
  });

  app.route('/', r);
}
