import { describe, expect, test } from 'bun:test';
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  type Log,
  pad,
} from 'viem';
import { type DecodedBatch, DecodeRefused, decodeBulkBatch } from '../../shared/decode';
import { depositoryEventsAbi } from '../checkout/contract';
import { depositoryAbi } from '../checkout/guard';
import { checkBatchLanded } from '../orders/landed';
import { MOCK_CATALOG } from '../provider/mock';
import { csvCell, parseCsv, toCsv } from './csv';
import { rollupStatus } from './rollup';
import { amountToMicros, rowsFromCsv, validateRows } from './rows';
import { rowState } from './service';

const USDG = '0x5fc5360d0400a0fd4f0af552d2ef9cd29c41ec4c';
const DEP = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const FEE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111';
const id = (n: number) => pad(`0x${n.toString(16)}`, { size: 32 });

describe('csv', () => {
  test('strict RFC 4180: quotes, doubled quotes, CRLF, embedded newlines and commas', () => {
    expect(parseCsv('a,b\r\n"x, y","he said ""hi"""\r\n"multi\nline",2\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'he said "hi"'],
      ['multi\nline', '2'],
    ]);
    expect(parseCsv('\ufeffa\n\n1\n')).toEqual([['a'], ['1']]);
  });
  test('malformed CSV is refused with a line number', () => {
    expect(() => parseCsv('a\n"open')).toThrow('Line 2: a quoted cell is never closed.');
    expect(() => parseCsv('a\nx"y')).toThrow('a quote inside an unquoted cell');
    expect(() => parseCsv('a\n"x"y')).toThrow('text after a closing quote');
    expect(() => parseCsv('a\rb')).toThrow('CR alone');
  });
  test('a formula is never evaluated, and exported cells are guarded against CSV injection', () => {
    expect(parseCsv('=1+1,@SUM(A1)\n')).toEqual([['=1+1', '@SUM(A1)']]);
    for (const bad of ['=1+1', '+1', '-1', '@x', '\tx', '\rx'])
      expect(csvCell(bad).replace(/^"/, '').startsWith("'")).toBe(true);
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('plain')).toBe('plain');
    expect(toCsv([['a', null, 3n]])).toBe('a,,3\r\n');
  });
});

const policy = {
  approvalThreshold: 0,
  approvalAboveMicros: null,
  maxPerCardMicros: 300_000_000n,
  budgetMicros: 500_000_000n,
  budgetPeriod: 'month',
  allowedProducts: null,
  allowedRegions: null,
  memoRequired: false,
  costCenterRequired: false,
  // biome-ignore lint/suspicious/noExplicitAny: the policy row shape is wider than these checks need
} as any;
const ctx = (over: Record<string, unknown> = {}) => ({
  catalog: MOCK_CATALOG,
  policy,
  spentInPeriodMicros: 0n,
  recentCardsByEmail: new Map<string, number>(),
  cardsPerEmailDay: 3,
  regionAllowed: (r: string) => r !== 'IR',
  maxRows: 200,
  ...over,
});

describe('rows', () => {
  test('every row gets a plain reason', () => {
    const raw = rowsFromCsv(
      [
        'product,amount,recipient_email,memo,cost_center,region',
        'visa-us-virtual,50,a@example.com,,,',
        'nope,50,b@example.com,,,',
        'visa-us-virtual,5,c@example.com,,,',
        'visa-us-virtual,50.123,c@example.com,,,',
        'visa-us-virtual,50,not-an-email,,,',
        'visa-us-virtual,400,d@example.com,,,',
        'visa-us-virtual,50,a@example.com,,,',
        'visa-us-virtual,50,e@example.com,,,CA',
        'mastercard-global-virtual,50,f@example.com,,,IR',
        'visa-us-virtual,300,g@example.com,,,',
        'visa-us-virtual,300,h@example.com,,,',
      ].join('\n'),
    );
    const { rows, totalMicros } = validateRows(raw, ctx());
    expect(rows.map((r) => r.reason)).toEqual([
      null,
      'There is no card product "nope".',
      'The amount must be between 10.00 USD and 1000.00 USD for visa-us-virtual.',
      'The amount must be in USD with at most 2 decimals, like 50 or 25.50.',
      'The recipient email is not valid.',
      'The organization allows at most 300.00 USD per card.',
      'Same recipient, product, amount and memo as row 1.',
      'visa-us-virtual cards are for region US, not CA.',
      'Cards cannot be issued for region IR.',
      null,
      "Over the organization's month budget: 150.00 USD is left at this row.",
    ]);
    expect(totalMicros).toBe(350_000_000n);
    expect(rows[0]?.region).toBe('US');
  });
  test('velocity counts recent cards and the rows above', () => {
    const raw = rowsFromCsv(
      'product,amount,recipient_email\nvisa-us-virtual,10,a@example.com\nvisa-us-virtual,11,a@example.com\n',
    );
    const recent = new Map([[validateRows(raw, ctx()).rows[0]?.emailHash as string, 2]]);
    expect(validateRows(raw, ctx({ recentCardsByEmail: recent })).rows.map((r) => r.ok)).toEqual([
      true,
      false,
    ]);
  });
  test('file-level problems: header, columns, size', () => {
    expect(() => rowsFromCsv('')).toThrow('The file is empty');
    expect(() => rowsFromCsv('product,amount\nx,1')).toThrow('no recipient_email column');
    expect(() => rowsFromCsv('product,amount,recipient_email,pin\n')).toThrow('Unknown column "pin"');
    expect(() => rowsFromCsv('product,amount,recipient_email\na,1\n')).toThrow('Row 1 has 2 cells');
    const many = Array.from({ length: 3 }, (_, i) => ({
      product: 'visa-us-virtual',
      amount: '10',
      recipient_email: `p${i}@example.com`,
    }));
    expect(() => validateRows(many, ctx({ maxRows: 2 }))).toThrow('at most 2 cards');
    expect(amountToMicros('25.5')).toBe(25_500_000n);
  });
});

const approve = (spender: string, amount: bigint) => ({
  to: USDG as Hex,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as Hex, amount] }),
  value: 0n,
});
const deposit = (n: number, amount: bigint, depositor = BUYER) => ({
  to: DEP as Hex,
  data: encodeFunctionData({
    abi: depositoryAbi,
    functionName: 'depositErc20',
    args: [depositor as Hex, USDG as Hex, amount, id(n)],
  }),
  value: 0n,
});
const fee = (amount: bigint, to = FEE) => ({
  to: USDG as Hex,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to as Hex, amount] }),
  value: 0n,
});
const allowed = { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: FEE };
const expectRows = {
  rows: [
    { depositId: id(1), amount: 10n },
    { depositId: id(2), amount: 20n },
  ],
  fee: 3n,
};

describe('decodeBulkBatch', () => {
  test('one approve, a deposit per row, one summed fee: a line per call', () => {
    const d: DecodedBatch = decodeBulkBatch(
      [approve(DEP, 30n), deposit(1, 10n), deposit(2, 20n), fee(3n)],
      allowed,
      33n,
      expectRows,
    );
    expect(d.lines).toHaveLength(4);
  });
  const refuse = (calls: ReturnType<typeof fee>[], message: string, shown = 33n) =>
    expect(() => decodeBulkBatch(calls, allowed, shown, expectRows)).toThrow(message);
  test('every deposit is checked against its row, and the fee against the sum', () => {
    expect(() => decodeBulkBatch([], allowed, 0n, expectRows)).toThrow(DecodeRefused);
    refuse([approve(DEP, 30n), deposit(2, 10n), deposit(1, 20n), fee(3n)], 'deposit 1 is not for its row');
    refuse(
      [approve(DEP, 30n), deposit(1, 11n), deposit(2, 19n), fee(3n)],
      'deposit 1 amount differs from its row',
    );
    refuse([approve(DEP, 30n), deposit(1, 10n), fee(3n)], 'fee before the last deposit');
    refuse(
      [approve(DEP, 31n), deposit(1, 10n), deposit(2, 20n), fee(3n)],
      'approval differs from the deposits',
    );
    refuse(
      [approve(DEP, 30n), deposit(1, 10n), deposit(2, 20n), fee(4n)],
      'fee differs from the summed fee',
      34n,
    );
    refuse([approve(DEP, 30n), deposit(1, 10n), deposit(2, 20n), fee(3n, BUYER)], '');
    refuse([approve(DEP, 30n), deposit(1, 10n), deposit(2, 20n, FEE), fee(3n)], '');
    refuse([approve(DEP, 30n), deposit(1, 10n), deposit(2, 20n), fee(3n)], '', 32n);
  });
});

function log(address: string, topics: Hex[], data: Hex): Log<bigint, number, false> {
  return {
    address: address as Hex,
    topics: topics as [Hex, ...Hex[]],
    data,
    blockHash: id(9),
    blockNumber: 10n,
    logIndex: 0,
    transactionHash: id(8),
    transactionIndex: 0,
    removed: false,
  };
}
const transferLog = (from: string, to: string, value: bigint) =>
  log(
    USDG,
    encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: from as Hex, to: to as Hex },
    }) as Hex[],
    encodeAbiParameters([{ type: 'uint256' }], [value]),
  );
const depositLog = (n: number, amount: bigint, from = BUYER) =>
  log(
    DEP,
    encodeEventTopics({ abi: depositoryEventsAbi, eventName: 'RelayErc20Deposit' }) as Hex[],
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
      [from as Hex, USDG as Hex, amount, id(n)],
    ),
  );

describe('checkBatchLanded', () => {
  const x = {
    usdg: USDG,
    buyer: BUYER,
    rows: [
      { depositId: id(1), depository: DEP, amount: 10n },
      { depositId: id(2), depository: DEP, amount: 20n },
    ],
    feeSafe: FEE,
    fee: 3n,
    allowedDepositories: [DEP],
  };
  const good = [
    transferLog(BUYER, DEP, 10n),
    depositLog(1, 10n),
    transferLog(BUYER, DEP, 20n),
    depositLog(2, 20n),
    transferLog(BUYER, FEE, 3n),
  ];
  const r = (logs: Log<bigint, number, false>[], status: 'success' | 'reverted' = 'success') =>
    checkBatchLanded({ status, logs, blockNumber: 10n }, x);
  test('every row deposit by id, the summed transfers and one fee', () => {
    expect(r(good)).toEqual({ landed: true, blockNumber: 10n });
    expect(r(good, 'reverted')).toEqual({ landed: false, reason: 'reverted' });
    expect(r(good.filter((_, i) => i !== 3))).toMatchObject({ reason: 'no_deposit_event' });
    expect(r([...good.slice(0, 3), depositLog(2, 19n), good[4] as never])).toMatchObject({
      reason: 'deposit_mismatch',
    });
    expect(r([...good.slice(0, 2), transferLog(BUYER, DEP, 19n), ...good.slice(3)])).toMatchObject({
      reason: 'deposit_amount_mismatch',
    });
    expect(r(good.slice(0, 4))).toMatchObject({ reason: 'no_fee_transfer' });
    expect(r([...good.slice(0, 4), transferLog(BUYER, FEE, 2n)])).toMatchObject({
      reason: 'fee_amount_mismatch',
    });
    // the same deposit event cannot stand for two rows
    expect(
      checkBatchLanded(
        { status: 'success', logs: good, blockNumber: 10n },
        { ...x, rows: [x.rows[0] as never, x.rows[0] as never] },
      ),
    ).toMatchObject({ landed: false });
  });
});

describe('roll-up', () => {
  test('row states and the batch status', () => {
    expect(rowState(null, null, false)).toBe('invalid');
    expect(rowState({ status: 'built', supportId: null }, null, true)).toBe('awaiting_payment');
    // issued, not loaded: the site tells it from a card on its way by the row's orderStatus
    expect(rowState({ status: 'issued', supportId: null }, { status: 'delivered' }, true)).toBe('delivering');
    expect(rowState({ status: 'fulfilled', supportId: null }, { status: 'pending' }, true)).toBe(
      'delivering',
    );
    expect(rowState({ status: 'fulfilled', supportId: null }, { status: 'activated' }, true)).toBe(
      'delivered',
    );
    expect(rowState({ status: 'expired', supportId: null }, null, true)).toBe('failed');
    expect(rollupStatus(['ready', 'ready'])).toBeNull();
    expect(rollupStatus(['awaiting_payment', 'awaiting_payment'])?.status).toBe('awaiting_payment');
    expect(rollupStatus(['paid', 'awaiting_payment'])?.status).toBe('paid');
    expect(rollupStatus(['delivered', 'review'])?.status).toBe('delivering');
    expect(rollupStatus(['delivered', 'delivered'])).toEqual({ status: 'completed', ok: 2, failed: 0 });
    expect(rollupStatus(['delivered', 'failed'])).toEqual({ status: 'partial', ok: 1, failed: 1 });
    expect(rollupStatus(['failed', 'failed'])?.status).toBe('failed');
  });
});
