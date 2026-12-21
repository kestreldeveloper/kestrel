import { decodeFunctionData, encodeFunctionData, type Hex, parseSignature } from 'viem';
import {
  type Allowed,
  type Call,
  checkoutPayAbi,
  contractFromWire,
  DecodeRefused,
  decodeCheckoutBatch,
  type WireContract,
} from './decode';

export * from './batches';
export {
  type Allowed,
  type Call,
  type ContractMode,
  type ContractOrder,
  checkoutPayAbi,
  contractFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
  PERMIT_TYPES,
  type PermitTypedData,
  type WireContract,
} from './decode';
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
  applePay: boolean;
  expiryMonths: number;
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
  status: string;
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
  batchHash: string;
  calls: WireCall[];
  /**
   * The KestrelCheckout path (present for USDG orders once the contract is live): for wallets without atomic
   * batching. Sign `permitTypedData`, put v, r, s into `call` (fillPermitSignature), check, send that one transaction.
   */
  contract?: OrderContract;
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
    return this.req<Order>('GET', `/v1/checkout/${encodeURIComponent(id)}`);
  }
  topup(p: { buyer: `0x${string}`; originChainId: number; amountUsd: string }) {
    return this.req<Topup>('POST', '/v1/topup/quote', p);
  }
  getTopup(id: string) {
    return this.req<Topup>('GET', `/v1/topup/${encodeURIComponent(id)}`);
  }
}

const toCalls = (calls: WireCall[]): Call[] =>
  calls.map((c) => ({ to: c.to, data: c.data, value: BigInt(c.value) }));

/**
 * Check an order's calls before asking anyone to sign: only USDG, the Relay depository and the fee Safe, for this
 * buyer, and no more than the amount shown. Throws DecodeRefused otherwise. Returns the lines to show.
 */
export function verifyOrder(order: Order, buyer: string, feeSafe: string) {
  const allowed: Allowed = {
    buyer,
    usdg: ROBINHOOD.usdg,
    depositories: [ROBINHOOD.relayDepository],
    feeSafe,
  };
  return decodeCheckoutBatch(toCalls(order.calls), allowed, BigInt(order.pay.amount), order.pay.asset);
}

/** The same check for a top-up signed on the source chain. */
export function verifyTopup(t: Topup, buyer: string) {
  const allowed: Allowed = {
    buyer,
    usdg: t.token,
    depositories: [ROBINHOOD.relayDepository],
    feeSafe: '0x0000000000000000000000000000000000000000',
  };
  return decodeCheckoutBatch(toCalls(t.calls), allowed, BigInt(t.amountIn));
}

/**
 * The same check for the KestrelCheckout path: the one payWithPermit call (the template, or the call after
 * fillPermitSignature) must carry exactly the order shown, and the permit must let only `checkout` take exactly deposit +
 * fee for this buyer on Robinhood Chain. Throws DecodeRefused otherwise.
 */
export function verifyContractOrder(
  order: Order,
  buyer: string,
  feeSafe: string,
  checkout: string,
  call: WireCall | undefined = order.contract?.call,
) {
  const c = order.contract;
  const allowed: Allowed = {
    buyer,
    usdg: ROBINHOOD.usdg,
    depositories: [ROBINHOOD.relayDepository],
    feeSafe,
    checkout,
  };
  const mode = c ? contractFromWire({ order: c.order, permitTypedData: c.permitTypedData }) : undefined;
  if (!mode || !call) throw new DecodeRefused('this order has no contract payment');
  return decodeCheckoutBatch(toCalls([call]), allowed, BigInt(order.pay.amount), 'USDG', mode);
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
