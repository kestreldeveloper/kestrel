import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { encodeFunctionData, erc20Abi, type Hex, pad, parseAbi } from 'viem';
import {
  type Allowed,
  amountFromWire,
  type Call,
  type ContractMode,
  type ContractOrder,
  callsFromWire,
  checkoutPayAbi,
  contractFromWire,
  DecodeRefused,
  decodeBulkBatch,
  decodeCheckoutBatch,
  decodeTopupBatch,
  PERMIT_TYPES,
  type PermitTypedData,
  TOPUP_SOURCES,
  type WireCall,
  type WireContract,
} from './decode';

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const DEP = '0x4cd00e387622c35bddb9b4c962c136462338bc31' as const;
const SAFE = '0x00000000000000000000000000000000000fee05' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const ID = `0x${'ab'.repeat(32)}` as Hex;
const abi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);
const allowed: Allowed = { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: SAFE, depositId: ID };

function refusal(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof DecodeRefused) return e.why;
    throw e;
  }
  return 'accepted';
}

describe('decodeCheckoutBatch', () => {
  const approve: Call = {
    to: USDG,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEP, 10n] }),
    value: 0n,
  };
  test('a depositNative call in a USDG batch is refused as "not a USDG deposit"', () => {
    const native: Call = {
      to: DEP,
      data: encodeFunctionData({ abi, functionName: 'depositNative', args: [BUYER, ID] }),
      value: 0n,
    };
    expect(refusal(() => decodeCheckoutBatch([approve, native], allowed, 100n))).toBe('not a USDG deposit');
  });
  test('data that is no depository call is still "unknown depository call"', () => {
    const junk: Call = { to: DEP, data: '0xdeadbeef', value: 0n };
    expect(refusal(() => decodeCheckoutBatch([approve, junk], allowed, 100n))).toBe(
      'unknown depository call',
    );
  });
  test('a USDG deposit for the buyer passes', () => {
    const dep: Call = {
      to: DEP,
      data: encodeFunctionData({ abi, functionName: 'depositErc20', args: [BUYER, USDG, 10n, ID] }),
      value: 0n,
    };
    expect(decodeCheckoutBatch([approve, dep], allowed, 10n).totalOut).toBe(10n);
  });
});

describe('decodeCheckoutBatch, contract mode (KestrelCheckout.payWithPermit)', () => {
  const CHECKOUT = '0x00000000000000000000000000000000c0ffee01' as const;
  const OTHER = '0x2222222222222222222222222222222222222222' as const;
  const DEPOSIT = 52_330_000n;
  const FEE = 750_000n;
  const DEADLINE = 1_800_000_000n;
  const cAllowed: Allowed = { ...allowed, checkout: CHECKOUT };
  const order = (over: Partial<ContractOrder> = {}): ContractOrder => ({
    orderId: pad('0x0123456789abcdef0123456789abcdef', { size: 32 }),
    relayRequestId: ID,
    payer: BUYER,
    depository: DEP,
    depositAmount: DEPOSIT,
    feeAmount: FEE,
    feeSafe: SAFE,
    deadline: DEADLINE,
    ...over,
  });
  const permit = (
    m: Partial<PermitTypedData['message']> = {},
    over: Partial<PermitTypedData> = {},
  ): PermitTypedData => ({
    domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: USDG },
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: { owner: BUYER, spender: CHECKOUT, value: DEPOSIT + FEE, nonce: 0n, deadline: DEADLINE, ...m },
    ...over,
  });
  const call = (o = order(), permitDeadline = DEADLINE, to: Hex = CHECKOUT, value = 0n): Call => ({
    to,
    data: encodeFunctionData({
      abi: checkoutPayAbi,
      functionName: 'payWithPermit',
      args: [
        { ...o, payer: o.payer as Hex, depository: o.depository as Hex, feeSafe: o.feeSafe as Hex },
        permitDeadline,
        27,
        pad('0x11', { size: 32 }),
        pad('0x22', { size: 32 }),
      ],
    }),
    value,
  });
  const run = (
    calls: Call[],
    o: { allowed?: Allowed; shown?: bigint; unit?: 'USDG' | 'ETH'; mode?: ContractMode } = {},
  ) =>
    refusal(() =>
      decodeCheckoutBatch(
        calls,
        o.allowed ?? cAllowed,
        o.shown ?? DEPOSIT + FEE,
        o.unit ?? 'USDG',
        o.mode ?? { order: order(), permit: permit() },
      ),
    );

  test('the call template and its permit pass: permit, deposit, fee; total is deposit + fee', () => {
    const d = decodeCheckoutBatch([call()], cAllowed, DEPOSIT + FEE, 'USDG', {
      order: order(),
      permit: permit(),
    });
    expect(d.totalOut).toBe(DEPOSIT + FEE);
    expect(d.lines).toEqual([
      { kind: 'permit', amount: DEPOSIT + FEE },
      { kind: 'deposit', amount: DEPOSIT },
      { kind: 'fee', amount: FEE },
    ]);
  });
  test('the selector is payWithPermit (0xcf406189)', () => {
    expect(call().data.slice(0, 10)).toBe('0xcf406189');
  });
  test('an EIP712Domain entry in types is fine when it is the standard one', () => {
    const types = {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ...PERMIT_TYPES,
    };
    expect(run([call()], { mode: { order: order(), permit: permit({}, { types }) } })).toBe('accepted');
  });
  test('the wire form parses to the same mode', () => {
    const w = {
      order: {
        orderId: order().orderId,
        relayRequestId: ID,
        payer: BUYER,
        depository: DEP,
        depositAmount: DEPOSIT.toString(),
        feeAmount: FEE.toString(),
        feeSafe: SAFE,
        deadline: DEADLINE.toString(),
      },
      permitTypedData: {
        domain: permit().domain,
        types: { Permit: PERMIT_TYPES.Permit.map((f) => ({ ...f })) },
        primaryType: 'Permit',
        message: {
          owner: BUYER,
          spender: CHECKOUT,
          value: (DEPOSIT + FEE).toString(),
          nonce: '0',
          deadline: DEADLINE.toString(),
        },
      },
    };
    expect(run([call()], { mode: contractFromWire(w) })).toBe('accepted');
    expect(refusal(() => contractFromWire({ ...w, order: { ...w.order, depositAmount: 'lots' } }))).toBe(
      'the contract payment does not parse',
    );
  });

  const refusals: [string, () => string][] = [
    ['the checkout contract takes USDG only', () => run([call()], { unit: 'ETH' })],
    ['no checkout contract is configured', () => run([call()], { allowed })],
    ['unexpected number of calls', () => run([call(), call()])],
    ['unexpected number of calls', () => run([])],
    ['call to an unknown contract', () => run([call(order(), DEADLINE, OTHER)])],
    ['sends ETH', () => run([call(order(), DEADLINE, CHECKOUT, 1n)])],
    ['unknown checkout call', () => run([{ to: CHECKOUT, data: '0xdeadbeef', value: 0n }])],
    [
      'unknown checkout call',
      () => run([{ to: CHECKOUT, data: call().data.slice(0, -2) as Hex, value: 0n }]),
    ],
    [
      'unknown checkout call',
      () =>
        run([
          {
            to: CHECKOUT,
            data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [CHECKOUT, 1n] }),
            value: 0n,
          },
        ]),
    ],
    ['order id differs', () => run([call(order({ orderId: pad('0x01', { size: 32 }) }))])],
    [
      'order Relay request id differs',
      () => run([call(order({ relayRequestId: pad('0x02', { size: 32 }) }))]),
    ],
    ['order payer differs', () => run([call(order({ payer: OTHER }))])],
    ['order depository differs', () => run([call(order({ depository: OTHER }))])],
    ['order deposit differs', () => run([call(order({ depositAmount: DEPOSIT + 1n }))])],
    ['order fee differs', () => run([call(order({ feeAmount: FEE + 1n }))])],
    ['order fee Safe differs', () => run([call(order({ feeSafe: OTHER }))])],
    ['order deadline differs', () => run([call(order({ deadline: DEADLINE + 1n }))])],
    [
      'order payer is not the buyer',
      () =>
        run([call(order({ payer: OTHER }))], {
          mode: { order: order({ payer: OTHER }), permit: permit({ owner: OTHER }) },
        }),
    ],
    [
      'order depository unknown',
      () =>
        run([call(order({ depository: OTHER }))], {
          mode: { order: order({ depository: OTHER }), permit: permit() },
        }),
    ],
    [
      'order fee Safe unknown',
      () =>
        run([call(order({ feeSafe: OTHER }))], {
          mode: { order: order({ feeSafe: OTHER }), permit: permit() },
        }),
    ],
    [
      'no deposit',
      () =>
        run([call(order({ depositAmount: 0n }))], {
          mode: { order: order({ depositAmount: 0n }), permit: permit({ value: FEE }) },
        }),
    ],
    [
      'the signature asked for is not a USDG permit',
      () => run([call()], { mode: { order: order(), permit: permit({}, { primaryType: 'Transfer' }) } }),
    ],
    [
      'the signature asked for is not a USDG permit',
      () =>
        run([call()], {
          mode: {
            order: order(),
            permit: permit(
              {},
              {
                types: { Permit: [...PERMIT_TYPES.Permit.slice(0, 4), { name: 'expiry', type: 'uint256' }] },
              },
            ),
          },
        }),
    ],
    [
      'the signature asked for is not a USDG permit',
      () =>
        run([call()], {
          mode: {
            order: order(),
            permit: permit({}, { types: { ...PERMIT_TYPES, Extra: [{ name: 'x', type: 'uint256' }] } }),
          },
        }),
    ],
    [
      'permit for another chain',
      () =>
        run([call()], {
          mode: { order: order(), permit: permit({}, { domain: { ...permit().domain, chainId: 1 } }) },
        }),
    ],
    [
      'permit for another token',
      () =>
        run([call()], {
          mode: {
            order: order(),
            permit: permit({}, { domain: { ...permit().domain, verifyingContract: OTHER } }),
          },
        }),
    ],
    [
      'permit owner is not the buyer',
      () => run([call()], { mode: { order: order(), permit: permit({ owner: OTHER }) } }),
    ],
    [
      'permit spender is not the checkout',
      () => run([call()], { mode: { order: order(), permit: permit({ spender: DEP }) } }),
    ],
    [
      'permit amount is not deposit plus fee',
      () => run([call()], { mode: { order: order(), permit: permit({ value: DEPOSIT + FEE + 1n }) } }),
    ],
    [
      'permit amount is not deposit plus fee',
      () => run([call()], { mode: { order: order(), permit: permit({ value: DEPOSIT + FEE - 1n }) } }),
    ],
    [
      'permit outlives the order',
      () =>
        run([call(order(), DEADLINE + 1n)], {
          mode: { order: order(), permit: permit({ deadline: DEADLINE + 1n }) },
        }),
    ],
    ['permit deadline differs from the call', () => run([call(order(), DEADLINE - 1n)])],
    ['more than the total shown', () => run([call()], { shown: DEPOSIT + FEE - 1n })],
  ];
  for (const [why, f] of refusals) test(`refuses: ${why}`, () => expect(f()).toBe(why));

  test('a shorter permit deadline than the order is fine when the call carries it', () => {
    expect(
      run([call(order(), DEADLINE - 60n)], {
        mode: { order: order(), permit: permit({ deadline: DEADLINE - 60n }) },
      }),
    ).toBe('accepted');
  });
  test('without a contract section the batch mode is unchanged (a payWithPermit call is unknown)', () => {
    expect(refusal(() => decodeCheckoutBatch([call()], cAllowed, 10n ** 12n))).toBe(
      'call to an unknown contract',
    );
  });
});

// Differential check (audit SDK-04, L-5): sdk-python/tests/vectors.json was written by the TypeScript decode and holds
// every shape of input both ports must judge the same way (good batches, each refusal, negative and malformed wire
// values, top-ups, and a seeded fuzz set). This copy (the server's) must give the recorded answer for each case, and the
// Python port must give it too (run here, so the app job checks both).
type Vector = {
  name: string;
  unit: 'USDG' | 'ETH';
  calls: (Omit<WireCall, 'data'> & { data: string[] | string })[];
  allowed: Allowed & { depositId?: string | string[] };
  shownTotal: string;
  contract?: WireContract & { order: { orderId: string | string[]; relayRequestId: string | string[] } };
  bulk?: { rows: { depositId: string[]; amount: string }[]; fee: string };
  topup?: { walletChainId: number };
  expect: { ok: { lines: { kind: string; amount: string }[]; totalOut: string } } | { refused: string };
};
const vectorsUrl = new URL('../../../sdk-python/tests/vectors.json', import.meta.url);
const VECTORS = JSON.parse(readFileSync(vectorsUrl, 'utf8')) as Vector[];
const join = (x: string | string[]) => (Array.isArray(x) ? x.join('') : x);

function replay(v: Vector) {
  try {
    const calls = callsFromWire(v.calls.map((c) => ({ ...c, data: join(c.data) })) as WireCall[]);
    const shown = amountFromWire(v.shownTotal, 'the total shown');
    const allowed: Allowed = {
      ...v.allowed,
      ...(v.allowed.depositId !== undefined ? { depositId: join(v.allowed.depositId) } : {}),
    } as Allowed;
    const r = v.topup
      ? decodeTopupBatch(calls, allowed, shown, v.topup.walletChainId)
      : v.bulk
        ? decodeBulkBatch(calls, allowed, shown, {
            rows: v.bulk.rows.map((r) => ({ depositId: join(r.depositId) as Hex, amount: BigInt(r.amount) })),
            fee: BigInt(v.bulk.fee),
          })
        : decodeCheckoutBatch(
            calls,
            allowed,
            shown,
            v.unit,
            v.contract
              ? contractFromWire({
                  ...v.contract,
                  order: {
                    ...v.contract.order,
                    orderId: join(v.contract.order.orderId),
                    relayRequestId: join(v.contract.order.relayRequestId),
                  },
                })
              : undefined,
          );
    return {
      ok: {
        lines: r.lines.map((l) => ({ kind: l.kind, amount: l.amount.toString() })),
        totalOut: r.totalOut.toString(),
      },
    };
  } catch (e) {
    if (e instanceof DecodeRefused) return { refused: e.why };
    throw e;
  }
}

describe('shared vectors: the TypeScript and Python decoders agree on every case', () => {
  test('the set covers negative values, malformed wire input, top-ups and the fuzz set', () => {
    const names = new Set(VECTORS.map((v) => v.name));
    for (const n of [
      'eth M-2 shape (N+K, fee, -K)',
      'wire value underscore',
      'wire data odd length',
      'no deposit id given',
    ])
      expect(names.has(n)).toBe(true);
    expect(VECTORS.filter((v) => v.topup).length).toBeGreaterThanOrEqual(8);
    expect(VECTORS.filter((v) => v.name.startsWith('fuzz ')).length).toBeGreaterThanOrEqual(500);
  });
  test('this copy gives the recorded answer for every vector', () => {
    const wrong = VECTORS.filter((v) => JSON.stringify(replay(v)) !== JSON.stringify(v.expect)).map(
      (v) => v.name,
    );
    expect(wrong).toEqual([]);
  });
  test('the Python port gives the recorded answer for every vector, and pins the same top-up table', () => {
    const root = new URL('../../../sdk-python/', import.meta.url).pathname;
    const run = Bun.spawnSync(['python3', '-I', '-m', 'unittest', 'discover', '-s', 'tests', '-t', '.'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({
      code: run.exitCode,
      tail: run.stderr.toString().split('\n').slice(-4).join('\n'),
    }).toMatchObject({ code: 0 });
    const table = Bun.spawnSync(
      [
        'python3',
        '-I',
        '-c',
        'import json,sys; sys.path.insert(0, "."); from kestrel.decode import TOPUP_SOURCES as T; ' +
          'print(json.dumps({str(k): {"name": v.name, "token": v.token, "symbol": v.symbol, "decimals": v.decimals} for k, v in T.items()}))',
      ],
      { cwd: root, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(JSON.parse(table.stdout.toString())).toEqual(JSON.parse(JSON.stringify(TOPUP_SOURCES)));
  });
});
