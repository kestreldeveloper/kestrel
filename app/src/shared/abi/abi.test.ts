import { describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Abi, AbiParameter } from 'viem';
import { diff, render } from '../../../scripts/export-abis';
import { checkoutEventsAbi, ORDER_TYPE } from '../../modules/checkout/contract';
import { checkoutPayAbi } from '../decode';
import { kestrelCheckoutAbi, receiptAnchorAbi } from '.';

// The app's ABI fragments are written by hand (src/modules/checkout/contract.ts, src/shared/decode.ts). Each one must
// equal the item of the same name in the ABI exported from the contract build, names and indexed flags included:
// decodeEventLog and encodeFunctionData use them, so a rename or a reordered field would silently break settlement.

type Item = Abi[number];

function normParam(p: AbiParameter & { indexed?: boolean }, event: boolean): unknown {
  const out: Record<string, unknown> = { name: p.name ?? '', type: p.type };
  if (event) out.indexed = p.indexed === true;
  if ('components' in p && p.components) out.components = p.components.map((c) => normParam(c, false));
  return out;
}

function norm(item: Item): unknown {
  if (item.type === 'event') {
    return { type: 'event', name: item.name, inputs: item.inputs.map((p) => normParam(p, true)) };
  }
  if (item.type === 'function') {
    return {
      type: 'function',
      name: item.name,
      inputs: item.inputs.map((p) => normParam(p, false)),
      outputs: item.outputs.map((p) => normParam(p, false)),
      stateMutability: item.stateMutability,
    };
  }
  return item;
}

function exported(type: 'event' | 'function', name: string): Item {
  const hit = (kestrelCheckoutAbi as unknown as Abi).filter(
    (i) => i.type === type && 'name' in i && i.name === name,
  );
  expect(hit).toHaveLength(1);
  return hit[0] as Item;
}

describe('exported ABIs (src/shared/abi)', () => {
  test('match the contract build: abi:check passes', () => {
    expect(diff(render())).toEqual([]);
  });

  test('abi:check catches a changed, missing or extra file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kestrel-abi-'));
    try {
      cpSync(join(import.meta.dir), dir, { recursive: true });
      const files = render();
      expect(diff(files, dir)).toEqual([]);
      writeFileSync(join(dir, 'ReceiptAnchor.ts'), `${files.get('ReceiptAnchor.ts')}// edited\n`);
      rmSync(join(dir, 'index.ts'));
      writeFileSync(join(dir, 'Stale.ts'), 'export const staleAbi = [] as const;\n');
      expect(diff(files, dir)).toEqual([
        'src/shared/abi/ReceiptAnchor.ts differs from contracts/out',
        'src/shared/abi/index.ts is missing',
        'src/shared/abi/Stale.ts is not generated from contracts/out (remove it)',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ReceiptAnchor exposes the anchoring entry points the hourly job needs', () => {
    const names = (receiptAnchorAbi as unknown as Abi)
      .filter((i) => i.type === 'function')
      .map((i) => (i as { name: string }).name);
    for (const fn of ['anchor', 'supersede', 'nextHour', 'rootOf', 'isAnchored', 'FIRST_HOUR']) {
      expect(names).toContain(fn);
    }
  });
});

describe('hand-written fragments equal the exported ABI', () => {
  test('CheckoutReceipt event (src/modules/checkout/contract.ts)', () => {
    for (const item of checkoutEventsAbi as unknown as Abi) {
      if (item.type !== 'event') continue;
      expect(norm(item)).toEqual(norm(exported('event', item.name)));
    }
    expect(checkoutEventsAbi.length).toBeGreaterThan(0);
  });

  test('payWithPermit and its Order struct (src/shared/decode.ts)', () => {
    const fns = (checkoutPayAbi as unknown as Abi).filter((i) => i.type === 'function');
    expect(fns.length).toBeGreaterThan(0);
    for (const item of fns) {
      if (item.type !== 'function') continue;
      expect(norm(item)).toEqual(norm(exported('function', item.name)));
    }
  });

  test('ORDER_TYPE (the EIP-712 type string) lists the Order struct fields of the build, in order', () => {
    const pay = exported('function', 'pay');
    if (pay.type !== 'function') throw new Error('pay is not a function');
    const order = pay.inputs[0] as AbiParameter & { components: readonly AbiParameter[] };
    const fields = order.components.map((c) => `${c.type} ${c.name}`).join(',');
    expect(ORDER_TYPE).toBe(`Order(${fields})`);
  });
});
