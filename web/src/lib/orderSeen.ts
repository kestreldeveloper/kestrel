import type { Checkout } from "./api";

/**
 * open: no payment seen yet. waiting: the same, but the quote is gone, so it can no longer be paid from here. seen: the
 * server has it. closed: it ended with no payment seen, or is no longer kept.
 */
export type OrderSeen = "open" | "waiting" | "seen" | "closed";

export function orderSeen(o: Checkout | "gone" | null): OrderSeen | null {
  if (o === null) return null;
  if (o === "gone") return "closed";
  const status = o.progress?.status ?? o.status;
  if (status === "quoted" || status === "built") return o.quoteExpired ? "waiting" : "open";
  return status === "expired" ? "closed" : "seen";
}
