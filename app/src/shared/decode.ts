import { decodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';

// Decode before sign (spec section 3): the site runs this on the exact calls it is about to ask the buyer to sign
// and refuses to prompt unless every call is one of the expected shapes and the money leaving the buyer's account
// is no more than the total shown on the screen. The server runs it too before it returns a batch.
// Contract mode (KestrelCheckout): ONE payWithPermit call plus the USDG permit the buyer signs first; the call must
// carry exactly the order the server stored and the permit must let only the checkout take exactly deposit + fee.

const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);

/** KestrelCheckout.payWithPermit (selector 0xcf406189). The Order struct is final (payer added, r1a pay-01). */
export const checkoutPayAbi = parseAbi([
  'struct Order { bytes32 orderId; bytes32 relayRequestId; address payer; address depository; uint256 depositAmount; uint256 feeAmount; address feeSafe; uint256 deadline; }',
  'function payWithPermit(Order order, uint256 permitDeadline, uint8 v, bytes32 r, bytes32 s) returns (bytes32 orderHash)',
]);

/** Robinhood Chain mainnet: a permit for any other chain is refused. */
export const PERMIT_CHAIN_ID = 4663;
/** USDG's EIP-712 domain on 4663 (name() and DOMAIN_SEPARATOR() checked on chain): any other name or version is a
 * permit for some other token and is refused. */
export const PERMIT_DOMAIN_NAME = 'Global Dollar';
export const PERMIT_DOMAIN_VERSION = '1';
/** EIP-2612 Permit, exactly as USDG (and OpenZeppelin) define it. */
export const PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
const EIP712_DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

/** The order KestrelCheckout settles, as the server stored it (amounts in USDG micros, deadline in unix seconds). */
export type ContractOrder = {
  orderId: Hex;
  relayRequestId: Hex;
  payer: string;
  depository: string;
  depositAmount: bigint;
  feeAmount: bigint;
  feeSafe: string;
  deadline: bigint;
};
/** The USDG EIP-2612 permit typed data the buyer signs before the one transaction. */
export type PermitTypedData = {
  domain: { name: string; version: string; chainId: number; verifyingContract: string };
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: { owner: string; spender: string; value: bigint; nonce: bigint; deadline: bigint };
};
export type ContractMode = { order: ContractOrder; permit: PermitTypedData };
/** The same, as JSON carries it (amounts as decimal strings). */
export type WireContract = {
  order: Record<keyof ContractOrder, string>;
  permitTypedData: {
    domain: { name: string; version: string; chainId: number; verifyingContract: string };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: { owner: string; spender: string; value: string; nonce: string; deadline: string };
  };
};

/** `chainId`: the chain the call is for, as the API names it (top-ups only; decodeTopupBatch checks it). */
export type Call = { to: `0x${string}`; data: Hex; value: bigint; chainId?: number };
/** A call as JSON carries it: `value` a decimal string (wei or token base units). */
export type WireCall = { to: string; data: string; value: string; chainId?: number };
export type Allowed = {
  buyer: string;
  usdg: string;
  depositories: string[];
  feeSafe: string;
  /** KestrelCheckout (wallet path, todo 04); empty until deployed. Contract mode refuses without it. */
  checkout?: string;
  /**
   * The Relay deposit id (which Relay order the money pays) the caller expects: the one in the quote it asked for, or
   * the one it already holds for this order. decodeCheckoutBatch refuses without it, and every deposit (and, in
   * contract mode, the order's relayRequestId) must carry exactly it. Bulk mode checks each row's id instead.
   */
  depositId?: string;
};
export type DecodedBatch = {
  /** `permit`: the signature (contract mode) that lets the checkout take this much, once. */
  lines: { kind: 'approve' | 'permit' | 'deposit' | 'fee'; amount: bigint }[];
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

/** 2^256 - 1: no EVM amount is larger. */
export const MAX_UINT256 = (1n << 256n) - 1n;
// Canonical forms only (SDK-01, SDK-04): no sign, no leading zero, no 0x, no whitespace, no `_`, no exponent.
const AMOUNT_RE = /^(0|[1-9][0-9]{0,77})$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const ID_RE = /^0x[0-9a-fA-F]{64}$/;

/** A wire amount (decimal string) as a bigint in [0, 2^256). Anything else is refused: `what does not parse`. */
export function amountFromWire(x: unknown, what = 'amount'): bigint {
  if (typeof x !== 'string' || !AMOUNT_RE.test(x)) throw new DecodeRefused(`${what} does not parse`);
  const n = BigInt(x);
  if (n > MAX_UINT256) throw new DecodeRefused(`${what} does not parse`);
  return n;
}

/** Wire calls to the decode's form, strictly: an address, even-length hex data, a canonical decimal value. */
export function callsFromWire(wire: readonly WireCall[]): Call[] {
  if (!Array.isArray(wire)) throw new DecodeRefused('the calls do not parse');
  return wire.map((c) => {
    if (typeof c !== 'object' || c === null) throw new DecodeRefused('the calls do not parse');
    if (typeof c.to !== 'string' || !ADDRESS_RE.test(c.to))
      throw new DecodeRefused('call address does not parse');
    if (typeof c.data !== 'string' || !DATA_RE.test(c.data))
      throw new DecodeRefused('call data does not parse');
    const value = amountFromWire(c.value, 'call value');
    if (c.chainId !== undefined && !(Number.isSafeInteger(c.chainId) && c.chainId > 0))
      throw new DecodeRefused('call chain does not parse');
    return {
      to: c.to as `0x${string}`,
      data: c.data as Hex,
      value,
      ...(c.chainId !== undefined ? { chainId: c.chainId } : {}),
    };
  });
}

/** Every decode path checks each call's shape first, so a caller that builds calls itself gets the same rules. */
function checkShapes(calls: readonly Call[]): void {
  if (!Array.isArray(calls)) throw new DecodeRefused('the calls do not parse');
  for (const c of calls) {
    if (typeof c?.to !== 'string' || !ADDRESS_RE.test(c.to))
      throw new DecodeRefused('call address does not parse');
    if (typeof c.data !== 'string' || !DATA_RE.test(c.data))
      throw new DecodeRefused('call data does not parse');
    // SDK-01: a negative value would lower the total checked against the one shown
    if (typeof c.value !== 'bigint' || c.value < 0n || c.value > MAX_UINT256)
      throw new DecodeRefused('call value out of range');
  }
}

/** Wire form to the decode's form. A section that does not parse is refused like any other bad payment. */
export function contractFromWire(w: WireContract): ContractMode {
  // canonical decimal only: BigInt('') is 0 and BigInt('0x10') is 16, neither is an amount
  const num = (x: string) => amountFromWire(x);
  try {
    const o = w.order;
    const p = w.permitTypedData;
    return {
      order: {
        orderId: o.orderId as Hex,
        relayRequestId: o.relayRequestId as Hex,
        payer: o.payer,
        depository: o.depository,
        depositAmount: num(o.depositAmount),
        feeAmount: num(o.feeAmount),
        feeSafe: o.feeSafe,
        deadline: num(o.deadline),
      },
      permit: {
        domain: p.domain,
        types: p.types,
        primaryType: p.primaryType,
        message: {
          owner: p.message.owner,
          spender: p.message.spender,
          value: num(p.message.value),
          nonce: num(p.message.nonce),
          deadline: num(p.message.deadline),
        },
      },
    };
  } catch {
    throw new DecodeRefused('the contract payment does not parse');
  }
}

const sameFields = (
  a: readonly { name: string; type: string }[] | undefined,
  b: readonly { name: string; type: string }[],
) => !!a && a.length === b.length && a.every((f, i) => f.name === b[i]?.name && f.type === b[i]?.type);

/** Contract mode: one payWithPermit call carrying exactly `c.order`, and a USDG permit for exactly deposit + fee. */
function decodeContract(
  calls: Call[],
  allowed: Allowed,
  shownTotal: bigint,
  unit: 'USDG' | 'ETH',
  c: ContractMode,
): DecodedBatch {
  const refuse = (why: string): never => {
    throw new DecodeRefused(why);
  };
  if (unit !== 'USDG') refuse('the checkout contract takes USDG only');
  const checkout = allowed.checkout;
  if (!checkout) return refuse('no checkout contract is configured');
  if (calls.length !== 1) refuse('unexpected number of calls');
  const call = calls[0] as Call;
  if (!eq(call.to, checkout)) refuse('call to an unknown contract');
  if (call.value !== 0n) refuse('sends ETH');
  let d: ReturnType<typeof decodeFunctionData<typeof checkoutPayAbi>>;
  try {
    d = decodeFunctionData({ abi: checkoutPayAbi, data: call.data });
  } catch {
    return refuse('unknown checkout call');
  }
  const [o, permitDeadline] = d.args as unknown as readonly [ContractOrder, bigint, number, Hex, Hex];
  const want = c.order;
  if (!eq(o.orderId, want.orderId)) refuse('order id differs');
  if (!eq(o.relayRequestId, want.relayRequestId)) refuse('order Relay request id differs');
  if (allowed.depositId !== undefined && !eq(o.relayRequestId, allowed.depositId))
    refuse('deposit is not for this order');
  if (!eq(o.payer, want.payer)) refuse('order payer differs');
  if (!eq(o.depository, want.depository)) refuse('order depository differs');
  if (o.depositAmount !== want.depositAmount) refuse('order deposit differs');
  if (o.feeAmount !== want.feeAmount) refuse('order fee differs');
  if (!eq(o.feeSafe, want.feeSafe)) refuse('order fee Safe differs');
  if (o.deadline !== want.deadline) refuse('order deadline differs');
  if (!eq(o.payer, allowed.buyer)) refuse('order payer is not the buyer');
  if (!allowed.depositories.some((x) => eq(x, o.depository))) refuse('order depository unknown');
  if (!eq(o.feeSafe, allowed.feeSafe)) refuse('order fee Safe unknown');
  if (o.depositAmount === 0n) refuse('no deposit');

  const p = c.permit;
  const typeNames = Object.keys(p.types).sort();
  const typesOk =
    p.primaryType === 'Permit' &&
    sameFields(p.types.Permit, PERMIT_TYPES.Permit) &&
    (typeNames.length === 1 ||
      (typeNames.length === 2 &&
        typeNames[0] === 'EIP712Domain' &&
        sameFields(p.types.EIP712Domain, EIP712_DOMAIN_TYPE)));
  if (!typesOk) refuse('the signature asked for is not a USDG permit');
  if (p.domain.chainId !== PERMIT_CHAIN_ID) refuse('permit for another chain');
  if (p.domain.name !== PERMIT_DOMAIN_NAME || p.domain.version !== PERMIT_DOMAIN_VERSION)
    refuse('permit domain is not USDG');
  if (!eq(p.domain.verifyingContract, allowed.usdg)) refuse('permit for another token');
  const m = p.message;
  if (!eq(m.owner, allowed.buyer)) refuse('permit owner is not the buyer');
  if (!eq(m.spender, checkout)) refuse('permit spender is not the checkout');
  const total = o.depositAmount + o.feeAmount;
  if (m.value !== total) refuse('permit amount is not deposit plus fee');
  if (m.deadline > o.deadline) refuse('permit outlives the order');
  if (permitDeadline !== m.deadline) refuse('permit deadline differs from the call');
  if (total > shownTotal) refuse('more than the total shown');
  return {
    lines: [
      { kind: 'permit', amount: m.value },
      { kind: 'deposit', amount: o.depositAmount },
      { kind: 'fee', amount: o.feeAmount },
    ],
    totalOut: total,
  };
}

/**
 * `unit` USDG: approve + depositErc20 + USDG fee transfer, no ETH anywhere.
 * `unit` ETH: depositNative carrying the ETH + a plain ETH transfer of the fee to the fee Safe, no token calls.
 * `contract` given: contract mode (one KestrelCheckout.payWithPermit call and its USDG permit; see decodeContract).
 */
export function decodeCheckoutBatch(
  calls: Call[],
  allowed: Allowed,
  shownTotal: bigint,
  unit: 'USDG' | 'ETH' = 'USDG',
  contract?: ContractMode,
): DecodedBatch {
  checkShapes(calls);
  if (contract) return decodeContract(calls, allowed, shownTotal, unit, contract);
  const refuse = (why: string): never => {
    throw new DecodeRefused(why);
  };
  // SDK-02: the deposit must pay the Relay order the caller expects, never one the response alone names
  const depositId = allowed.depositId;
  if (typeof depositId !== 'string' || !ID_RE.test(depositId))
    refuse('no deposit id to check the deposit against');
  if (calls.length === 0 || calls.length > 4) refuse('unexpected number of calls');
  const isDepository = (a: string) => allowed.depositories.some((x) => eq(x, a));
  const lines: DecodedBatch['lines'] = [];
  const approvedTo = new Map<string, bigint>();
  const depositedTo = new Map<string, bigint>();
  const add = (m: Map<string, bigint>, k: string, v: bigint) =>
    m.set(k.toLowerCase(), (m.get(k.toLowerCase()) ?? 0n) + v);
  const idOk = (id: string) => eq(id, depositId as string);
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
      const [depositor, nativeId] = d.args as readonly [string, string];
      if (!eq(depositor, allowed.buyer)) refuse('deposit for someone else');
      if (!idOk(nativeId)) refuse('deposit is not for this order');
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
        add(approvedTo, spender, amount);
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
      const [depositor, token, amount, id] = d.args as readonly [string, string, bigint, string];
      if (!eq(depositor, allowed.buyer)) refuse('deposit for someone else');
      if (!eq(token, allowed.usdg)) refuse('deposit of another token');
      if (!idOk(id)) refuse('deposit is not for this order');
      deposited += amount;
      add(depositedTo, call.to, amount);
      lines.push({ kind: 'deposit', amount });
    } else refuse('call to an unknown contract');
  }
  if (deposited === 0n) refuse('no deposit');
  // per spender (r1b-money-06): an approval may only cover deposits into that same depository
  for (const [k, amount] of approvedTo)
    if (amount > (depositedTo.get(k) ?? 0n)) refuse('approval above the deposit');
  const totalOut = deposited + fee;
  if (totalOut > shownTotal) refuse('more than the total shown');
  return { lines, totalOut };
}

/** Most rows one bulk payment may carry (the batch stays one wallet call bundle well under the block gas limit). */
export const BULK_MAX_ROWS = 200;
/** One row of a bulk payment: the Relay deposit id its depositErc20 must carry and its exact USDG amount. */
export type BulkRow = { depositId: Hex; amount: bigint };
/** What the server stored for a bulk payment: the rows in order and the summed Kestrel fee. */
export type BulkExpect = { rows: BulkRow[]; fee: bigint };

/**
 * Bulk mode (one atomic wallet batch for many cards, USDG only): USDG approvals to allowed depositories first, then
 * exactly one depositErc20 per row in row order (depositor = buyer, token = USDG, amount and deposit id = the row's),
 * then at most one USDG fee transfer to the fee Safe of exactly the summed fee. Per depository the approvals must equal
 * the deposits into it (nothing is left approved), and deposits plus fee must not exceed the total shown.
 * The lines come back one per call, in call order.
 */
export function decodeBulkBatch(
  calls: Call[],
  allowed: Allowed,
  shownTotal: bigint,
  expect: BulkExpect,
): DecodedBatch {
  const refuse = (why: string): never => {
    throw new DecodeRefused(why);
  };
  checkShapes(calls);
  const rows = expect.rows;
  if (rows.length === 0 || rows.length > BULK_MAX_ROWS) refuse('unexpected number of rows');
  if (calls.length < rows.length + 1 || calls.length > rows.length * 2 + 1)
    refuse('unexpected number of calls');
  const isDepository = (a: string) => allowed.depositories.some((x) => eq(x, a));
  const lines: DecodedBatch['lines'] = [];
  const approvedTo = new Map<string, bigint>();
  const depositedTo = new Map<string, bigint>();
  let row = 0;
  let deposited = 0n;
  let fee = 0n;
  let fees = 0;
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
        if (!isDepository(spender)) refuse('approval for an unknown spender');
        if (row > 0) refuse('approval after a deposit');
        const k = spender.toLowerCase();
        approvedTo.set(k, (approvedTo.get(k) ?? 0n) + amount);
        lines.push({ kind: 'approve', amount });
      } else if (d.functionName === 'transfer') {
        const [to, amount] = d.args as readonly [string, bigint];
        if (!eq(to, allowed.feeSafe)) refuse('USDG sent to an unknown address');
        if (row !== rows.length) refuse('fee before the last deposit');
        fees += 1;
        if (fees > 1) refuse('more than one fee transfer');
        fee += amount;
        lines.push({ kind: 'fee', amount });
      } else refuse(`USDG ${d.functionName} is not allowed`);
    } else if (isDepository(call.to)) {
      let d: ReturnType<typeof decodeFunctionData<typeof depositoryAbi>>;
      try {
        d = decodeFunctionData({ abi: depositoryAbi, data: call.data });
      } catch {
        return refuse('unknown depository call');
      }
      if (d.functionName !== 'depositErc20') return refuse('not a USDG deposit');
      const [depositor, token, amount, id] = d.args as readonly [string, string, bigint, string];
      const want = rows[row];
      if (!want) return refuse('more deposits than rows');
      if (!eq(depositor, allowed.buyer)) refuse('deposit for someone else');
      if (!eq(token, allowed.usdg)) refuse('deposit of another token');
      if (!eq(id, want.depositId)) refuse(`deposit ${row + 1} is not for its row`);
      if (amount !== want.amount) refuse(`deposit ${row + 1} amount differs from its row`);
      if (amount === 0n) refuse('no deposit');
      const k = call.to.toLowerCase();
      depositedTo.set(k, (depositedTo.get(k) ?? 0n) + amount);
      deposited += amount;
      row += 1;
      lines.push({ kind: 'deposit', amount });
    } else refuse('call to an unknown contract');
  }
  if (row !== rows.length) refuse('fewer deposits than rows');
  for (const [k, amount] of approvedTo)
    if (amount !== (depositedTo.get(k) ?? 0n)) refuse('approval differs from the deposits');
  for (const [k, amount] of depositedTo)
    if (amount !== (approvedTo.get(k) ?? 0n)) refuse('approval differs from the deposits');
  if (fee !== expect.fee) refuse('fee differs from the summed fee');
  const totalOut = deposited + fee;
  if (totalOut > shownTotal) refuse('more than the total shown');
  return { lines, totalOut };
}

/** The chains a top-up may come from, with the token and decimals pinned here (SDK-03): never read from the response
 * being checked. The server's catalog serves this same table (app/src/modules/checkout/topup.ts imports it). */
export const TOPUP_SOURCES: Readonly<
  Record<
    number,
    {
      readonly name: string;
      readonly token: `0x${string}`;
      readonly symbol: string;
      readonly decimals: number;
    }
  >
> = Object.freeze({
  8453: { name: 'Base', token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', decimals: 6 },
  42161: {
    name: 'Arbitrum',
    token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    symbol: 'USDC',
    decimals: 6,
  },
  1: { name: 'Ethereum', token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', symbol: 'USDC', decimals: 6 },
  56: {
    name: 'BNB Chain',
    token: '0x55d398326f99059ff775485246999027b3197955',
    symbol: 'USDT',
    decimals: 18,
  },
});

/** The pinned source for a chain id, or undefined. Own keys only. */
export function topupSource(chainId: number) {
  return Number.isSafeInteger(chainId) && Object.hasOwn(TOPUP_SOURCES, chainId)
    ? TOPUP_SOURCES[chainId]
    : undefined;
}

/**
 * Top-up mode (signed on the source chain): approve + depositErc20 of the PINNED token for `walletChainId` (the chain
 * the wallet itself is on, not the one the response names), every call for that chain, no fee, the deposit carrying
 * `allowed.depositId`, and no more than `shownAmountIn` (in the pinned token's base units).
 */
export function decodeTopupBatch(
  calls: Call[],
  allowed: { buyer: string; depositories: string[]; depositId?: string },
  shownAmountIn: bigint,
  walletChainId: number,
): DecodedBatch & { source: { name: string; token: `0x${string}`; symbol: string; decimals: number } } {
  checkShapes(calls);
  const source = topupSource(walletChainId);
  if (!source) throw new DecodeRefused('top-up from a chain that is not supported');
  for (const c of calls) if (c.chainId !== walletChainId) throw new DecodeRefused('call for another chain');
  const d = decodeCheckoutBatch(
    calls,
    { ...allowed, usdg: source.token, feeSafe: '0x0000000000000000000000000000000000000000' },
    shownAmountIn,
    'USDG',
  );
  if (d.lines.some((l) => l.kind === 'fee')) throw new DecodeRefused('a top-up carries no fee');
  return { ...d, source };
}
