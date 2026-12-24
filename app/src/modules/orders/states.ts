import type { OrderStatus } from '../../db/schema';

// The order state machine (spec sections 3, 6 and 8). Anything not listed here is illegal and throws.
//
//   quoted -> built -> landed -> bridged -> paid -> fulfilled
//   built -> expired                     (invoice expired before anything landed)
//   landed | bridged | paid -> review    (Relay refund/failure/stuck, Provider failed after payment)
//   built -> review                      (a payment landed after the invoice expired)
//   expired -> review                    (only with this order's own payment found on chain after it expired: late.ts)
//   review -> refunded | paid | fulfilled (owner script only: refund recorded, or the Provider delivered late)
//   review -> issued                     (owner only: a two-step card the Provider shows delivered, nothing loaded yet)
//   review -> paid                       (also the worker, only when the Provider now shows a top-up payment credited, or
//                                         the invoice of an order it could not read before as paid)
//   review -> landed                     (owner only, with an attached on-chain payment the matcher accepted)
//   landed | bridged | review -> refunded (also the worker, but only with a matched Relay refund: relay-refund.ts)
//
// Two-step card Provider (izipay: the card is issued at 0, the face value is a second payment):
//   paid -> issued                       (card order: the Provider issued the card; it waits for its top-up)
//   issued -> fulfilled                  (a top-up payment of this card was credited by the Provider)
// An issued card has no deadline: it waits for its first top-up for as long as it takes, and its payer may top it up
// again after that (issued or fulfilled), each top-up a separate payment. Nothing moves a card order to `unfunded`
// (the enum value is left in the database only; no transition names it).
// The top-up payment itself is its own order row (leg 'topup') and runs the same machine as any order:
//   built -> landed -> bridged -> paid -> fulfilled, with expired, review and refunded exactly as above.
//
// `review` never frees the order: "Do not pay again". `refunded`, `expired` and `fulfilled` are terminal (an expired
// order leaves only for review, on a proven late payment, and is never issued from there by the worker).

export const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  quoted: ['built', 'expired'],
  built: ['landed', 'expired', 'review'],
  landed: ['bridged', 'review', 'refunded'],
  bridged: ['paid', 'review', 'refunded'],
  paid: ['fulfilled', 'review', 'issued'],
  fulfilled: [],
  refunded: [],
  expired: ['review'],
  review: ['refunded', 'paid', 'fulfilled', 'landed', 'issued'],
  issued: ['fulfilled'],
  // unused (see schema.ts): no move into it and none out of it
  unfunded: [],
};

/** Moves only the owner script may make. */
export const OWNER_ONLY: ReadonlySet<string> = new Set([
  'review>refunded',
  'review>paid',
  'review>fulfilled',
  'review>landed',
  'review>issued',
]);

/** Moves that need an attached payment (owner.ts attachPayment, after the matcher accepted the transactions). */
export const ATTACHED_PAYMENT_ONLY: ReadonlySet<string> = new Set(['review>landed']);

/** Moves that need a matched Relay refund (Relay status refund + the on-chain transfer back to the buyer). */
export const RELAY_REFUND_ONLY: ReadonlySet<string> = new Set(['landed>refunded', 'bridged>refunded']);

/** Moves that need a top-up payment of this card the Provider credited (advance.ts stepIssued). */
export const TOPUP_CREDITED_ONLY: ReadonlySet<string> = new Set(['issued>fulfilled']);

/** Moves that need this order's own payment, matched on chain (advance.ts lateReview). */
export const LATE_PAYMENT_ONLY: ReadonlySet<string> = new Set(['expired>review']);

export const TERMINAL: ReadonlySet<OrderStatus> = new Set(['fulfilled', 'refunded', 'expired', 'unfunded']);

export class IllegalTransition extends Error {
  constructor(
    public readonly from: OrderStatus,
    public readonly to: OrderStatus,
    why = 'not allowed',
  ) {
    super(`Order transition ${from} -> ${to}: ${why}`);
    this.name = 'IllegalTransition';
  }
}

/**
 * Review reasons the worker reads again and may move back to paid (advance.ts stepReview): the Provider could not be
 * read, or had not credited a paid top-up yet. No owner refund while an order has one of them (refund.ts).
 */
export const RECHECKED_REVIEWS: ReadonlySet<string | null> = new Set([
  'invoice_unreadable_after_bridge',
  'topup_not_credited',
]);

export type Actor = 'api' | 'worker' | 'provider' | 'owner';

/** What a move may carry besides the actor. Only matchRelayRefund (relay-refund.ts) produces `relayRefund`. */
export type TransitionProof = {
  relayRefund?: boolean;
  attachedPayment?: boolean;
  latePayment?: boolean;
  topupCredited?: boolean;
  /** The Provider's own answer for the order's invoice (advance.ts stepReview). */
  invoicePaid?: boolean;
};

export function assertTransition(
  from: OrderStatus,
  to: OrderStatus,
  actor: Actor,
  proof: TransitionProof = {},
): void {
  if (!TRANSITIONS[from].includes(to)) throw new IllegalTransition(from, to);
  const move = `${from}>${to}`;
  if (RELAY_REFUND_ONLY.has(move) && !proof.relayRefund)
    throw new IllegalTransition(from, to, 'needs a matched Relay refund');
  if (ATTACHED_PAYMENT_ONLY.has(move) && !proof.attachedPayment)
    throw new IllegalTransition(from, to, 'needs an attached on-chain payment');
  if (LATE_PAYMENT_ONLY.has(move) && !proof.latePayment)
    throw new IllegalTransition(from, to, 'needs a payment proven on chain');
  if (TOPUP_CREDITED_ONLY.has(move) && !proof.topupCredited)
    throw new IllegalTransition(from, to, 'needs a credited top-up payment');
  // The worker may close a review as refunded only with a matched Relay refund, and put one back to paid only
  // when the Provider shows the top-up credited or the invoice paid (advance.ts stepReview, which picks the reviews);
  // every other review exit is the owner's.
  const proven =
    (move === 'review>refunded' && proof.relayRefund) ||
    (move === 'review>paid' && (proof.topupCredited || proof.invoicePaid));
  if (OWNER_ONLY.has(move) && actor !== 'owner' && !proven)
    throw new IllegalTransition(from, to, 'owner only');
}
