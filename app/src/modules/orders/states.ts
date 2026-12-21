import type { OrderStatus } from '../../db/schema';

// The order state machine (spec sections 3, 6 and 8). Anything not listed here is illegal and throws.
//
//   quoted -> built -> landed -> bridged -> paid -> fulfilled
//   built -> expired                     (invoice expired before anything landed)
//   landed | bridged | paid -> review    (Relay refund/failure/stuck, Provider failed after payment)
//   built -> review                      (a payment landed after the invoice expired)
//   review -> refunded | paid | fulfilled (owner script only: refund recorded, or the Provider delivered late)
//   review -> landed                     (owner only, with an attached on-chain payment the matcher accepted)
//   landed | bridged | review -> refunded (also the worker, but only with a matched Relay refund: relay-refund.ts)
//
// `review` never frees the order: "Do not pay again". `refunded`, `expired` and `fulfilled` are terminal.

export const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  quoted: ['built', 'expired'],
  built: ['landed', 'expired', 'review'],
  landed: ['bridged', 'review', 'refunded'],
  bridged: ['paid', 'review', 'refunded'],
  paid: ['fulfilled', 'review'],
  fulfilled: [],
  refunded: [],
  expired: [],
  review: ['refunded', 'paid', 'fulfilled', 'landed'],
};

/** Moves only the owner script may make. */
export const OWNER_ONLY: ReadonlySet<string> = new Set([
  'review>refunded',
  'review>paid',
  'review>fulfilled',
  'review>landed',
]);

/** Moves that need an attached payment (owner.ts attachPayment, after the matcher accepted the transactions). */
export const ATTACHED_PAYMENT_ONLY: ReadonlySet<string> = new Set(['review>landed']);

/** Moves that need a matched Relay refund (Relay status refund + the on-chain transfer back to the buyer). */
export const RELAY_REFUND_ONLY: ReadonlySet<string> = new Set(['landed>refunded', 'bridged>refunded']);

export const TERMINAL: ReadonlySet<OrderStatus> = new Set(['fulfilled', 'refunded', 'expired']);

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
export type TransitionProof = { relayRefund?: boolean; attachedPayment?: boolean };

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
  // The worker may close a review as refunded only with a matched Relay refund; every other review exit is the owner's.
  if (OWNER_ONLY.has(move) && actor !== 'owner' && !(move === 'review>refunded' && proof.relayRefund))
    throw new IllegalTransition(from, to, 'owner only');
}
