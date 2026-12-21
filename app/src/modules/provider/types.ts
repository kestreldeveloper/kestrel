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
  /**
   * Two-step Providers only (faceValue 'topup'): what each payment charges, USD micros. `issueMicros` is the issue
   * invoice (the first payment), `topupMicros` the top-up invoice that puts the face value on the card (the second).
   * issueMicros + topupMicros = wholesaleMicros.
   */
  legs?: { issueMicros: bigint; topupMicros: bigint };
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

/**
 * A top-up invoice (two-step Providers): `paid` = the Provider has the payment, `credited` = the face value is on the
 * card. Only `credited` ends a top-up.
 */
export type TopupInvoiceState = 'open' | 'paid' | 'credited' | 'expired' | 'failed';

/** The invoice that puts a card's face value on an issued card (two-step Providers only). */
export type TopupInvoice = Invoice & {
  /** What the Provider charges for the top-up, USD micros: the face value plus its top-up and network fees. */
  chargeMicros: bigint;
  /** What lands on the card, USD micros: at least the face value. */
  onCardMicros: bigint;
};

export type CardStatus = 'pending' | 'delivered' | 'activated' | 'cancelled' | 'failed';

export type CardDetails = { number: string; expMonth: string; expYear: string; cvv: string };

export interface CardProvider {
  readonly kind: 'mock' | 'live';
  /**
   * 'invoice' (default): the one invoice pays the card's face value and every fee. 'topup': the issue invoice pays
   * the Provider's issue fee only, the card is issued at 0 and its face value is a second, top-up invoice the buyer
   * pays once the card is issued (izipay). A 'topup' Provider implements topupInvoice and topupState.
   */
  readonly faceValue?: 'invoice' | 'topup';
  /** Opens the top-up invoice that puts `faceMicros` on the issued card. Idempotent on idemKey. */
  topupInvoice?(cardId: string, faceMicros: bigint, idemKey: string): Promise<TopupInvoice>;
  topupState?(topupId: string): Promise<TopupInvoiceState>;
  catalog(): Promise<Product[]>;
  quote(productId: string, amountMicros: bigint): Promise<Quote>;
  createInvoice(req: InvoiceRequest): Promise<Invoice>;
  invoiceState(invoiceId: string): Promise<InvoiceState>;
  /** A no-op when the Provider issues on payment; idempotent on idemKey either way. */
  issue(invoiceId: string, idemKey: string): Promise<{ cardId: string }>;
  status(cardId: string): Promise<{ status: CardStatus; last4: string | null }>;
  resend(cardId: string): Promise<void>;
  /** Card number, expiry and CVV for the recipient's private link. In memory only: never stored, cached or logged. */
  details(cardId: string): Promise<CardDetails>;
  /** Only before delivery. */
  cancel(cardId: string): Promise<{ refunded: boolean }>;
}
