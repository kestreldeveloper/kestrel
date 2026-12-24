import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { type DbOrTx, getDb } from '../../db/client';
import {
  apiKeys,
  type MemberRole,
  memberCredentials,
  orders,
  orgMembers,
  orgOrders,
  orgPolicies,
  orgs,
} from '../../db/schema';
import { AppError } from '../../lib/errors';
import type { PasskeyCredential } from '../accounts/webauthn';
import { dropMemberCredentials } from '../auth/credentials';
import { sha256Hex } from '../auth/service';
import { DEFAULT_POLICY, type Policy } from './policy';

// Organizations, members and their credentials, and the spending policy (spec section 4, data model section 8).

export type OrgRow = typeof orgs.$inferSelect;
export type MemberRow = typeof orgMembers.$inferSelect;
export type NewCredential =
  | { kind: 'passkey'; cred: PasskeyCredential }
  | { kind: 'wallet'; address: string };

export const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
export const ORG_ID = /^org_[0-9a-f]{32}$/;
export const MEMBER_ID = /^mem_[0-9a-f]{32}$/;
export const INVITE_TTL_MS = 7 * 24 * 3600_000;

const isUniqueViolation = (e: unknown): boolean => {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === '23505' || err?.cause?.code === '23505';
};

function credentialValues(orgId: string, memberId: string, c: NewCredential) {
  if (c.kind === 'wallet')
    return { orgId, memberId, kind: 'wallet' as const, walletAddress: c.address.toLowerCase() };
  return {
    orgId,
    memberId,
    kind: 'passkey' as const,
    credentialId: c.cred.credentialId,
    pubX: c.cred.pubX.toLowerCase(),
    pubY: c.cred.pubY.toLowerCase(),
    rpId: c.cred.rpId,
    counter: c.cred.counter ?? 0,
    userHandle: c.cred.userHandle ?? null,
  };
}

/** A passkey already known to Kestrel (in another org) must carry the same public key. */
async function assertSamePasskey(db: DbOrTx, c: NewCredential): Promise<void> {
  if (c.kind !== 'passkey') return;
  const [known] = await db
    .select({ pubX: memberCredentials.pubX, pubY: memberCredentials.pubY })
    .from(memberCredentials)
    .where(eq(memberCredentials.credentialId, c.cred.credentialId))
    .limit(1);
  if (known && (known.pubX !== c.cred.pubX.toLowerCase() || known.pubY !== c.cred.pubY.toLowerCase()))
    throw new AppError('CONFLICT', 'This passkey id is already registered with another key.');
}

/** Creates an org with its owner, the owner's credential and the default policy, in one transaction. */
export async function createOrg(input: {
  name: string;
  owner: NewCredential;
  accountAddress?: string | null;
  accountKind?: 'kernel' | 'safe' | null;
}): Promise<{ org: OrgRow; ownerId: string }> {
  const orgId = newId('org');
  const ownerId = newId('mem');
  return getDb().transaction(async (tx) => {
    await assertSamePasskey(tx, input.owner);
    const [org] = await tx
      .insert(orgs)
      .values({
        id: orgId,
        name: input.name,
        accountAddress: input.accountAddress?.toLowerCase() ?? null,
        accountKind: input.accountKind ?? null,
      })
      .returning();
    await tx.insert(orgMembers).values({ id: ownerId, orgId, role: 'owner', label: 'Owner' });
    await tx.insert(memberCredentials).values(credentialValues(orgId, ownerId, input.owner));
    await tx.insert(orgPolicies).values({ orgId, ...DEFAULT_POLICY, updatedBy: ownerId });
    return { org: org as OrgRow, ownerId };
  });
}

export async function getOrg(orgId: string, db: DbOrTx = getDb()): Promise<OrgRow | null> {
  if (!ORG_ID.test(orgId)) return null;
  const [row] = await db.select().from(orgs).where(eq(orgs.id, orgId));
  return row ?? null;
}

export async function getMember(
  orgId: string,
  memberId: string,
  db: DbOrTx = getDb(),
): Promise<MemberRow | null> {
  if (!MEMBER_ID.test(memberId)) return null;
  const [row] = await db
    .select()
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.id, memberId), isNull(orgMembers.removedAt)));
  return row ?? null;
}

export type MemberView = {
  memberId: string;
  role: MemberRole;
  label: string;
  status: 'active' | 'invited';
  credentials: { kind: 'passkey' | 'wallet'; id: string }[];
  addedAt: string;
};

export async function listMembers(orgId: string): Promise<MemberView[]> {
  const db = getDb();
  const members = await db
    .select()
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), isNull(orgMembers.removedAt)))
    .orderBy(orgMembers.addedAt);
  const creds = members.length
    ? await db
        .select()
        .from(memberCredentials)
        .where(
          inArray(
            memberCredentials.memberId,
            members.map((m) => m.id),
          ),
        )
    : [];
  return members.map((m) => ({
    memberId: m.id,
    role: m.role,
    label: m.label,
    status: m.inviteHash ? 'invited' : 'active',
    credentials: creds
      .filter((c) => c.memberId === m.id)
      .map((c) => ({ kind: c.kind, id: (c.kind === 'wallet' ? c.walletAddress : c.credentialId) ?? '' })),
    addedAt: m.addedAt.toISOString(),
  }));
}

/** Locks the org row for the rest of the transaction (member and role changes are serialised per org). */
async function lockOrg(tx: DbOrTx, orgId: string): Promise<void> {
  const rows = await tx.execute(sql`select id from orgs where id = ${orgId} for update`);
  if (rows.length === 0) throw new AppError('NOT_FOUND', 'Organization not found.');
}

async function activeOwners(tx: DbOrTx, orgId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, orgId),
        eq(orgMembers.role, 'owner'),
        isNull(orgMembers.removedAt),
        isNull(orgMembers.inviteHash),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Adds a member. With a wallet the member is active at once (they sign in with that wallet). Without one, the member
 * is an invite: a one-time code (shown once) that the new member redeems with their own passkey or wallet.
 */
export async function addMember(
  input: {
    orgId: string;
    role: Exclude<MemberRole, 'api'>;
    label: string;
    wallet?: string | null;
    addedBy: string;
    now?: Date;
  },
  db: DbOrTx = getDb(),
): Promise<{ memberId: string; inviteCode: string | null; inviteExpiresAt: Date | null }> {
  const memberId = newId('mem');
  const now = input.now ?? new Date();
  const inviteCode = input.wallet ? null : `kin_${randomBytes(24).toString('base64url')}`;
  const inviteExpiresAt = inviteCode ? new Date(now.getTime() + INVITE_TTL_MS) : null;
  try {
    await db.transaction(async (tx) => {
      await lockOrg(tx, input.orgId);
      await tx.insert(orgMembers).values({
        id: memberId,
        orgId: input.orgId,
        role: input.role,
        label: input.label,
        inviteHash: inviteCode ? sha256Hex(inviteCode) : null,
        inviteExpiresAt,
        addedBy: input.addedBy,
      });
      if (input.wallet)
        await tx
          .insert(memberCredentials)
          .values(credentialValues(input.orgId, memberId, { kind: 'wallet', address: input.wallet }));
    });
  } catch (e) {
    if (isUniqueViolation(e))
      throw new AppError('CONFLICT', 'That wallet is already a member of this organization.');
    throw e;
  }
  return { memberId, inviteCode, inviteExpiresAt };
}

/** Redeems an invite code with the new member's own credential. Single use; expires after 7 days. */
export async function acceptInvite(
  code: string,
  credential: NewCredential,
  now = new Date(),
): Promise<{ orgId: string; memberId: string; role: MemberRole }> {
  if (!/^kin_[A-Za-z0-9_-]{32}$/.test(code)) throw new AppError('NOT_FOUND', 'This invite is not valid.');
  try {
    return await getDb().transaction(async (tx) => {
      const [m] = await tx
        .update(orgMembers)
        .set({ inviteHash: null, inviteExpiresAt: null })
        .where(
          and(
            eq(orgMembers.inviteHash, sha256Hex(code)),
            isNull(orgMembers.removedAt),
            gt(orgMembers.inviteExpiresAt, now),
          ),
        )
        .returning();
      if (!m) throw new AppError('NOT_FOUND', 'This invite is not valid or has expired.');
      await assertSamePasskey(tx, credential);
      await tx.insert(memberCredentials).values(credentialValues(m.orgId, m.id, credential));
      return { orgId: m.orgId, memberId: m.id, role: m.role };
    });
  } catch (e) {
    if (isUniqueViolation(e))
      throw new AppError('CONFLICT', 'This passkey or wallet is already a member of this organization.');
    throw e;
  }
}

/**
 * ACC-02: withdraws the invites a member made that nobody has accepted yet, so an owner invite minted by a member who
 * is then removed (or no longer an owner) cannot be redeemed later. Returns the invited member ids.
 */
async function revokeInvitesBy(tx: DbOrTx, orgId: string, memberId: string, now: Date): Promise<string[]> {
  const rows = await tx
    .update(orgMembers)
    .set({ removedAt: now, inviteExpiresAt: now })
    .where(
      and(
        eq(orgMembers.orgId, orgId),
        eq(orgMembers.addedBy, memberId),
        isNotNull(orgMembers.inviteHash),
        isNull(orgMembers.removedAt),
      ),
    )
    .returning({ id: orgMembers.id });
  return rows.map((r) => r.id);
}

/**
 * Removes a member (never the last owner). An API member's keys are revoked with it. Its credentials leave with it
 * (r3-auth-04): the same wallet or passkey can be added again later, and a credential now on no member is signed out.
 * ACC-02: the invites it made that are still open are withdrawn too, and listed in the answer.
 */
export async function removeMember(
  orgId: string,
  memberId: string,
  now = new Date(),
  db: DbOrTx = getDb(),
): Promise<Awaited<ReturnType<typeof dropMemberCredentials>> & { invitesRevoked: string[] }> {
  return db.transaction(async (tx) => {
    await lockOrg(tx, orgId);
    const m = await getMember(orgId, memberId, tx);
    if (!m) throw new AppError('NOT_FOUND', 'Member not found.');
    if (m.role === 'owner' && !m.inviteHash && (await activeOwners(tx, orgId)) <= 1)
      throw new AppError('CONFLICT', 'The last owner cannot be removed. Make another member an owner first.');
    await tx.update(orgMembers).set({ removedAt: now }).where(eq(orgMembers.id, memberId));
    await tx
      .update(apiKeys)
      .set({ revokedAt: now })
      .where(and(eq(apiKeys.memberId, memberId), isNull(apiKeys.revokedAt)));
    const invitesRevoked = await revokeInvitesBy(tx, orgId, memberId, now);
    return { ...(await dropMemberCredentials(orgId, memberId, tx)), invitesRevoked };
  });
}

/**
 * Changes a member's role (never the last owner's; API members keep the api role). ACC-02: an owner who stops being
 * an owner loses the invites it made that are still open; their ids are returned.
 */
export async function setRole(
  orgId: string,
  memberId: string,
  role: Exclude<MemberRole, 'api'>,
  db: DbOrTx = getDb(),
  now = new Date(),
): Promise<{ invitesRevoked: string[] }> {
  return db.transaction(async (tx) => {
    await lockOrg(tx, orgId);
    const m = await getMember(orgId, memberId, tx);
    if (!m) throw new AppError('NOT_FOUND', 'Member not found.');
    if (m.role === 'api') throw new AppError('VALIDATION', 'An API key member keeps the api role.');
    if (m.role === 'owner' && role !== 'owner' && !m.inviteHash && (await activeOwners(tx, orgId)) <= 1)
      throw new AppError(
        'CONFLICT',
        'The last owner cannot change role. Make another member an owner first.',
      );
    await tx.update(orgMembers).set({ role }).where(eq(orgMembers.id, memberId));
    const invitesRevoked =
      m.role === 'owner' && role !== 'owner' ? await revokeInvitesBy(tx, orgId, memberId, now) : [];
    return { invitesRevoked };
  });
}

export type PolicyRow = typeof orgPolicies.$inferSelect;

export async function getPolicy(orgId: string, db: DbOrTx = getDb()): Promise<PolicyRow | null> {
  const [row] = await db.select().from(orgPolicies).where(eq(orgPolicies.orgId, orgId));
  return row ?? null;
}

/**
 * Replaces the policy. `expectedVersion` is the version the caller edited (null: it saw no policy): the write happens
 * only while that is still the stored one, checked by the database in the same statement, so of two saves made from
 * the same version one wins and the other is refused. Left out, the policy is replaced whatever its version.
 */
export async function setPolicy(
  orgId: string,
  policy: Policy,
  by: string,
  db: DbOrTx = getDb(),
  expectedVersion?: number | null,
): Promise<PolicyRow> {
  if (expectedVersion !== undefined) {
    const written =
      expectedVersion === null
        ? await db
            .insert(orgPolicies)
            .values({ orgId, ...policy, updatedBy: by })
            .onConflictDoNothing({ target: orgPolicies.orgId })
            .returning()
        : await db
            .update(orgPolicies)
            .set({
              ...policy,
              updatedBy: by,
              updatedAt: new Date(),
              version: sql`${orgPolicies.version} + 1`,
            })
            .where(and(eq(orgPolicies.orgId, orgId), eq(orgPolicies.version, expectedVersion)))
            .returning();
    if (!written[0])
      throw new AppError(
        'CONFLICT',
        'The policy was changed since you opened it. Nothing was saved. Load the current policy and make your change again.',
      );
    return written[0];
  }
  const [row] = await db
    .insert(orgPolicies)
    .values({ orgId, ...policy, updatedBy: by })
    .onConflictDoUpdate({
      target: orgPolicies.orgId,
      set: { ...policy, updatedBy: by, updatedAt: new Date(), version: sql`${orgPolicies.version} + 1` },
    })
    .returning();
  return row as PolicyRow;
}

/** Active owners and approvers who can sign (m of n-of-m). */
export async function approverCount(orgId: string, db: DbOrTx = getDb()): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${orgMembers.id})::int` })
    .from(orgMembers)
    .innerJoin(memberCredentials, eq(memberCredentials.memberId, orgMembers.id))
    .where(
      and(
        eq(orgMembers.orgId, orgId),
        inArray(orgMembers.role, ['owner', 'approver']),
        isNull(orgMembers.removedAt),
        isNull(orgMembers.inviteHash),
      ),
    );
  return row?.n ?? 0;
}

/** Face value of the org's orders since `since` (expired and refunded orders do not count). */
export async function spentSince(orgId: string, since: Date, db: DbOrTx = getDb()): Promise<bigint> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${orgOrders.amountMicros}), 0)::text` })
    .from(orgOrders)
    .innerJoin(orders, eq(orders.id, orgOrders.orderId))
    .where(
      and(
        eq(orgOrders.orgId, orgId),
        gte(orgOrders.createdAt, since),
        notInArray(orders.status, ['expired', 'refunded']),
      ),
    );
  return BigInt(row?.total ?? '0');
}

/** Links a built order to its org (orders.org_id plus the org side row), in one transaction. */
export async function linkOrgOrder(
  tx: DbOrTx,
  row: {
    orderId: string;
    orgId: string;
    memberId: string;
    amountMicros: bigint;
    memo?: string | null;
    costCenter?: string | null;
    approvalRequestId?: string | null;
  },
): Promise<void> {
  const linked = await tx
    .update(orders)
    .set({ orgId: row.orgId })
    .where(and(eq(orders.id, row.orderId), isNull(orders.orgId)))
    .returning({ id: orders.id });
  if (linked.length !== 1) throw new AppError('CONFLICT', 'This order already belongs to an organization.');
  await tx.insert(orgOrders).values({
    orderId: row.orderId,
    orgId: row.orgId,
    memberId: row.memberId,
    amountMicros: row.amountMicros,
    memo: row.memo ?? null,
    costCenter: row.costCenter ?? null,
    approvalRequestId: row.approvalRequestId ?? null,
  });
}

export type OrgOrderView = {
  orderId: string;
  status: string;
  productId: string;
  amountMicros: string;
  totalMicros: string;
  /** What the card's paid loads cost in total (its topup orders, refunded ones left out); "0" when it has none. */
  loadPaidMicros: string;
  payWith: string;
  memberId: string;
  memo: string | null;
  costCenter: string | null;
  approvalRequestId: string | null;
  createdAt: string;
};

/** The org's orders, newest first. `before` pages by created time. */
export async function listOrgOrders(
  orgId: string,
  opts: { limit: number; before?: Date | null },
): Promise<OrgOrderView[]> {
  const rows = await getDb()
    .select({ o: orders, x: orgOrders })
    .from(orgOrders)
    .innerJoin(orders, eq(orders.id, orgOrders.orderId))
    .where(
      and(
        eq(orgOrders.orgId, orgId),
        isNotNull(orders.orgId),
        opts.before ? lt(orgOrders.createdAt, opts.before) : undefined,
      ),
    )
    .orderBy(desc(orgOrders.createdAt))
    .limit(opts.limit);
  const loads = rows.length
    ? await getDb()
        .select({ id: orders.parentOrderId, paid: sql<string>`sum(${orders.totalMicros})::text` })
        .from(orders)
        .where(
          and(
            inArray(
              orders.parentOrderId,
              rows.map((r) => r.o.id),
            ),
            // in review only with its own payment found on chain (the hash is set then)
            or(
              inArray(orders.status, ['landed', 'bridged', 'paid', 'issued', 'fulfilled']),
              and(eq(orders.status, 'review'), isNotNull(orders.txHash)),
            ),
          ),
        )
        .groupBy(orders.parentOrderId)
    : [];
  const loadPaid = new Map(loads.map((l) => [l.id, l.paid]));
  return rows.map(({ o, x }) => ({
    orderId: o.id,
    status: o.status,
    productId: o.productId,
    amountMicros: o.amountMicros.toString(),
    totalMicros: o.totalMicros.toString(),
    loadPaidMicros: loadPaid.get(o.id) ?? '0',
    payWith: o.payWith,
    memberId: x.memberId,
    memo: x.memo,
    costCenter: x.costCenter,
    approvalRequestId: x.approvalRequestId,
    createdAt: x.createdAt.toISOString(),
  }));
}
