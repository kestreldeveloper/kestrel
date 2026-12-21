// SDK-05 PoC of the final rescore, flipped to the safe outcome, and SDK-06: the `cardMicros` pin is typed
// `bigint | string` and the README passes a bigint, but the pin only parsed strings, so the README's own call refused
// every honest order. The README calls are read out of sdk/README.md and run as written, so docs and code cannot drift.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { DecodeRefused, MAX_UINT256, type Order, ROBINHOOD, verifyOrder } from './index';

const BUYER = '0x1111111111111111111111111111111111111111';
const SAFE = '0x3333333333333333333333333333333333333333';
const ID = `0x${'ab'.repeat(32)}` as const;
const dep = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']);
const calls = (deposit: bigint, fee: bigint) => [
  {
    to: ROBINHOOD.usdg,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROBINHOOD.relayDepository, deposit] }),
    value: '0',
  },
  {
    to: ROBINHOOD.relayDepository,
    data: encodeFunctionData({ abi: dep, functionName: 'depositErc20', args: [BUYER, ROBINHOOD.usdg, deposit, ID] }),
    value: '0',
  },
  {
    to: ROBINHOOD.usdg,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SAFE, fee] }),
    value: '0',
  },
];
const order = (deposit: bigint, fee: bigint, card = '50000000'): Order =>
  ({
    orderId: 'ord_x',
    status: 'built',
    lockedUntil: new Date(Date.now() + 600_000).toISOString(),
    fees: {
      cardMicros: card,
      providerFeeMicros: '2250000',
      relayFeeMicros: '40000',
      kestrelFeeMicros: fee.toString(),
      totalMicros: (deposit + fee).toString(),
      maxTotalMicros: '99000000',
    },
    pay: { asset: 'USDG', amount: (deposit + fee).toString(), decimals: 6 },
    relayRequestId: ID,
    depositId: ID,
    batchHash: '0x',
    calls: calls(deposit, fee),
  }) as Order;

const HONEST = () => order(52_290_000n, 750_000n);
const FEE_080 = () => order(52_290_000n, 800_000n);
const CARD_SWAP = () => order(62_290_000n, 900_000n, '60000000');

/** The `verifyOrder(...)` calls of the README's first ts block, exactly as written there. */
function readmeCalls(): string[] {
  const md = readFileSync(join(import.meta.dir, '..', 'README.md'), 'utf8');
  const block = /```ts\n([\s\S]*?)```/.exec(md)?.[1] ?? '';
  const out: string[] = [];
  for (const line of block.split('\n')) {
    const at = line.indexOf('verifyOrder(');
    if (at < 0 || line.trimStart().startsWith('import')) continue;
    // the call runs to its matching closing parenthesis
    let depth = 0;
    let end = -1;
    for (let i = at + 'verifyOrder'.length; i < line.length; i++) {
      if (line[i] === '(') depth++;
      else if (line[i] === ')' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end > 0) out.push(line.slice(at, end));
  }
  return out;
}

/** Runs one README call with `order` (and `k.order(...)`) answering `o`. */
async function runReadme(call: string, o: Order) {
  const k = { order: async () => o };
  const run = new Function(
    'verifyOrder',
    'order',
    'buyer',
    'feeSafe',
    'k',
    `return (async () => ${call})();`,
  ) as (...a: unknown[]) => Promise<ReturnType<typeof verifyOrder>>;
  return run(verifyOrder, o, BUYER, SAFE, k);
}

describe('SDK-06: the README cardMicros pin', () => {
  const found = readmeCalls();

  test('the README still shows a bigint cardMicros pin (the call this file checks)', () => {
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(found.some((c) => c.includes('cardMicros: 50_000_000n'))).toBe(true);
  });

  test('each README call, as written, passes the honest order', async () => {
    for (const call of found) expect((await runReadme(call, HONEST())).totalOut).toBe(53_040_000n);
  });

  test('each README call, as written, refuses a 0.80 USDG fee on the 50 USDG card', async () => {
    for (const call of found) await expect(runReadme(call, FEE_080())).rejects.toThrow('fee above the Kestrel fee rate');
  });

  test('each README call, as written, refuses the card amount swapped to 60 USDG', async () => {
    for (const call of found)
      await expect(runReadme(call, CARD_SWAP())).rejects.toThrow('card amount differs from the one asked for');
  });

  test('a bigint and the same canonical string pin agree', () => {
    expect(verifyOrder(HONEST(), BUYER, SAFE, { cardMicros: 50_000_000n }).totalOut).toBe(53_040_000n);
    expect(verifyOrder(HONEST(), BUYER, SAFE, { cardMicros: '50000000' }).totalOut).toBe(53_040_000n);
  });

  test('a negative, oversized, padded, hex, fractional or non-numeric pin is refused', () => {
    const bad: unknown[] = [
      -1n,
      -50_000_000n,
      MAX_UINT256 + 1n,
      '-50000000',
      '050000000',
      '0x2faf080',
      '50000000.0',
      ' 50000000',
      '5e7',
      '',
      50_000_000,
      null,
    ];
    for (const cardMicros of bad)
      expect(() => verifyOrder(HONEST(), BUYER, SAFE, { cardMicros } as never)).toThrow(DecodeRefused);
  });
});

// The final rescore's PoC (sdk05.audit-poc.test.ts), flipped: each attack is now refused.
describe('SDK-05 PoC, flipped', () => {
  test('control: honest 0.75 USDG fee passes', () => {
    expect(verifyOrder(HONEST(), BUYER, SAFE).totalOut).toBe(53_040_000n);
  });
  test('ATTACK refused: fee raised to 5 USDG (10% of card), no pins passed', () => {
    expect(() => verifyOrder(order(52_290_000n, 5_000_000n), BUYER, SAFE)).toThrow(DecodeRefused);
  });
  test('ATTACK refused: fee 0.80 USDG (just over 1.5%) with cardMicros pinned', () => {
    expect(() => verifyOrder(FEE_080(), BUYER, SAFE, { cardMicros: 50_000_000n })).toThrow(
      'fee above the Kestrel fee rate',
    );
  });
  test('ATTACK refused: card amount swapped to 60 USDG with cardMicros 50 pinned', () => {
    expect(() => verifyOrder(CARD_SWAP(), BUYER, SAFE, { cardMicros: 50_000_000n })).toThrow(
      'card amount differs from the one asked for',
    );
  });
});
