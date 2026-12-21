import { Hono } from 'hono';
import { z } from 'zod';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import {
  type AuthEnv,
  assertionSchema,
  authLimit,
  endSessionCookie,
  jsonBody,
  readSession,
  registrationSchema,
  Signature,
  startSession,
} from './http';
import {
  addPasskey,
  createSiweNonce,
  knownPasskeyIds,
  loginWithPasskey,
  loginWithWallet,
  membershipsOf,
  passkeyLoginOptions,
  passkeyRegistrationOptions,
  revokeSession,
  SIWE_PURPOSES,
  SIWE_STATEMENTS,
  type SiwePurpose,
  sessionCreatedAt,
  sessionTokenOf,
  withSiwePurpose,
} from './service';

// /v1/auth: passkey and wallet sign-in for organization members. Every endpoint is no-store; the sign-in endpoints
// are rate limited per IP.

const CredentialId = z.string().regex(/^[A-Za-z0-9_-]{16,512}$/);
const LabelBody = z
  .object({ label: z.string().max(64).default(''), exclude: z.array(CredentialId).max(20).default([]) })
  .default({ label: '', exclude: [] });
// no body at all (older clients) is a sign-in nonce
const NonceBody = z.preprocess(
  (v) => v ?? {},
  z.object({ purpose: z.enum(SIWE_PURPOSES as [SiwePurpose, ...SiwePurpose[]]).default('sign-in') }),
);
const AddPasskeyBody = z.object({ registration: registrationSchema });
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
  // r1b-access-07: a wallet message proves one action only. These routes (in orgs/routes.ts) accept a wallet proof
  // only when it carries their own statement and nonce purpose; every other wallet proof is a sign-in.
  app.use('/v1/orgs', (_c, next) => withSiwePurpose('create-org', next));
  app.use('/v1/invites/accept', (_c, next) => withSiwePurpose('accept-invite', next));
  const r = new Hono<AuthEnv>();
  r.use('/v1/auth/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });

  r.post('/v1/auth/passkey/register-options', readSession, async (c) => {
    await authLimit(c);
    const b = await jsonBody(c, LabelBody, 'Invalid passkey request.');
    const principal = c.get('principal');
    const known = principal ? await knownPasskeyIds(principal) : [];
    return c.json(await passkeyRegistrationOptions(b.label, [...b.exclude, ...known]));
  });

  // a second (backup) passkey for the signed-in member, on every one of their memberships
  r.post('/v1/auth/passkey/add', readSession, async (c) => {
    await authLimit(c);
    const principal = c.get('principal');
    const token = sessionTokenOf({
      authorization: c.req.header('authorization'),
      cookie: c.req.header('cookie'),
    });
    const since = await sessionCreatedAt(token);
    if (!principal || !since) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
    const b = await jsonBody(c, AddPasskeyBody, 'Send the new passkey.');
    return c.json(await addPasskey(principal, since, b.registration), 201);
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
    const b = await jsonBody(c, NonceBody, 'Invalid nonce request.');
    return c.json({
      nonce: await createSiweNonce(b.purpose),
      purpose: b.purpose,
      statement: SIWE_STATEMENTS[b.purpose],
      chainId: config.CHAIN_ID,
    });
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
