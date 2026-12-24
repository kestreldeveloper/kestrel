#!/usr/bin/env bun
/**
 * Owner refund script for orders in `review` (spec sections 3, 6, 11). It NEVER signs or sends anything.
 *
 *   bun scripts/refund-review.ts                    list review orders with the exact refund and unsigned Safe tx
 *   bun scripts/refund-review.ts --order <id>       the same for one order
 *   bun scripts/refund-review.ts --json             machine-readable output
 *   bun scripts/refund-review.ts --deposit-only     refund the Relay deposit only (keep the Kestrel fee)
 *   bun scripts/refund-review.ts --nonce <n>        Safe nonce for the SafeTx hash (else read from the chain)
 *
 * After the owners have executed the refund from their Safe, record it (database only, no chain write):
 *   bun scripts/refund-review.ts --mark-refunded <id> --tx <hash> --amount <micros> --reason "<text>"
 *
 * The Provider delivered late (owner only; reads the Provider first, writes an audit row):
 *   bun scripts/refund-review.ts --mark-delivered <id> --reason "<text>" [--card <provider card id>]
 *     invoice paid + card delivered -> fulfilled; invoice paid + card pending or unknown -> paid (issue counter reset,
 *     the worker issues with the same idem key); anything else changes nothing. A two-step card goes to issued instead of
 *     fulfilled (its top-up is still due). A top-up payment (no --card): only when the Provider shows it credited; the
 *     worker then closes it and its card order.
 *
 * Check whether Relay refunded the deposit (Relay status refund + the exact USDG transfer back from a Relay address):
 *   bun scripts/refund-review.ts --match-relay <id>
 *   bun scripts/refund-review.ts --match-relay <id> --reason "<text>" [--amount <wei>]
 *     an ETH order (owner only): Relay's own ETH transfer to the buyer is read on chain. --amount is needed only when
 *     Relay kept its gas: the exact wei that arrived, at most 1% under the deposit.
 *
 * The buyer really paid but the order never saw it (owner only; the same on-chain matcher the worker runs):
 *   bun scripts/refund-review.ts --attach-payment <id> --tx <hash> [--tx <fee hash>] --reason "<text>"
 *     the transactions must carry this order's own Relay deposit (its deposit id, from the buyer, exact amount) and
 *     its exact fee, unclaimed by any other order; the order then moves to landed and gets its card as usual.
 *     An expired order (a bulk row too) goes to review as paid_after_expiry instead: refund it, no card is issued.
 *
 * A refund is offered only for an order whose deposit is claimed on chain and whose Provider invoice is not paid
 * (security review r1b-money-03), and never for more than the chain proves (the fee only with a claimed fee).
 */
import { parseAbi } from 'viem';
import { config } from '../src/config';
import { closeDb } from '../src/db/client';
import { closeRedis } from '../src/lib/redis';
import { publicClient } from '../src/lib/viem';
import { attachPayment, markDelivered, refundEvidence } from '../src/modules/orders/owner';
import { formatUsdg, type RefundPlan, RefundRefused, refundPlan } from '../src/modules/orders/refund';
import { settleEthRelayRefund, settleRelayRefund } from '../src/modules/orders/relay-refund';
import { getOrder, listByStatus, recordOwnerRefund } from '../src/modules/orders/repository';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

async function safeNonce(safe: string): Promise<bigint | null> {
  const given = arg('--nonce');
  if (given !== undefined) return BigInt(given);
  try {
    return await publicClient.readContract({
      address: safe as `0x${string}`,
      abi: parseAbi(['function nonce() view returns (uint256)']),
      functionName: 'nonce',
    });
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const markId = arg('--mark-refunded');
  if (markId) {
    const tx = arg('--tx');
    const amount = arg('--amount');
    const reason = arg('--reason');
    if (!tx || !amount || !/^\d+$/.test(amount) || !reason) {
      process.stderr.write('--mark-refunded needs --tx <hash> --amount <micros> --reason "<text>"\n');
      return 2;
    }
    const row = await recordOwnerRefund(markId, { txHash: tx, amount: BigInt(amount), reason });
    process.stdout.write(
      `recorded: ${row.id} is ${row.status} (${formatUsdg(BigInt(amount))} USDG, tx ${tx})\n`,
    );
    return 0;
  }

  const deliveredId = arg('--mark-delivered');
  if (deliveredId) {
    const reason = arg('--reason');
    if (!reason?.trim()) {
      process.stderr.write('--mark-delivered needs --reason "<text>" (and --card <id> when you have it)\n');
      return 2;
    }
    const r = await markDelivered(deliveredId, { reason, providerCardId: arg('--card') });
    process.stdout.write(
      `recorded: ${r.order.id} is ${r.order.status} (invoice ${r.invoiceState}, card ${r.cardStatus ?? 'not known yet'})\n` +
        (r.order.status === 'paid'
          ? r.order.leg === 'topup'
            ? 'the worker closes the top-up and its card order on its next sweep\n'
            : 'the worker will issue the card with the same idem key on its next sweep\n'
          : ''),
    );
    return 0;
  }

  const attachId = arg('--attach-payment');
  if (attachId) {
    const txs = process.argv.flatMap((a, i) =>
      a === '--tx' && process.argv[i + 1] ? [process.argv[i + 1] as string] : [],
    );
    const reason = arg('--reason');
    if (!txs.length || !reason) {
      process.stderr.write(
        '--attach-payment needs --tx <hash> (and --tx <fee hash> if sent apart) --reason "<text>"\n',
      );
      return 2;
    }
    const row = await attachPayment(attachId, { txHashes: txs, reason });
    process.stdout.write(
      `attached: ${attachId} is ${row.status}; ${
        row.status === 'review'
          ? 'its invoice is over, so no card is issued: refund it'
          : 'the worker bridges and issues as usual'
      }\n`,
    );
    return 0;
  }

  const relayId = arg('--match-relay');
  if (relayId) {
    if ((await getOrder(relayId))?.payWith === 'ETH') {
      const reason = arg('--reason');
      const amount = arg('--amount');
      if (!reason?.trim() || (amount !== undefined && !/^\d+$/.test(amount))) {
        process.stderr.write('--match-relay on an ETH order needs --reason "<text>" (and --amount in wei)\n');
        return 2;
      }
      const e = await settleEthRelayRefund(relayId, {
        reason,
        ...(amount === undefined ? {} : { amountWei: BigInt(amount) }),
      });
      process.stdout.write(
        e.reason === null
          ? `recorded: ${relayId} is refunded (Relay's ETH transfer proven on chain)\n`
          : `not matched: ${relayId} stays ${e.status ?? 'unknown'} (${e.reason})\n` +
              (e.amountWei === undefined ? '' : `Relay sent the buyer ${e.amountWei} wei\n`),
      );
      return e.reason === null ? 0 : 1;
    }
    const r = await settleRelayRefund(relayId);
    if (r.status === 'refunded' && r.reason === null) {
      process.stdout.write(`recorded: ${relayId} is refunded (Relay refund matched on chain)\n`);
      return 0;
    }
    process.stdout.write(`not matched: ${relayId} stays ${r.status ?? 'unknown'} (${r.reason})\n`);
    return 1;
  }

  const one = arg('--order');
  const rows = one ? [await getOrder(one)].filter((r) => r !== null) : await listByStatus(['review']);
  const reviewRows = rows.filter((r) => r.status === 'review');
  if (one && reviewRows.length === 0) {
    process.stderr.write(`order ${one} is not in review\n`);
    return 1;
  }
  const safe = config.FEE_SAFE_ADDRESS || null;
  const nonce = safe ? await safeNonce(safe) : null;
  const plans: RefundPlan[] = [];
  const refused: { orderId: string; supportId: string | null; why: string }[] = [];
  for (const r of reviewRows) {
    try {
      plans.push(
        refundPlan(
          r,
          {
            usdg: config.USDG_ADDRESS,
            chainId: config.CHAIN_ID,
            safe,
            // each later refund in the same run takes the next Safe nonce
            nonce: nonce === null ? null : nonce + BigInt(plans.length),
            feeToo: !flag('--deposit-only'),
          },
          await refundEvidence(r.id),
        ),
      );
    } catch (e) {
      if (!(e instanceof RefundRefused)) throw e;
      refused.push({ orderId: r.id, supportId: r.supportId, why: e.why });
    }
  }
  if (flag('--json')) {
    process.stdout.write(`${JSON.stringify({ plans, refused }, null, 2)}\n`);
    return 0;
  }
  for (const x of refused)
    process.stdout.write(
      `order        ${x.orderId}  (support ${x.supportId ?? '-'})\nno refund    ${x.why}\n\n`,
    );
  if (plans.length === 0) {
    process.stdout.write(refused.length ? 'No refund to offer.\n' : 'No orders in review.\n');
    return 0;
  }
  process.stdout.write(
    `${plans.length} order(s) in review. Nothing below has been signed or sent.\n` +
      'Before paying: check the Relay request id (a Relay refund may already have reached the buyer) and the Provider.\n\n',
  );
  for (const p of plans) {
    process.stdout.write(
      [
        `order        ${p.orderId}  (support ${p.supportId ?? '-'})`,
        `reason       ${p.reason ?? '-'}`,
        `refund       ${p.amountUsdg} USDG (${p.amountMicros} micros) to ${p.buyer} on chain ${p.chainId}`,
        `             deposit ${p.depositMicros} + Kestrel fee ${p.feeMicros} micros (paid with ${p.paidWith}, amount in ${p.paidAmountIn})`,
        `relay req    ${p.relayRequestId}`,
        `deposit tx   ${p.depositTx} (claimed on chain)${p.feeTx ? `; fee tx ${p.feeTx}` : '; no fee claimed'}`,
        `Safe         ${p.safe ?? '(FEE_SAFE_ADDRESS not set)'}`,
        '  unsigned SafeTx:',
        ...Object.entries(p.safeTx).map(([k, v]) => `    ${k.padEnd(15)}${v ?? '(read the Safe nonce)'}`),
        `  safeTxHash   ${p.safeTxHash ?? '(needs the Safe address and nonce)'}`,
        `then record: bun scripts/refund-review.ts --mark-refunded ${p.orderId} --tx <hash> --amount ${p.amountMicros} --reason "<text>"`,
        '',
      ].join('\n'),
    );
  }
  return 0;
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
