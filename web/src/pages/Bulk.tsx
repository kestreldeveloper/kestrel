import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAccount } from 'wagmi';
import { ErrorBox, Notice } from '../components/ui';
import { CHAIN_ID, config } from '../config';
import {
  type BatchPayment,
  type BatchView,
  bulkApi,
  bulkLineLabels,
  type Org,
  ROW_TEXT,
  type RowReport,
  type RowView,
  SAMPLE_CSV,
  STATUS_TEXT,
  sendBulk,
  supportsAtomic,
  verifyBulk,
} from '../lib/bulk';
import type { DecodedBatch } from '../lib/decode';
import { usdg } from '../lib/money';

const FINAL = new Set(['completed', 'partial', 'failed']);
const ORG_ID = /^org_[0-9a-f]{32}$/;

function OrgForm({ onSet }: { onSet: (o: Org) => void }) {
  const [orgId, setOrgId] = useState('');
  const [token, setToken] = useState('');
  const valid = ORG_ID.test(orgId.trim()) && token.trim().length > 10;
  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onSet({ orgId: orgId.trim(), token: token.trim() });
      }}
    >
      <label>
        <span>Organization id</span>
        <input
          value={orgId}
          onChange={(e) => setOrgId(e.target.value)}
          placeholder="org_…"
          spellCheck={false}
        />
      </label>
      <label>
        <span>API key with batches:write, or your session token</span>
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <p className="small muted">Kept in this tab only. Reloading the page forgets it.</p>
      <button type="submit" className="btn" disabled={!valid}>
        Open the bulk order console
      </button>
    </form>
  );
}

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
              <td className={r.ok ? undefined : 'warn-text'}>{r.ok ? 'Ready' : r.reason}</td>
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
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.row}>
              <td className="num">{r.row}</td>
              <td>{r.productId ?? '-'}</td>
              <td className="num">{r.amountUsd} USD</td>
              <td className={r.status === 'failed' || r.status === 'invalid' ? 'warn-text' : undefined}>
                {r.status === 'invalid' && r.reason ? r.reason : (ROW_TEXT[r.status] ?? r.status)}
              </td>
              <td className="mono">{r.last4 ?? '-'}</td>
              <td className="mono">{r.supportId ?? '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PaymentLines({ decoded, payment }: { decoded: DecodedBatch; payment: BatchPayment }) {
  const labels = bulkLineLabels(decoded, payment);
  return (
    <table className="decoded">
      <caption>What your wallet will be asked to sign, decoded by this site, one line per call</caption>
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

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Bulk() {
  const [org, setOrg] = useState<Org | null>(null);
  const [csv, setCsv] = useState('');
  const [report, setReport] = useState<RowReport[] | null>(null);
  const [batch, setBatch] = useState<BatchView | null>(null);
  const [rows, setRows] = useState<RowView[]>([]);
  const [payment, setPayment] = useState<BatchPayment | null>(null);
  const [recent, setRecent] = useState<BatchView[]>([]);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const { address, chainId, isConnected } = useAccount();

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

  const run = async (label: string, f: () => Promise<void>) => {
    setBusy(label);
    setStep(null);
    setError(null);
    setNote(null);
    try {
      await f();
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(null);
      setStep(null);
    }
  };

  const refresh = useCallback(
    async (id: string) => {
      if (!org) return;
      const r = await bulkApi.get(org, id);
      setBatch(r.batch);
      setRows(r.rows);
      if (r.payment) setPayment(r.payment);
    },
    [org],
  );

  useEffect(() => {
    if (!org) return;
    bulkApi
      .list(org)
      .then((r) => setRecent(r.batches))
      .catch((e: Error) => setError(e));
  }, [org]);

  // live status while the cards are on their way
  useEffect(() => {
    if (!org || !batch?.payTxHash || FINAL.has(batch.status)) return;
    const t = setInterval(() => void refresh(batch.batchId).catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [org, batch, refresh]);

  if (!org)
    return (
      <div className="page narrow">
        <div className="page-head">
          <h1>Bulk order</h1>
          <p className="muted">
            Order up to 200 cards from one CSV file. Every row is checked first, the organization's approvers
            sign off on the whole batch, and one payment from your wallet pays for every card.
          </p>
        </div>
        <OrgForm onSet={setOrg} />
      </div>
    );

  const canPay = batch && (batch.status === 'awaiting_payment' || batch.status === 'awaiting_approval');
  const wrongChain = isConnected && chainId !== CHAIN_ID;

  return (
    <div className="page bulk">
      <div className="page-head">
        <h1>Bulk order</h1>
        <p className="muted">
          Columns: product, amount (USD), recipient_email, and optionally memo, cost_center and region. At
          most 200 rows and 256 KB per file.
        </p>
      </div>

      {error && <ErrorBox error={error} />}
      {note && <Notice tone="ok">{note}</Notice>}

      <div className="checkout-grid">
        <form
          className="panel"
          onSubmit={(e) => {
            e.preventDefault();
            void run('upload', async () => {
              const r = await bulkApi.upload(org, csv);
              setReport(r.report);
              setBatch(r.batch);
              setPayment(null);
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
              placeholder={SAMPLE_CSV}
              spellCheck={false}
            />
          </label>
          <div className="actions">
            <button type="submit" className="btn" disabled={!csv.trim() || busy !== null}>
              {busy === 'upload' ? 'Checking rows…' : 'Check rows'}
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setCsv(SAMPLE_CSV)}>
              Use the example
            </button>
          </div>
          {report && <ReportTable report={report} />}
        </form>

        <section className="panel review" aria-labelledby="batch-head">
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
                  <dd>{STATUS_TEXT[batch.status]}</dd>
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

              {batch.status === 'building' && batch.failed === 0 && (
                <button
                  type="button"
                  className="btn btn-block"
                  disabled={busy !== null}
                  onClick={() =>
                    void run('approval', async () => {
                      const a = await bulkApi.approval(org, batch.batchId);
                      setBatch(a.batch);
                      setRecent((await bulkApi.list(org)).batches);
                      setNote(
                        a.decision === 'allow'
                          ? 'No approval needed. Build the payment next.'
                          : `Sent for approval: ${a.threshold} approver${a.threshold === 1 ? '' : 's'} must sign before it can be paid.`,
                      );
                    })
                  }
                >
                  Request approval
                </button>
              )}
              {batch.status === 'building' && batch.failed > 0 && (
                <Notice tone="warn">Fix the rows the report marks and check the file again.</Notice>
              )}

              {canPay && !payment && (
                <button
                  type="button"
                  className="btn btn-block"
                  disabled={!isConnected || wrongChain || !address || busy !== null}
                  onClick={() =>
                    void run('build', async () => {
                      if (!address) return;
                      const atomic = await supportsAtomic(address, CHAIN_ID);
                      setPayment(await bulkApi.pay(org, batch.batchId, address, atomic));
                    })
                  }
                >
                  {isConnected ? 'Build the payment' : 'Connect a wallet to pay'}
                </button>
              )}

              {payment && decoded instanceof Error && (
                <Notice tone="error">This payment did not pass the site's check: {decoded.message}</Notice>
              )}
              {payment && decoded && !(decoded instanceof Error) && (
                <>
                  <PaymentLines decoded={decoded} payment={payment} />
                  {!batch.payTxHash && address && (
                    <button
                      type="button"
                      className="btn btn-block"
                      disabled={busy !== null || wrongChain}
                      onClick={() =>
                        void run('pay', async () => {
                          if (!allowed) throw new Error('The fee Safe is not configured on this site.');
                          const atomic = await supportsAtomic(address, CHAIN_ID);
                          const sent = await sendBulk({
                            account: address,
                            chainId: CHAIN_ID,
                            payment,
                            allowed,
                            atomic,
                            onStep: setStep,
                          });
                          await bulkApi.submitted(org, batch.batchId, sent.txHash, sent.feeTxHash);
                          setNote('Payment sent. Each card is checked on chain and then bought.');
                          await refresh(batch.batchId);
                        })
                      }
                    >
                      Sign and pay {usdg(decoded.totalOut)}
                    </button>
                  )}
                </>
              )}
              {step && (
                <p className="step" role="status">
                  {step}
                </p>
              )}

              <button
                type="button"
                className="btn btn-quiet btn-block"
                onClick={() =>
                  void run('report', async () =>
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
                        className="btn btn-quiet btn-small"
                        onClick={() =>
                          void run('open', async () => {
                            setReport(null);
                            setPayment(null);
                            await refresh(b.batchId);
                          })
                        }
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
