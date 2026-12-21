import type { orgPolicies } from '../../db/schema';

// The policy engine (spec section 4). Pure: the caller loads the policy, the period's spend and the approver count.
// Order of checks: what may never pass (missing memo or cost center, product, region, card size, budget, too few
// approvers) refuses first; then an amount over the approval line needs n approvals; anything else is allowed.

export type Policy = Pick<
  typeof orgPolicies.$inferSelect,
  | 'maxPerCardMicros'
  | 'budgetPeriod'
  | 'budgetMicros'
  | 'approvalThreshold'
  | 'approvalAboveMicros'
  | 'allowedProducts'
  | 'allowedRegions'
  | 'memoRequired'
  | 'costCenterRequired'
>;

export type ProposalItem = { productId: string; region: string | null; amountMicros: bigint };
/** One card order, or a batch (its rows and their total). */
export type Proposal = {
  kind: 'order' | 'batch';
  items: ProposalItem[];
  memo?: string | null;
  costCenter?: string | null;
};
export type PolicyContext = {
  /** Face value already ordered in the current budget period. */
  spentInPeriodMicros: bigint;
  /** Active owners and approvers (m of n-of-m). */
  approverCount: number;
};

export type Decision =
  | { decision: 'allow'; totalMicros: bigint }
  | { decision: 'needs_approval'; n: number; m: number; totalMicros: bigint }
  | { decision: 'refuse'; reason: string };

export const DEFAULT_POLICY: Policy = {
  maxPerCardMicros: null,
  budgetPeriod: null,
  budgetMicros: null,
  approvalThreshold: 0,
  approvalAboveMicros: null,
  allowedProducts: null,
  allowedRegions: null,
  memoRequired: false,
  costCenterRequired: false,
};

const usd = (micros: bigint): string => {
  const whole = micros / 1_000_000n;
  const cents = (micros % 1_000_000n) / 10_000n;
  return `${whole}.${cents.toString().padStart(2, '0')} USD`;
};
const blank = (s: string | null | undefined) => !s || s.trim() === '';

export function evaluatePolicy(policy: Policy | null, p: Proposal, ctx: PolicyContext): Decision {
  const refuse = (reason: string): Decision => ({ decision: 'refuse', reason });
  if (!policy) return refuse('This organization has no spending policy yet. An owner must set one.');
  if (p.items.length === 0) return refuse('There is nothing to order.');
  if (policy.memoRequired && blank(p.memo)) return refuse('A memo is required for every order.');
  if (policy.costCenterRequired && blank(p.costCenter))
    return refuse('A cost center is required for every order.');
  let total = 0n;
  for (const item of p.items) {
    if (item.amountMicros <= 0n) return refuse('Each card must carry a positive amount.');
    if (policy.allowedProducts && !policy.allowedProducts.includes(item.productId))
      return refuse(`The card product ${item.productId} is not allowed by this organization's policy.`);
    if (policy.allowedRegions) {
      if (!item.region) return refuse('The card region is not known, so the policy cannot allow it.');
      if (!policy.allowedRegions.includes(item.region))
        return refuse(`Cards for region ${item.region} are not allowed by this organization's policy.`);
    }
    if (policy.maxPerCardMicros !== null && item.amountMicros > policy.maxPerCardMicros)
      return refuse(`Each card may carry at most ${usd(policy.maxPerCardMicros)}.`);
    total += item.amountMicros;
  }
  if (policy.budgetMicros !== null) {
    if (!policy.budgetPeriod) return refuse('The budget has no period set. An owner must fix the policy.');
    const left = policy.budgetMicros - ctx.spentInPeriodMicros;
    if (total > left)
      return refuse(
        `This would go over the ${policy.budgetPeriod} budget: ${usd(left > 0n ? left : 0n)} is left of ${usd(policy.budgetMicros)}.`,
      );
  }
  const n = policy.approvalThreshold;
  if (n > 0 && (policy.approvalAboveMicros === null || total > policy.approvalAboveMicros)) {
    if (ctx.approverCount < n)
      return refuse(
        `This order needs ${n} approvals but the organization has only ${ctx.approverCount} approver${ctx.approverCount === 1 ? '' : 's'}.`,
      );
    return { decision: 'needs_approval', n, m: ctx.approverCount, totalMicros: total };
  }
  return { decision: 'allow', totalMicros: total };
}

/** Start of the current UTC budget period: the day, the week (Monday) or the month. */
export function periodStart(period: 'day' | 'week' | 'month', now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (period === 'month') d.setUTCDate(1);
  return d;
}
