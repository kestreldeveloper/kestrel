import { encodeFunctionData, erc20Abi, type Hex, pad, parseAbi } from 'viem';
import { describe, expect, it } from 'vitest';
import { type Allowed, type Call, DecodeRefused, decodeCheckoutBatch, decodeTopupBatch } from './decode';

const buyer = '0x1111111111111111111111111111111111111111';
const usdg = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const depository = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const feeSafe = '0x2222222222222222222222222222222222222222';
const stranger = '0x3333333333333333333333333333333333333333';
const id = pad('0x01', { size: 32 });
const allowed: Allowed = { buyer, usdg, depositories: [depository], feeSafe, depositId: id };
const depAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);

const approve = (spender: string, amount: bigint): Call => ({
  to: usdg,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as Hex, amount] }),
  value: 0n,
});
const deposit = (depositor: string, token: string, amount: bigint, to: string = depository): Call => ({
  to: to as Hex,
  data: encodeFunctionData({
    abi: depAbi,
    functionName: 'depositErc20',
    args: [depositor as Hex, token as Hex, amount, id],
  }),
  value: 0n,
});
const fee = (to: string, amount: bigint): Call => ({
  to: usdg,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to as Hex, amount] }),
  value: 0n,
});
const good = () => [
  approve(depository, 50_040_000n),
  deposit(buyer, usdg, 50_040_000n),
  fee(feeSafe, 1_500_000n),
];

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(DecodeRefused);
    return (e as DecodeRefused).why;
  }
  throw new Error('expected a refusal');
};

describe('decodeCheckoutBatch (site copy)', () => {
  it('accepts approve, deposit, fee and returns each line and the total out', () => {
    const r = decodeCheckoutBatch(good(), allowed, 51_540_000n);
    expect(r.lines).toEqual([
      { kind: 'approve', amount: 50_040_000n },
      { kind: 'deposit', amount: 50_040_000n },
      { kind: 'fee', amount: 1_500_000n },
    ]);
    expect(r.totalOut).toBe(51_540_000n);
  });

  it('matches addresses case-insensitively', () => {
    const r = decodeCheckoutBatch(
      good(),
      { ...allowed, usdg: usdg.toLowerCase(), feeSafe: feeSafe.toUpperCase() },
      51_540_000n,
    );
    expect(r.totalOut).toBe(51_540_000n);
  });

  it('refuses a total above the one shown', () => {
    expect(refusal(() => decodeCheckoutBatch(good(), allowed, 51_539_999n))).toBe(
      'more than the total shown',
    );
  });

  it('refuses ETH value', () => {
    const calls = good();
    calls[1] = { ...calls[1], value: 1n } as Call;
    expect(refusal(() => decodeCheckoutBatch(calls, allowed, 10n ** 12n))).toBe('sends ETH');
  });

  it('refuses an empty batch and one with too many calls', () => {
    expect(refusal(() => decodeCheckoutBatch([], allowed, 1n))).toBe('unexpected number of calls');
    const five = [...good(), fee(feeSafe, 1n), fee(feeSafe, 1n)];
    expect(refusal(() => decodeCheckoutBatch(five, allowed, 10n ** 12n))).toBe('unexpected number of calls');
  });

  it('refuses an approval to an unknown spender', () => {
    const calls = good();
    calls[0] = approve(stranger, 50_040_000n);
    expect(refusal(() => decodeCheckoutBatch(calls, allowed, 10n ** 12n))).toBe(
      'approval for an unknown spender',
    );
  });

  it('refuses an approval to KestrelCheckout in a plain batch: no deposit goes through it (r1b-money-06)', () => {
    const calls = good();
    calls[0] = approve(stranger, 50_040_000n);
    expect(refusal(() => decodeCheckoutBatch(calls, { ...allowed, checkout: stranger }, 10n ** 12n))).toBe(
      'approval above the deposit',
    );
    expect(refusal(() => decodeCheckoutBatch(calls, allowed, 10n ** 12n))).toBe(
      'approval for an unknown spender',
    );
  });

  it('refuses USDG sent anywhere but the fee Safe', () => {
    const calls = good();
    calls[2] = fee(stranger, 1_500_000n);
    expect(refusal(() => decodeCheckoutBatch(calls, allowed, 10n ** 12n))).toBe(
      'USDG sent to an unknown address',
    );
  });

  it('refuses a fee line when the site has no fee Safe configured', () => {
    expect(refusal(() => decodeCheckoutBatch(good(), { ...allowed, feeSafe: '' }, 10n ** 12n))).toBe(
      'USDG sent to an unknown address',
    );
  });

  it('refuses other USDG functions and unknown USDG data', () => {
    const tf: Call = {
      to: usdg,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transferFrom',
        args: [buyer, stranger, 1n],
      }),
      value: 0n,
    };
    expect(refusal(() => decodeCheckoutBatch([tf], allowed, 10n ** 12n))).toBe(
      'USDG transferFrom is not allowed',
    );
    expect(
      refusal(() => decodeCheckoutBatch([{ to: usdg, data: '0xdeadbeef', value: 0n }], allowed, 1n)),
    ).toBe('unknown USDG call');
  });

  it('refuses a deposit for someone else or of another token', () => {
    const a = good();
    a[1] = deposit(stranger, usdg, 50_040_000n);
    expect(refusal(() => decodeCheckoutBatch(a, allowed, 10n ** 12n))).toBe('deposit for someone else');
    const b = good();
    b[1] = deposit(buyer, stranger, 50_040_000n);
    expect(refusal(() => decodeCheckoutBatch(b, allowed, 10n ** 12n))).toBe('deposit of another token');
  });

  it('refuses unknown depository data and unknown contracts', () => {
    const a = good();
    a[1] = { to: depository, data: '0x12345678', value: 0n };
    expect(refusal(() => decodeCheckoutBatch(a, allowed, 10n ** 12n))).toBe('unknown depository call');
    const b = good();
    b[1] = deposit(buyer, usdg, 50_040_000n, stranger);
    expect(refusal(() => decodeCheckoutBatch(b, allowed, 10n ** 12n))).toBe('call to an unknown contract');
  });

  it('refuses a batch with no deposit, or an approval above the deposit', () => {
    expect(refusal(() => decodeCheckoutBatch([approve(depository, 1n)], allowed, 10n ** 12n))).toBe(
      'no deposit',
    );
    const calls = good();
    calls[0] = approve(depository, 50_040_001n);
    expect(refusal(() => decodeCheckoutBatch(calls, allowed, 10n ** 12n))).toBe('approval above the deposit');
  });

  it('gives the buyer a readable message', () => {
    expect(new DecodeRefused('no deposit').message).toBe('Will not ask for a signature: no deposit');
  });

  it('refuses depositNative in a USDG batch', () => {
    const calls = good();
    calls[1] = ethDeposit(buyer, 0n);
    expect(refusal(() => decodeCheckoutBatch(calls, allowed, 10n ** 12n))).toBe('not a USDG deposit');
  });
});

const ethDeposit = (depositor: string, value: bigint, to: string = depository): Call => ({
  to: to as Hex,
  data: encodeFunctionData({ abi: depAbi, functionName: 'depositNative', args: [depositor as Hex, id] }),
  value,
});
const ethFee = (to: string, value: bigint, data: Hex = '0x'): Call => ({ to: to as Hex, data, value });
const WEI = 10n ** 18n;
const ethGood = () => [ethDeposit(buyer, 20n * 10n ** 15n), ethFee(feeSafe, 5n * 10n ** 14n)];

describe('decodeCheckoutBatch, ETH unit', () => {
  it('accepts depositNative with ETH plus a plain ETH fee to the fee Safe', () => {
    const r = decodeCheckoutBatch(ethGood(), allowed, 205n * 10n ** 14n, 'ETH');
    expect(r.lines).toEqual([
      { kind: 'deposit', amount: 20n * 10n ** 15n },
      { kind: 'fee', amount: 5n * 10n ** 14n },
    ]);
    expect(r.totalOut).toBe(205n * 10n ** 14n);
  });

  it('refuses more wei than shown', () => {
    expect(refusal(() => decodeCheckoutBatch(ethGood(), allowed, 205n * 10n ** 14n - 1n, 'ETH'))).toBe(
      'more than the total shown',
    );
  });

  it('refuses token calls, calldata to the fee Safe, empty values and foreign depositors', () => {
    expect(refusal(() => decodeCheckoutBatch(good(), allowed, WEI, 'ETH'))).toBe(
      'call to an unknown contract',
    );
    expect(
      refusal(() => decodeCheckoutBatch([ethGood()[0], ethFee(feeSafe, 1n, '0x01')], allowed, WEI, 'ETH')),
    ).toBe('unexpected call to the fee Safe');
    expect(refusal(() => decodeCheckoutBatch([ethGood()[0], ethFee(feeSafe, 0n)], allowed, WEI, 'ETH'))).toBe(
      'unexpected call to the fee Safe',
    );
    expect(refusal(() => decodeCheckoutBatch([ethDeposit(buyer, 0n)], allowed, WEI, 'ETH'))).toBe(
      'ETH deposit without ETH',
    );
    expect(refusal(() => decodeCheckoutBatch([ethDeposit(stranger, 1n)], allowed, WEI, 'ETH'))).toBe(
      'deposit for someone else',
    );
    expect(refusal(() => decodeCheckoutBatch([deposit(buyer, usdg, 1n)], allowed, WEI, 'ETH'))).toBe(
      'not an ETH deposit',
    );
    expect(refusal(() => decodeCheckoutBatch([ethFee(feeSafe, 1n)], allowed, WEI, 'ETH'))).toBe('no deposit');
  });
});

describe('decodeTopupBatch, top-up from another chain (token pinned per chain)', () => {
  const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const base = 8453;
  const topAllowed = { buyer, depositories: [depository], depositId: id };
  const on = (c: Call, chainId = base): Call => ({ ...c, chainId });
  const tokenApprove = (amount: bigint): Call => on({ ...approve(depository, amount), to: usdc });

  it('accepts approve + deposit of the source token for the buyer, up to amountIn', () => {
    const r = decodeTopupBatch(
      [tokenApprove(50_050_000n), on(deposit(buyer, usdc, 50_050_000n))],
      topAllowed,
      50_050_000n,
      base,
    );
    expect(r.totalOut).toBe(50_050_000n);
    expect(r.source.decimals).toBe(6);
  });

  it('refuses a USDG deposit, any fee line, an input above amountIn, a call for another chain', () => {
    expect(refusal(() => decodeTopupBatch([on(deposit(buyer, usdg, 1n))], topAllowed, 10n, base))).toBe(
      'deposit of another token',
    );
    const withFee = [on(deposit(buyer, usdc, 1n)), on({ ...fee(stranger, 1n), to: usdc as Hex })];
    expect(refusal(() => decodeTopupBatch(withFee, topAllowed, 10n, base))).toBe(
      'USDG sent to an unknown address',
    );
    expect(refusal(() => decodeTopupBatch([on(deposit(buyer, usdc, 11n))], topAllowed, 10n, base))).toBe(
      'more than the total shown',
    );
    expect(refusal(() => decodeTopupBatch([on(deposit(buyer, usdc, 1n), 1)], topAllowed, 10n, base))).toBe(
      'call for another chain',
    );
    expect(refusal(() => decodeTopupBatch([on(deposit(buyer, usdc, 1n))], topAllowed, 10n, 999))).toBe(
      'top-up from a chain that is not supported',
    );
  });
});

describe('contract mode (same file as the server)', () => {
  it('this file is the server decode apart from its header comment', async () => {
    // Read as raw text through Vite (no Node type declarations needed in the web package).
    const here: string = (await import('./decode.ts?raw')).default;
    const server: string = (await import('../../../app/src/shared/decode.ts?raw')).default;
    const strip = (t: string) => t.split('\n').slice(5).join('\n');
    expect(strip(here)).toBe(strip(server));
  });
});
