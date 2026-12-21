import { decodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';

// Ported unchanged in behaviour from app/src/shared/decode.ts (decode before sign, spec section 3): the site runs this
// on the exact calls it is about to ask the buyer to sign and refuses to prompt unless every call is one of the expected
// shapes and the money leaving the buyer is no more than the total shown on the screen. Keep the two files in step.

const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);

export type Call = { to: `0x${string}`; data: Hex; value: bigint };
export type Allowed = {
  buyer: string;
  usdg: string;
  depositories: string[];
  feeSafe: string;
  /** KestrelCheckout (wallet path, todo 04); empty until deployed. */
  checkout?: string;
};
export type DecodedBatch = {
  lines: { kind: 'approve' | 'deposit' | 'fee'; amount: bigint }[];
  /** What leaves the buyer, in the batch's unit (USDG micros or wei): the deposit plus the fee. */
  totalOut: bigint;
};

export class DecodeRefused extends Error {
  constructor(public readonly why: string) {
    super(`Will not ask for a signature: ${why}`);
    this.name = 'DecodeRefused';
  }
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * `unit` USDG: approve + depositErc20 + USDG fee transfer, no ETH anywhere.
 * `unit` ETH: depositNative carrying the ETH + a plain ETH transfer of the fee to the fee Safe, no token calls.
 */
export function decodeCheckoutBatch(
  calls: Call[],
  allowed: Allowed,
  shownTotal: bigint,
  unit: 'USDG' | 'ETH' = 'USDG',
): DecodedBatch {
  const refuse = (why: string): never => {
    throw new DecodeRefused(why);
  };
  if (calls.length === 0 || calls.length > 4) refuse('unexpected number of calls');
  const isDepository = (a: string) => allowed.depositories.some((x) => eq(x, a));
  const lines: DecodedBatch['lines'] = [];
  let approved = 0n;
  let deposited = 0n;
  let fee = 0n;
  for (const call of calls) {
    if (unit === 'ETH') {
      if (eq(call.to, allowed.feeSafe)) {
        if (call.data !== '0x' || call.value === 0n) refuse('unexpected call to the fee Safe');
        fee += call.value;
        lines.push({ kind: 'fee', amount: call.value });
        continue;
      }
      if (!isDepository(call.to)) refuse('call to an unknown contract');
      let d: ReturnType<typeof decodeFunctionData<typeof depositoryAbi>>;
      try {
        d = decodeFunctionData({ abi: depositoryAbi, data: call.data });
      } catch {
        return refuse('unknown depository call');
      }
      if (d.functionName !== 'depositNative') refuse('not an ETH deposit');
      const [depositor] = d.args as readonly [string, string];
      if (!eq(depositor, allowed.buyer)) refuse('deposit for someone else');
      if (call.value === 0n) refuse('ETH deposit without ETH');
      deposited += call.value;
      lines.push({ kind: 'deposit', amount: call.value });
      continue;
    }
    if (call.value !== 0n) refuse('sends ETH');
    if (eq(call.to, allowed.usdg)) {
      let d: ReturnType<typeof decodeFunctionData<typeof erc20Abi>>;
      try {
        d = decodeFunctionData({ abi: erc20Abi, data: call.data });
      } catch {
        return refuse('unknown USDG call');
      }
      if (d.functionName === 'approve') {
        const [spender, amount] = d.args as readonly [string, bigint];
        if (!isDepository(spender) && !(allowed.checkout && eq(allowed.checkout, spender)))
          refuse('approval for an unknown spender');
        approved += amount;
        lines.push({ kind: 'approve', amount });
      } else if (d.functionName === 'transfer') {
        const [to, amount] = d.args as readonly [string, bigint];
        if (!eq(to, allowed.feeSafe)) refuse('USDG sent to an unknown address');
        fee += amount;
        lines.push({ kind: 'fee', amount });
      } else refuse(`USDG ${d.functionName} is not allowed`);
    } else if (isDepository(call.to)) {
      // Decode inside the try, judge outside it: a refusal thrown in the try would be caught and renamed.
      let d: ReturnType<typeof decodeFunctionData<typeof depositoryAbi>>;
      try {
        d = decodeFunctionData({ abi: depositoryAbi, data: call.data });
      } catch {
        return refuse('unknown depository call');
      }
      if (d.functionName !== 'depositErc20') return refuse('not a USDG deposit');
      const [depositor, token, amount] = d.args as readonly [string, string, bigint, string];
      if (!eq(depositor, allowed.buyer)) refuse('deposit for someone else');
      if (!eq(token, allowed.usdg)) refuse('deposit of another token');
      deposited += amount;
      lines.push({ kind: 'deposit', amount });
    } else refuse('call to an unknown contract');
  }
  if (deposited === 0n) refuse('no deposit');
  if (approved > deposited) refuse('approval above the deposit');
  const totalOut = deposited + fee;
  if (totalOut > shownTotal) refuse('more than the total shown');
  return { lines, totalOut };
}
