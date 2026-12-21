import { decodeFunctionData, encodeFunctionData, pad } from 'viem';
import { describe, expect, test } from 'vitest';
import type { CheckoutContract } from './api';
import { checkoutPayAbi, type DecodedBatch, DecodeRefused, PERMIT_TYPES } from './decode';
import { decodeContract, fillPermitSignature, paymentHashes } from './pay';

const usdg = {
  lines: [{ kind: 'approve' }, { kind: 'deposit' }, { kind: 'fee' }],
} as unknown as DecodedBatch;
const eth = { lines: [{ kind: 'deposit' }, { kind: 'fee' }] } as unknown as DecodedBatch;

describe('paymentHashes', () => {
  test('a batch posts its one hash', () => {
    expect(paymentHashes(usdg, { batched: true, hashes: ['0xb'] })).toEqual(['0xb']);
  });
  test('one by one posts the deposit and fee hashes, never the approve', () => {
    expect(paymentHashes(usdg, { batched: false, hashes: ['0xa', '0xd', '0xf'] })).toEqual(['0xd', '0xf']);
    expect(paymentHashes(eth, { batched: false, hashes: ['0xd', '0xf'] })).toEqual(['0xd', '0xf']);
  });
});

describe('KestrelCheckout path', () => {
  const buyer = '0x1111111111111111111111111111111111111111';
  const usdg = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
  const dep = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
  const safe = '0x2222222222222222222222222222222222222222';
  const checkout = '0x00000000000000000000000000000000c0ffee01';
  const order = {
    orderId: pad('0x0123', { size: 32 }),
    relayRequestId: pad('0x0456', { size: 32 }),
    payer: buyer,
    depository: dep,
    depositAmount: '52290000',
    feeAmount: '750000',
    feeSafe: safe,
    deadline: '1800000000',
  };
  const template = encodeFunctionData({
    abi: checkoutPayAbi,
    functionName: 'payWithPermit',
    args: [
      {
        ...order,
        payer: buyer,
        depository: dep,
        feeSafe: safe,
        depositAmount: 52_290_000n,
        feeAmount: 750_000n,
        deadline: 1_800_000_000n,
      },
      1_800_000_000n,
      0,
      pad('0x00', { size: 32 }),
      pad('0x00', { size: 32 }),
    ],
  });
  const contract: CheckoutContract = {
    address: checkout,
    order,
    orderHash: pad('0x01', { size: 32 }),
    permitTypedData: {
      domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: usdg },
      types: { Permit: PERMIT_TYPES.Permit.map((f) => ({ ...f })) },
      primaryType: 'Permit',
      message: { owner: buyer, spender: checkout, value: '53040000', nonce: '0', deadline: '1800000000' },
    },
    call: { to: checkout, data: template, value: '0' },
  };
  const allowed = { buyer, usdg, depositories: [dep], feeSafe: safe, checkout };

  test('the template decodes to permit, deposit, fee', () => {
    const { decoded } = decodeContract(contract, allowed, 53_040_000n);
    expect(decoded.lines.map((l) => l.kind)).toEqual(['permit', 'deposit', 'fee']);
    expect(decoded.totalOut).toBe(53_040_000n);
  });
  test('the signature fills v, r, s and the filled call still decodes', () => {
    const sig = `0x${'11'.repeat(32)}${'22'.repeat(32)}1b` as `0x${string}`;
    const filled = fillPermitSignature(contract.call, sig);
    const args = decodeFunctionData({ abi: checkoutPayAbi, data: filled.data }).args;
    expect(args[2]).toBe(27);
    expect(args[4]).toBe(`0x${'22'.repeat(32)}`);
    expect(decodeContract(contract, allowed, 53_040_000n, filled).decoded.totalOut).toBe(53_040_000n);
  });
  test('refused without a configured checkout, for another buyer, or above the shown total', () => {
    expect(() => decodeContract(contract, { ...allowed, checkout: undefined }, 53_040_000n)).toThrow(
      DecodeRefused,
    );
    expect(() => decodeContract(contract, { ...allowed, buyer: safe }, 53_040_000n)).toThrow(DecodeRefused);
    expect(() => decodeContract(contract, allowed, 53_039_999n)).toThrow('more than the total shown');
  });
  test('the one contract transaction is the payment hash', () => {
    const d = decodeContract(contract, allowed, 53_040_000n).decoded;
    expect(paymentHashes(d, { batched: false, contract: true, hashes: ['0xc'] })).toEqual(['0xc']);
  });
});
