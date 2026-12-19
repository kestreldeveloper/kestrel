// Spec section 2: the Provider-agnostic card interface. Kestrel never sees PAN, CVV or expiry: the Provider emails
// credentials to the recipient and Kestrel keeps only the card id, last 4 digits and status.

/** `not_sent` = nothing left this process; `rejected` = the Provider refused (safe to refund); `unknown` = outcome
 * unknowable (429, 5xx, timeout): never re-key, never refund until a status read settles it. */
export class ProviderError extends Error {
  constructor(
    public readonly outcome: 'not_sent' | 'rejected' | 'unknown',
    public readonly reason:
      | 'rate'
      | 'validation'
      | 'unavailable'
      | 'invalid_response'
      | 'writes_off' = 'unavailable',
    /** Provider error code (upper snake case only; never the message or details). */
    public readonly code?: string,
  ) {
    super(`Card provider ${reason}${code ? ` ${code}` : ''}`);
    this.name = 'ProviderError';
  }
}

export type Network = 'visa' | 'mastercard';

export type Product = {
  id: string;
  network: Network;
  region: string;
  minUsdMicros: bigint;
  maxUsdMicros: bigint;
  /** Provider fee in bps of the face value, plus a flat fee. */
  feeBps: number;
  feeFlatMicros: bigint;
  applePay: boolean;
  expiryMonths: number;
  /** Shown verbatim on card pages and in API answers. */
  rules: string;
};

export type Quote = {
  productId: string;
  amountMicros: bigint;
  /** What the Provider charges Kestrel: face value plus its fees. */
  wholesaleMicros: bigint;
  feeMicros: bigint;
  etaSeconds: number;
};

export type InvoiceRequest = {
  productId: string;
  amountMicros: bigint;
  recipientEmail: string;
  cardholderName?: string;
  memo?: string;
  design?: string;
  idemKey: string;
};

/** What the buyer's Relay deposit pays (EXACT_OUTPUT to payAddress on payChain). */
export type Invoice = {
  invoiceId: string;
  payChain: number;
  payToken: `0x${string}`;
  payAddress: `0x${string}`;
  /** In payToken base units. */
  payAmount: bigint;
  payDecimals: number;
  expiresAt: Date;
};

export type InvoiceState = 'open' | 'paid' | 'expired' | 'failed';

export type CardStatus = 'pending' | 'delivered' | 'activated' | 'cancelled' | 'failed';

export interface CardProvider {
  readonly kind: 'mock' | 'live';
  catalog(): Promise<Product[]>;
  quote(productId: string, amountMicros: bigint): Promise<Quote>;
  createInvoice(req: InvoiceRequest): Promise<Invoice>;
  invoiceState(invoiceId: string): Promise<InvoiceState>;
  /** A no-op when the Provider issues on payment; idempotent on idemKey either way. */
  issue(invoiceId: string, idemKey: string): Promise<{ cardId: string }>;
  status(cardId: string): Promise<{ status: CardStatus; last4: string | null }>;
  resend(cardId: string): Promise<void>;
  /** Only before delivery. */
  cancel(cardId: string): Promise<{ refunded: boolean }>;
}
