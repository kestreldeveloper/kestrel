import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { CardRules, loadEstimate } from "./BuyParts";
import { LockCountdown, msLeft } from "./Countdown";
import { Link } from "./nav";
import { useCatalog } from "./ProductList";
import { ErrorBox, Loading, Notice } from "./ui";
import { UnfinishedBox } from "./Unfinished";
import { WalletButton } from "./WalletButton";
import { CHAIN_ID, config } from "../../config";
import { ApiError, type Catalog } from "../../lib/api";
import { DAILY_LIMITS, LIMITS, LOAD_WHERE, TWO_PAYMENTS } from "../../lib/batchFacts";
import {
  BATCH_TAKEN,
  batchSeen,
  type BatchPayment,
  type BatchView,
  bulkApi,
  bulkHashes,
  bulkLineLabels,
  notLoaded,
  type Org,
  type RowReport,
  type RowView,
  rowText,
  sampleCsv,
  STATUS_TEXT,
  sendBulk,
  supportsAtomic,
  verifyBulk,
} from "../../lib/bulk";
import type { OrderSeen } from "../../lib/orderSeen";
import type { DecodedBatch } from "../../lib/decode";
import { cardName } from "../../lib/cardInfo";
import { usdg } from "../../lib/money";
import { NO_FEE_SAFE, walletError } from "../../lib/pay";
import { allConfirmed, settleEntry } from "../../lib/payJournal";
import { proveDeposit } from "../../lib/payProof";
import { inTime, refreshPayment } from "../../lib/paySend";
import { useArrived, useStartedPayments } from "../../lib/unfinished";
import { useNow } from "../../lib/useApi";

const FINAL = new Set(["completed", "partial", "failed"]);
const FOLLOW_MS = 20_000;
const CLOSED_BATCH =
  "This batch closed and no complete payment was seen for it. If your wallet still holds the payment, reject it there: do not sign it any more. If money left your wallet for it, contact support with this batch id.";
const NEW_BATCH =
  "To order these cards, change a memo in the file and check it again: that makes a new batch.";
const CLOSED_PAID =
  "The payment of this batch is on chain, but the batch has closed, so this page cannot follow it. Do not pay for the same cards again before you have contacted support with this batch id.";

function ReportTable({ report }: { report: RowReport[] }) {
  const bad = report.filter((r) => !r.ok);
  return (
    <div className="table-scroll">
      <table>
        <caption>
          {report.length} rows checked: {report.length - bad.length} ready, {bad.length} to fix
        </caption>
        <thead>
          <tr>
            <th scope="col">Row</th>
            <th scope="col">Result</th>
          </tr>
        </thead>
        <tbody>
          {report.map((r) => (
            <tr key={r.row}>
              <td className="num">{r.row}</td>
              <td className={r.ok ? undefined : "warn-text"}>{r.ok ? "Ready" : r.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RowsTable({ rows }: { rows: RowView[] }) {
  return (
    <div className="table-scroll">
      <table className="bulk-rows">
        <caption>Every card in this batch</caption>
        <thead>
          <tr>
            <th scope="col">Row</th>
            <th scope="col">Card</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col">Status</th>
            <th scope="col">Last 4</th>
            <th scope="col">Support id</th>
            <th scope="col">Order</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.row}>
              <td className="num" data-label="Row">
                {r.row}
              </td>
              <td>{r.productId ?? "-"}</td>
              <td className="num">{r.amountUsd} USD</td>
              <td
                className={
                  r.status === "failed" || r.status === "invalid" ? "warn-text" : undefined
                }
              >
                {r.status === "invalid" && r.reason ? r.reason : rowText(r)}
              </td>
              <td className="mono" data-label="Last 4">
                {r.last4 ?? "-"}
              </td>
              <td className="mono" data-label="Support id">
                {r.supportId ?? "-"}
              </td>
              <td className="row-order">
                {r.orderId && (r.orderStatus === "issued" || r.orderStatus === "fulfilled") ? (
                  <Link
                    className={r.orderStatus === "issued" ? "k-button" : "k-button subtle"}
                    to={`/order/${encodeURIComponent(r.orderId)}`}
                  >
                    {r.orderStatus === "issued" ? "Load this card" : "See the order"}
                  </Link>
                ) : (
                  "-"
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PaymentLines({
  decoded,
  payment,
  toSign,
}: {
  decoded: DecodedBatch;
  payment: BatchPayment;
  /** The wallet has not been asked for it yet. */
  toSign: boolean;
}) {
  const labels = bulkLineLabels(decoded, payment);
  return (
    <table className="decoded">
      <caption>
        {toSign ? "What your wallet will be asked to sign" : "The payment of this batch"}, decoded
        by this site, one line per call
      </caption>
      <tbody>
        {decoded.lines.map((l, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed order list
          <tr key={i}>
            <th scope="row">{labels[i]}</th>
            <td className="num">{usdg(l.amount)}</td>
          </tr>
        ))}
        <tr className="total">
          <th scope="row">Leaves your wallet</th>
          <td className="num">{usdg(decoded.totalOut)}</td>
        </tr>
      </tbody>
    </table>
  );
}

/** What the cards of a built payment still cost once they are issued, as far as the catalogue tells. */
function LoadCosts({ payment, catalog }: { payment: BatchPayment; catalog: Catalog }) {
  const { kestrelFeeBps, products } = catalog;
  let loads = 0n;
  const unknown = new Set<string>();
  for (const r of payment.rows) {
    const p = products.find((x) => x.id === r.productId);
    if (p && kestrelFeeBps !== undefined)
      loads += loadEstimate(p, kestrelFeeBps, BigInt(r.amountMicros), r);
    else unknown.add(r.productId);
  }
  if (unknown.size > 0)
    return (
      <Notice tone="warn">
        The second payments cannot be estimated: the card catalogue has no fees for{" "}
        {[...unknown].join(", ")}. They come on top of the total above.
      </Notice>
    );
  const one = payment.rows.length === 1;
  return (
    <Notice>
      Estimate: loading {one ? "the card" : `all ${payment.rows.length} cards`} later takes about{" "}
      <strong className="mono">{usdg(loads)}</strong> in{" "}
      {one ? "a second payment" : "second payments"}, plus the bridge fee
      {one ? "" : " of each"}. Both payments together: about{" "}
      <strong className="mono">{usdg(BigInt(payment.total) + loads)}</strong>, plus{" "}
      {one ? "that bridge fee" : "those bridge fees"}.
    </Notice>
  );
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Bulk order inside the signed-in workspace: the org and the session token come from the sign-in. */
export function Bulk({ org, canBuy }: { org: Org; canBuy: boolean }) {
  const [csv, setCsv] = useState("");
  const [report, setReport] = useState<RowReport[] | null>(null);
  const [batch, setBatch] = useState<BatchView | null>(null);
  const [rows, setRows] = useState<RowView[]>([]);
  const [built, setBuilt] = useState<BatchPayment | null>(null);
  // a payment is only shown and paid on the page of its own batch
  const payment = built && built.batchId === batch?.batchId ? built : null;
  // the batch the page is for: an answer about another one that comes in late is dropped
  const wanted = useRef<string | null>(null);
  const [recent, setRecent] = useState<BatchView[]>([]);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const { address, chainId, isConnected } = useAccount();
  const catalog = useCatalog();
  const products = catalog.state === "ready" ? catalog.data.products : [];
  const sample = sampleCsv(products);
  const now = useNow();
  const lockEnded = !!payment && msLeft(payment.lockedUntil, now) <= 0;

  const allowed = useMemo(
    () =>
      address && config.feeSafe
        ? {
            buyer: address,
            usdg: config.usdg,
            depositories: config.relayDepositories,
            feeSafe: config.feeSafe,
          }
        : null,
    [address],
  );
  const decoded = useMemo(() => {
    if (!payment || !allowed) return null;
    try {
      return verifyBulk(payment, allowed);
    } catch (e) {
      return e as Error;
    }
  }, [payment, allowed]);

  // A batch takes one payment ever. Once it was sent, or may have been, it is checked and continued, never offered
  // again: the journal says so, because the server only knows after it has matched the payment on chain.
  const started = useStartedPayments("bulk");
  const unfinished = busy === "pay" ? undefined : started.find((e) => e.id === batch?.batchId);
  const seen = batch && batchSeen(batch, rows);
  const elsewhere = started.filter((e) => e.id !== batch?.batchId && !e.settled);
  // what the server last said of a batch; gone: this workspace does not have it
  const [known, setKnown] = useState<Record<string, OrderSeen | "gone">>({});
  const learn = (id: string, now: OrderSeen | "gone") =>
    setKnown((k) => (k[id] === now ? k : { ...k, [id]: now }));
  // settled since this page said that they were not finished, here or in another tab
  const arrived = useArrived(
    started,
    elsewhere.map((e) => e.id),
  ).filter((e) => e.id !== batch?.batchId && known[e.id] !== "gone");
  // the server was not seen to have it: looked up until it does, on chain already or not (the page may have been
  // refreshed before that), which settles it and brings the list of batches up to date
  const follow = [...elsewhere, ...arrived]
    .filter((e) => known[e.id] !== "seen" && !(known[e.id] === "gone" && allConfirmed(e)))
    .map((e) => e.id)
    .join();

  const run = async (label: string, f: () => Promise<void>) => {
    setBusy(label);
    setStep(null);
    setError(null);
    setNote(null);
    try {
      await f();
    } catch (e) {
      setError(new Error(walletError(e)));
    } finally {
      setBusy(null);
      setStep(null);
    }
  };

  const refresh = useCallback(
    async (id: string) => {
      if (!org) return;
      const r = await bulkApi.get(org, id);
      const now = batchSeen(r.batch, r.rows);
      learn(id, now);
      setRecent((all) => all.map((b) => (b.batchId === id ? r.batch : b)));
      if (now === "seen") settleEntry(id);
      if (wanted.current === id) {
        setBatch(r.batch);
        setRows(r.rows);
        if (r.payment) setBuilt(r.payment);
      }
      return now;
    },
    [org],
  );
  const open = (id: string) =>
    run("open", async () => {
      wanted.current = id;
      setReport(null);
      setBuilt(null);
      try {
        await refresh(id);
      } catch (e) {
        // the page still shows the batch it had
        if (wanted.current === id) wanted.current = batch?.batchId ?? null;
        throw e;
      }
    });

  useEffect(() => {
    if (!org) return;
    bulkApi
      .list(org)
      .then((r) => setRecent(r.batches))
      .catch((e: Error) => setError(e));
  }, [org]);

  // live status while the cards are on their way
  useEffect(() => {
    // a payment that can no longer be signed: the batch closes by itself some time later
    const wait = seen === "seen" || !!unfinished || lockEnded;
    if (!org || !batch || !wait || FINAL.has(batch.status)) return;
    const t = setInterval(() => void refresh(batch.batchId).catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [org, batch, refresh, unfinished, seen, lockEnded]);

  useEffect(() => {
    if (!follow) return;
    const look = () => {
      for (const id of follow.split(",")) {
        // side by side: a wallet that does not answer must not hold up the word of the server
        void refreshPayment(id).catch(() => undefined);
        refresh(id).catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 404) learn(id, "gone");
        });
      }
    };
    look();
    const t = setInterval(look, FOLLOW_MS);
    return () => clearInterval(t);
    // one that another tab settled is looked up at once
  }, [follow, arrived.length, refresh]);

  const canPay =
    batch && (batch.status === "awaiting_payment" || batch.status === "awaiting_approval");
  const beforePay = !!batch && !FINAL.has(batch.status) && seen !== "seen";
  const cardTypes = [
    ...new Set(rows.flatMap((r) => (r.status !== "invalid" && r.productId) || [])),
  ];
  const wrongChain = isConnected && chainId !== CHAIN_ID;
  const toSign = !!canPay && seen === "open" && !unfinished;

  const pay = (batchId: string, p: BatchPayment, from: `0x${string}`) =>
    run("pay", async () => {
      if (!allowed) throw new Error(NO_FEE_SAFE);
      const atomic = await supportsAtomic(from, CHAIN_ID);
      // what is on screen can be old: another tab or another person may have paid this batch since
      setStep("Checking the batch");
      if ((await inTime(refresh(batchId))) !== "open") throw new Error(BATCH_TAKEN);
      const sent = await sendBulk({
        account: from,
        chainId: CHAIN_ID,
        payment: p,
        allowed,
        atomic,
        onStep: setStep,
        // told at once, so the server looks for the payment even if this page is closed before the last step
        onHashes: (h) =>
          void bulkApi.submitted(org, batchId, h.txHash, h.feeTxHash).catch(() => undefined),
      });
      await bulkApi.submitted(org, batchId, sent.txHash, sent.feeTxHash);
      setNote("Payment sent. Each card is checked on chain and then bought.");
      await refresh(batchId);
    });
  const check = (batchId: string) =>
    run("check", async () => {
      await refreshPayment(batchId);
      if (seen === "open" && payment?.batchId === batchId)
        await proveDeposit(batchId, payment.calls);
      const h = bulkHashes(batchId);
      if (h) await bulkApi.submitted(org, batchId, h.txHash, h.feeTxHash).catch(() => undefined);
      await refresh(batchId);
    });

  return (
    <div className="live-page ws-embedded bulk">
      <div className="page-head">
        <p className="muted">
          Columns: product, amount (USD), recipient_email, and optionally memo, cost_center and
          region. At most {LIMITS.batchRows} rows and 256 KB per file. {DAILY_LIMITS}
        </p>
        {products.length > 0 && (
          <>
            <p className="muted">What to write as the product:</p>
            <ul className="plain small">
              {products.map((p) => (
                <li key={p.id}>
                  <span className="mono">{p.id}</span> for {cardName(p.id, p.network)}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      {!config.feeSafe && <Notice tone="error">{NO_FEE_SAFE}.</Notice>}
      {error && <ErrorBox error={error} />}
      {note && <Notice tone="ok">{note}</Notice>}
      {arrived.map((e) => (
        <Notice key={e.id} tone="ok">
          The payment of batch <span className="mono">{e.id}</span> has arrived.{" "}
          <button
            type="button"
            className="link"
            disabled={busy !== null}
            onClick={() => void open(e.id)}
          >
            Open it
          </button>
        </Notice>
      ))}
      {elsewhere.map((e) => (
        <Notice key={e.id} tone="warn">
          The payment of batch <span className="mono">{e.id}</span>{" "}
          {!allConfirmed(e)
            ? "is not finished. Do not pay for the same cards again before you have checked it."
            : known[e.id] === "gone"
              ? "is on chain, but this workspace does not have that batch. Look in the workspace it was made in, or contact support with the batch id, before you pay for the same cards again."
              : known[e.id] === "closed"
                ? "is on chain, but the batch has closed. Contact support with the batch id before you pay for the same cards again."
                : "is on chain and is being matched. Do not pay for the same cards again."}{" "}
          {allConfirmed(e) && (known[e.id] === "gone" || known[e.id] === "closed") ? (
            <button
              type="button"
              className="link"
              onClick={() => settleEntry(e.id, undefined, "closed")}
            >
              Hide this
            </button>
          ) : (
            <button
              type="button"
              className="link"
              disabled={busy !== null}
              onClick={() => void open(e.id)}
            >
              Open it
            </button>
          )}
        </Notice>
      ))}

      <div className="checkout-grid">
        <form
          className="k-glass live-panel"
          onSubmit={(e) => {
            e.preventDefault();
            void run("upload", async () => {
              const r = await bulkApi.upload(org, csv);
              wanted.current = r.batch.batchId;
              setReport(r.report);
              setBatch(r.batch);
              setRows([]);
              setBuilt(null);
              await refresh(r.batch.batchId);
              setRecent((await bulkApi.list(org)).batches);
            });
          }}
        >
          <label>
            <span>CSV file</span>
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void f.text().then(setCsv);
              }}
            />
          </label>
          <label>
            <span>Or paste the rows</span>
            <textarea
              rows={8}
              value={csv}
              onChange={(e) => setCsv(e.target.value)}
              placeholder={sample}
              spellCheck={false}
            />
          </label>
          <div className="form-actions">
            <button
              type="submit"
              className="k-button"
              disabled={!canBuy || !csv.trim() || busy !== null}
            >
              {busy === "upload" ? "Checking rows…" : "Check rows"}
            </button>
            <button type="button" className="k-button subtle" onClick={() => setCsv(sample)}>
              Use the example
            </button>
          </div>
          {report && <ReportTable report={report} />}
        </form>

        <section className="k-glass live-panel review" aria-labelledby="batch-head">
          <h2 id="batch-head">This batch</h2>
          {!batch && <p className="muted">Check a file to start a batch, or open one below.</p>}
          {batch && (
            <>
              <dl className="facts">
                <div>
                  <dt>Batch</dt>
                  <dd className="mono">{batch.batchId}</dd>
                </div>
                <div>
                  <dt>Status</dt>
                  <dd>
                    {rows.some(notLoaded)
                      ? "Cards issued, not all loaded"
                      : STATUS_TEXT[batch.status]}
                  </dd>
                </div>
                <div>
                  <dt>Cards</dt>
                  <dd>
                    {batch.rows} ({batch.ok} ok, {batch.failed} failed)
                  </dd>
                </div>
                <div>
                  <dt>Face value</dt>
                  <dd>{batch.totalUsd} USD</dd>
                </div>
              </dl>

              {(beforePay || rows.some(notLoaded)) && (
                <Notice tone="warn">
                  {TWO_PAYMENTS} {LOAD_WHERE}
                </Notice>
              )}
              {beforePay && catalog.state === "loading" && (
                <Loading label="Loading the Provider's rules" />
              )}
              {beforePay && catalog.state === "error" && (
                <ErrorBox error={catalog.error} retry={catalog.reload} />
              )}
              {/* the rows of the batch could not be read, so its card types are not known */}
              {beforePay && rows.length === 0 && busy !== "upload" && <CardRules />}
              {beforePay &&
                catalog.state !== "loading" &&
                cardTypes.map((id) => (
                  <div key={id}>
                    <h3>{cardName(id)}</h3>
                    <CardRules product={products.find((p) => p.id === id)} />
                  </div>
                ))}

              {batch.status === "building" && batch.failed === 0 && (
                <button
                  type="button"
                  className="k-button live-block"
                  disabled={!canBuy || busy !== null}
                  onClick={() =>
                    void run("approval", async () => {
                      const a = await bulkApi.approval(org, batch.batchId);
                      if (wanted.current === batch.batchId) setBatch(a.batch);
                      setRecent((await bulkApi.list(org)).batches);
                      setNote(
                        a.decision === "allow"
                          ? "No approval needed. Build the payment next."
                          : `Sent for approval: ${a.threshold} approver${a.threshold === 1 ? "" : "s"} must sign before it can be paid.`,
                      );
                    })
                  }
                >
                  Request approval
                </button>
              )}
              {batch.status === "building" && batch.failed > 0 && (
                <Notice tone="warn">Fix the rows the report marks and check the file again.</Notice>
              )}

              {payment && toSign && !lockEnded && !isConnected && (
                <p>
                  The payment is built. To see it and sign it, connect the wallet it was built for:{" "}
                  <span className="mono">{payment.payer}</span>
                </p>
              )}
              {canPay && !unfinished && !isConnected && !lockEnded && <WalletButton />}
              {canPay && !payment && !unfinished && (
                <button
                  type="button"
                  className="k-button live-block"
                  disabled={
                    !canBuy ||
                    !isConnected ||
                    wrongChain ||
                    !address ||
                    !allowed ||
                    busy !== null ||
                    catalog.state !== "ready"
                  }
                  onClick={() =>
                    void run("build", async () => {
                      if (!address) return;
                      const atomic = await supportsAtomic(address, CHAIN_ID);
                      setBuilt(await bulkApi.pay(org, batch.batchId, address, atomic));
                      // the rows have their orders now; the payment is good even if this answer is not, so it
                      // is not waited for: the price lock is running
                      void refresh(batch.batchId).catch(() => undefined);
                    })
                  }
                >
                  {isConnected ? "Build the payment" : "Connect a wallet to pay"}
                </button>
              )}

              {payment && decoded instanceof Error && (
                <Notice tone="error">
                  This payment did not pass the site's check: {decoded.message}
                </Notice>
              )}
              {payment && decoded && !(decoded instanceof Error) && (
                <>
                  <PaymentLines decoded={decoded} payment={payment} toSign={toSign && !lockEnded} />
                  {toSign && !lockEnded && catalog.state === "ready" && (
                    <LoadCosts payment={payment} catalog={catalog.data} />
                  )}
                </>
              )}
              {payment && toSign && (
                <LockCountdown
                  until={payment.lockedUntil}
                  asset="USDG"
                  ended={`This payment can no longer be signed. ${NEW_BATCH}`}
                />
              )}
              {payment && decoded && !(decoded instanceof Error) && toSign && address && (
                <button
                  type="button"
                  className="k-button live-block"
                  disabled={busy !== null || wrongChain || catalog.state !== "ready" || lockEnded}
                  onClick={() => void pay(batch.batchId, payment, address)}
                >
                  Sign and pay {usdg(decoded.totalOut)}
                </button>
              )}
              {seen === "closed" && !unfinished && (
                <Notice tone="warn">
                  This batch closed and no payment was seen for it. If money left your wallet for
                  it, do not order these cards again: contact support with this batch id. If not:{" "}
                  {NEW_BATCH}
                </Notice>
              )}
              {unfinished && seen !== "seen" && !(seen === "closed" && unfinished.settled) && (
                <UnfinishedBox
                  entry={unfinished}
                  seen={seen}
                  text={
                    seen !== "closed"
                      ? undefined
                      : allConfirmed(unfinished)
                        ? CLOSED_PAID
                        : CLOSED_BATCH
                  }
                  title="The payment of this batch"
                  busy={busy ? "Working" : ""}
                  onCheck={() => void check(batch.batchId)}
                  aside={
                    seen === "closed"
                      ? {
                          label: "Hide this",
                          warning: "This batch can no longer be paid.",
                          onClick: () => settleEntry(unfinished.id, undefined, "closed"),
                        }
                      : undefined
                  }
                  onContinue={() => {
                    if (payment && address) void pay(batch.batchId, payment, address);
                  }}
                  continueBlocked={
                    !address ? (
                      <WalletButton />
                    ) : wrongChain ? (
                      <Notice tone="warn">
                        Switch your wallet to Robinhood Chain to continue.
                      </Notice>
                    ) : !payment || !decoded || decoded instanceof Error ? (
                      <Notice tone="error">
                        The payment could not be checked, so your wallet will not be asked for it.
                      </Notice>
                    ) : null
                  }
                />
              )}
              {step && (
                <p className="step" role="status">
                  {step}
                </p>
              )}

              <button
                type="button"
                className="k-button subtle live-block"
                onClick={() =>
                  void run("report", async () =>
                    download(`${batch.batchId}.csv`, await bulkApi.report(org, batch.batchId)),
                  )
                }
              >
                Download the report (CSV)
              </button>
            </>
          )}
        </section>
      </div>

      {rows.length > 0 && (
        <section className="bulk-section">
          <h2>Status</h2>
          <RowsTable rows={rows} />
        </section>
      )}

      {recent.length > 0 && (
        <section className="bulk-section">
          <h2>Recent batches</h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Batch</th>
                  <th scope="col">Cards</th>
                  <th scope="col">Status</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {recent.map((b) => (
                  <tr key={b.batchId}>
                    <td className="mono">{b.batchId.slice(0, 12)}…</td>
                    <td className="num">{b.rows}</td>
                    <td>{STATUS_TEXT[b.status]}</td>
                    <td className="row-action">
                      <button
                        type="button"
                        className="k-button subtle"
                        onClick={() => void open(b.batchId)}
                      >
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
