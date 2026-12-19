import { decodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';

// Decode before sign (spec section 3): the site runs this on the exact calls it is about to ask the buyer to sign
// and refuses to prompt unless every call is one of the expected shapes and the money leaving the buyer's account
// is no more than the total shown on the screen. The server runs it too before it returns a batch.

const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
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
  /** USDG that leaves the buyer: the deposit plus the fee. */
  totalOut: bigint;
};

export class DecodeRefused extends Error {
  constructor(public readonly why: string) {
    super(`Will not ask for a signature: ${why}`);
    this.name = 'DecodeRefused';
  }
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function decodeCheckoutBatch(calls: Call[], allowed: Allowed, shownTotal: bigint): DecodedBatch {
  const refuse = (why: string): never => {
    throw new DecodeRefused(why);
  };
  if (calls.length === 0 || calls.length > 4) refuse('unexpected number of calls');
  const lines: DecodedBatch['lines'] = [];
  let approved = 0n;
  let deposited = 0n;
  let fee = 0n;
  for (const call of calls) {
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
        if (
          !allowed.depositories.some((x) => eq(x, spender)) &&
          !(allowed.checkout && eq(allowed.checkout, spender))
        )
          refuse('approval for an unknown spender');
        approved += amount;
        lines.push({ kind: 'approve', amount });
      } else if (d.functionName === 'transfer') {
        const [to, amount] = d.args as readonly [string, bigint];
        if (!eq(to, allowed.feeSafe)) refuse('USDG sent to an unknown address');
        fee += amount;
        lines.push({ kind: 'fee', amount });
      } else refuse(`USDG ${d.functionName} is not allowed`);
    } else if (allowed.depositories.some((x) => eq(x, call.to))) {
      let args: readonly [string, string, bigint, string];
      try {
        args = decodeFunctionData({ abi: depositoryAbi, data: call.data }).args as typeof args;
      } catch {
        return refuse('unknown depository call');
      }
      const [depositor, token, amount] = args;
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
