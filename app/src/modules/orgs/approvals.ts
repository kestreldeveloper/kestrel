import { isoBase64URL } from '@simplewebauthn/server/helpers';
import { and, desc, eq, gt, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { encodeAbiParameters, type Hex, hexToBytes, keccak256, toHex, verifyMessage } from 'viem';
import { config } from '../../config';
import { type DbOrTx, getDb } from '../../db/client';
import {
  type ApprovalStatus,
  apiKeys,
  approvalRequests,
  approvals,
  memberCredentials,
  orgMembers,
} from '../../db/schema';
import { AppError } from '../../lib/errors';
import { type AuthenticationResponseJSON, challengeOf } from '../accounts/webauthn';
import { verifyPasskeyAssertion } from '../auth/service';
import { type MemberRow, newId } from './repository';

// Approvals (spec section 4): a buyer's order or batch that the policy sends to approvers becomes an approval request
// bound to a hash of the exact proposal. Each approver signs a challenge derived from the org, the request id and
// that hash, with their passkey (or wallet). When n approvals are in, the request is approved and can be spent once,
// on an order whose proposal hashes to the same value.

export const APPROVAL_ID = /^apr_[0-9a-f]{32}$/;
export type RequestRow = typeof approvalRequests.$inferSelect;

export const approvalSettings = { chainId: () => config.CHAIN_ID, ttlHours: () => config.APPROVAL_TTL_HOURS };

export type OrderProposal = {
  orgId: string;
  productId: string;
  amountMicros: bigint;
  recipientEmail: string;
  buyer: string;
  payWith: 'USDG' | 'ETH';
  memo?: string | null;
  costCenter?: string | null;
};

export const emailHashOf = (email: string): Hex => keccak256(toHex(email.trim().toLowerCase()));

/** The hash an approval binds to: every field that changes what is bought, for whom, paid by whom. */
export function orderSubjectHash(p: OrderProposal): Hex {
  return keccak256(
    toHex(
      JSON.stringify([
        'kestrel.order.v1',
        p.orgId,
        p.productId,
        p.amountMicros.toString(),
        emailHashOf(p.recipientEmail),
        p.buyer.toLowerCase(),
        p.payWith,
        p.memo?.trim() ?? '',
        p.costCenter?.trim() ?? '',
      ]),
    ),
  );
}

/** For the bulk lane: a batch is bound by its id, the hash of its CSV and its total. */
export function batchSubjectHash(p: {
  orgId: string;
  batchId: string;
  csvHash: string;
  totalMicros: bigint;
}): Hex {
  return keccak256(
    toHex(JSON.stringify(['kestrel.batch.v1', p.orgId, p.batchId, p.csvHash, p.totalMicros.toString()])),
  );
}

/** The 32 bytes an approver signs, as the base64url WebAuthn challenge. */
export function approvalChallenge(r: Pick<RequestRow, 'orgId' | 'id' | 'subjectHash'>): string {
  const digest = keccak256(
    encodeAbiParameters(
      [{ type: 'string' }, { type: 'string' }, { type: 'string' }, { type: 'bytes32' }, { type: 'uint256' }],
      ['Kestrel approval', r.orgId, r.id, r.subjectHash as Hex, BigInt(approvalSettings.chainId())],
    ),
  );
  return isoBase64URL.fromBuffer(new Uint8Array(hexToBytes(digest)));
}

/** What a wallet approver signs (personal_sign). */
export function walletApprovalMessage(r: Pick<RequestRow, 'orgId' | 'id' | 'subjectHash'>): string {
  return [
    'Kestrel approval',
    `Organization: ${r.orgId}`,
    `Request: ${r.id}`,
    `Proposal hash: ${r.subjectHash}`,
    `Challenge: ${approvalChallenge(r)}`,
  ].join('\n');
}

export async function createApprovalRequest(input: {
  orgId: string;
  kind: 'order' | 'batch';
  subjectHash: Hex;
  requestedBy: string;
  totalMicros: bigint;
  threshold: number;
  summary: Record<string, unknown>;
  batchId?: string | null;
  now?: Date;
}): Promise<RequestRow> {
  const now = input.now ?? new Date();
  const [row] = await getDb()
    .insert(approvalRequests)
    .values({
      id: newId('apr'),
      orgId: input.orgId,
      kind: input.kind,
      subjectHash: input.subjectHash,
      requestedBy: input.requestedBy,
      totalMicros: input.totalMicros,
      threshold: input.threshold,
      summary: input.summary,
      batchId: input.batchId ?? null,
      expiresAt: new Date(now.getTime() + approvalSettings.ttlHours() * 3600_000),
    })
    .returning();
  return row as RequestRow;
}

/** The status as of now: a pending or approved request past its time is expired. */
export function liveStatus(r: RequestRow, now = new Date()): ApprovalStatus {
  if ((r.status === 'pending' || r.status === 'approved') && r.expiresAt.getTime() <= now.getTime())
    return 'expired';
  return r.status;
}

/**
 * Audit ACC-03: who may never approve this request. The requester itself and, when the requester is an API key's
 * member, the member who created that key (an owner proposing through their own key is still the requester).
 */
export async function requesterSide(
  r: Pick<RequestRow, 'orgId' | 'requestedBy'>,
  db: DbOrTx = getDb(),
): Promise<string[]> {
  const out = new Set<string>([r.requestedBy]);
  const keys = await db
    .select({ createdBy: apiKeys.createdBy, addedBy: orgMembers.addedBy })
    .from(orgMembers)
    .leftJoin(apiKeys, eq(apiKeys.memberId, orgMembers.id))
    .where(and(eq(orgMembers.id, r.requestedBy), eq(orgMembers.orgId, r.orgId), eq(orgMembers.role, 'api')));
  for (const k of keys) {
    if (k.createdBy) out.add(k.createdBy);
    if (k.addedBy) out.add(k.addedBy);
  }
  return [...out];
}

/**
 * Audit ACC-01: the approvals that still count. Only signatures by members who are, NOW, active (not removed, not a
 * pending invite) owners or approvers of the org, and never the requester's own (nor, ACC-03, that of the member who
 * created the requesting API key). An approval by a member who was removed or demoted since is ignored (its row
 * stays, as the record of what happened).
 */
export async function liveApprovalCount(
  r: Pick<RequestRow, 'id' | 'orgId' | 'requestedBy'>,
  db: DbOrTx = getDb(),
): Promise<number> {
  const excluded = await requesterSide(r, db);
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${approvals.memberId})::int` })
    .from(approvals)
    .innerJoin(orgMembers, eq(orgMembers.id, approvals.memberId))
    .where(
      and(
        eq(approvals.requestId, r.id),
        eq(orgMembers.orgId, r.orgId),
        inArray(orgMembers.role, ['owner', 'approver']),
        isNull(orgMembers.removedAt),
        isNull(orgMembers.inviteHash),
        notInArray(approvals.memberId, excluded),
      ),
    );
  return row?.n ?? 0;
}

/**
 * The status as of now, judged against the members as they are now (ACC-01): an approved request whose live
 * approvals fell below its threshold (an approver was removed or demoted) is pending again, and can take new approvals.
 */
export async function standingStatus(
  r: RequestRow,
  now = new Date(),
  db: DbOrTx = getDb(),
): Promise<{ status: ApprovalStatus; live: number }> {
  const status = liveStatus(r, now);
  const live = await liveApprovalCount(r, db);
  if (status === 'approved' && live < r.threshold) return { status: 'pending', live };
  return { status, live };
}

export async function getApprovalRequest(orgId: string, id: string, db: DbOrTx = getDb()) {
  if (!APPROVAL_ID.test(id)) return null;
  const [r] = await db
    .select()
    .from(approvalRequests)
    .where(and(eq(approvalRequests.id, id), eq(approvalRequests.orgId, orgId)));
  if (!r) return null;
  const signed = await db
    .select({ memberId: approvals.memberId, kind: approvals.kind, ts: approvals.ts })
    .from(approvals)
    .where(eq(approvals.requestId, id))
    .orderBy(approvals.ts);
  return { request: r, approvals: signed };
}

/** The org's requests still in play (waiting for approvers, or approved and not spent yet), newest first. */
export async function listOpenApprovalRequests(orgId: string, limit = 50, now = new Date()) {
  const db = getDb();
  const rows = await db
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.orgId, orgId),
        inArray(approvalRequests.status, ['pending', 'approved']),
        gt(approvalRequests.expiresAt, now),
      ),
    )
    .orderBy(desc(approvalRequests.createdAt), desc(approvalRequests.id))
    .limit(limit);
  const out: { request: RequestRow; status: ApprovalStatus; live: number }[] = [];
  for (const request of rows) out.push({ request, ...(await standingStatus(request, now, db)) });
  return out;
}

export type ApprovalProof =
  | { kind: 'passkey'; assertion: AuthenticationResponseJSON }
  | { kind: 'wallet'; signature: Hex };

/** Injectable for tests (EOA signatures only). */
export const approvalDeps = {
  verifyWallet: (address: `0x${string}`, message: string, signature: Hex) =>
    verifyMessage({ address, message, signature }),
};

/**
 * One approver's signature. The requester cannot approve their own request; each approver counts once. When the
 * count reaches the threshold the request turns approved.
 */
export async function approveRequest(input: {
  orgId: string;
  requestId: string;
  member: MemberRow;
  proof: ApprovalProof;
  now?: Date;
}): Promise<{ status: ApprovalStatus; approvals: number; threshold: number }> {
  const now = input.now ?? new Date();
  const { member } = input;
  if (member.role !== 'owner' && member.role !== 'approver')
    throw new AppError('FORBIDDEN', 'Only owners and approvers can approve orders.');
  return getDb().transaction(async (tx) => {
    if (!APPROVAL_ID.test(input.requestId)) throw new AppError('NOT_FOUND', 'Approval request not found.');
    const locked = await tx.execute(
      sql`select id from approval_requests where id = ${input.requestId} and org_id = ${input.orgId} for update`,
    );
    if (locked.length === 0) throw new AppError('NOT_FOUND', 'Approval request not found.');
    const [r] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, input.requestId));
    if (!r) throw new AppError('NOT_FOUND', 'Approval request not found.');
    const { status } = await standingStatus(r, now, tx);
    if (status === 'expired') throw new AppError('CONFLICT', 'This approval request has expired. Ask again.');
    if (status !== 'pending') throw new AppError('CONFLICT', `This approval request is already ${status}.`);
    if (r.requestedBy === member.id)
      throw new AppError('FORBIDDEN', 'You asked for this order, so another approver must approve it.');
    // ACC-03: an order proposed through an API key belongs to the member who created that key
    if ((await requesterSide(r, tx)).includes(member.id))
      throw new AppError(
        'FORBIDDEN',
        'This order was asked for through an API key you created, so another approver must approve it.',
      );
    const challenge = approvalChallenge(r);
    const creds = await tx
      .select()
      .from(memberCredentials)
      .where(and(eq(memberCredentials.memberId, member.id), eq(memberCredentials.orgId, input.orgId)));
    let signer: string;
    let sig: unknown;
    if (input.proof.kind === 'passkey') {
      const { assertion } = input.proof;
      if (!creds.some((c) => c.kind === 'passkey' && c.credentialId === assertion.id))
        throw new AppError('FORBIDDEN', 'This passkey does not belong to you in this organization.');
      if (challengeOf(assertion) !== challenge)
        throw new AppError('VALIDATION', 'The passkey signed something other than this approval request.');
      await verifyPasskeyAssertion(assertion, challenge, tx);
      signer = assertion.id;
      sig = {
        authenticatorData: assertion.response.authenticatorData,
        clientDataJSON: assertion.response.clientDataJSON,
        signature: assertion.response.signature,
      };
    } else {
      const wallet = creds.find((c) => c.kind === 'wallet')?.walletAddress;
      if (!wallet) throw new AppError('FORBIDDEN', 'You have no wallet in this organization.');
      let ok = false;
      try {
        ok = await approvalDeps.verifyWallet(
          wallet as `0x${string}`,
          walletApprovalMessage(r),
          input.proof.signature,
        );
      } catch {
        ok = false;
      }
      if (!ok) throw new AppError('FORBIDDEN', 'The wallet signature did not verify.');
      signer = wallet;
      sig = { signature: input.proof.signature };
    }
    const inserted = await tx
      .insert(approvals)
      .values({
        requestId: r.id,
        memberId: member.id,
        kind: input.proof.kind,
        challenge,
        signer,
        sig,
        ts: now,
      })
      .onConflictDoNothing()
      .returning({ id: approvals.id });
    if (inserted.length === 0) throw new AppError('CONFLICT', 'You have already approved this request.');
    // ACC-01: only approvals by current owners and approvers count
    const n = await liveApprovalCount(r, tx);
    const next: ApprovalStatus = n >= r.threshold ? 'approved' : 'pending';
    if (next !== r.status)
      await tx.update(approvalRequests).set({ status: next }).where(eq(approvalRequests.id, r.id));
    return { status: next, approvals: n, threshold: r.threshold };
  });
}

/**
 * Spends an approved request on one order, inside the caller's transaction. Refuses unless it is approved, unused,
 * unexpired, of this org, bound to the same proposal hash, asked for by the member who spends it (L-1), and still
 * carried by enough current approvers (ACC-01; `need` is the current policy's n when that is higher).
 */
export async function spendApproval(
  tx: DbOrTx,
  input: {
    orgId: string;
    requestId: string;
    subjectHash: Hex;
    orderId: string;
    memberId?: string;
    need?: number;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const [held] = await tx.execute(
    sql`select id from approval_requests where id = ${input.requestId} and org_id = ${input.orgId} for update`,
  );
  const [r] = held
    ? await tx.select().from(approvalRequests).where(eq(approvalRequests.id, input.requestId))
    : [];
  if (!r) throw new AppError('CONFLICT', 'The approval for this order is no longer valid.');
  if (input.memberId !== undefined && r.requestedBy !== input.memberId)
    throw new AppError('FORBIDDEN', 'This approval was given to another member. Ask for approval yourself.');
  if ((await liveApprovalCount(r, tx)) < Math.max(r.threshold, input.need ?? 0))
    throw new AppError('CONFLICT', 'The approval for this order is no longer valid.');
  const spent = await tx
    .update(approvalRequests)
    .set({ status: 'used', usedAt: now, orderId: input.orderId })
    .where(
      and(
        eq(approvalRequests.id, input.requestId),
        eq(approvalRequests.orgId, input.orgId),
        eq(approvalRequests.status, 'approved'),
        eq(approvalRequests.subjectHash, input.subjectHash),
        gt(approvalRequests.expiresAt, now),
      ),
    )
    .returning({ id: approvalRequests.id });
  if (spent.length !== 1) throw new AppError('CONFLICT', 'The approval for this order is no longer valid.');
}
