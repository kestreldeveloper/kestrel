import type { OrderStatus } from '../../db/schema';

// The order state machine (spec sections 3, 6 and 8). Anything not listed here is illegal and throws.
//
//   quoted -> built -> landed -> bridged -> paid -> fulfilled
//   built -> expired                     (invoice expired before anything landed)
//   landed | bridged | paid -> review    (Relay refund/failure/stuck, Provider failed after payment)
//   built -> review                      (a payment landed after the invoice expired)
//   review -> refunded | paid | fulfilled (owner script only: refund recorded, or the Provider delivered late)
//
// `review` never frees the order: "Do not pay again". `refunded`, `expired` and `fulfilled` are terminal.

export const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  quoted: ['built', 'expired'],
  built: ['landed', 'expired', 'review'],
  landed: ['bridged', 'review'],
  bridged: ['paid', 'review'],
  paid: ['fulfilled', 'review'],
  fulfilled: [],
  refunded: [],
  expired: [],
  review: ['refunded', 'paid', 'fulfilled'],
};

/** Moves only the owner script may make. */
export const OWNER_ONLY: ReadonlySet<string> = new Set([
  'review>refunded',
  'review>paid',
  'review>fulfilled',
]);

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

export function assertTransition(from: OrderStatus, to: OrderStatus, actor: Actor): void {
  if (!TRANSITIONS[from].includes(to)) throw new IllegalTransition(from, to);
  if (OWNER_ONLY.has(`${from}>${to}`) && actor !== 'owner')
    throw new IllegalTransition(from, to, 'owner only');
}
