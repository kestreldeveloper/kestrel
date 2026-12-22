import type { OrderStatus } from '../../db/schema';

// The order state machine (spec sections 3, 6 and 8). Anything not listed here is illegal and throws.
//
//   quoted -> built -> landed -> bridged -> paid -> fulfilled
//   built -> expired                     (invoice expired before anything landed)
//   landed | bridged | paid -> review    (Relay refund/failure/stuck, Provider failed after payment)
//   built -> review                      (a payment landed after the invoice expired)
//   review -> refunded | paid | fulfilled (owner script only: refund recorded, or the Provider delivered late)
//   review -> issued                     (owner only: a two-step card the Provider shows delivered, nothing loaded yet)
//   review -> paid                       (also the worker, only for a top-up payment the Provider now shows credited)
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
// `review` never frees the order: "Do not pay again". `refunded`, `expired` and `fulfilled` are terminal.

export const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  quoted: ['built', 'expired'],
  built: ['landed', 'expired', 'review'],
  landed: ['bridged', 'review', 'refunded'],
  bridged: ['paid', 'review', 'refunded'],
  paid: ['fulfilled', 'review', 'issued'],
  fulfilled: [],
  refunded: [],
  expired: [],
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

export type Actor = 'api' | 'worker' | 'provider' | 'owner';

/** What a move may carry besides the actor. Only matchRelayRefund (relay-refund.ts) produces `relayRefund`. */
export type TransitionProof = { relayRefund?: boolean; attachedPayment?: boolean; topupCredited?: boolean };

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
  if (TOPUP_CREDITED_ONLY.has(move) && !proof.topupCredited)
    throw new IllegalTransition(from, to, 'needs a credited top-up payment');
  // The worker may close a review as refunded only with a matched Relay refund, and put one back to paid only for a
  // top-up payment the Provider shows credited (advance.ts stepReview); every other review exit is the owner's.
  const proven =
    (move === 'review>refunded' && proof.relayRefund) || (move === 'review>paid' && proof.topupCredited);
  if (OWNER_ONLY.has(move) && actor !== 'owner' && !proven)
    throw new IllegalTransition(from, to, 'owner only');
}
