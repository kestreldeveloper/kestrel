import { encodeFunctionData, erc20Abi, type Hex, pad, parseAbi } from 'viem';
import { describe, expect, it, vi } from 'vitest';

vi.mock('wagmi/actions', () => ({}));
vi.mock('./wagmi', () => ({ wagmiConfig: {} }));

const { bulkLineLabels, verifyBulk } = await import('./bulk');
type BatchPayment = import('./bulk').BatchPayment;

const buyer = '0x1111111111111111111111111111111111111111';
const usdg = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const depository = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const feeSafe = '0x2222222222222222222222222222222222222222';
const allowed = { buyer, usdg, depositories: [depository], feeSafe };
const depAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);
const id = (n: number) => pad(`0x0${n}`, { size: 32 });
const call = (to: string, data: Hex) => ({ to: to as Hex, data, value: '0' });

function payment(over: Partial<{ fee: bigint; second: bigint }> = {}): BatchPayment {
  const fee = over.fee ?? 2_000_000n;
  return {
    batchId: 'bat_1',
    payer: buyer,
    lockedUntil: Date.now() + 60_000,
    total: (30_000_000n + 2_000_000n).toString(),
    fee: '2000000',
    cardMicros: '30000000',
    rows: [
      { row: 1, orderId: 'ord_1', depositId: id(1), amountIn: '10000000', kestrelFeeMicros: '1000000' },
      { row: 2, orderId: 'ord_2', depositId: id(2), amountIn: '20000000', kestrelFeeMicros: '1000000' },
    ],
    calls: [
      call(
        usdg,
        encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [depository, 30_000_000n] }),
      ),
      call(
        depository,
        encodeFunctionData({
          abi: depAbi,
          functionName: 'depositErc20',
          args: [buyer, usdg, 10_000_000n, id(1)],
        }),
      ),
      call(
        depository,
        encodeFunctionData({
          abi: depAbi,
          functionName: 'depositErc20',
          args: [buyer, usdg, over.second ?? 20_000_000n, id(2)],
        }),
      ),
      call(usdg, encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [feeSafe, fee] })),
    ],
  };
}

describe('bulk payment check', () => {
  it('decodes one line per call and labels each deposit with its row', () => {
    const p = payment();
    const d = verifyBulk(p, allowed);
    expect(d.lines.map((l) => l.kind)).toEqual(['approve', 'deposit', 'deposit', 'fee']);
    expect(bulkLineLabels(d, p)).toEqual([
      'Approve the Relay depository to take',
      'Deposit to Relay for row 1',
      'Deposit to Relay for row 2',
      'Kestrel fee for all 2 cards to the fee Safe',
    ]);
  });
  it('refuses a deposit that differs from its row and a fee that is not the sum', () => {
    expect(() => verifyBulk(payment({ second: 19_000_000n }), allowed)).toThrow(
      'deposit 2 amount differs from its row',
    );
    expect(() => verifyBulk(payment({ fee: 1_000_000n }), allowed)).toThrow(
      'fee differs from the summed fee',
    );
  });
});
