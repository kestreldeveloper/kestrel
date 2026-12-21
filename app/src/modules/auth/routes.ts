import { Hono } from 'hono';
import { z } from 'zod';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { enforceLimit } from '../../lib/ratelimit';
import { noticeCredentialChange, writeAudit } from './audit';
import { revokeAllMySessions } from './credentials';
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
  STEP_UP_PURPOSES,
  type StepUpPurpose,
  sessionTokenOf,
  withSiwePurpose,
} from './service';
import { requireStepUp, stepUpMembers, stepUpOptions } from './stepup';

// /v1/auth: passkey and wallet sign-in for organization members. Every endpoint is no-store; the sign-in endpoints
// are rate limited per IP.

/** Step-up options: 30 a minute per session. */
const STEP_UP_LIMIT = { points: 30, windowSec: 60 } as const;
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
const StepUpOptionsBody = z.object({
  purpose: z.enum(STEP_UP_PURPOSES as [StepUpPurpose, ...StepUpPurpose[]]),
  orgId: z
    .string()
    .regex(/^org_[0-9a-f]{32}$/)
    .nullable()
    .default(null),
  target: z.string().max(512).nullable().default(null),
  /** The exact JSON body the action will be sent with (without stepUp). */
  body: z.record(z.string(), z.unknown()).default({}),
});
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

/**
 * Mounts the sign-in routes on `app`: passkey and wallet login (options, then proof), passkey add, session read,
 * logout, sign-out everywhere (/v1/auth/sessions/revoke-all), step-up options, and org creation and invite acceptance
 * with a first credential. Every POST reads JSON only and answers errors as `{ error: { code, message } }`.
 */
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

  // r2-ops-01: the step-up for a privileged action (adding a passkey, owner actions): a single-use passkey challenge
  // or wallet nonce bound to the purpose, the org, the target and the exact body, for this session only
  r.post('/v1/auth/step-up/options', readSession, async (c) => {
    const principal = c.get('principal');
    const sessionHash = c.get('sessionHash');
    if (!principal || !sessionHash) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
    // per session, not the sign-in bucket: an owner inviting a team asks for one step-up per invite
    await enforceLimit(c, 'stepup', sessionHash, STEP_UP_LIMIT.points, STEP_UP_LIMIT.windowSec);
    const b = await jsonBody(c, StepUpOptionsBody, 'Send the purpose and the action you want to confirm.');
    const { stepUp: _ignored, ...body } = b.body;
    return c.json(await stepUpOptions({ ...b, body, principal, sessionHash }));
  });

  // a second (backup) passkey, confirmed by a credential the member already holds (r2-ops-01); it joins only the
  // memberships of that credential
  r.post('/v1/auth/passkey/add', readSession, async (c) => {
    await authLimit(c);
    const principal = c.get('principal');
    if (!principal) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
    const b = await jsonBody(c, AddPasskeyBody, 'Send the new passkey and your confirmation (stepUp).', {
      stepUp: true,
    });
    const proof = await requireStepUp(c, {
      purpose: 'add-passkey',
      orgId: null,
      memberIds: await stepUpMembers(principal, null),
      target: b.registration.id,
    });
    // r3-auth-08: the passkey rows and their audit rows commit together
    const { cred, added } = await addPasskey(proof.memberIds, b.registration, (tx, cr, rows) =>
      writeAudit(
        rows.map((m) => ({
          orgId: m.orgId,
          actorMemberId: m.memberId,
          actor: principal,
          action: 'credential.add' as const,
          targetMemberId: m.memberId,
          proof,
          detail: { kind: 'passkey', credentialId: cr.credentialId },
        })),
        tx,
      ),
    );
    await noticeCredentialChange('added', added, cred.credentialId, proof);
    return c.json({ credentialId: cred.credentialId, memberships: added.length }, 201);
  });

  // sign out everywhere: every session of every credential of this person's memberships ends
  r.post('/v1/auth/sessions/revoke-all', readSession, async (c) => {
    const principal = c.get('principal');
    if (!principal) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
    const { ended, madeWith } = await revokeAllMySessions(principal);
    endSessionCookie(c);
    // r3-auth-09: keys and webhooks confirmed by these credentials belong to the org and stay; list them
    return c.json({
      ok: true,
      sessionsEnded: ended,
      confirmedByYourCredentials: {
        apiKeys: madeWith.apiKeys,
        webhooks: madeWith.webhooks,
        // ACC-02: invites these credentials confirmed and nobody has accepted yet
        invites: madeWith.invites,
        notice: 'These are still active. If you did not make them, sign in again and revoke them.',
      },
    });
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
