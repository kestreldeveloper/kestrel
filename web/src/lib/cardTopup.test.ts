import { encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { describe, expect, test } from 'vitest';
import type { Checkout } from './api';
import { decodeCardTopup } from './cardTopup';
import type { Allowed } from './decode';

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const DEP = '0x4cd00e387622c35bddb9b4c962c136462338bc31' as const;
const SAFE = '0x00000000000000000000000000000000000fee05' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const ID = `0x${'ab'.repeat(32)}` as Hex;
const abi = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']);
const allowed: Allowed = { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: SAFE };

const fees = (card: bigint, fee: bigint, total: bigint) => ({
  cardMicros: card.toString(),
  providerFeeMicros: '1600000',
  relayFeeMicros: '40000',
  kestrelFeeMicros: fee.toString(),
  totalMicros: total.toString(),
  maxTotalMicros: (total + 1_000_000n).toString(),
});
const card: Checkout = {
  orderId: 'ord_card',
  status: 'issued',
  lockedUntil: '2026-12-21T00:00:00.000Z',
  fees: fees(50_000_000n, 0n, 10_040_000n),
  relayRequestId: ID,
  batchHash: ID,
  calls: [],
  leg: 'card',
  topupRequired: true,
};
function leg(
  o: { fee?: bigint; parent?: string; legKind?: 'card' | 'topup'; cardMicros?: bigint } = {},
): Checkout {
  const A = 51_640_000n;
  const fee = o.fee ?? 750_000n;
  return {
    orderId: 'ord_leg',
    status: 'built',
    lockedUntil: '2026-12-21T00:15:00.000Z',
    fees: fees(o.cardMicros ?? 50_000_000n, fee, A + fee),
    pay: { asset: 'USDG', amount: (A + fee).toString(), decimals: 6 },
    relayRequestId: ID,
    depositId: ID,
    batchHash: ID,
    calls: [
      {
        to: USDG,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEP, A] }),
        value: '0',
      },
      {
        to: DEP,
        data: encodeFunctionData({ abi, functionName: 'depositErc20', args: [BUYER, USDG, A, ID] }),
        value: '0',
      },
      ...(fee > 0n
        ? [
            {
              to: USDG,
              data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SAFE, fee] }),
              value: '0',
            },
          ]
        : []),
    ] as Checkout['calls'],
    leg: o.legKind ?? 'topup',
    parentOrderId: o.parent ?? 'ord_card',
  };
}

describe('decodeCardTopup (the second signature)', () => {
  test('a top-up of this card with the 1.5% fee is shown', () => {
    const d = decodeCardTopup(leg(), card, allowed);
    expect(d.lines.map((l) => l.kind)).toEqual(['approve', 'deposit', 'fee']);
  });
  test('a top-up of another card is refused', () => {
    expect(() => decodeCardTopup(leg({ parent: 'ord_other' }), card, allowed)).toThrow(
      'top-up of another card',
    );
  });
  test('a card payment passed as the top-up is refused', () => {
    expect(() => decodeCardTopup(leg({ legKind: 'card' }), card, allowed)).toThrow('not a top-up payment');
  });
  test('a fee one unit above 1.5% of the card is refused', () => {
    expect(() => decodeCardTopup(leg({ fee: 750_001n }), card, allowed)).toThrow(
      'fee above the Kestrel fee rate',
    );
  });
  test('the fee the card payment already carried counts against the same 1.5%', () => {
    const paid = { ...card, fees: { ...card.fees, kestrelFeeMicros: '1' } };
    expect(() => decodeCardTopup(leg(), paid, allowed)).toThrow('fee above the Kestrel fee rate');
  });
  test('a top-up for another card amount is refused', () => {
    expect(() => decodeCardTopup(leg({ cardMicros: 50_000_001n }), card, allowed)).toThrow(
      'card amount differs',
    );
  });
  test('a top-up for another wallet is refused', () => {
    expect(() =>
      decodeCardTopup(leg(), card, { ...allowed, buyer: '0x2222222222222222222222222222222222222222' }),
    ).toThrow();
  });
  test('a later load of the amount asked is shown, with the fee held to 1.5% of that amount', () => {
    // 20 USD asked: fee 0.30 is the most allowed
    const d = decodeCardTopup(leg({ cardMicros: 20_000_000n, fee: 300_000n }), card, allowed, 20_000_000n);
    expect(d.lines.map((l) => l.kind)).toEqual(['approve', 'deposit', 'fee']);
    expect(() =>
      decodeCardTopup(leg({ cardMicros: 20_000_000n, fee: 300_001n }), card, allowed, 20_000_000n),
    ).toThrow('fee above the Kestrel fee rate');
  });
  test('the fee a bulk card paid up front counts toward its first load only', () => {
    const bulk = (credited?: number): Checkout => ({
      ...card,
      fees: { ...card.fees, kestrelFeeMicros: '750000' },
      progress: {
        status: 'fulfilled',
        leg: 'card',
        supportId: null,
        topup: { due: false, available: true, latest: null, ...(credited === undefined ? {} : { credited }) },
      },
    });
    const again = leg({ cardMicros: 20_000_000n, fee: 300_000n });
    expect(decodeCardTopup(again, bulk(1), allowed, 20_000_000n).lines).toHaveLength(3);
    // still 1.5% of the amount of this load, no more
    const over = leg({ cardMicros: 20_000_000n, fee: 300_001n });
    expect(() => decodeCardTopup(over, bulk(1), allowed, 20_000_000n)).toThrow('fee above');
    // the first load, or one the API does not count: the fee was already paid with the card
    expect(() => decodeCardTopup(again, bulk(0), allowed, 20_000_000n)).toThrow('fee above');
    expect(() => decodeCardTopup(again, bulk(), allowed, 20_000_000n)).toThrow('fee above');
    // a first load of less than the face value carries no fee at all
    const free = leg({ cardMicros: 20_000_000n, fee: 0n });
    expect(decodeCardTopup(free, bulk(0), allowed, 20_000_000n).lines).toHaveLength(2);
  });
  test('a load for another amount than the one asked is refused', () => {
    expect(() => decodeCardTopup(leg({ cardMicros: 50_000_000n }), card, allowed, 20_000_000n)).toThrow(
      'load amount differs from the amount asked',
    );
  });
  test('a load of nothing is refused', () => {
    expect(() => decodeCardTopup(leg(), card, allowed, 0n)).toThrow('nothing to load');
  });
});
