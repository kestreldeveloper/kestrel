import { decodeFunctionData, encodeFunctionData, type Hex, parseSignature } from 'viem';
import {
  type Allowed,
  amountFromWire,
  callsFromWire,
  checkoutPayAbi,
  contractFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
  decodeTopupBatch,
  MAX_UINT256,
  topupSource,
  type WireContract,
} from './decode';
import type { ReceiptProof } from './receipts';

export * from './batches';
export {
  type Allowed,
  amountFromWire,
  type Call,
  callsFromWire,
  type ContractMode,
  type ContractOrder,
  checkoutPayAbi,
  contractFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
  decodeTopupBatch,
  MAX_UINT256,
  PERMIT_TYPES,
  type PermitTypedData,
  TOPUP_SOURCES,
  topupSource,
  type WireContract,
} from './decode';
export {
  checkReceiptFields,
  processReceiptProof,
  RECEIPT_LEAF_TAG,
  RECEIPT_LEAF_VERSION,
  type ReceiptChainReader,
  type ReceiptFields,
  type ReceiptProof,
  receiptLeaf,
  verifyReceiptOnChain,
  verifyReceiptProof,
} from './receipts';
export { DEFAULT_TOLERANCE_SEC, parseSignatureHeader, signWebhook, verifyWebhook } from './webhooks';

/** A card product. Money is USD with 6 decimals, as strings. */
export type Product = {
  id: string;
  network: string;
  region: string;
  minUsdMicros: string;
  maxUsdMicros: string;
  feeBps: number;
  feeFlatMicros: string;
  /** The part of feeFlatMicros every load pays; the rest is charged once, at the issue. Absent for one-step cards and older API versions. */
  loadFeeFlatMicros?: string;
  applePay: boolean;
  /** Usual months to expiry, not confirmed for Mastercard: the date on the card is the one that counts. */
  expiryMonths: number;
  /** The Provider's rules and bank fees, to show before payment. Absent in answers of older API versions. */
  rules?: string;
};
export type Catalog = {
  products: Product[];
  kestrelFeeBps: number;
  payWith: ('USDG' | 'ETH')[];
  topupSources: { chainId: number; name: string; token: string; symbol: string; decimals: number }[];
};
export type WireCall = { to: `0x${string}`; data: `0x${string}`; value: string; chainId?: number };
export type Order = {
  orderId: string;
  /** The card product. Absent in answers of older API versions. */
  productId?: string;
  status: string;
  /** Set only on a StoredOrder, which cannot be paid. */
  quoteExpired?: false;
  lockedUntil: string;
  fees: {
    cardMicros: string;
    providerFeeMicros: string;
    relayFeeMicros: string;
    kestrelFeeMicros: string;
    totalMicros: string;
    maxTotalMicros: string;
  };
  pay: { asset: 'USDG' | 'ETH'; amount: string; decimals: number };
  ethUsdPrice8?: string;
  relayRequestId: string;
  /** The Relay deposit id (protocol order id) every deposit call carries: which Relay order the money pays. */
  depositId: string;
  batchHash: string;
  calls: WireCall[];
  /**
   * The KestrelCheckout path (present for USDG orders once the contract is live): for wallets without atomic
   * batching. Sign `permitTypedData`, put v, r, s into `call` (fillPermitSignature), check, send that one transaction.
   */
  contract?: OrderContract;
  /**
   * Two-step card Provider: 'card' is the order you quoted; when `topupRequired` it pays the Provider's issue invoice
   * only (no Kestrel fee) and the card's face value is a second payment, built with `cardTopup` once the card is
   * issued. 'topup' is a payment onto the card (`parentOrderId` = the card order): the first one, and any later one.
   */
  leg?: 'card' | 'topup';
  parentOrderId?: string;
  topupRequired?: boolean;
  /** What the second payment is expected to cost (USD micros), shown with the first. */
  topupEstimate?: { providerMicros: string; kestrelFeeMicros: string };
  /** Shown with a two-step card quote: the card is issued first and loaded by a second payment. */
  topupNote?: string;
  /** GET only: where the order is now; for a two-step card, whether a top-up is due or can be built. */
  progress?: OrderProgress;
};
/**
 * What `Kestrel.order` answers when the quote is no longer kept, or the order is one card of a bulk batch (paid as a
 * whole). It says where the order is and cannot be paid: `calls` is empty, and every verify function refuses it.
 */
export type StoredOrder = Omit<Order, 'quoteExpired' | 'depositId' | 'batchHash' | 'contract'> & {
  quoteExpired: true;
  depositId?: undefined;
  batchHash?: undefined;
  contract?: undefined;
};
export type OrderProgress = {
  status: string;
  leg: 'card' | 'topup';
  supportId: string | null;
  /** Two-step card only. There is no deadline: an issued card stays open for top-ups. */
  topup?: {
    /** The first top-up (the face value) is still to pay. */
    due: boolean;
    /** A top-up can be built now (the card is issued and none is open). */
    available: boolean;
    /** Top-ups credited to the card so far. */
    credited: number;
    latest: { orderId: string; status: string } | null;
  };
};
export type OrderContract = {
  address: `0x${string}`;
  order: WireContract['order'];
  orderHash: `0x${string}`;
  permitTypedData: WireContract['permitTypedData'];
  call: WireCall;
};
export type Topup = {
  topupId: string;
  buyer: `0x${string}`;
  originChainId: number;
  token: `0x${string}`;
  usdgMicros: string;
  amountIn: string;
  decimals: number;
  relayRequestId: string;
  /** The Relay deposit id the deposit call carries. */
  depositId: string;
  batchHash: string;
  calls: WireCall[];
};

export class KestrelApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'KestrelApiError';
  }
}

/** Robinhood Chain addresses the decode check allows (USDG and the Relay depository). */
export const ROBINHOOD = {
  chainId: 4663,
  usdg: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
  relayDepository: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
} as const;

export type KestrelOptions = { baseUrl: string; apiKey?: string; fetch?: typeof fetch };

export class Kestrel {
  private readonly base: string;
  private readonly f: typeof fetch;
  constructor(private readonly opts: KestrelOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, '');
    this.f = opts.fetch ?? fetch;
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // never follow a redirect with the API key: a 3xx is an error here
      redirect: 'error',
    });
    const json = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    if (!res.ok)
      throw new KestrelApiError(
        res.status,
        json?.error?.code ?? 'HTTP',
        json?.error?.message ?? res.statusText,
      );
    return json as T;
  }

  catalog() {
    return this.req<Catalog>('GET', '/v1/catalog');
  }
  quote(p: {
    buyer: `0x${string}`;
    productId: string;
    amountUsd: string;
    recipientEmail: string;
    cardholderName?: string;
    payWith?: 'USDG' | 'ETH';
  }) {
    return this.req<Order>('POST', '/v1/checkout/quote', p);
  }
  order(id: string) {
    return this.req<Order | StoredOrder>('GET', `/v1/checkout/${encodeURIComponent(id)}`);
  }
  /**
   * A top-up of a two-step card (the card order's `progress.topup.available` is true). The first one puts the card's
   * face value on it (leave `amountUsd` out); after that the payer may top it up again with an `amountUsd` of their
   * choice, within the daily caps. Only the card order's payer. Check it with verifyCardTopup before signing (for a
   * repeat top-up, `cardMicros` is its amount).
   */
  cardTopup(orderId: string, p: { buyer: `0x${string}`; payWith?: 'USDG' | 'ETH'; amountUsd?: string }) {
    return this.req<Order>('POST', `/v1/checkout/${encodeURIComponent(orderId)}/topup`, p);
  }
  topup(p: { buyer: `0x${string}`; originChainId: number; amountUsd: string }) {
    return this.req<Topup>('POST', '/v1/topup/quote', p);
  }
  getTopup(id: string) {
    return this.req<Topup>('GET', `/v1/topup/${encodeURIComponent(id)}`);
  }
  /** The Merkle proof of a landed order's receipt; check it with verifyReceiptOnChain (never trust it as sent). */
  receiptProof(orderId: string) {
    return this.req<ReceiptProof>('GET', `/v1/receipts/${encodeURIComponent(orderId)}/proof`);
  }
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The deposit id to bind the deposit to: the one in the response, which must equal `expectDepositId` when the caller
 * holds one already (the id from the quote it asked for, when it fetches the order again). The API is still trusted to
 * name the right Relay order in the first quote: see the SDK README, "What the check cannot see".
 */
function depositIdFor(fromResponse: unknown, expectDepositId?: string): string {
  if (typeof fromResponse !== 'string') throw new DecodeRefused('no deposit id to check the deposit against');
  if (expectDepositId !== undefined && !eq(fromResponse, expectDepositId))
    throw new DecodeRefused('deposit is not for this order');
  return fromResponse;
}

/** An answer without a quote is never payable, whatever else it carries. */
function hasQuote(order: Order | StoredOrder): asserts order is Order {
  if (order.quoteExpired) throw new DecodeRefused('this order has no quote to pay');
}

/**
 * The Kestrel fee rate the SDK holds the API to unless you pass `maxFeeBps`: 150 bps (1.5% of the card), the rate the
 * catalog publishes (`Catalog.kestrelFeeBps`). Pinned here so a dishonest or compromised API cannot raise it.
 */
export const KESTREL_FEE_BPS = 150;

/** What the caller already knows about an order, so the check does not take it from the response it is checking. */
export type VerifyExpect = {
  /** The deposit id from the quote you asked for (see verifyOrder). */
  depositId?: string;
  /** The highest Kestrel fee rate you accept, in bps (default KESTREL_FEE_BPS). Whole number, 0 to 1000. */
  maxFeeBps?: number;
  /**
   * The card amount you asked for, in USD micros: the fee must be at most maxFeeBps of exactly this (USDG). A bigint
   * (0 to 2^256 - 1) or a canonical decimal string; a negative, padded, hex or fractional value is refused.
   */
  cardMicros?: bigint | string;
  /** The asset you asked to pay with: the order's unit must be this one. */
  asset?: 'USDG' | 'ETH';
};

const expectOf = (e: string | VerifyExpect | undefined): VerifyExpect =>
  typeof e === 'string' ? { depositId: e } : (e ?? {});

/**
 * SDK-06: an amount the caller pins, as a bigint (the README's `50_000_000n`) or a canonical decimal string. A bigint
 * must be in [0, 2^256); a string goes through the same strict parse as the wire. Anything else is refused.
 */
function pinnedAmount(x: unknown, what: string): bigint {
  if (typeof x === 'bigint') {
    if (x < 0n || x > MAX_UINT256) throw new DecodeRefused(`${what} does not parse`);
    return x;
  }
  return amountFromWire(x, what);
}

/**
 * SDK-05: the fee in the decoded calls must be at most the pinned rate. Without the card amount, the bound is taken
 * from the deposit, which buys the card plus the Provider and Relay fees and so is worth at least the card (1% slack
 * for the ETH price Relay and Kestrel each use, plus one unit of rounding). With `cardMicros` on a USDG order the
 * fee must be at most exactly ceil(card x bps / 10000), as the server charges it, and the response's card amount must
 * be the one asked for.
 */
function checkFee(
  d: DecodedBatch,
  order: Order,
  asset: 'USDG' | 'ETH',
  e: VerifyExpect,
): DecodedBatch {
  const bps = e.maxFeeBps ?? KESTREL_FEE_BPS;
  if (!Number.isInteger(bps) || bps < 0 || bps > 1000) throw new DecodeRefused('fee rate to check against is not valid');
  if (e.asset !== undefined && e.asset !== asset) throw new DecodeRefused('order is paid in another asset');
  const sum = (k: 'deposit' | 'fee') => d.lines.filter((l) => l.kind === k).reduce((a, l) => a + l.amount, 0n);
  const deposited = sum('deposit');
  const fee = sum('fee');
  const b = BigInt(bps);
  if (fee * 1_000_000n > deposited * b * 101n + 1_000_000n) throw new DecodeRefused('fee above the Kestrel fee rate');
  if (e.cardMicros !== undefined) {
    const card = pinnedAmount(e.cardMicros, 'the card amount');
    if (amountFromWire(order.fees?.cardMicros, 'the card amount shown') !== card)
      throw new DecodeRefused('card amount differs from the one asked for');
    if (asset === 'USDG' && fee > (card * b + 9_999n) / 10_000n) throw new DecodeRefused('fee above the Kestrel fee rate');
  }
  return d;
}

/**
 * Check an order's calls before asking anyone to sign: only USDG, the Relay depository and the fee Safe, for this
 * buyer, every deposit paying the Relay order `order.depositId` (and the expected deposit id, when given), no more than
 * the amount shown, and a fee no higher than KESTREL_FEE_BPS (or `maxFeeBps`) of the order (SDK-05). The fourth
 * argument is the deposit id you hold, or a VerifyExpect; pass `cardMicros` (the amount you asked for) so the fee is
 * checked against the card itself, and `asset` so the unit is yours too. Values in the response must be canonical
 * decimal strings; `cardMicros` may be a bigint or a canonical decimal string (SDK-06).
 * Throws DecodeRefused otherwise. Returns the lines to show.
 */
export function verifyOrder(
  order: Order | StoredOrder,
  buyer: string,
  feeSafe: string,
  expect?: string | VerifyExpect,
) {
  hasQuote(order);
  const e = expectOf(expect);
  const asset = order.pay?.asset;
  if (asset !== 'USDG' && asset !== 'ETH') throw new DecodeRefused('unknown payment asset');
  const allowed: Allowed = {
    buyer,
    usdg: ROBINHOOD.usdg,
    depositories: [ROBINHOOD.relayDepository],
    feeSafe,
    depositId: depositIdFor(order.depositId, e.depositId),
  };
  const d = decodeCheckoutBatch(
    callsFromWire(order.calls),
    allowed,
    amountFromWire(order.pay.amount, 'the total shown'),
    asset,
  );
  return checkFee(d, order, asset, e);
}

/**
 * The same check for a top-up signed on the source chain. `walletChainId` is the chain the buyer's wallet is on (read
 * from the wallet, not from the response): the token and decimals come from the pinned TOPUP_SOURCES for that chain,
 * every call must be for that chain, and the response's own chain, token and decimals must agree with the pin.
 */
export function verifyTopup(t: Topup, buyer: string, walletChainId: number, expectDepositId?: string) {
  const source = topupSource(walletChainId);
  if (!source) throw new DecodeRefused('top-up from a chain that is not supported');
  if (t.originChainId !== walletChainId) throw new DecodeRefused('top-up for another chain');
  if (typeof t.token !== 'string' || !eq(t.token, source.token)) throw new DecodeRefused('top-up of another token');
  if (t.decimals !== source.decimals) throw new DecodeRefused('top-up token decimals differ');
  return decodeTopupBatch(
    callsFromWire(t.calls),
    {
      buyer,
      depositories: [ROBINHOOD.relayDepository],
      depositId: depositIdFor(t.depositId, expectDepositId),
    },
    amountFromWire(t.amountIn, 'the amount shown'),
    walletChainId,
  );
}

/**
 * The same check for the KestrelCheckout path: the one payWithPermit call (the template, or the call after
 * fillPermitSignature) must carry exactly the order shown, and the permit must let only `checkout` take exactly deposit +
 * fee for this buyer on Robinhood Chain. Throws DecodeRefused otherwise.
 */
export function verifyContractOrder(
  order: Order | StoredOrder,
  buyer: string,
  feeSafe: string,
  checkout: string,
  call: WireCall | undefined = order.contract?.call,
  expect?: string | VerifyExpect,
) {
  hasQuote(order);
  const e = expectOf(expect);
  const expectDepositId = e.depositId;
  const c = order.contract;
  const allowed: Allowed = {
    buyer,
    usdg: ROBINHOOD.usdg,
    depositories: [ROBINHOOD.relayDepository],
    feeSafe,
    checkout,
    depositId: depositIdFor(order.depositId, expectDepositId),
  };
  const mode = c ? contractFromWire({ order: c.order, permitTypedData: c.permitTypedData }) : undefined;
  if (!mode || !call) throw new DecodeRefused('this order has no contract payment');
  const d = decodeCheckoutBatch(
    callsFromWire([call]),
    allowed,
    amountFromWire(order.pay.amount, 'the total shown'),
    'USDG',
    mode,
  );
  return checkFee(d, order, 'USDG', e);
}

/** What the caller knows about a card's top-up payment: the card order it tops up and the amount it puts on the card. */
export type CardTopupExpect = VerifyExpect & {
  /** The card order (the order you quoted): the top-up must name exactly this one. */
  parentOrderId: string;
  /** The amount this top-up puts on the card, in USD micros (required here): the face value for the first top-up, the
   * amount you asked for on a later one. */
  cardMicros: bigint | string;
  /**
   * The Kestrel fee the card's first payment already charged (USD micros; 0 for a two-step card payment, which
   * carries none). It counts toward the first top-up only: the two together must stay within maxFeeBps of the card.
   * Default 0.
   */
  cardPaymentFeeMicros?: bigint | string;
  /**
   * How many top-ups the card was credited with before this one (`progress.topup.credited` of the card order). From
   * the second top-up on, the fee paid with the card is used up and the top-up may carry maxFeeBps of its own amount.
   * Default 0, the stricter reading: a first top-up.
   */
  creditedTopups?: number;
};

/**
 * The check for a two-step card's second payment (from Kestrel.cardTopup): everything verifyOrder checks, plus that it
 * is a top-up of `parentOrderId` for the card amount you asked for, and that its fee, on the first top-up together with
 * the first payment's fee, is at most maxFeeBps (default KESTREL_FEE_BPS) of that amount (USDG; an ETH fee is bounded by
 * its deposit). A top-up with no fee line passes whatever was paid before.
 * Throws DecodeRefused otherwise. Returns the lines to show.
 */
export function verifyCardTopup(
  order: Order | StoredOrder,
  buyer: string,
  feeSafe: string,
  expect: CardTopupExpect,
) {
  if (order.leg !== 'topup') throw new DecodeRefused('not a top-up payment');
  if (typeof order.parentOrderId !== 'string' || order.parentOrderId !== expect.parentOrderId)
    throw new DecodeRefused('top-up of another card');
  if (expect.cardMicros === undefined) throw new DecodeRefused('the card amount to check against is missing');
  const d = verifyOrder(order, buyer, feeSafe, expect);
  const before = expect.creditedTopups ?? 0;
  if (!Number.isSafeInteger(before) || before < 0) throw new DecodeRefused('bad number of earlier top-ups');
  const cardFee = pinnedAmount(expect.cardPaymentFeeMicros ?? 0n, 'the fee already paid');
  const paid = before === 0 ? cardFee : 0n;
  const card = pinnedAmount(expect.cardMicros, 'the card amount');
  const fee = d.lines.filter((l) => l.kind === 'fee').reduce((a, l) => a + l.amount, 0n);
  const b = BigInt(expect.maxFeeBps ?? KESTREL_FEE_BPS);
  if (order.pay.asset === 'USDG' && fee > 0n && fee + paid > (card * b + 9_999n) / 10_000n)
    throw new DecodeRefused('fee above the Kestrel fee rate');
  return d;
}

/** Puts the buyer's permit signature (65 bytes, hex) into the payWithPermit call template. */
export function fillPermitSignature(call: WireCall, signature: Hex): WireCall {
  const d = decodeFunctionData({ abi: checkoutPayAbi, data: call.data });
  const [order, deadline] = d.args;
  const sig = parseSignature(signature);
  const v = Number(sig.v ?? BigInt(sig.yParity + 27));
  return {
    ...call,
    data: encodeFunctionData({ abi: checkoutPayAbi, functionName: 'payWithPermit', args: [order, deadline, v, sig.r, sig.s] }),
  };
}
