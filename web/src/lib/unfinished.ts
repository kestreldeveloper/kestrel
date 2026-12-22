import { useEffect, useState } from "react";
import { orderSeen, type OrderSeen } from "./orderSeen";
import {
  allConfirmed,
  listEntries,
  moneyMayHaveMoved,
  nextCall,
  type PayEntry,
  type PayKind,
  subscribe,
} from "./payJournal";
import { sentByOther, STILL_WAITING } from "./paySend";

export { orderSeen, type OrderSeen };

/** What is known of a payment that was started and not finished, and what may be done about it. */
export function describeUnfinished(
  e: PayEntry,
  seen: OrderSeen | null,
): { text: string; canContinue: boolean } {
  if (seen === "seen" || e.settled)
    return { text: "The payment was seen on chain. Do not pay again.", canContinue: false };
  if (seen === "closed")
    return {
      text: "This order closed and no complete payment was seen for it. If your wallet still holds the payment, reject it there: do not sign it any more. If money left your wallet for it, contact support with this order id.",
      canContinue: false,
    };
  if (allConfirmed(e))
    return {
      text: "This payment is on chain and is being matched to the order. Do not pay again.",
      canContinue: false,
    };
  if (nextCall(e) !== null && e.steps.every((s) => s.state !== "sent"))
    return {
      text: "Part of this payment was sent and the rest was not. Continue it to send only what is left. Do not start over.",
      canContinue: true,
    };
  if (e.steps.some((s) => s.state === "sent"))
    return {
      text: sentByOther(e)
        ? `${STILL_WAITING} Connect the wallet that sent this payment to check it.`
        : STILL_WAITING,
      canContinue: false,
    };
  return {
    text: "Your wallet was asked for this payment and did not say whether it was sent. Check your wallet and the order before paying again.",
    canContinue: false,
  };
}

/**
 * The payments of this browser that may have been sent, newest first; follows the journal, other tabs included. Settled
 * ones are in it: they block nothing and show no box, and a page that still holds one must not offer it.
 */
export function useStartedPayments(kind: PayKind): PayEntry[] {
  const read = () =>
    listEntries().filter((e) => e.kind === kind && (e.settled || moneyMayHaveMoved(e)));
  const [entries, setEntries] = useState(read);
  useEffect(() => {
    const update = () => setEntries(read());
    update();
    return subscribe(update);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read only depends on kind
  }, [kind]);
  return entries;
}

/** A started payment that must be dealt with before another one of its kind is offered. */
export const blocking = (entries: PayEntry[]): PayEntry | undefined =>
  entries.find((e) => !e.aside && !e.settled && !allConfirmed(e));
