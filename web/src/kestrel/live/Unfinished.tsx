import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { CHAIN_ID, config } from "../../config";
import { ApiError, api, type Checkout } from "../../lib/api";
import { decodeCardTopup, shownTotal } from "../../lib/cardTopup";
import {
  type Allowed,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
} from "../../lib/decode";
import { checkPayment, decodeAndSend, toCalls, walletError } from "../../lib/pay";
import { type PayEntry, setAside, settleEntry } from "../../lib/payJournal";
import { knownHashes, refreshPayment } from "../../lib/paySend";
import { describeUnfinished, orderSeen, type OrderSeen } from "../../lib/unfinished";
import { explorerFor } from "../../lib/wagmi";
import { DecodedLines } from "./DecodedLines";
import { Link, useNavigate } from "./nav";
import { Notice } from "./ui";
import { WalletButton } from "./WalletButton";

const CHECK_MS = 20_000;

/** Instead of the pay button, for an order on screen that was paid meanwhile (here, in another tab) or closed. */
export const takenNotice = (id: string) => (
  <Notice tone="warn">
    This order already has a payment or has closed. Do not pay for it again.{" "}
    <Link to={`/order/${encodeURIComponent(id)}`}>See the order</Link>.
  </Notice>
);

/** The box every page shows for a payment that was started and not finished. It never offers the payment afresh. */
export function UnfinishedBox({
  entry,
  seen = null,
  title,
  text,
  busy,
  error,
  onCheck,
  onContinue,
  continueBlocked,
  aside,
  children,
}: {
  entry: PayEntry;
  seen?: OrderSeen | null;
  title: ReactNode;
  /** Said instead of the usual text for the state of the entry. */
  text?: string;
  busy: string;
  error?: string | null;
  onCheck: () => void;
  onContinue?: () => void;
  /** Why the wallet cannot be asked right now. */
  continueBlocked?: ReactNode;
  /** Goes on with a separate payment instead. */
  aside?: { label: string; warning: string; onClick: () => void };
  children?: ReactNode;
}) {
  const { text: usual, canContinue } = describeUnfinished(entry, seen);
  const sent = entry.steps.filter((s) => s.hash);
  return (
    <section className="k-glass live-panel" aria-live="polite">
      <h2>{title}</h2>
      {!busy && <Notice tone="warn">{text ?? usual}</Notice>}
      {sent.length > 0 && (
        <ul className="plain small">
          {sent.map((s) => (
            <li key={s.i}>
              {s.state === "confirmed" ? "On chain: " : "Sent: "}
              <a
                className="mono addr"
                href={`${explorerFor(entry.chainId)}/tx/${s.hash}`}
                target="_blank"
                rel="noreferrer noopener"
              >
                {s.hash}
              </a>
            </li>
          ))}
        </ul>
      )}
      {canContinue && children}
      {error && <Notice tone="error">{error}</Notice>}
      {busy && <p className="step">{busy}…</p>}
      {canContinue && onContinue && continueBlocked}
      {canContinue && onContinue && (
        <button
          type="button"
          className="k-button live-block"
          disabled={!!busy || !!continueBlocked}
          onClick={onContinue}
        >
          Continue this payment
        </button>
      )}
      <button
        type="button"
        className="k-button subtle live-block"
        disabled={!!busy}
        onClick={onCheck}
      >
        Check status
      </button>
      {aside && (
        <p className="small muted">
          {aside.warning}{" "}
          <button type="button" className="link" disabled={!!busy} onClick={aside.onClick}>
            {aside.label}
          </button>
        </p>
      )}
    </section>
  );
}

/** An unfinished payment of a card order, or of a load of `card`: looks it up again and goes on with what is left. */
export function UnfinishedOrder({
  entry,
  card,
  onOrderPage = false,
  onAside,
}: {
  entry: PayEntry;
  card?: Checkout;
  onOrderPage?: boolean;
  onAside?: () => void;
}) {
  const navigate = useNavigate();
  const { address, chainId } = useAccount();
  const [order, setOrder] = useState<Checkout | "gone" | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  const id = entry.id;
  const seen = orderSeen(order);

  const check = useCallback(async () => {
    if (working.current) return;
    working.current = true;
    try {
      const e = await refreshPayment(id);
      let o: Checkout | "gone";
      try {
        o = await api.checkout(id);
      } catch (x) {
        if (!(x instanceof ApiError && x.status === 404)) throw x;
        o = "gone";
      }
      setOrder(o);
      setError(null);
      const hashes = knownHashes(e);
      if (orderSeen(o) === "open" && hashes.length > 0)
        await api.submitted(id, hashes).catch(() => undefined);
      if (orderSeen(o) === "seen") {
        // the server has the payment: from here on the order page tells the rest
        settleEntry(id);
        if (!onOrderPage) navigate(`/order/${encodeURIComponent(id)}`);
      }
    } catch (x) {
      setError((x as Error).message);
    } finally {
      working.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- navigate is a plain function
  }, [id, onOrderPage]);
  useEffect(() => {
    void check();
    const t = setInterval(() => void check(), CHECK_MS);
    return () => clearInterval(t);
  }, [check]);

  const allowed = useMemo(
    (): Allowed => ({
      buyer: address ?? "",
      usdg: config.usdg,
      depositories: config.relayDepositories,
      feeSafe: config.feeSafe ?? "",
      ...(order && order !== "gone" && order.depositId !== undefined
        ? { depositId: order.depositId }
        : {}),
    }),
    [address, order],
  );
  const decode = useMemo((): { ok: DecodedBatch } | { refused: string } | null => {
    if (!order || order === "gone" || !address) return null;
    const load = entry.kind === "load";
    const cardLater = !load && order.topupRequired === true;
    return checkPayment({ feeSafe: config.feeSafe, fees: order.fees, cardLater }, () => {
      if (load) {
        if (!card) throw new DecodeRefused("the card of this load is not known");
        const asked = entry.amount === undefined ? undefined : BigInt(entry.amount);
        return decodeCardTopup(order, card, allowed, asked);
      }
      const { unit, total } = shownTotal(order);
      return decodeCheckoutBatch(toCalls(order.calls), allowed, total, unit);
    });
  }, [order, address, allowed, card, entry]);

  async function resume() {
    if (!order || order === "gone" || !address || !decode || !("ok" in decode)) return;
    working.current = true;
    setError(null);
    setBusy("Opening your wallet");
    const report = (hashes: string[]) => api.submitted(id, hashes).catch(() => undefined);
    try {
      const { unit, total } = shownTotal(order);
      const res = await decodeAndSend({
        pay: { id, kind: entry.kind },
        account: address,
        chainId: CHAIN_ID,
        calls: order.calls,
        allowed,
        shownTotal: total,
        unit,
        // only the rest of a payment that was already sent is asked for here
        stillValid: () => false,
        onStep: setBusy,
        onHashes: (hashes) => void report(hashes),
      });
      navigate(
        `/order/${encodeURIComponent(id)}?${new URLSearchParams({ tx: res.hashes.join(",") })}`,
      );
    } catch (e) {
      setError(e instanceof DecodeRefused ? e.message : walletError(e));
    } finally {
      working.current = false;
      setBusy("");
    }
  }

  const otherWallet = !!address && address.toLowerCase() !== entry.account.toLowerCase();
  const blocked = !address ? (
    <WalletButton />
  ) : otherWallet ? (
    <Notice tone="warn">
      This payment was started from <span className="mono">{entry.account}</span>. Switch your
      wallet to it to continue.
    </Notice>
  ) : chainId !== CHAIN_ID ? (
    <Notice tone="warn">Switch your wallet to Robinhood Chain to continue.</Notice>
  ) : decode && "refused" in decode ? (
    <Notice tone="error">
      <strong>{decode.refused}.</strong> Your wallet will not be asked to sign the rest. Contact
      support with this order id.
    </Notice>
  ) : !decode ? (
    <p className="small muted">Looking up the order…</p>
  ) : null;

  const load = entry.kind === "load";
  return (
    <UnfinishedBox
      entry={entry}
      seen={seen}
      title={load ? "A load payment is not finished" : "A payment is not finished"}
      busy={busy}
      error={error}
      onCheck={() => void check()}
      onContinue={() => void resume()}
      continueBlocked={blocked}
      // the server keeps one load payment per card open, so another one waits until this one has closed
      aside={
        load && seen !== "closed"
          ? undefined
          : {
              label: load ? "Load the card again" : "Buy another card instead",
              warning:
                seen === "closed"
                  ? "This order can no longer be paid."
                  : "A new order is a separate payment. If this one was sent as well, you pay for both, so check your wallet first.",
              onClick: () => {
                if (seen === "closed") settleEntry(id);
                else setAside(id);
                if (onAside) onAside();
                else if (!load) navigate("/checkout");
              },
            }
      }
    >
      {decode && "ok" in decode && !otherWallet && (
        <>
          <DecodedLines
            decoded={decode.ok}
            unit={order && order !== "gone" ? (order.pay?.asset ?? "USDG") : "USDG"}
          />
          <p className="small muted">
            These are all the lines of the payment. Only the ones not sent yet are asked for.
          </p>
        </>
      )}
      <p className="small">
        Order{" "}
        <Link className="mono" to={`/order/${encodeURIComponent(id)}`}>
          {id}
        </Link>
      </p>
    </UnfinishedBox>
  );
}
