import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { getDb } from '../../db/client';
import { BUDGET_PERIODS } from '../../db/schema';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { logger } from '../../lib/logger';
import { clientIpFrom, enforceLimit, enforceOrgOrderLimit, orgCreateLimit } from '../../lib/ratelimit';
import { accountSettings } from '../accounts/kernel';
import { accountAddressOf } from '../accounts/service';
import { listAudit, madeWith, noticeCredentialChange, writeAudit } from '../auth/audit';
import { listCredentials, removeCredential } from '../auth/credentials';
import {
  type Actor,
  Address,
  type AuthEnv,
  assertionSchema,
  authLimit,
  credentialSchema,
  jsonBody,
  readSession,
  Signature,
  startSession,
} from '../auth/http';
import {
  authSettings,
  loginWithWallet,
  membershipsOf,
  type Principal,
  verifyNewPasskey,
} from '../auth/service';
import { requireStepUp, type StepUpResult } from '../auth/stepup';
import { ProductId, QuoteBody, usdToMicros, view } from '../checkout/routes';
import { createCheckout } from '../checkout/service';
import { countryOf, peerOf } from '../fraud/geofence';
import { API_SCOPES, authenticateKey, createApiKey, listApiKeys, revokeApiKey } from './apikeys';
import {
  approvalChallenge,
  approveRequest,
  createApprovalRequest,
  emailHashOf,
  getApprovalRequest,
  listOpenApprovalRequests,
  liveStatus,
  walletApprovalMessage,
} from './approvals';
import { assessOrgOrder, BUYER_ROLES } from './gate';
import {
  acceptInvite,
  addMember,
  createOrg,
  getMember,
  getOrg,
  getPolicy,
  listMembers,
  listOrgOrders,
  type NewCredential,
  ORG_ID,
  removeMember,
  setPolicy,
  setRole,
} from './repository';

// /v1/orgs: organizations, members, policy, approvals, org orders and API keys (spec sections 4 and 5). Every org
// route first resolves who is acting: an API key (`Authorization: Bearer kst_...`, bound to one org) or a signed-in
// member of that org. Mutations use POST so the browser console needs no extra CORS methods.

/** Every org's API traffic together, per minute (on top of each key's own limit). */
export const ORG_API_LIMIT_PER_MIN = 600;

const usd = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/);
const roleIn = z.enum(['owner', 'approver', 'buyer', 'viewer']);

const CreateOrgBody = z.object({
  name: z.string().trim().min(1).max(120),
  credential: credentialSchema,
  bearer: z.boolean().default(false),
});
const AcceptBody = z.object({
  code: z.string().max(64),
  credential: credentialSchema,
  bearer: z.boolean().default(false),
});
const AddMemberBody = z.object({
  role: roleIn,
  label: z.string().trim().max(80).default(''),
  wallet: Address.optional(),
});
const RoleBody = z.object({ role: roleIn });
/** Owner actions with nothing to send but the step-up (remove a member, revoke a key): no body, or `{stepUp}`. */
const EmptyBody = z.preprocess((v) => v ?? {}, z.object({}).strict());
const PolicyBody = z
  .object({
    maxPerCardUsd: usd.nullable().default(null),
    budgetPeriod: z.enum(BUDGET_PERIODS).nullable().default(null),
    budgetUsd: usd.nullable().default(null),
    approvalThreshold: z.number().int().min(0).max(20).default(0),
    approvalAboveUsd: usd.nullable().default(null),
    allowedProducts: z.array(ProductId).max(100).nullable().default(null),
    allowedRegions: z
      .array(z.string().regex(/^([A-Z]{2}|GLOBAL)$/))
      .max(250)
      .nullable()
      .default(null),
    memoRequired: z.boolean().default(false),
    costCenterRequired: z.boolean().default(false),
    /** The version this change was made from (null: there was no policy). Another stored version answers 409. */
    expectedVersion: z.number().int().min(0).nullable().optional(),
  })
  .strict()
  .refine(
    (p) => (p.budgetUsd === null) === (p.budgetPeriod === null),
    'A budget needs both an amount and a period.',
  );
const OrgOrderFields = {
  memo: z.string().trim().max(200).optional(),
  costCenter: z.string().trim().max(64).optional(),
};
const ProposalBody = QuoteBody.extend(OrgOrderFields);
const OrgQuoteBody = QuoteBody.extend({
  ...OrgOrderFields,
  approvalRequestId: z.string().max(64).optional(),
});
const ApproveBody = z.union([z.object({ assertion: assertionSchema }), z.object({ signature: Signature })]);
const KeyBody = z.object({
  name: z.string().trim().min(1).max(64),
  scopes: z.array(z.enum(API_SCOPES)).min(1),
  rateLimitPerMin: z.number().int().min(1).max(6000).optional(),
});

const micros = (v: string | null) => (v === null ? null : usdToMicros(v));
const fromMicros = (v: bigint | null) => {
  if (v === null) return null;
  const cents = (v % 1_000_000n) / 10_000n;
  return `${v / 1_000_000n}.${cents.toString().padStart(2, '0')}`;
};

/** Turns a new member's proof into a stored credential. Passkey: a fresh registration; wallet: a signed sign-in. */
async function credentialFrom(
  c: z.infer<typeof credentialSchema>,
): Promise<{ cred: NewCredential; principal: Principal }> {
  if (c.kind === 'passkey') {
    const cred = await verifyNewPasskey(c.registration);
    return { cred: { kind: 'passkey', cred }, principal: { kind: 'passkey', id: cred.credentialId } };
  }
  const principal = await loginWithWallet(c.message, c.signature as `0x${string}`);
  return { cred: { kind: 'wallet', address: principal.id }, principal };
}

/** Who is acting on org :id. API keys are tried first; otherwise the session must be a member of that org. */
const resolveActor: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const orgId = c.req.param('id') ?? '';
  const key = (c.req.header('authorization') ?? '').match(/^Bearer\s+(kst_\S+)$/)?.[1];
  if (key) {
    const k = await authenticateKey(key);
    if (!k) throw new AppError('UNAUTHENTICATED', 'This API key is not valid.');
    if (k.orgId !== orgId) throw new AppError('FORBIDDEN', 'This API key belongs to another organization.');
    await enforceLimit(c, 'apikey', k.keyId, k.rateLimit, 60);
    await enforceLimit(c, 'apiorg', k.orgId, ORG_API_LIMIT_PER_MIN, 60);
    c.set('actor', {
      orgId,
      memberId: k.memberId,
      role: 'api',
      via: 'api_key',
      scopes: k.scopes,
      keyId: k.keyId,
    });
    return next();
  }
  const principal = c.get('principal');
  if (!principal) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  const m = ORG_ID.test(orgId) ? (await membershipsOf(principal)).find((x) => x.orgId === orgId) : undefined;
  if (!m) throw new AppError('FORBIDDEN', 'You are not a member of this organization.');
  c.set('actor', { orgId, memberId: m.memberId, role: m.role, via: 'session', scopes: [] });
  return next();
};

/** Role guard. API keys pass only where `api` is listed and the key carries the scope. */
function allow(c: Context<AuthEnv>, roles: Actor['role'][], scope?: string): Actor {
  const a = c.get('actor');
  if (!a) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  if (a.via === 'api_key') {
    if (!roles.includes('api'))
      throw new AppError('FORBIDDEN', 'API keys cannot do this. Sign in as an owner.');
    if (scope && !a.scopes.includes(scope))
      throw new AppError('FORBIDDEN', `This API key needs the ${scope} scope for this.`);
    return a;
  }
  if (!roles.includes(a.role))
    throw new AppError('FORBIDDEN', 'Your role in this organization cannot do this.');
  return a;
}

const MEMBERS: Actor['role'][] = ['owner', 'approver', 'buyer', 'viewer'];
const CredentialParam = /^([A-Za-z0-9_-]{16,512}|0x[0-9a-fA-F]{40})$/;

/**
 * r2-ops-01, r3-auth-01: an owner action needs, in the same request, a step-up from a credential of the acting member.
 * Every owner POST route of this file is in the table of auth/stepup.routes.test.ts (a new one fails that test).
 */
function ownerStepUp(
  c: Context<AuthEnv>,
  a: Actor,
  purpose: 'create-api-key' | 'add-member' | 'set-role' | 'set-policy' | 'remove-member' | 'revoke-api-key',
  target: string | null = null,
): Promise<StepUpResult> {
  return requireStepUp(c, { purpose, orgId: a.orgId, memberIds: [a.memberId], target });
}

/** The principal of a session actor (owner actions are never done with an API key). */
function actorPrincipal(c: Context<AuthEnv>): Principal {
  const p = c.get('principal');
  if (!p) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  return p;
}

function policyView(p: NonNullable<Awaited<ReturnType<typeof getPolicy>>>) {
  return {
    maxPerCardUsd: fromMicros(p.maxPerCardMicros),
    budgetPeriod: p.budgetPeriod,
    budgetUsd: fromMicros(p.budgetMicros),
    approvalThreshold: p.approvalThreshold,
    approvalAboveUsd: fromMicros(p.approvalAboveMicros),
    allowedProducts: p.allowedProducts,
    allowedRegions: p.allowedRegions,
    memoRequired: p.memoRequired,
    costCenterRequired: p.costCenterRequired,
    version: p.version,
    updatedAt: p.updatedAt.toISOString(),
  };
}

/**
 * Mounts the organization routes under /v1/orgs/:id: members (invite, role, remove, credentials), policy, approvals
 * (list, read, options, approve), API keys, audit, orders and the org checkout quote. Owner actions need a step-up
 * proof; removing or demoting an owner withdraws the open invites it made (ACC-02).
 */
export function orgRoutes(app: Hono<Env>): void {
  const r = new Hono<AuthEnv>();
  r.use('/v1/orgs', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });
  r.use('/v1/orgs/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });
  r.use('/v1/orgs/*', readSession);
  r.use('/v1/orgs/:id', resolveActor);
  r.use('/v1/orgs/:id/*', resolveActor);

  // ---------- organizations ----------

  r.post('/v1/orgs', async (c) => {
    await authLimit(c);
    await orgCreateLimit(c); // r3-money-02: self-serve orgs per network and per IPv6 /48 per day
    const b = await jsonBody(
      c,
      CreateOrgBody,
      'Send an organization name and the owner passkey or wallet signature.',
    );
    const { cred, principal } = await credentialFrom(b.credential);
    let accountAddress: string | null = null;
    if (cred.kind === 'passkey' && accountSettings.enabled()) {
      try {
        accountAddress = await accountAddressOf(cred.cred);
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'org account address not read; it stays empty for now');
      }
    }
    const { org, ownerId } = await createOrg({
      name: b.name,
      owner: cred,
      accountAddress,
      accountKind: accountAddress ? 'kernel' : null,
    });
    const session = await startSession(c, principal, b.bearer);
    return c.json(
      {
        org: {
          orgId: org.id,
          name: org.name,
          accountAddress: org.accountAddress,
          accountKind: org.accountKind,
        },
        memberId: ownerId,
        role: 'owner',
        session,
      },
      201,
    );
  });

  r.get('/v1/orgs/:id', async (c) => {
    const a = allow(c, [...MEMBERS, 'api']);
    const org = await getOrg(a.orgId);
    if (!org) throw new AppError('NOT_FOUND', 'Organization not found.');
    return c.json({
      orgId: org.id,
      name: org.name,
      accountAddress: org.accountAddress,
      accountKind: org.accountKind,
      tier: org.tier,
      createdAt: org.createdAt.toISOString(),
      you: { memberId: a.memberId, role: a.role },
    });
  });

  // ---------- members ----------

  r.get('/v1/orgs/:id/members', async (c) => {
    const a = allow(c, MEMBERS);
    return c.json({ members: await listMembers(a.orgId) });
  });

  r.post('/v1/orgs/:id/members', async (c) => {
    const a = allow(c, ['owner']);
    const b = await jsonBody(
      c,
      AddMemberBody,
      'Send a role, and a wallet address or nothing for an invite code.',
      { stepUp: true },
    );
    const proof = await ownerStepUp(c, a, 'add-member');
    // r3-auth-08: the member and its audit row commit together
    const added = await getDb().transaction(async (tx) => {
      const m = await addMember(
        { orgId: a.orgId, role: b.role, label: b.label, wallet: b.wallet, addedBy: a.memberId },
        tx,
      );
      await writeAudit(
        [
          {
            orgId: a.orgId,
            actorMemberId: a.memberId,
            actor: actorPrincipal(c),
            action: 'member.add',
            targetMemberId: m.memberId,
            proof,
            detail: { role: b.role, wallet: b.wallet?.toLowerCase() ?? null, invite: m.inviteCode !== null },
          },
        ],
        tx,
      );
      return m;
    });
    if (b.wallet)
      await noticeCredentialChange(
        'added',
        [{ orgId: a.orgId, memberId: added.memberId }],
        b.wallet.toLowerCase(),
        proof,
      );
    return c.json(
      {
        memberId: added.memberId,
        role: b.role,
        status: added.inviteCode ? 'invited' : 'active',
        inviteCode: added.inviteCode,
        inviteExpiresAt: added.inviteExpiresAt?.toISOString() ?? null,
      },
      201,
    );
  });

  r.post('/v1/orgs/:id/members/:memberId/role', async (c) => {
    const a = allow(c, ['owner']);
    const b = await jsonBody(c, RoleBody, 'Send the new role.', { stepUp: true });
    const target = c.req.param('memberId');
    const proof = await ownerStepUp(c, a, 'set-role', target);
    const { invitesRevoked } = await getDb().transaction(async (tx) => {
      const out = await setRole(a.orgId, target, b.role, tx);
      await writeAudit(
        [
          {
            orgId: a.orgId,
            actorMemberId: a.memberId,
            actor: actorPrincipal(c),
            action: 'member.role',
            targetMemberId: target,
            proof,
            detail: { role: b.role, invitesRevoked: out.invitesRevoked },
          },
        ],
        tx,
      );
      return out;
    });
    return c.json({ memberId: target, role: b.role, invitesRevoked });
  });

  // r3-auth-01: removing a member (other owners and approvers included) is an owner action with a step-up; the body
  // is empty apart from stepUp. r3-auth-04: its credentials leave with it, and one now on no member is signed out.
  r.post('/v1/orgs/:id/members/:memberId/remove', async (c) => {
    const a = allow(c, ['owner']);
    const target = c.req.param('memberId');
    await jsonBody(c, EmptyBody, 'Send no fields other than stepUp.', { stepUp: true });
    if (!(await getMember(a.orgId, target))) throw new AppError('NOT_FOUND', 'Member not found.');
    const proof = await ownerStepUp(c, a, 'remove-member', target);
    const gone = await getDb().transaction(async (tx) => {
      const out = await removeMember(a.orgId, target, new Date(), tx);
      await writeAudit(
        [
          {
            orgId: a.orgId,
            actorMemberId: a.memberId,
            actor: actorPrincipal(c),
            action: 'member.remove',
            targetMemberId: target,
            proof,
            detail: {
              credentials: out.credentials,
              sessionsEnded: out.sessionsEnded,
              invitesRevoked: out.invitesRevoked,
            },
          },
        ],
        tx,
      );
      return out;
    });
    // ACC-02: the invites this member made that were still open are withdrawn with it
    return c.json({
      memberId: target,
      removed: true,
      sessionsEnded: gone.sessionsEnded,
      invitesRevoked: gone.invitesRevoked,
    });
  });

  // ---------- credentials of a member (r2-ops-01): the member for their own, owners for any member of the org ----------

  const selfOrOwner = (c: Context<AuthEnv>): Actor => {
    const a = allow(c, MEMBERS);
    if (a.role !== 'owner' && a.memberId !== c.req.param('memberId'))
      throw new AppError('FORBIDDEN', 'Only an owner can see or change the credentials of another member.');
    return a;
  };

  r.get('/v1/orgs/:id/members/:memberId/credentials', async (c) => {
    const a = selfOrOwner(c);
    const m = await getMember(a.orgId, c.req.param('memberId'));
    if (!m) throw new AppError('NOT_FOUND', 'Member not found.');
    return c.json({ memberId: m.id, credentials: await listCredentials(a.orgId, m.id) });
  });

  /** Removes one passkey or wallet of a member (never the last one), confirmed by a step-up of the actor. */
  const removeOne = async (c: Context<AuthEnv>) => {
    const a = selfOrOwner(c);
    const memberId = c.req.param('memberId') ?? '';
    const credentialId = c.req.param('credentialId') ?? '';
    if (!CredentialParam.test(credentialId))
      throw new AppError('NOT_FOUND', 'This member has no such passkey or wallet.');
    const m = await getMember(a.orgId, memberId);
    if (!m) throw new AppError('NOT_FOUND', 'Member not found.');
    const proof = await requireStepUp(c, {
      purpose: 'remove-credential',
      orgId: a.orgId,
      memberIds: [a.memberId],
      target: `${memberId}:${credentialId}`,
    });
    // r3-auth-08: the removal and its row commit together. r3-auth-09: the API keys and webhooks this credential
    // confirmed stay (they belong to the org); the answer and the row list them for the owner to revoke.
    const { gone, made } = await getDb().transaction(async (tx) => {
      const g = await removeCredential({ orgId: a.orgId, memberId, credentialId }, tx);
      const m = await madeWith([a.orgId], [{ kind: g.kind, id: g.id }], tx);
      await writeAudit(
        [
          {
            orgId: a.orgId,
            actorMemberId: a.memberId,
            actor: actorPrincipal(c),
            action: 'credential.remove',
            targetMemberId: memberId,
            proof,
            detail: {
              kind: g.kind,
              credentialId: g.id,
              sessionsEnded: g.sessionsEnded,
              apiKeysLeft: m.apiKeys.map((k) => k.keyId),
              webhooksLeft: m.webhooks.map((w) => w.webhookId),
              invitesLeft: m.invites.map((i) => i.memberId),
            },
          },
        ],
        tx,
      );
      return { gone: g, made: m };
    });
    await noticeCredentialChange('removed', [{ orgId: a.orgId, memberId }], gone.id, proof);
    return c.json({
      memberId,
      removed: { kind: gone.kind, id: gone.id },
      sessionsEnded: gone.sessionsEnded,
      confirmedByThisCredential: {
        apiKeys: made.apiKeys.map(({ keyId, name }) => ({ keyId, name })),
        webhooks: made.webhooks.map(({ webhookId, url }) => ({ webhookId, url })),
        invites: made.invites.map(({ memberId, role, label }) => ({ memberId, role, label })),
        notice:
          'These were confirmed with the removed credential and are still active. Revoke any you did not make.',
      },
    });
  };
  r.delete('/v1/orgs/:id/members/:memberId/credentials/:credentialId', removeOne);
  // the same for browsers (the site CORS allows GET and POST only)
  r.post('/v1/orgs/:id/members/:memberId/credentials/:credentialId/remove', removeOne);

  // ---------- security audit (r2-ops-01): owners see every row, members the rows by or about them ----------

  r.get('/v1/orgs/:id/audit', async (c) => {
    const a = allow(c, MEMBERS);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    const beforeRaw = c.req.query('before');
    const before = beforeRaw ? new Date(beforeRaw) : null;
    if (before && Number.isNaN(before.getTime()))
      throw new AppError('VALIDATION', 'before must be a date and time.');
    return c.json({
      events: await listAudit(
        a.orgId,
        { memberId: a.memberId, owner: a.role === 'owner' },
        { limit, before },
      ),
    });
  });

  r.post('/v1/invites/accept', async (c) => {
    c.header('cache-control', 'no-store');
    await authLimit(c);
    const b = await jsonBody(c, AcceptBody, 'Send the invite code and your passkey or wallet signature.');
    const { cred, principal } = await credentialFrom(b.credential);
    const m = await acceptInvite(b.code, cred);
    const session = await startSession(c, principal, b.bearer);
    return c.json({ ...m, session });
  });

  // ---------- policy ----------

  r.get('/v1/orgs/:id/policy', async (c) => {
    const a = allow(c, [...MEMBERS, 'api'], 'orders:read');
    const p = await getPolicy(a.orgId);
    if (!p) throw new AppError('NOT_FOUND', 'This organization has no policy yet.');
    return c.json(policyView(p));
  });

  r.post('/v1/orgs/:id/policy', async (c) => {
    const a = allow(c, ['owner']);
    const { expectedVersion, ...b } = await jsonBody(
      c,
      PolicyBody,
      'The policy is not valid. Check the amounts, the budget period and the lists.',
      { stepUp: true },
    );
    const proof = await ownerStepUp(c, a, 'set-policy');
    const p = await getDb().transaction(async (tx) => {
      const row = await setPolicy(
        a.orgId,
        {
          maxPerCardMicros: micros(b.maxPerCardUsd),
          budgetPeriod: b.budgetPeriod,
          budgetMicros: micros(b.budgetUsd),
          approvalThreshold: b.approvalThreshold,
          approvalAboveMicros: micros(b.approvalAboveUsd),
          allowedProducts: b.allowedProducts,
          allowedRegions: b.allowedRegions,
          memoRequired: b.memoRequired,
          costCenterRequired: b.costCenterRequired,
        },
        a.memberId,
        tx,
        expectedVersion,
      );
      await writeAudit(
        [
          {
            orgId: a.orgId,
            actorMemberId: a.memberId,
            actor: actorPrincipal(c),
            action: 'policy.set',
            proof,
            detail: { version: row.version, policy: { ...b } },
          },
        ],
        tx,
      );
      return row;
    });
    return c.json(policyView(p));
  });

  // ---------- orders ----------

  r.get('/v1/orgs/:id/orders', async (c) => {
    const a = allow(c, [...MEMBERS, 'api'], 'orders:read');
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    const beforeRaw = c.req.query('before');
    const before = beforeRaw ? new Date(beforeRaw) : null;
    if (before && Number.isNaN(before.getTime()))
      throw new AppError('VALIDATION', 'before must be a date and time.');
    return c.json({ orders: await listOrgOrders(a.orgId, { limit, before }) });
  });

  r.post('/v1/orgs/:id/checkout/quote', async (c) => {
    const a = allow(c, ['owner', 'buyer', 'api'], 'orders:write');
    await enforceOrgOrderLimit(c, a.orgId); // r1b-access-02: per org, on top of the per-network limit
    const b = await jsonBody(c, OrgQuoteBody, 'Invalid checkout request.');
    const order = await createCheckout({
      buyer: b.buyer as `0x${string}`,
      productId: b.productId,
      amountMicros: usdToMicros(b.amountUsd),
      recipientEmail: b.recipientEmail,
      cardholderName: b.cardholderName,
      payWith: b.payWith,
      ip: clientIpFrom(c, peerOf(c)) || null,
      country: countryOf(c),
      org: {
        orgId: a.orgId,
        memberId: a.memberId,
        memo: b.memo,
        costCenter: b.costCenter,
        approvalRequestId: b.approvalRequestId,
      },
    });
    return c.json({ ...view(order), orgId: a.orgId }, 201);
  });

  // ---------- approvals ----------

  r.post('/v1/orgs/:id/approvals', async (c) => {
    const a = allow(c, ['owner', 'buyer', 'api'], 'orders:write');
    if (!BUYER_ROLES.has(a.role))
      throw new AppError('FORBIDDEN', 'Your role cannot place orders for this organization.');
    const b = await jsonBody(c, ProposalBody, 'Invalid order proposal.');
    const proposal = {
      orgId: a.orgId,
      memberId: a.memberId,
      productId: b.productId,
      amountMicros: usdToMicros(b.amountUsd),
      recipientEmail: b.recipientEmail,
      buyer: b.buyer,
      payWith: b.payWith,
      memo: b.memo ?? null,
      costCenter: b.costCenter ?? null,
    };
    const { decision, subjectHash } = await assessOrgOrder(proposal);
    if (decision.decision === 'refuse') throw new AppError('FORBIDDEN', decision.reason);
    if (decision.decision === 'allow') return c.json({ decision: 'allow', subjectHash });
    const req = await createApprovalRequest({
      orgId: a.orgId,
      kind: 'order',
      subjectHash,
      requestedBy: a.memberId,
      totalMicros: decision.totalMicros,
      threshold: decision.n,
      summary: {
        productId: b.productId,
        amountMicros: proposal.amountMicros.toString(),
        recipientEmailHash: emailHashOf(b.recipientEmail),
        buyer: b.buyer.toLowerCase(),
        payWith: b.payWith,
        memo: proposal.memo,
        costCenter: proposal.costCenter,
      },
    });
    return c.json(
      {
        decision: 'needs_approval',
        approvalRequestId: req.id,
        subjectHash,
        threshold: decision.n,
        approvers: decision.m,
        expiresAt: req.expiresAt.toISOString(),
      },
      201,
    );
  });

  r.get('/v1/orgs/:id/approvals', async (c) => {
    const a = allow(c, [...MEMBERS, 'api'], 'orders:read');
    const open = await listOpenApprovalRequests(a.orgId);
    return c.json({
      approvals: open.map(({ request: q, status, live }) => ({
        approvalRequestId: q.id,
        kind: q.kind,
        status,
        approvals: live,
        threshold: q.threshold,
        totalMicros: q.totalMicros.toString(),
        batchId: q.batchId,
        requestedBy: q.requestedBy,
        createdAt: q.createdAt.toISOString(),
        expiresAt: q.expiresAt.toISOString(),
      })),
    });
  });

  r.get('/v1/orgs/:id/approvals/:requestId', async (c) => {
    const a = allow(c, [...MEMBERS, 'api'], 'orders:read');
    const found = await getApprovalRequest(a.orgId, c.req.param('requestId'));
    if (!found) throw new AppError('NOT_FOUND', 'Approval request not found.');
    const q = found.request;
    return c.json({
      approvalRequestId: q.id,
      kind: q.kind,
      status: liveStatus(q),
      threshold: q.threshold,
      approvals: found.approvals.map((x) => ({ memberId: x.memberId, kind: x.kind, at: x.ts.toISOString() })),
      subjectHash: q.subjectHash,
      totalMicros: q.totalMicros.toString(),
      summary: q.summary,
      requestedBy: q.requestedBy,
      challenge: approvalChallenge(q),
      walletMessage: walletApprovalMessage(q),
      orderId: q.orderId,
      expiresAt: q.expiresAt.toISOString(),
    });
  });

  /** WebAuthn options whose challenge is the approval challenge, limited to the approver's own passkeys. */
  r.post('/v1/orgs/:id/approvals/:requestId/options', async (c) => {
    const a = allow(c, ['owner', 'approver']);
    const found = await getApprovalRequest(a.orgId, c.req.param('requestId'));
    if (!found) throw new AppError('NOT_FOUND', 'Approval request not found.');
    const rpId = authSettings.rpId();
    if (!rpId) throw new AppError('NO_CAPACITY', 'Passkey sign-in is not set up yet.');
    const me = (await listMembers(a.orgId)).find((m) => m.memberId === a.memberId);
    const mine = me?.credentials.filter((x) => x.kind === 'passkey') ?? [];
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      challenge: isoBase64URL.toBuffer(approvalChallenge(found.request)),
      allowCredentials: mine.map((x) => ({ id: x.id })),
      userVerification: 'required',
    });
    return c.json(options);
  });

  r.post('/v1/orgs/:id/approvals/:requestId/approve', async (c) => {
    const a = allow(c, ['owner', 'approver']);
    const b = await jsonBody(c, ApproveBody, 'Send your passkey response or wallet signature.');
    const member = await getMember(a.orgId, a.memberId);
    if (!member) throw new AppError('FORBIDDEN', 'You are not an active member of this organization.');
    const result = await approveRequest({
      orgId: a.orgId,
      requestId: c.req.param('requestId'),
      member,
      proof:
        'assertion' in b
          ? { kind: 'passkey', assertion: b.assertion }
          : { kind: 'wallet', signature: b.signature as `0x${string}` },
    });
    return c.json({ approvalRequestId: c.req.param('requestId'), ...result });
  });

  // ---------- API keys (owners, signed in; never with an API key) ----------

  r.post('/v1/orgs/:id/api-keys', async (c) => {
    const a = allow(c, ['owner']);
    const b = await jsonBody(c, KeyBody, 'Send a key name and its scopes.', { stepUp: true });
    const proof = await ownerStepUp(c, a, 'create-api-key');
    // r3-auth-08: no key without its row (a failed row would otherwise invite a retry and a second key)
    const k = await getDb().transaction(async (tx) => {
      const key = await createApiKey(
        {
          orgId: a.orgId,
          name: b.name,
          scopes: b.scopes,
          rateLimitPerMin: b.rateLimitPerMin,
          createdBy: a.memberId,
        },
        tx,
      );
      await writeAudit(
        [
          {
            orgId: a.orgId,
            actorMemberId: a.memberId,
            actor: actorPrincipal(c),
            action: 'api_key.create',
            proof,
            detail: { keyId: key.keyId, name: b.name, scopes: b.scopes },
          },
        ],
        tx,
      );
      return key;
    });
    return c.json(
      { ...k, notice: 'Copy this key now. Kestrel does not keep it and cannot show it again.' },
      201,
    );
  });

  r.get('/v1/orgs/:id/api-keys', async (c) => {
    const a = allow(c, ['owner']);
    return c.json({ keys: await listApiKeys(a.orgId) });
  });

  // r3-auth-01: revoking a key stops an integration, so it is an owner action with a step-up (target: the key id)
  r.post('/v1/orgs/:id/api-keys/:keyId/revoke', async (c) => {
    const a = allow(c, ['owner']);
    const keyId = c.req.param('keyId');
    await jsonBody(c, EmptyBody, 'Send no fields other than stepUp.', { stepUp: true });
    const proof = await ownerStepUp(c, a, 'revoke-api-key', keyId);
    const out = await getDb().transaction(async (tx) => {
      const k = await revokeApiKey(a.orgId, keyId, new Date(), tx);
      await writeAudit(
        [
          {
            orgId: a.orgId,
            actorMemberId: a.memberId,
            actor: actorPrincipal(c),
            action: 'api_key.revoke',
            proof,
            detail: { keyId },
          },
        ],
        tx,
      );
      return k;
    });
    return c.json(out);
  });

  app.route('/', r);
}
