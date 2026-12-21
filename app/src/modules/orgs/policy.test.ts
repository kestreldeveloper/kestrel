import { describe, expect, test } from 'bun:test';
import { DEFAULT_POLICY, evaluatePolicy, type Policy, periodStart } from './policy';

const usd = (n: number) => BigInt(Math.round(n * 100)) * 10_000n;
const card = (amount: number, productId = 'visa-us-virtual', region: string | null = 'US') => ({
  kind: 'order' as const,
  items: [{ productId, region, amountMicros: usd(amount) }],
});
const ctx = { spentInPeriodMicros: 0n, approverCount: 2 };
const policy = (over: Partial<Policy>): Policy => ({ ...DEFAULT_POLICY, ...over });

describe('policy engine', () => {
  test('no policy refuses; the default policy allows', () => {
    expect(evaluatePolicy(null, card(50), ctx)).toMatchObject({ decision: 'refuse' });
    expect(evaluatePolicy(DEFAULT_POLICY, card(50), ctx)).toEqual({
      decision: 'allow',
      totalMicros: usd(50),
    });
  });

  test('memo and cost center required', () => {
    const p = policy({ memoRequired: true, costCenterRequired: true });
    expect(evaluatePolicy(p, card(5), ctx)).toEqual({
      decision: 'refuse',
      reason: 'A memo is required for every order.',
    });
    expect(evaluatePolicy(p, { ...card(5), memo: '  ' }, ctx)).toMatchObject({ decision: 'refuse' });
    expect(evaluatePolicy(p, { ...card(5), memo: 'gift' }, ctx)).toEqual({
      decision: 'refuse',
      reason: 'A cost center is required for every order.',
    });
    expect(evaluatePolicy(p, { ...card(5), memo: 'gift', costCenter: 'CC-1' }, ctx).decision).toBe('allow');
  });

  test('allowed products and regions', () => {
    const p = policy({ allowedProducts: ['visa-us-virtual'], allowedRegions: ['US'] });
    expect(evaluatePolicy(p, card(5), ctx).decision).toBe('allow');
    expect(evaluatePolicy(p, card(5, 'mastercard-global-virtual', 'US'), ctx)).toMatchObject({
      decision: 'refuse',
      reason: expect.stringContaining('mastercard-global-virtual'),
    });
    expect(evaluatePolicy(policy({ allowedRegions: ['US'] }), card(5, 'x', 'GLOBAL'), ctx)).toMatchObject({
      decision: 'refuse',
      reason: expect.stringContaining('GLOBAL'),
    });
    expect(evaluatePolicy(policy({ allowedRegions: ['US'] }), card(5, 'x', null), ctx)).toMatchObject({
      decision: 'refuse',
    });
  });

  test('per-card max, with the limit in plain words', () => {
    const p = policy({ maxPerCardMicros: usd(100) });
    expect(evaluatePolicy(p, card(100), ctx).decision).toBe('allow');
    expect(evaluatePolicy(p, card(100.01), ctx)).toEqual({
      decision: 'refuse',
      reason: 'Each card may carry at most 100.00 USD.',
    });
  });

  test('budget per period counts what was already spent; a batch counts its total', () => {
    const p = policy({ budgetPeriod: 'month', budgetMicros: usd(1000) });
    expect(evaluatePolicy(p, card(400), { ...ctx, spentInPeriodMicros: usd(600) }).decision).toBe('allow');
    expect(evaluatePolicy(p, card(400.01), { ...ctx, spentInPeriodMicros: usd(600) })).toMatchObject({
      decision: 'refuse',
      reason: expect.stringContaining('400.00 USD is left of 1000.00 USD'),
    });
    const batch = {
      kind: 'batch' as const,
      items: [600, 500].map((a) => ({ productId: 'visa-us-virtual', region: 'US', amountMicros: usd(a) })),
    };
    expect(evaluatePolicy(p, batch, ctx)).toMatchObject({ decision: 'refuse' });
    expect(evaluatePolicy(policy({ budgetMicros: usd(1) }), card(1), ctx)).toMatchObject({
      decision: 'refuse',
    });
  });

  test('n-of-m approvals, above a line, and never more than the approvers there are', () => {
    const p = policy({ approvalThreshold: 2, approvalAboveMicros: usd(100) });
    expect(evaluatePolicy(p, card(100), ctx).decision).toBe('allow');
    expect(evaluatePolicy(p, card(101), ctx)).toEqual({
      decision: 'needs_approval',
      n: 2,
      m: 2,
      totalMicros: usd(101),
    });
    expect(evaluatePolicy(p, card(101), { ...ctx, approverCount: 1 })).toMatchObject({
      decision: 'refuse',
      reason: 'This order needs 2 approvals but the organization has only 1 approver.',
    });
    expect(evaluatePolicy(policy({ approvalThreshold: 1 }), card(1), ctx)).toMatchObject({
      decision: 'needs_approval',
      n: 1,
    });
  });

  test('refusals come before approvals; zero and empty orders refused', () => {
    const p = policy({ approvalThreshold: 1, maxPerCardMicros: usd(10) });
    expect(evaluatePolicy(p, card(11), ctx).decision).toBe('refuse');
    expect(evaluatePolicy(p, card(0), ctx).decision).toBe('refuse');
    expect(evaluatePolicy(p, { kind: 'batch', items: [] }, ctx).decision).toBe('refuse');
  });

  test('UTC periods: day, week from Monday, month', () => {
    const now = new Date('2026-12-19T15:30:00Z'); // a Saturday
    expect(periodStart('day', now).toISOString()).toBe('2026-12-19T00:00:00.000Z');
    expect(periodStart('week', now).toISOString()).toBe('2026-12-14T00:00:00.000Z');
    expect(periodStart('month', now).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(periodStart('week', new Date('2026-12-14T00:00:00Z')).toISOString()).toBe(
      '2026-12-14T00:00:00.000Z',
    );
  });
});
