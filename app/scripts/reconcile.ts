#!/usr/bin/env bun
/**
 * Runs the daily reconciliation once, by hand, and prints the report (spec section 6). Reads only, except that review
 * orders a matched Relay refund can close are closed first (pass --no-relay to skip that).
 *
 *   bun scripts/reconcile.ts                          the last 25 hours
 *   bun scripts/reconcile.ts --from 2026-12-18 --to 2026-12-19T12:00:00Z
 *   bun scripts/reconcile.ts --json                   the full report as JSON
 *   bun scripts/reconcile.ts --alert                  also send the alert the daily job sends
 *
 * Exit code 0 when clean, 1 when there are mismatches or stuck orders, 2 on bad arguments.
 */
import { closeDb } from '../src/db/client';
import { closeRedis } from '../src/lib/redis';
import { runReconcile } from '../src/modules/settlement/reconcile';
import { parseBound } from '../src/modules/settlement/routes';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

async function main(): Promise<number> {
  const fromArg = arg('--from');
  const toArg = arg('--to');
  const from = fromArg ? parseBound(fromArg, false) : undefined;
  const to = toArg ? parseBound(toArg, true) : undefined;
  if (from === null || to === null) {
    process.stderr.write(
      '--from and --to take YYYY-MM-DD or a full time with a zone (2026-12-19T00:00:00Z)\n',
    );
    return 2;
  }
  const report = await runReconcile({
    from,
    to,
    alert: flag('--alert'),
    closeRelayRefunds: !flag('--no-relay'),
  });
  if (flag('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  const c = report.counts;
  const lines = [
    `reconciliation ${report.window.from} .. ${report.window.to}: ${report.ok ? 'CLEAN' : 'NEEDS ATTENTION'}`,
    `orders ${c.orders} ${JSON.stringify(c.byStatus)}  ledger rows ${c.ledgerRows}  receipts ${c.receipts}`,
    `invoices checked ${c.invoicesChecked}  landed without receipt ${c.ordersWithoutReceipt}  relay refunds closed ${c.relayRefundsClosed}`,
    `accounts (net USD micros) ${JSON.stringify(report.accounts)}`,
  ];
  if (report.mismatches.length) {
    lines.push(`mismatches (${report.mismatches.length}):`);
    for (const m of report.mismatches)
      lines.push(
        `  ${m.kind}${m.orderId ? ` ${m.orderId}` : ''}${m.detail ? ` ${JSON.stringify(m.detail)}` : ''}`,
      );
  }
  if (report.stuck.length) {
    lines.push(`stuck (${report.stuck.length}):`);
    for (const s of report.stuck)
      lines.push(
        `  ${s.orderId} ${s.status} since ${s.since} (${Math.round(s.ageSec / 60)} min)` +
          `${s.supportId ? ` support ${s.supportId}` : ''}${s.reviewReason ? ` reason ${s.reviewReason}` : ''}`,
      );
  }
  for (const n of report.notes) lines.push(`note: ${n}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return report.ok ? 0 : 1;
}

main()
  .then(
    (code) => (process.exitCode = code),
    (err: unknown) => {
      process.stderr.write(`${(err as Error).message}\n`);
      process.exitCode = 1;
    },
  )
  .finally(async () => {
    await closeDb();
    await closeRedis();
  });
