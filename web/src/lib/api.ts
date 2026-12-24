import { config } from '../config';
import type { WireContract } from './decode';
import type { Fees } from './money';

export type Product = {
  id: string;
  network: string;
  region: string;
  minUsdMicros: string;
  maxUsdMicros: string;
  feeBps: number;
  feeFlatMicros: string;
  /** The part of feeFlatMicros every load pays; the rest is charged once, at the issue. An older API does not send it. */
  loadFeeFlatMicros?: string;
  applePay: boolean;
  expiryMonths: number;
  /** The Provider's rules and bank fees, shown as they are. An older API does not send them. */
  rules?: string;
};

export type TopupSource = {
  chainId: number;
  name: string;
  token: `0x${string}`;
  symbol: string;
  decimals: number;
};

export type Catalog = {
  products: Product[];
  kestrelFeeBps?: number;
  payWith?: PayAsset[];
  topupSources?: TopupSource[];
};

export type PayAsset = 'USDG' | 'ETH';

export type ApiCall = { to: `0x${string}`; data: `0x${string}`; value: string };

export type Topup = {
  topupId: string;
  originChainId: number;
  token: `0x${string}`;
  usdgMicros: string;
  amountIn: string;
  decimals: number;
  relayRequestId: string;
  /** The Relay deposit id the deposit call carries: the site binds its decode to it (SDK-02). */
  depositId?: string;
  batchHash: `0x${string}`;
  calls: (ApiCall & { chainId: number })[];
};

export type Checkout = {
  orderId: string;
  /** The card product. An older API does not send it. */
  productId?: string;
  status: string;
  /** The answer is what is kept of the order, not a quote: it has no calls and nothing can be paid from it. */
  quoteExpired?: boolean;
  lockedUntil: string;
  fees: Fees;
  /** What actually leaves the wallet, in base units of the asset (USDG micros or wei). */
  pay?: { asset: PayAsset; amount: string; decimals: number };
  /** ETH/USD with 8 decimals, ETH checkouts only. */
  ethUsdPrice8?: string;
  relayRequestId: string;
  /** The Relay deposit id every deposit call carries: which Relay order the money pays (SDK-02). */
  depositId?: string;
  /** Not sent with `quoteExpired`. */
  batchHash?: `0x${string}`;
  calls: ApiCall[];
  /** KestrelCheckout path (USDG, once the contract is live): one permit signature, then one transaction. */
  contract?: CheckoutContract;
  /**
   * Two-step card Provider: 'card' is the order quoted at checkout; with `topupRequired` it pays the issue invoice only
   * and the card's balance is a second payment once the card is issued. 'topup' is that second payment.
   */
  leg?: 'card' | 'topup';
  parentOrderId?: string;
  topupRequired?: boolean;
  /** What the second payment is expected to cost, shown with the first (USD micros). */
  topupEstimate?: { providerMicros: string; kestrelFeeMicros: string };
  progress?: OrderProgress;
};

export type OrderProgress = {
  status: string;
  leg: 'card' | 'topup';
  supportId: string | null;
  topup?: {
    /** Issued and never loaded, with no load payment open. */
    due: boolean;
    /** Issued or fulfilled, with no load payment open: the payer can load it (again). */
    available?: boolean;
    /** Load payments credited to the card so far. */
    credited?: number;
    latest: { orderId: string; status: string } | null;
  };
};

export type CheckoutContract = {
  address: `0x${string}`;
  order: WireContract['order'];
  orderHash: `0x${string}`;
  permitTypedData: WireContract['permitTypedData'];
  /** payWithPermit with v, r, s zero; the site fills them from the permit signature. */
  call: ApiCall;
};

export type Health = { ok: boolean; chainId?: number; version?: string };

/** Said wherever the API answers that it takes no orders (code CLOSED): only routes that start an order answer so. */
export const ORDERS_CLOSED = 'Kestrel is not taking orders right now. Nothing was charged.';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(code === 'CLOSED' ? ORDERS_CLOSED : message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}${path}`, {
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    });
  } catch {
    throw new ApiError(
      'The Kestrel API cannot be reached. Check your connection and try again.',
      0,
      'OFFLINE',
    );
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(err?.message ?? `Request failed (${res.status}).`, res.status, err?.code);
  }
  return body as T;
}

/** Shown to the recipient on their private card page only; never stored. */
export type CardDetails = { number: string; expMonth: string; expYear: string; cvv: string };
export type OpenedCard = {
  session: string;
  expiresInSec: number;
  card: { productId: string; last4: string | null; amountMicros: string };
};

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

export const api = {
  cardLinkCode: (b: { orderId: string; token: string; email: string }) =>
    request<{ sent: true }>('/v1/card-link/code', post(b)),
  cardLinkOpen: (b: { orderId: string; token: string; code: string }) =>
    request<OpenedCard>('/v1/card-link/open', post(b)),
  cardLinkDetails: (session: string) => request<CardDetails>('/v1/card-link/details', post({ session })),
  health: () => request<Health>('/health'),
  catalog: () => request<Catalog>('/v1/catalog'),
  quote: (body: {
    buyer: string;
    productId: string;
    amountUsd: string;
    recipientEmail: string;
    cardholderName?: string;
    payWith?: PayAsset;
  }) => request<Checkout>('/v1/checkout/quote', { method: 'POST', body: JSON.stringify(body) }),
  checkout: (id: string) => request<Checkout>(`/v1/checkout/${encodeURIComponent(id)}`),
  topupQuote: (body: { buyer: string; originChainId: number; amountUsd: string }) =>
    request<Topup>('/v1/topup/quote', { method: 'POST', body: JSON.stringify(body) }),
  topup: (id: string) => request<Topup>(`/v1/topup/${encodeURIComponent(id)}`),
  /** The second payment of a two-step card, once it is issued: only the wallet that paid the card order. */
  cardTopup: (id: string, body: { buyer: string; payWith?: PayAsset; atomic?: boolean; amountUsd?: string }) =>
    request<Checkout>(`/v1/checkout/${encodeURIComponent(id)}/topup`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  submitted: (id: string, txHashes: string[]) =>
    request<unknown>(`/v1/checkout/${encodeURIComponent(id)}/submitted`, {
      method: 'POST',
      body: JSON.stringify({ txHashes }),
    }),
};
