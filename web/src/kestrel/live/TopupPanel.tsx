import { useMemo, useState } from "react";
import { erc20Abi } from "viem";
import { useAccount, useReadContract, useSwitchChain } from "wagmi";
import { readContract } from "wagmi/actions";
import { CHAIN_ID, config } from "../../config";
import { api, type Topup, type TopupSource } from "../../lib/api";
import {
  amountFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeTopupBatch,
  topupSource,
} from "../../lib/decode";
import { formatUnitsTrim, parseUsd, usdg } from "../../lib/money";
import { decodeAndSend, toCalls, walletError } from "../../lib/pay";
import { allConfirmed, setAside, settleEntry } from "../../lib/payJournal";
import { refreshPayment } from "../../lib/paySend";
import { blocking, useStartedPayments } from "../../lib/unfinished";
import { explorerFor, wagmiConfig } from "../../lib/wagmi";
import { DecodedLines } from "./DecodedLines";
import { ErrorBox, Notice } from "./ui";
import { UnfinishedBox } from "./Unfinished";

/** A bridge quote is not put to the wallet after this long: its price and its Relay order may be out of date. */
const QUOTE_MS = 10 * 60_000;

/**
 * Pay from another chain: a Relay deposit on the source chain that lands as USDG in the buyer's own wallet on Robinhood
 * Chain. The buyer then checks out with USDG as usual. Kestrel never holds the funds in between.
 */
export function TopupPanel({
  sources,
  onUsed,
}: {
  sources: TopupSource[];
  /** The buyer opened the panel: the page is not left on its own any more. */
  onUsed?: () => void;
}) {
  const { address, chainId, isConnected } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const [open, setOpen] = useState(false);
  const [sourceId, setSourceId] = useState<number>(sources[0]?.chainId ?? 0);
  const [amount, setAmount] = useState("50");
  const [topup, setTopup] = useState<Topup | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  const [busy, setBusy] = useState("");
  const [hashes, setHashes] = useState<`0x${string}`[]>([]);
  const [startBal, setStartBal] = useState<bigint | null>(null);
  const [quotedAt, setQuotedAt] = useState(0);
  const [checking, setChecking] = useState("");
  // a top-up that was started and not finished is looked up again, never offered again as a new one
  const started = useStartedPayments("topup").filter((e) => !e.aside && !e.settled);
  const unfinished = busy || hashes.length > 0 ? undefined : (blocking(started) ?? started[0]);
  const blocked = !!unfinished && !allConfirmed(unfinished);
  const check = async (id: string) => {
    setChecking("Looking up the payment");
    await refreshPayment(id);
    setChecking("");
  };

  const src = sources.find((s) => s.chainId === sourceId);
  // SDK-03: the token, decimals and symbol shown and checked come from the table built into this site for the chain
  // the buyer picked here, never from the catalog or the quote being checked
  const pinned = topupSource(sourceId);
  const bal = useReadContract({
    address: config.usdg,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: CHAIN_ID,
    query: { enabled: !!address && hashes.length > 0, refetchInterval: 10_000 },
  });
  const arrived = startBal !== null && bal.data !== undefined && bal.data > startBal;

  const allowed = useMemo(
    () =>
      topup && address
        ? {
            buyer: address,
            usdg: pinned?.token ?? "",
            depositories: config.relayDepositories,
            feeSafe: "",
            // SDK-02: the deposit must pay the Relay order named in the quote this panel asked for
            ...(topup.depositId !== undefined ? { depositId: topup.depositId } : {}),
          }
        : null,
    [topup, address, pinned],
  );
  const decode = useMemo((): { ok: DecodedBatch } | { refused: string } | null => {
    if (!topup || !allowed) return null;
    try {
      if (!pinned) throw new DecodeRefused("top-up from a chain that is not supported");
      if (topup.originChainId !== sourceId) throw new DecodeRefused("top-up for another chain");
      if (topup.token.toLowerCase() !== pinned.token || topup.decimals !== pinned.decimals)
        throw new DecodeRefused("top-up of another token");
      const shown = amountFromWire(topup.amountIn, "the amount shown");
      return { ok: decodeTopupBatch(toCalls(topup.calls), allowed, shown, sourceId) };
    } catch (e) {
      return { refused: e instanceof DecodeRefused ? e.message : "Will not ask for a signature." };
    }
  }, [topup, allowed, pinned, sourceId]);
  const wrongChainOnCall = topup?.calls.some((c) => c.chainId !== sourceId);

  if (sources.length === 0 && !unfinished) return null;

  async function quote() {
    if (!address || !src || blocked) return;
    if (parseUsd(amount) === null) {
      setErr(new Error("Enter an amount in USD, up to 2 decimals."));
      return;
    }
    setErr(null);
    setBusy("Getting a bridge quote");
    setHashes([]);
    // a top-up that is on chain needs no box any more once a new one is asked for
    for (const e of started) if (allConfirmed(e)) settleEntry(e.id);
    setQuotedAt(Date.now());
    try {
      setTopup(
        await api.topupQuote({
          buyer: address,
          originChainId: src.chainId,
          amountUsd: amount.trim(),
        }),
      );
    } catch (e) {
      setTopup(null);
      setErr(e as Error);
    } finally {
      setBusy("");
    }
  }

  async function send() {
    if (
      !topup ||
      !address ||
      !allowed ||
      !decode ||
      !("ok" in decode) ||
      wrongChainOnCall ||
      blocked
    )
      return;
    setErr(null);
    try {
      setStartBal(
        await readContract(wagmiConfig, {
          address: config.usdg,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [address],
          chainId: CHAIN_ID,
        }),
      );
      if (chainId !== sourceId) {
        setBusy(`Switch your wallet to ${pinned?.name ?? "the source chain"}`);
        await switchChainAsync({ chainId: sourceId as never });
      }
      const res = await decodeAndSend({
        pay: { id: topup.topupId, kind: "topup" },
        account: address,
        chainId: sourceId,
        calls: topup.calls,
        allowed,
        shownTotal: amountFromWire(topup.amountIn, "the amount shown"),
        unit: "USDG",
        topupFrom: sourceId,
        stillValid: () => Date.now() - quotedAt < QUOTE_MS,
        onStep: setBusy,
      });
      setHashes(res.hashes);
      setBusy("Switch back to Robinhood Chain to check out");
      await switchChainAsync({ chainId: CHAIN_ID }).catch(() => undefined);
      setBusy("");
    } catch (e) {
      setErr(new Error(e instanceof DecodeRefused ? e.message : walletError(e)));
      setBusy("");
    }
  }

  const tokenUnit = pinned ? { symbol: pinned.symbol, decimals: pinned.decimals } : "USDG";

  return (
    <section className="k-glass live-panel topup" aria-labelledby="topup-h">
      <div className="topup-head">
        <div>
          <h2 id="topup-h">Pay from another chain</h2>
          <p className="muted small">
            Bridge {sources.map((s) => `${s.symbol} on ${s.name}`).join(", ")} into USDG in your own
            wallet on Robinhood Chain through Relay, then check out with USDG above. A failed bridge
            is refunded by Relay to the paying wallet.
          </p>
        </div>
        <button
          type="button"
          className="k-button subtle"
          onClick={() => {
            setOpen((o) => !o);
            onUsed?.();
          }}
          aria-expanded={open}
        >
          {open ? "Close" : "Top up"}
        </button>
      </div>
      {unfinished && (
        <UnfinishedBox
          entry={unfinished}
          title={blocked ? "A top-up is not finished" : "Your last top-up was sent"}
          text={
            blocked
              ? undefined
              : "It is on chain. The USDG usually arrives in your wallet on Robinhood Chain in under a minute. Do not send it again."
          }
          busy={checking}
          onCheck={() => void check(unfinished.id)}
          aside={
            blocked
              ? {
                  label: "Start another top-up",
                  warning:
                    "A new top-up is a separate payment. If this one was sent as well, both are taken from your wallet, so check your wallet first.",
                  onClick: () => {
                    setAside(unfinished.id);
                    setTopup(null);
                  },
                }
              : {
                  label: "Hide this",
                  warning: "Seen it arrive?",
                  onClick: () => settleEntry(unfinished.id),
                }
          }
        />
      )}
      {open && (
        <div className="topup-body">
          {!isConnected && <p className="small muted">Connect a wallet first.</p>}
          <div className="topup-form">
            <label>
              <span>From</span>
              <select
                value={sourceId}
                onChange={(e) => {
                  setSourceId(Number(e.target.value));
                  setTopup(null);
                }}
                disabled={!!busy}
              >
                {sources.map((s) => (
                  <option key={s.chainId} value={s.chainId}>
                    {s.symbol} on {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>USDG to receive (USD)</span>
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setTopup(null);
                }}
                disabled={!!busy}
              />
            </label>
            <button
              type="button"
              className="k-button"
              disabled={!isConnected || !!busy || blocked}
              onClick={() => void quote()}
            >
              Get bridge quote
            </button>
          </div>
          {err && <ErrorBox error={err} />}
          {topup && (
            <div className="topup-quote">
              <p>
                You send{" "}
                <strong className="mono">
                  {pinned
                    ? `${formatUnitsTrim(topup.amountIn, pinned.decimals)} ${pinned.symbol}`
                    : "?"}
                </strong>{" "}
                on {pinned?.name}; <strong className="mono">{usdg(topup.usdgMicros)}</strong>{" "}
                arrives in your wallet on Robinhood Chain. The difference is Relay's bridge fee.
              </p>
              {decode && "ok" in decode && <DecodedLines decoded={decode.ok} unit={tokenUnit} />}
              {decode && "refused" in decode && (
                <Notice tone="error">
                  <strong>{decode.refused}.</strong> Your wallet will not be asked to sign this
                  top-up.
                </Notice>
              )}
              {wrongChainOnCall && (
                <Notice tone="error">
                  The top-up calls name more than one chain. Your wallet will not be asked to sign.
                </Notice>
              )}
              <button
                type="button"
                className="k-button"
                disabled={
                  !decode ||
                  !("ok" in decode) ||
                  !!busy ||
                  wrongChainOnCall ||
                  hashes.length > 0 ||
                  blocked
                }
                onClick={() => void send()}
              >
                {chainId === sourceId ? "Sign the top-up" : `Switch to ${pinned?.name} and sign`}
              </button>
            </div>
          )}
          {busy && <p className="step">{busy}…</p>}
          {hashes.length > 0 && topup && (
            <div className="small">
              <p>Sent on {pinned?.name}:</p>
              <ul className="plain">
                {hashes.map((h) => (
                  <li key={h}>
                    <a
                      className="mono addr"
                      href={`${explorerFor(sourceId)}/tx/${h}`}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {h}
                    </a>
                  </li>
                ))}
              </ul>
              <p className="muted">
                {arrived
                  ? `USDG arrived. Balance on Robinhood Chain: ${usdg(bal.data ?? 0n)}. You can check out with USDG now.`
                  : "Waiting for USDG to arrive on Robinhood Chain. This usually takes under a minute."}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
