import { decodeFunctionData, parseAbi } from "viem";
import { ApiError, type Checkout } from "./api";
import type { Loadable } from "./useApi";

// The address can name a payment that was started (`?paying=`, payJournal.ts). Anyone can make such a link, so when this
// browser has no record of the payment itself, the order must be a load of this card paid by the connected wallet.

const depositAbi = parseAbi([
  "function depositErc20(address depositor, address token, uint256 amount, bytes32 id)",
  "function depositNative(address depositor, bytes32 id)",
]);

/** The wallets the order's deposits are for. */
const depositors = (o: Checkout): string[] =>
  o.calls.flatMap((c) => {
    try {
      return [decodeFunctionData({ abi: depositAbi, data: c.data }).args[0].toLowerCase()];
    } catch {
      return [];
    }
  });

export const isLoadOf = (o: Checkout, cardId: string, wallet: string | undefined): boolean =>
  o.leg === "topup" &&
  o.parentOrderId === cardId &&
  !!wallet &&
  depositors(o).includes(wallet.toLowerCase());

/** What the order named by the address is to this card page. "failed": it could not be looked up, so it is not known. */
export function linkedLoad(
  id: string,
  found: Loadable<Checkout | null>,
  cardId: string,
  wallet: string | undefined,
): "looking" | "failed" | "ours" | "other" {
  if (found.state === "error")
    return found.error instanceof ApiError && found.error.status === 404 ? "other" : "failed";
  if (found.state === "loading" || found.data?.orderId !== id) return "looking";
  return isLoadOf(found.data, cardId, wallet) ? "ours" : "other";
}
