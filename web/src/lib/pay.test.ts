import { describe, expect, test } from 'vitest';
import type { DecodedBatch } from './decode';
import { paymentHashes } from './pay';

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
