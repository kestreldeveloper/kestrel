import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "./nav";
import { erc20Abi } from "viem";
import { useAccount, useBalance, useReadContract } from "wagmi";
import { CHAIN_ID, config } from "../../config";
import { ApiError, api, type Checkout } from "../../lib/api";
import { decodeCardTopup, shownTotal } from "../../lib/cardTopup";
import { type DecodedBatch, DecodeRefused } from "../../lib/decode";
import { ethWithUsd, holdsLess, parseUsd, usd, usdg } from "../../lib/money";
import {
  checkPayment,
  decodeAndSend,
  NO_FEE_SAFE,
  paymentHashes,
  supportsAtomic,
  walletError,
} from "../../lib/pay";
import { linkedLoad } from "../../lib/linkedLoad";
import { inJournal } from "../../lib/payJournal";
import { blocking, useArrived, useStartedPayments } from "../../lib/unfinished";
import { useApi, useNow } from "../../lib/useApi";
import { AmountChips, CardRules, loadEstimate } from "./BuyParts";
import { LockCountdown, msLeft } from "./Countdown";
import { DecodedLines } from "./DecodedLines";
import { FeeTable } from "./FeeTable";
import { useCatalog } from "./ProductList";
import { ErrorBox, Loading, Notice } from "./ui";
import { settledNotices, takenNotice, UnfinishedOrder } from "./Unfinished";
import { WalletButton } from "./WalletButton";

/**
 * Loading a card: once the card is issued, the wallet that paid the card order builds a load payment (the card's
 * balance), the site decodes it here, and only then asks the wallet to sign.
 */
const OPEN_LOAD: ReadonlySet<string> = new Set([
  "quoted",
  "built",
  "landed",
  "bridged",
  "paid",
  "review",
]);

/** The API keeps one load payment per card open, so a new one cannot be built the moment the lock ends. */
export const LOAD_LOCK_ENDED =
  "This load payment can no longer be signed. You can start a new one as soon as it has closed.";

const NOT_THE_PAYER =
  "Only the wallet that paid for this card can load it. For a card from a batch, that is the wallet that paid the batch. Switch to that wallet.";

export function CardTopupPanel({ card }: { card: Checkout }) {
  const navigate = useNavigate();
  const { address, chainId, isConnected } = useAccount();
  const t = card.progress?.topup;
  const [leg, setLeg] = useState<Checkout | null>(null);
  // the amount asked when the load payment was built: the decode holds the payment to it
  const [asked, setAsked] = useState<bigint | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [atomic, setAtomic] = useState<boolean | null>(null);
  // The first load is the card's face value; later loads are whatever the payer asks for (the API holds the caps).
  const faceValue = (Number(card.fees.cardMicros) / 1e6).toFixed(2);
  const [amount, setAmount] = useState(faceValue);
  const loadMicros = parseUsd(amount);
  const now = useNow(1000);
  const catalog = useCatalog();
  const lockEnded = !!leg && msLeft(leg.lockedUntil, now) <= 0;
  // a load of this card that was started and not finished is checked and continued, never offered again as a new one
  const loads = useStartedPayments("load");
  // only the address names this one: it counts once the order is known to be a load of this card from this wallet
  const linkedId = loads.find((e) => e.mode === "unknown" && !inJournal(e.id))?.id ?? null;
  const found = useApi(
    () => (linkedId ? api.checkout(linkedId) : Promise.resolve(null)),
    [linkedId],
  );
  const linked = linkedId ? linkedLoad(linkedId, found, card.orderId, address) : null;
  const started = loads.filter(
    (e) =>
      e.card === card.orderId || (e.mode === "unknown" && (e.id !== linkedId || linked === "ours")),
  );
  const thisStarted = started.find((e) => e.id === leg?.orderId);
  // the load payment on screen was paid in another tab, or it closed
  const taken = !busy && !!thisStarted?.settled;
  const unfinished = busy ? undefined : ((taken ? undefined : thisStarted) ?? blocking(started));
  // loads whose box was on this page and that were settled since; takenNotice speaks for the one on screen
  const arrived = useArrived(started, unfinished ? [unfinished.id] : []).filter(
    (e) => e.id !== leg?.orderId,
  );

  useEffect(() => {
    setLeg(null);
    setAtomic(null);
    if (!address) return;
    let live = true;
    void supportsAtomic(address, CHAIN_ID).then((a) => live && setAtomic(a));
    return () => {
      live = false;
    };
  }, [address]);

  const decode = useMemo((): { ok: DecodedBatch } | { refused: string } | null => {
    if (!leg || !address) return null;
    return checkPayment({ feeSafe: config.feeSafe, fees: leg.fees }, () =>
      decodeCardTopup(
        leg,
        card,
        {
          buyer: address,
          usdg: config.usdg,
          depositories: config.relayDepositories,
          feeSafe: config.feeSafe ?? "",
        },
        asked ?? undefined,
      ),
    );
  }, [leg, card, address, asked]);

  const asset = leg?.pay?.asset ?? "USDG";
  const usdgBal = useReadContract({
    address: config.usdg,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: CHAIN_ID,
    query: { enabled: !!address && !!leg, refetchInterval: 15_000 },
  });
  const ethBal = useBalance({
    address,
    chainId: CHAIN_ID,
    query: { enabled: !!address && !!leg, refetchInterval: 15_000 },
  });

  if (!t) return null;
  // a payment the wallet cannot cover is never put to it: sent one by one, its approve would go through first
  const short =
    !!decode &&
    "ok" in decode &&
    holdsLess(asset === "ETH" ? ethBal.data?.value : usdgBal.data, decode.ok.totalOut);
  const est = card.topupEstimate;
  const product =
    catalog.state === "ready"
      ? catalog.data.products.find((p) => p.id === card.productId)
      : undefined;
  const feeBps = catalog.state === "ready" ? catalog.data.kestrelFeeBps : undefined;
  // the fee that came with the card's own payment counts toward the first load only
  const need =
    product && feeBps !== undefined && loadMicros
      ? loadEstimate(product, feeBps, loadMicros, {
          providerFeeMicros: card.fees.providerFeeMicros,
          kestrelFeeMicros: (t.credited ?? 0) > 0 ? "0" : card.fees.kestrelFeeMicros,
        })
      : null;
  // The card stays open for loads: the payer can load it whenever the card order is issued or fulfilled and no load
  // payment is in progress. The API answers with the daily cap message when a load would pass a cap.
  const status = card.progress?.status ?? card.status;
  const latestOpen = !!t.latest && OPEN_LOAD.has(t.latest.status);
  // what a load costs is said while one can still be made, not while the last one is on its way
  const costs = !leg && status !== "review" && !latestOpen;
  const due = t.available ?? ((status === "issued" || status === "fulfilled") && !latestOpen);

  async function build() {
    if (!address) return;
    if (loadMicros === null || loadMicros <= 0n) {
      setError(new Error("Enter the amount to load in USD, up to 2 decimals."));
      return;
    }
    setError(null);
    setPayError(null);
    setBusy(true);
    try {
      // the batch decode is what the site checks, so this panel always asks for the batch (never the contract path)
      setLeg(
        await api.cardTopup(card.orderId, {
          buyer: address,
          payWith: "USDG",
          atomic: atomic ?? false,
          amountUsd: amount.trim(),
        }),
      );
      setAsked(loadMicros);
    } catch (e) {
      // the order is on screen, so the API's "not found" can only mean that another wallet paid for it
      const notPayer = e instanceof ApiError && e.status === 404;
      setError(notPayer ? new Error(NOT_THE_PAYER) : (e as Error));
    } finally {
      setBusy(false);
    }
  }

  async function pay() {
    if (!leg || !address || !decode || !("ok" in decode)) return;
    const { unit, total } = shownTotal(leg);
    setPayError(null);
    setBusy(true);
    try {
      const res = await decodeAndSend({
        pay: {
          id: leg.orderId,
          kind: "load",
          card: card.orderId,
          ...(asked !== null ? { amount: asked.toString() } : {}),
        },
        account: address,
        chainId: CHAIN_ID,
        calls: leg.calls,
        allowed: {
          buyer: address,
          usdg: config.usdg,
          depositories: config.relayDepositories,
          feeSafe: config.feeSafe ?? "",
          ...(leg.depositId !== undefined ? { depositId: leg.depositId } : {}),
        },
        shownTotal: total,
        unit,
        stillValid: () => msLeft(leg.lockedUntil, Date.now()) > 0,
        onStep: setStep,
        onHashes: (h) => void api.submitted(leg.orderId, h).catch(() => undefined),
      });
      let note = "";
      const hashes = paymentHashes(decode.ok, res);
      if (hashes.length > 0) {
        setStep("Recording the payment");
        try {
          await api.submitted(leg.orderId, hashes);
        } catch (e) {
          note = e instanceof ApiError && e.status === 404 ? "unrecorded" : "failed";
        }
      }
      const qs = new URLSearchParams({ tx: res.hashes.join(",") });
      if (note) qs.set("note", note);
      // still busy: this page lives until the next one is there, and the box of an unfinished payment, drawn meanwhile,
      // would lead away from it
      navigate(`/order/${encodeURIComponent(leg.orderId)}?${qs}`);
    } catch (e) {
      setPayError(e instanceof DecodeRefused ? e.message : walletError(e));
      setBusy(false);
    } finally {
      setStep("");
    }
  }

  if (unfinished)
    return (
      <>
        {settledNotices(arrived)}
        <UnfinishedOrder
          key={unfinished.id}
          entry={unfinished}
          card={card}
          stay={leg ? leg.orderId !== unfinished.id : amount !== faceValue}
          onAside={() => {
            // a load payment with another id is not what was put away
            if (leg?.orderId !== unfinished.id) return;
            setLeg(null);
            setPayError(null);
          }}
        />
      </>
    );
  if (!busy && (linked === "looking" || linked === "failed"))
    return (
      <section className="k-glass live-panel topup-leg" aria-live="polite">
        <h2>Load the card</h2>
        {linked === "failed" && found.error ? (
          <ErrorBox error={found.error} retry={() => void found.reload()} />
        ) : (
          <Loading label="Checking a load payment that was started" />
        )}
      </section>
    );

  return (
    <section className="k-glass live-panel topup-leg" aria-live="polite">
      <h2>Load the card</h2>
      {settledNotices(arrived)}
      {due ? (
        <p>
          {status === "issued"
            ? "Your card is issued with a zero balance. Load it from the wallet that paid for the card."
            : "You can load this card again from the wallet that paid for it."}
        </p>
      ) : (
        <p className="muted">
          {t.latest && latestOpen
            ? `The load payment ${t.latest.orderId} is ${t.latest.status}. This page updates on its own.`
            : status === "review"
              ? "This order is being checked. The card can be loaded after that."
              : "The card can be loaded once it is issued."}
        </p>
      )}
      {/* it is about the first load, of the face value */}
      {est && costs && status !== "fulfilled" && (
        <p className="small muted">
          Expected: about {usd(est.providerMicros)} to the Provider for the{" "}
          {usd(card.fees.cardMicros)} balance, plus a Kestrel fee of {usd(est.kestrelFeeMicros)} and
          the bridge fee. The exact figures are shown before you sign.
        </p>
      )}
      {costs && (
        <p>
          Loading is paid in USDG on Robinhood Chain, also when the card was paid with ETH. The
          wallet needs{" "}
          {need !== null
            ? `about ${usdg(need)} plus the bridge fee.`
            : "the amount you load, plus the Provider, Kestrel and bridge fees."}
        </p>
      )}
      {due && !isConnected && <WalletButton />}
      {due && isConnected && chainId !== CHAIN_ID && (
        <Notice tone="warn">Switch your wallet to Robinhood Chain to load the card.</Notice>
      )}
      {due && !config.feeSafe && <Notice tone="error">{NO_FEE_SAFE}.</Notice>}
      {error && <ErrorBox error={error} />}
      {due && isConnected && !leg && (
        <label>
          <span>Amount to load (USD)</span>
          <input
            className="amount-input"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            disabled={busy}
            // the first load is the amount the card was bought for
            readOnly={status === "issued"}
          />
        </label>
      )}
      {due && status !== "issued" && isConnected && !leg && (
        <AmountChips amount={amount} disabled={busy} onPick={setAmount} />
      )}
      {(due || leg) && catalog.state === "loading" && (
        <Loading label="Loading the Provider's rules" />
      )}
      {(due || leg) && catalog.state === "error" && (
        <ErrorBox error={catalog.error} retry={catalog.reload} />
      )}
      {/* a card type that has left the catalogue has no rules to show: its owner is warned and can still load it */}
      {(due || leg) && catalog.state === "ready" && <CardRules product={product} />}
      {due && isConnected && !leg && (
        <button
          type="button"
          className="k-button"
          disabled={busy || chainId !== CHAIN_ID || !config.feeSafe || catalog.state !== "ready"}
          onClick={() => void build()}
        >
          {busy ? "Building the payment…" : "Load the card"}
        </button>
      )}
      {leg && (
        <>
          <LockCountdown
            until={leg.lockedUntil}
            asset={leg.pay?.asset ?? "USDG"}
            ended={LOAD_LOCK_ENDED}
          />
          {(lockEnded || taken) && !busy && (
            <button type="button" className="k-button subtle" onClick={() => setLeg(null)}>
              Start a new load payment
            </button>
          )}
          <FeeTable fees={leg.fees} caption="Load payment, in USD" />
          {leg.pay && (
            <p className="pay-line">
              You pay{" "}
              <strong className="mono">
                {leg.pay.asset === "ETH"
                  ? ethWithUsd(leg.pay.amount, leg.ethUsdPrice8)
                  : usdg(leg.pay.amount)}
              </strong>
            </p>
          )}
          {decode && "ok" in decode && (
            <DecodedLines decoded={decode.ok} unit={leg.pay?.asset ?? "USDG"} />
          )}
          {decode && "refused" in decode && (
            <Notice tone="error">
              <strong>{decode.refused}.</strong> The payment returned by the server does not match
              what this site expects, so your wallet will not be asked to sign it.
            </Notice>
          )}
          {short && (
            <Notice tone="warn">
              Your wallet holds less {asset} on Robinhood Chain than this total. Add {asset} to it
              first; this page then lets you pay.
            </Notice>
          )}
          {payError && !taken && <Notice tone="error">{payError}</Notice>}
          {step && <p className="step">{step}…</p>}
          {taken ? (
            takenNotice(leg.orderId)
          ) : (
            <button
              type="button"
              className="k-button"
              disabled={
                busy ||
                !decode ||
                !("ok" in decode) ||
                chainId !== CHAIN_ID ||
                short ||
                lockEnded ||
                catalog.state !== "ready"
              }
              onClick={() => void pay()}
            >
              {busy ? "Waiting for your wallet…" : "Load the card and sign"}
            </button>
          )}
        </>
      )}
    </section>
  );
}
