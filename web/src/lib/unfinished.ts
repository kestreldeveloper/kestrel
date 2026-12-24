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
  if (seen === "closed" && allConfirmed(e))
    return {
      text: `Your payment for this order is on chain, but the order has closed or is no longer kept here, so this page cannot follow it. ${e.kind === "load" ? "Check the balance of the card" : "Check whether the card arrived by email"} before you pay again. If it did not arrive, contact support with this order id.`,
      canContinue: false,
    };
  if (seen === "closed")
    return {
      text: "This order closed and no complete payment was seen for it. If your wallet still holds the payment, reject it there: do not sign it any more. If money left your wallet for it, contact support with this order id.",
      canContinue: false,
    };
  if (seen === "waiting" && !allConfirmed(e) && e.steps.every((s) => s.state !== "sent"))
    return {
      text: "This order can no longer be paid from here. If your wallet still holds the payment, reject it there: do not sign it any more. If money left your wallet for it, contact support with this order id.",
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

/**
 * A started payment that must be dealt with before another one of its kind is offered. Being on chain does not end it:
 * until the server has it too, an empty form would ask the buyer for the same payment again. Its box settles it then.
 * Only a top-up from another chain is done once it is on chain: no order waits for it.
 */
export const blocking = (entries: PayEntry[]): PayEntry | undefined =>
  entries.find((e) => !e.aside && !e.settled && !(e.kind === "topup" && allConfirmed(e)));

/**
 * Payments this page told the buyer to wait for (`waiting`: their ids) and that were settled since, here or in another
 * tab. Without a word on them the page would go back to an empty form. Not those that closed or that the buyer put away.
 */
export function useArrived(started: PayEntry[], waiting: string[]): PayEntry[] {
  const [ids, setIds] = useState<string[]>([]);
  const now = waiting.join();
  useEffect(() => {
    if (now) setIds((old) => [...new Set([...old, ...now.split(",")])]);
  }, [now]);
  return started.filter((e) => e.settled && !e.aside && e.end !== "closed" && ids.includes(e.id));
}
