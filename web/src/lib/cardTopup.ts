import type { Checkout } from './api';
import {
  type Allowed,
  amountFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
} from './decode';
import { toCalls } from './pay';

/** The Kestrel fee rate the site holds a card's top-up to (the catalog's 1.5%), pinned so the API cannot raise it. */
export const CARD_TOPUP_MAX_FEE_BPS = 150n;

/** What the buyer sees as the most they pay: the smaller of the two USDG figures, or the locked ETH amount. */
export function shownTotal(o: Checkout): { unit: 'USDG' | 'ETH'; total: bigint } {
  const unit = o.pay?.asset ?? 'USDG';
  if (unit !== 'USDG' && unit !== 'ETH') throw new DecodeRefused('unknown payment asset');
  if (unit === 'ETH') return { unit, total: amountFromWire(o.pay?.amount, 'the total shown') };
  const fromFees = amountFromWire(o.fees.totalMicros, 'the total shown');
  const fromPay = o.pay ? amountFromWire(o.pay.amount, 'the total shown') : fromFees;
  // biome-ignore lint/complexity/useMathMinMax: bigint, Math.min does not take bigints
  return { unit, total: fromPay < fromFees ? fromPay : fromFees };
}

/**
 * Decode-before-sign for the second payment of a two-step card: it must be a top-up of exactly this card order, for the
 * card amount the card order shows, paying the Relay order it names, with a Kestrel fee no higher than 1.5% of that
 * amount. The fee the card payment already carried counts toward the first load only; the API says how many loads the
 * card was credited with, and without that number this one is held to the stricter rule of a first load. Throws
 * DecodeRefused otherwise; returns the lines to show.
 */
export function decodeCardTopup(
  leg: Checkout,
  card: Checkout,
  allowed: Allowed,
  /** The amount the payer asked to load (USD micros); the card's face value when left out (the first load). */
  loadMicros?: bigint,
): DecodedBatch {
  if (leg.leg !== 'topup') throw new DecodeRefused('not a top-up payment');
  if (leg.parentOrderId !== card.orderId) throw new DecodeRefused('top-up of another card');
  if (leg.depositId === undefined) throw new DecodeRefused('no deposit id to check the deposit against');
  const cardMicros = loadMicros ?? amountFromWire(card.fees.cardMicros, 'the card amount');
  if (cardMicros <= 0n) throw new DecodeRefused('nothing to load');
  if (amountFromWire(leg.fees.cardMicros, 'the card amount shown') !== cardMicros)
    throw new DecodeRefused(loadMicros === undefined ? 'card amount differs from the card order' : 'load amount differs from the amount asked');
  const { unit, total } = shownTotal(leg);
  const d = decodeCheckoutBatch(toCalls(leg.calls), { ...allowed, depositId: leg.depositId }, total, unit);
  if (unit === 'USDG') {
    const fee = d.lines.filter((l) => l.kind === 'fee').reduce((a, l) => a + l.amount, 0n);
    const cardFee = amountFromWire(card.fees.kestrelFeeMicros, 'the fee already paid');
    const first = !((card.progress?.topup?.credited ?? 0) > 0);
    const paid = first ? cardFee : 0n;
    if (fee > 0n && fee + paid > (cardMicros * CARD_TOPUP_MAX_FEE_BPS + 9_999n) / 10_000n)
      throw new DecodeRefused('fee above the Kestrel fee rate');
  }
  return d;
}
