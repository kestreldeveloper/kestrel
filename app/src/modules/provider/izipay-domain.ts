import { decimalToUnits, record } from './domain';
import { ProviderError } from './types';

// Pure helpers for izipay payloads (D7: ported from the earlier card project's cards/domain.ts and cards/fees.ts, the
// same izipay account). Amounts are USD micros (6 dp); izipay answers decimal text, read without floats.

export const str = (value: unknown, max = 256): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;

/** An izipay id as text (numbers allowed), url-safe; null otherwise. */
export const ident = (value: unknown): string | null => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : str(value, 128);
  return text && /^[A-Za-z0-9_-]+$/.test(text) ? text : null;
};

/** Canonical non-negative decimal text, or null. Never goes through a float. */
export function decimal(value: unknown): string | null {
  if (typeof value === 'number' && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER))
    return null;
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,20}(\.\d{1,18})?$/.test(text)) return null;
  const [integer = '0', fraction = ''] = text.split('.');
  const trimmed = fraction.replace(/0+$/, '');
  return integer.replace(/^0+(?=\d)/, '') + (trimmed ? `.${trimmed}` : '');
}

export function iso(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]/.test(value)) return null;
  const date = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** 13 to 19 digit runs not inside a longer token: the shape of a card number (never stored, cached or logged). */
export const PAN_SHAPED = /(?<![0-9A-Za-z])\d{13,19}(?![0-9A-Za-z])/;

// ------------------------------------------------------------------------------------------------ invoices (BSC)

/** izipay pay_currency for a USDT invoice on BNB Chain (D6: Kestrel pays izipay invoices on BNB Chain only). */
export const PAY_CURRENCY_BSC = 'usdtbsc';
const BSC_CURRENCIES = ['usdtbsc', 'usdtbep20', 'usdt'];
const BSC_NETWORKS = ['bsc', 'bep20', 'bnb', 'bnbsmartchain', 'binancesmartchain', 'bnbchain'];
const code = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');

export type IzipayInvoice = {
  paymentId: string;
  payAddress: `0x${string}`;
  /** Decimal text in USDT. */
  payAmount: string;
  expiresAt: Date | null;
};

/**
 * Reads the invoice of an issue or top-up answer ({payment:{...}}, {invoice:{...}} or flat). Null when a field is
 * missing; throws when izipay answers another network or currency than BNB Chain USDT (an address for one chain is
 * never paid on another).
 */
export function normalizeInvoice(value: unknown): IzipayInvoice | null {
  const root = record(value);
  const nested = record(root.payment ?? root.invoice);
  const data = Object.keys(nested).length ? nested : root;
  const currency = str(data.pay_currency, 32);
  const network = str(data.network, 32);
  if (
    (currency && !BSC_CURRENCIES.includes(code(currency))) ||
    (network && !BSC_NETWORKS.includes(code(network)))
  )
    throw new ProviderError('unknown', 'invalid_response', 'INVOICE_NETWORK_MISMATCH');
  const paymentId = ident(data.payment_id ?? root.payment_id);
  const payAddress = str(data.deposit_address ?? data.pay_address, 128);
  const payAmount = decimal(data.pay_amount);
  if (!currency || !paymentId || !payAddress || !payAmount) return null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(payAddress))
    throw new ProviderError('unknown', 'invalid_response', 'INVOICE_ADDRESS_INVALID');
  return {
    paymentId,
    payAddress: payAddress as `0x${string}`,
    payAmount,
    expiresAt: iso(data.expires_at ?? root.expires_at),
  };
}

// ------------------------------------------------------------------------------------------------ cards

export type IssueStatus = 'pending_payment' | 'paid' | 'issued' | 'failed' | 'expired' | 'unknown';

/** izipay issue_status to a coarse state (paid_pending_issue counts as paid: izipay issues 30-90 s after payment). */
export function issueStatusOf(value: unknown): IssueStatus {
  const s = str(value, 64)?.toLowerCase() ?? '';
  if (s === 'issued') return 'issued';
  if (s.startsWith('paid')) return 'paid';
  if (s === 'pending_payment' || s === 'pending' || s === 'awaiting_payment') return 'pending_payment';
  if (s === 'failed' || s === 'refunded' || s === 'cancelled') return 'failed';
  if (s === 'expired') return 'expired';
  return 'unknown';
}

export function normalizeCard(value: unknown) {
  const data = record(value);
  const card = record(data.card);
  const last4 = str(card.last4 ?? data.last4);
  return {
    cardId: ident(data.card_id),
    clientRef: str(data.client_card_ref, 128),
    issue: issueStatusOf(data.issue_status),
    last4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
    balance: decimal(card.balance ?? data.balance),
    frozen: card.is_frozen === true || data.is_frozen === true || str(card.status) === 'frozen',
  };
}

// ------------------------------------------------------------------------------------------------ fees

/**
 * izipay top-up fee rule, read from the izipay sandbox on 2026-12-09 (amounts 5.10, 5.50, 5.55, 5.555, 8.50, 20, 5):
 *   amount   = the top-up rounded half up to whole cents (izipay answers amount_usd in cents)
 *   fee      = amount * fee_pct, shown rounded half up to cents
 *   on card  = amount - exact fee - network fee, rounded half up to cents
 */
export const NETWORK_FEE_MICROS: Record<string, bigint> = {
  trc20: 2_000_000n,
  bsc: 100_000n,
  polygon: 100_000n,
  eth: 2_000_000n,
};

export type SupplierFee = {
  feeBps: number;
  feeMicros: bigint;
  networkFeeMicros: bigint;
  /** What lands on the card (izipay amount_on_card). */
  onCardMicros: bigint;
};

const CENT = 10_000n;
/** Rounds micros half up to whole cents; `scale` lets callers pass values with extra precision (micros * scale). */
const halfUpCents = (value: bigint, scale = 1n): bigint => {
  if (value <= 0n) return 0n;
  const unit = CENT * scale;
  return ((value + unit / 2n) / unit) * CENT;
};

export function supplierFeeOf(amountMicros: bigint, feeBps: number, network = 'bsc'): SupplierFee {
  const networkFeeMicros = NETWORK_FEE_MICROS[network] ?? 0n;
  const amount = halfUpCents(amountMicros);
  const feeScaled = amount * BigInt(feeBps);
  const onCardScaled = amount * 10_000n - feeScaled - networkFeeMicros * 10_000n;
  return {
    feeBps,
    feeMicros: halfUpCents(feeScaled, 10_000n),
    networkFeeMicros,
    onCardMicros: halfUpCents(onCardScaled, 10_000n),
  };
}

/** Smallest whole-cent top-up that puts at least `onCardMicros` on the card under izipay's rule. */
export function topupFor(onCardMicros: bigint, feeBps: number, network = 'bsc'): bigint {
  const net = NETWORK_FEE_MICROS[network] ?? 0n;
  // exact inverse rounded up to cents, then a cent at a time past any rounding gap
  const d = BigInt(10_000 - feeBps);
  const exact = ((onCardMicros + net) * 10_000n + d - 1n) / d;
  let amount = ((exact + CENT - 1n) / CENT) * CENT;
  if (amount < 5_000_000n) amount = 5_000_000n;
  while (supplierFeeOf(amount, feeBps, network).onCardMicros < onCardMicros) amount += CENT;
  // half-up rounding of the on-card amount can land the face value a cent lower
  while (amount > 5_000_000n && supplierFeeOf(amount - CENT, feeBps, network).onCardMicros >= onCardMicros)
    amount -= CENT;
  return amount;
}

/** izipay's own top-up answer (fee_pct, fee_usd, network_fee, amount_on_card), or null when a field is missing. */
export function supplierFeeFromResponse(data: Record<string, unknown>): SupplierFee | null {
  const fees = (data.fees && typeof data.fees === 'object' ? data.fees : data) as Record<string, unknown>;
  const pick = (k: string) => decimal(fees[k] ?? data[k]);
  const pct = pick('fee_pct');
  const fee = pick('fee_usd');
  const net = pick('network_fee');
  const onCard = pick('amount_on_card');
  if (pct === null || fee === null || net === null || onCard === null) return null;
  return {
    feeBps: Number(decimalToUnits(pct, 2)),
    feeMicros: decimalToUnits(fee, 6),
    networkFeeMicros: decimalToUnits(net, 6),
    onCardMicros: decimalToUnits(onCard, 6),
  };
}

// ------------------------------------------------------------------------------------------------ webhooks

/** The documented izipay events (2026-12-09). */
export const IZIPAY_EVENT_TYPES = [
  'card.paid',
  'card.issued',
  'card.failed',
  'card.returned',
  'topup.completed',
  'topup.paid',
  'topup.failed',
  'balance.credited',
  'card.otp',
  'card.transaction',
] as const;
