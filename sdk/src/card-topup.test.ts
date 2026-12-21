// The two-step card's second payment: verifyCardTopup on the shared vectors (sdk-python/tests/card_topup_vectors.json,
// written by gen_card_topup_vectors.ts from this SDK). The Python port replays the same file (test_card_topup.py).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { DecodeRefused } from './decode';
import { type CardTopupExpect, Kestrel, type Order, verifyCardTopup, verifyOrder } from './index';

type Vector = {
  name: string;
  order: Order & { relayRequestId: string[]; depositId: string[]; batchHash: string[] };
  buyer: string;
  feeSafe: string;
  check: CardTopupExpect & { depositId?: string[] };
  expect: { ok?: { lines: { kind: string; amount: string }[]; totalOut: string }; refused?: string };
};
const VECTORS = JSON.parse(
  readFileSync(new URL('../../sdk-python/tests/card_topup_vectors.json', import.meta.url), 'utf8'),
) as Vector[];
const join = (h: string[] | string) => (Array.isArray(h) ? h.join('') : h);
const unwire = (v: Vector): { order: Order; check: CardTopupExpect } => ({
  order: {
    ...v.order,
    relayRequestId: join(v.order.relayRequestId),
    depositId: join(v.order.depositId),
    batchHash: join(v.order.batchHash),
    calls: v.order.calls.map((c) => ({ ...c, data: join(c.data as unknown as string[]) as `0x${string}` })),
  },
  check: { ...v.check, ...(v.check.depositId ? { depositId: join(v.check.depositId) } : {}) },
});

describe('verifyCardTopup (shared vectors)', () => {
  test('there are vectors both ways', () => {
    expect(VECTORS.filter((v) => v.expect.ok).length).toBeGreaterThanOrEqual(3);
    expect(VECTORS.filter((v) => v.expect.refused).length).toBeGreaterThanOrEqual(8);
  });
  for (const v of VECTORS)
    test(v.name, () => {
      const { order, check } = unwire(v);
      let got: unknown;
      try {
        const d = verifyCardTopup(order, v.buyer, v.feeSafe, check);
        got = { ok: { lines: d.lines.map((l) => ({ kind: l.kind, amount: l.amount.toString() })), totalOut: d.totalOut.toString() } };
      } catch (e) {
        if (!(e instanceof DecodeRefused)) throw e;
        got = { refused: e.why };
      }
      expect(got).toEqual(v.expect);
    });
  test('the card payment of a two-step card (no fee) passes verifyOrder with the card amount pinned', () => {
    const { order } = unwire(VECTORS.find((v) => v.name === 'not a top-up (the card payment)') as Vector);
    const d = verifyOrder(order, '0x1111111111111111111111111111111111111111', '0x00000000000000000000000000000000000fee05', {
      cardMicros: 50_000_000n,
    });
    expect(d.lines.some((l) => l.kind === 'fee')).toBe(false);
  });
});

test('Kestrel.cardTopup posts to the card order', async () => {
  const seen: { url: string; body: string }[] = [];
  const k = new Kestrel({
    baseUrl: 'https://api.example.test/',
    fetch: (async (url: string, init: RequestInit) => {
      seen.push({ url, body: String(init.body) });
      return new Response('{"orderId":"ord_x","leg":"topup"}', { status: 201 });
    }) as unknown as typeof fetch,
  });
  const o = await k.cardTopup('ord_1', { buyer: '0x1111111111111111111111111111111111111111' });
  expect(o.leg).toBe('topup');
  expect(seen[0]?.url).toBe('https://api.example.test/v1/checkout/ord_1/topup');
  expect(JSON.parse(seen[0]?.body ?? '{}')).toEqual({ buyer: '0x1111111111111111111111111111111111111111' });
  // a repeat top-up names its amount
  await k.cardTopup('ord_1', { buyer: '0x1111111111111111111111111111111111111111', amountUsd: '25.50' });
  expect(JSON.parse(seen[1]?.body ?? '{}')).toEqual({
    buyer: '0x1111111111111111111111111111111111111111',
    amountUsd: '25.50',
  });
});
