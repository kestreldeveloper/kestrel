import { randomBytes } from 'node:crypto';
import type { Hex } from 'viem';
import { getDb } from '../../db/client';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { getProvider } from '../provider';
import {
  getApprovalRequest,
  type OrderProposal,
  orderSubjectHash,
  spendApproval,
  standingStatus,
} from './approvals';
import { type Decision, evaluatePolicy, periodStart } from './policy';
import { approverCount, getMember, getPolicy, linkOrgOrder, type MemberRow, spentSince } from './repository';

// The org path into checkout: before anything is quoted or recorded, the member's role, the org's policy and (when
// the policy asks for them) the approvals are checked. Refusals are plain words. One org order is built at a time
// (a short Redis lock), so two orders cannot both fit under the same budget or spend the same approval.

export type OrgCheckout = {
  orgId: string;
  memberId: string;
  memo?: string | null;
  costCenter?: string | null;
  approvalRequestId?: string | null;
};

export const BUYER_ROLES = new Set(['owner', 'buyer', 'api']);
export const gateSettings = { lockMs: 60_000, now: () => new Date() };

export type Assessment = { decision: Decision; subjectHash: Hex; member: MemberRow };

/** Runs the policy on one proposed card order for a member of the org. */
export async function assessOrgOrder(p: OrderProposal & { memberId: string }): Promise<Assessment> {
  const db = getDb();
  const member = await getMember(p.orgId, p.memberId, db);
  if (!member || member.inviteHash)
    throw new AppError('FORBIDDEN', 'You are not an active member of this organization.');
  if (!BUYER_ROLES.has(member.role))
    throw new AppError('FORBIDDEN', 'Your role cannot place orders for this organization.');
  const policy = await getPolicy(p.orgId, db);
  const product = (await getProvider().catalog()).find((x) => x.id === p.productId);
  if (!product) throw new AppError('VALIDATION', 'This card product does not exist.');
  const now = gateSettings.now();
  const spent =
    policy?.budgetMicros != null && policy.budgetPeriod
      ? await spentSince(p.orgId, periodStart(policy.budgetPeriod, now), db)
      : 0n;
  // the requester cannot approve their own order, so they are not one of the m approvers
  const approvers = (await approverCount(p.orgId, db)) - (member.role === 'owner' ? 1 : 0);
  const decision = evaluatePolicy(
    policy,
    {
      kind: 'order',
      items: [{ productId: p.productId, region: product.region, amountMicros: p.amountMicros }],
      memo: p.memo,
      costCenter: p.costCenter,
    },
    { spentInPeriodMicros: spent, approverCount: Math.max(0, approvers) },
  );
  return { decision, subjectHash: orderSubjectHash(p), member };
}

const lockKey = (orgId: string) => `orgs:checkout-lock:${orgId}`;
const UNLOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

export type OrgHold = {
  commit(order: { orderId: string; amountMicros: bigint }): Promise<void>;
  release(): Promise<void>;
};

/** Checks an org order before checkout builds it. Returns a hold the caller commits (order built) or releases. */
export async function orgCheckoutGate(
  input: OrgCheckout & Omit<OrderProposal, 'orgId' | 'memo' | 'costCenter'>,
): Promise<OrgHold> {
  const token = randomBytes(16).toString('hex');
  const redis = getRedis();
  if ((await redis.set(lockKey(input.orgId), token, 'PX', gateSettings.lockMs, 'NX')) !== 'OK')
    throw new AppError(
      'CONFLICT',
      'Another order for this organization is being built. Try again in a moment.',
    );
  const release = async () => {
    await redis.eval(UNLOCK, 1, lockKey(input.orgId), token).catch(() => undefined);
  };
  try {
    const a = await assessOrgOrder(input);
    const d = a.decision;
    if (d.decision === 'refuse') throw new AppError('FORBIDDEN', d.reason);
    let approvalId: string | null = null;
    if (d.decision === 'needs_approval') {
      const plural = d.n === 1 ? 'approval' : 'approvals';
      if (!input.approvalRequestId)
        throw new AppError(
          'FORBIDDEN',
          `This order needs ${d.n} ${plural} before it can be built. Ask for approval first.`,
        );
      const found = await getApprovalRequest(input.orgId, input.approvalRequestId);
      if (found?.request.kind !== 'order')
        throw new AppError('FORBIDDEN', 'That approval request does not exist in this organization.');
      // L-1: an approval is spent only by the member who asked for it
      if (found.request.requestedBy !== input.memberId)
        throw new AppError(
          'FORBIDDEN',
          'This approval was given to another member. Ask for approval of your own order.',
        );
      // ACC-01: counted against the members and the policy as they are NOW (removed or demoted approvers drop out;
      // a policy that now asks for more approvals than the request carried needs a new request)
      const { status, live } = await standingStatus(found.request, gateSettings.now());
      if (status === 'pending')
        throw new AppError(
          'FORBIDDEN',
          `This order has ${live} of ${found.request.threshold} ${plural}. It cannot be built until all are in.`,
        );
      if (status !== 'approved')
        throw new AppError('FORBIDDEN', `That approval request is ${status}. Ask again.`);
      if (d.n > found.request.threshold)
        throw new AppError(
          'FORBIDDEN',
          `The policy now needs ${d.n} ${plural} and this request was approved for ${found.request.threshold}. Ask for approval again.`,
        );
      if (found.request.subjectHash !== a.subjectHash)
        throw new AppError(
          'FORBIDDEN',
          'This order is not the one that was approved. Ask for approval of this order.',
        );
      approvalId = found.request.id;
    }
    return {
      async commit(order) {
        await getDb().transaction(async (tx) => {
          await linkOrgOrder(tx, {
            orderId: order.orderId,
            orgId: input.orgId,
            memberId: input.memberId,
            amountMicros: order.amountMicros,
            memo: input.memo?.trim() || null,
            costCenter: input.costCenter?.trim() || null,
            approvalRequestId: approvalId,
          });
          if (approvalId)
            await spendApproval(tx, {
              orgId: input.orgId,
              requestId: approvalId,
              subjectHash: a.subjectHash,
              orderId: order.orderId,
              memberId: input.memberId,
              need: d.decision === 'needs_approval' ? d.n : 0,
              now: gateSettings.now(),
            });
        });
      },
      release,
    };
  } catch (err) {
    await release();
    throw err;
  }
}
