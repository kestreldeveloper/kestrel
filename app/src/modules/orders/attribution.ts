import { erc20Abi, type Hex, type Log, pad, parseEventLogs, toEventSelector } from 'viem';
import { checkoutEventsAbi, depositoryEventsAbi } from '../checkout/contract';
import { checkContractLanded, type ReceiptView, type TxView } from './landed';

// Payment attribution (security review r1b-money-01..03): ONE matcher for every pay path (USDG atomic batch, USDG
// deposit and fee sent one by one, ETH deposit plus ETH fee, KestrelCheckout payWithPermit, bulk batch). An order is
// paid only by on-chain logs that name it: the Relay depository's deposit event carrying the order's own deposit id
// (depositor = payer, exact amount, USDG or ETH) FUNDED by the payer in that same transaction (audit MON-01), plus the
// exact Kestrel fee to the fee Safe from the payer (from the checkout on the contract path). Every log used comes back
// as a claim (tx hash, log index); the caller writes the claims in the same database transaction as the landed move,
// under a unique index, so no log pays twice. Transaction hashes a client reports are only places to look: the logs
// decide.

export type Sent = { hash: Hex; tx: TxView | null; receipt: ReceiptView };

export type ExpectRow = { orderId: string; depositId: string; depository: string; amount: bigint };

export type PaymentExpect = {
  chainId: number;
  payer: string;
  asset: 'USDG' | 'ETH';
  usdg: string;
  /** One row for a single order; every row of a bulk batch. */
  rows: readonly ExpectRow[];
  /** The Kestrel fee (summed for a batch) and where it goes. */
  fee: { amount: bigint; to: string };
  /** KestrelCheckout and the stored order's hash (single USDG orders only, when the checkout is configured). */
  contract?: { checkout: string; orderHash: string } | null;
  allowedDepositories: readonly string[];
};

export type ClaimSpec = {
  txHash: string;
  /** -1 for an ETH fee: a plain transfer leaves no log, the transaction itself is the claim. */
  logIndex: number;
  /** funding (MON-04): the payer's USDG Transfer that funded a deposit, claimed so it funds one deposit only. */
  kind: 'deposit' | 'fee' | 'funding';
  /** The row's order; null for a batch's one fee transfer. */
  orderId: string | null;
  amount: bigint;
  block: bigint;
};

export type MatchResult =
  | {
      ok: true;
      claims: ClaimSpec[];
      path: 'batch' | 'contract';
      block: bigint;
      txHashes: string[];
    }
  | {
      ok: false;
      reason:
        | 'no_deposit_event'
        | 'deposit_mismatch'
        | 'depository_not_allowed'
        | 'no_fee_transfer'
        | 'contract_receipt_mismatch';
      /** Set when every row's deposit was found but the fee was not (a fee hint may still be missing). */
      depositsFound?: boolean;
      /** With depositsFound: the claims of those deposits (no fee), for a payment made after the order expired. */
      claims?: ClaimSpec[];
    };

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const key = (tx: string, i: number) => `${tx.toLowerCase()}:${i}`;

export const nativeDepositEventAbi = [
  {
    type: 'event',
    name: 'RelayNativeDeposit',
    inputs: [
      { name: 'from', type: 'address', indexed: false },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'id', type: 'bytes32', indexed: false },
    ],
  },
] as const;
export const ERC20_DEPOSIT_TOPIC = toEventSelector(depositoryEventsAbi[0]);
export const NATIVE_DEPOSIT_TOPIC = toEventSelector(nativeDepositEventAbi[0]);
export const TRANSFER_TOPIC = toEventSelector(
  'event Transfer(address indexed from, address indexed to, uint256 value)',
);

type DepositEvent = {
  txHash: string;
  logIndex: number;
  depository: string;
  from: string;
  token: string | null;
  amount: bigint;
  id: string;
  block: bigint;
};

/** Every Relay deposit event (USDG or ETH) in the given logs, from allowed depositories only. */
export function depositEvents(
  logs: readonly Log<bigint, number, false>[],
  allowed: readonly string[],
): DepositEvent[] {
  const mine = logs.filter((l) => allowed.some((d) => eq(d, l.address)));
  const out: DepositEvent[] = [];
  for (const e of parseEventLogs({
    abi: depositoryEventsAbi,
    eventName: 'RelayErc20Deposit',
    logs: mine,
    strict: true,
  }))
    out.push({
      txHash: e.transactionHash.toLowerCase(),
      logIndex: e.logIndex,
      depository: e.address.toLowerCase(),
      from: e.args.from,
      token: e.args.token,
      amount: e.args.amount,
      id: e.args.id.toLowerCase(),
      block: e.blockNumber,
    });
  for (const e of parseEventLogs({
    abi: nativeDepositEventAbi,
    eventName: 'RelayNativeDeposit',
    logs: mine,
    strict: true,
  }))
    out.push({
      txHash: e.transactionHash.toLowerCase(),
      logIndex: e.logIndex,
      depository: e.address.toLowerCase(),
      from: e.args.from,
      token: null,
      amount: e.args.amount,
      id: e.args.id.toLowerCase(),
      block: e.blockNumber,
    });
  return out;
}

/**
 * Finds the order's (or batch's) payment among the candidate transactions. `taken(tx, logIndex)` says whether a log
 * is already claimed by some OTHER order or batch: those never count. Pure: no I/O.
 */
export function matchPayment(
  candidates: readonly Sent[],
  x: PaymentExpect,
  taken: (txHash: string, logIndex: number) => boolean,
): MatchResult {
  if (x.rows.length === 0) return { ok: false, reason: 'no_deposit_event' };
  if (!x.rows.every((r) => x.allowedDepositories.some((d) => eq(d, r.depository))))
    return { ok: false, reason: 'depository_not_allowed' };
  // distinct, successful, on our chain
  const seen = new Set<string>();
  const sent = candidates.filter((s) => {
    const h = s.hash.toLowerCase();
    if (seen.has(h) || s.receipt.status !== 'success') return false;
    if (s.tx?.chainId !== undefined && s.tx.chainId !== x.chainId) return false;
    seen.add(h);
    return true;
  });
  const all = depositEvents(
    sent.flatMap((s) => s.receipt.logs),
    x.allowedDepositories,
  );
  const used = new Set<string>();
  const claims: ClaimSpec[] = [];
  let idSeen = false;
  // Audit MON-01 (M-1): the deposit event's `from` is the depositor ARGUMENT, which anyone may set to anyone. A deposit
  // counts only when the payer's own funds paid it, in the deposit's own transaction:
  //  - USDG: an exact USDG Transfer(payer -> that depository, amount) logged before the deposit event (the depository
  //    pulls from its caller, so this holds for an EOA and for a smart account alike); each Transfer funds one row.
  //    Audit MON-04: the Transfer must sit after the depository's previous deposit event in that transaction (the
  //    depository's pull for THIS deposit, not an earlier deposit's), and it is claimed (kind funding) like any other
  //    log, so in a shared bundle another order can never count the payer's own funding Transfer;
  //  - ETH: the deposit transaction's sender is the payer (a plain transfer leaves no log; the ETH fee already needs
  //    tx.from == payer, and the ETH path is EOA-only);
  //  - KestrelCheckout: a receipt from the configured checkout is judged by checkContractLanded below (CheckoutReceipt
  //    payer == buyer, which the contract sets to msg.sender, the account whose USDG it pulled).
  // So a stranger can no longer land an order that names someone else as buyer, and with it can no longer pair a
  // victim's standalone fee with a deposit the stranger paid for.
  const txOf = (h: string) => sent.find((s) => eq(s.hash, h));
  const funding = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: sent.flatMap((s) => s.receipt.logs).filter((l) => eq(l.address, x.usdg)),
    strict: true,
  }).filter((t) => eq(t.args.from, x.payer));
  const fundUsed = new Set<string>();
  const checkoutAddr = x.contract?.checkout;
  const contractShaped = (e: DepositEvent) =>
    !!checkoutAddr &&
    x.rows.length === 1 &&
    x.asset === 'USDG' &&
    !!txOf(e.txHash)?.receipt.logs.some((l) => eq(l.address, checkoutAddr));
  /** The funding log key for a deposit event, '' when funded without a log, null when not funded by the payer. */
  const fundedBy = (e: DepositEvent, amount: bigint, depository: string): string | null => {
    if (x.asset === 'ETH') {
      const t = txOf(e.txHash)?.tx;
      return t && eq(t.from, x.payer) ? '' : null;
    }
    if (contractShaped(e)) return '';
    // MON-04: only Transfers after this depository's previous deposit event in the same transaction
    const after = all
      .filter((d) => d.txHash === e.txHash && eq(d.depository, depository) && d.logIndex < e.logIndex)
      .reduce((m, d) => Math.max(m, d.logIndex), -1);
    const f = funding
      .filter(
        (t) =>
          t.transactionHash.toLowerCase() === e.txHash &&
          t.logIndex < e.logIndex &&
          t.logIndex > after &&
          eq(t.args.to, depository) &&
          t.args.value === amount &&
          !fundUsed.has(key(t.transactionHash, t.logIndex)) &&
          !taken(t.transactionHash, t.logIndex),
      )
      .sort((a, b) => b.logIndex - a.logIndex)[0];
    return f ? key(f.transactionHash, f.logIndex) : null;
  };
  const fundingLog = (k: string) =>
    funding.find((t) => key(t.transactionHash, t.logIndex) === k) as (typeof funding)[number];
  for (const row of x.rows) {
    const withId = all.filter(
      (e) => e.id === row.depositId.toLowerCase() && eq(e.depository, row.depository),
    );
    if (withId.length) idSeen = true;
    let fundKey: string | null = null;
    const hit = withId.find((e) => {
      if (
        used.has(key(e.txHash, e.logIndex)) ||
        taken(e.txHash, e.logIndex) ||
        !eq(e.from, x.payer) ||
        e.amount !== row.amount ||
        !(x.asset === 'ETH' ? e.token === null : e.token !== null && eq(e.token, x.usdg))
      )
        return false;
      fundKey = fundedBy(e, row.amount, row.depository);
      return fundKey !== null;
    });
    if (!hit) return { ok: false, reason: idSeen ? 'deposit_mismatch' : 'no_deposit_event' };
    used.add(key(hit.txHash, hit.logIndex));
    claims.push({
      txHash: hit.txHash,
      logIndex: hit.logIndex,
      kind: 'deposit',
      orderId: row.orderId,
      amount: hit.amount,
      block: hit.block,
    });
    if (fundKey) {
      fundUsed.add(fundKey);
      const t = fundingLog(fundKey);
      claims.push({
        txHash: t.transactionHash.toLowerCase(),
        logIndex: t.logIndex,
        kind: 'funding',
        orderId: row.orderId,
        amount: t.args.value,
        block: t.blockNumber,
      });
    }
  }
  const depositTxs = new Set(claims.filter((c) => c.kind === 'deposit').map((c) => c.txHash));
  const blockOf = (h: string) => sent.find((s) => eq(s.hash, h))?.receipt.blockNumber ?? 0n;
  const done = (path: 'batch' | 'contract'): MatchResult => {
    let block = 0n;
    for (const c of claims) if (c.block > block) block = c.block;
    return { ok: true, claims, path, block, txHashes: [...new Set(claims.map((c) => c.txHash))] };
  };

  // Contract path: the deposit's own receipt carries a CheckoutReceipt from the configured checkout. Then the r1a
  // 6-point rule applies on that one receipt, and the fee is the checkout's transfer to the fee Safe in it.
  const checkout = x.contract?.checkout;
  if (checkout && x.rows.length === 1 && x.asset === 'USDG') {
    const dep = claims[0] as ClaimSpec;
    const s = sent.find((t) => eq(t.hash, dep.txHash)) as Sent;
    if (s.receipt.logs.some((l) => eq(l.address, checkout))) {
      const row = x.rows[0] as ExpectRow;
      const r = checkContractLanded(s.receipt, {
        checkout,
        usdg: x.usdg,
        buyer: x.payer,
        orderHash: x.contract?.orderHash ?? '',
        depositId: row.depositId,
        depository: row.depository,
        depositAmount: row.amount,
        feeSafe: x.fee.to,
        feeAmount: x.fee.amount,
        allowedDepositories: x.allowedDepositories,
      });
      if (!r.landed) return { ok: false, reason: 'contract_receipt_mismatch' };
      if (x.fee.amount > 0n) {
        const fee = parseEventLogs({
          abi: erc20Abi,
          eventName: 'Transfer',
          logs: s.receipt.logs.filter((l) => eq(l.address, x.usdg)),
          strict: true,
        }).find(
          (t) =>
            eq(t.args.from, checkout) &&
            eq(t.args.to, x.fee.to) &&
            t.args.value === x.fee.amount &&
            !taken(t.transactionHash, t.logIndex),
        );
        if (!fee) return { ok: false, reason: 'no_fee_transfer', depositsFound: true, claims };
        claims.push({
          txHash: fee.transactionHash.toLowerCase(),
          logIndex: fee.logIndex,
          kind: 'fee',
          orderId: x.rows.length === 1 ? row.orderId : null,
          amount: fee.args.value,
          block: fee.blockNumber,
        });
      }
      // a CheckoutReceipt names the order hash it settles: one receipt, one order
      const receipts = parseEventLogs({
        abi: checkoutEventsAbi,
        eventName: 'CheckoutReceipt',
        logs: s.receipt.logs.filter((l) => eq(l.address, checkout)),
        strict: true,
      });
      if (receipts.length !== 1) return { ok: false, reason: 'contract_receipt_mismatch' };
      return done('contract');
    }
  }

  // r3-money-01: the fee from the payer is what proves the buyer's own funds moved (the paid card is counted on the
  // buyer). A zero fee proves nothing, so production refuses KESTREL_FEE_BPS=0 at boot (config.ts).
  if (x.fee.amount === 0n) return done('batch');
  const feeOrderId = x.rows.length === 1 ? (x.rows[0] as ExpectRow).orderId : null;
  if (x.asset === 'ETH') {
    // A plain ETH transfer leaves no log: the fee is a whole transaction from the payer to the fee Safe carrying
    // exactly the fee and nothing else. Claimed by its hash (log index -1). An ETH fee inside a wallet batch (EIP-5792,
    // EIP-7702 or ERC-4337) is an internal call no log shows and the public RPC cannot trace, so it never matches here:
    // the ETH quote refuses `atomic: true` and the site sends ETH calls one by one (r3 side observation).
    const fee = sent.find(
      (s) =>
        s.tx !== null &&
        eq(s.tx.from, x.payer) &&
        !!s.tx.to &&
        eq(s.tx.to, x.fee.to) &&
        s.tx.value === x.fee.amount &&
        s.tx.input === '0x' &&
        !taken(s.hash, -1),
    );
    if (!fee) return { ok: false, reason: 'no_fee_transfer', depositsFound: true, claims };
    claims.push({
      txHash: fee.hash.toLowerCase(),
      logIndex: -1,
      kind: 'fee',
      orderId: feeOrderId,
      amount: x.fee.amount,
      block: fee.receipt.blockNumber,
    });
    return done('batch');
  }
  // USDG: a Transfer of exactly the fee from the payer to the fee Safe. In a deposit's own transaction first; else a
  // transaction carrying no Relay deposit at all (the fee sent on its own). A fee inside a transaction that pays some
  // OTHER deposit belongs to that deposit and never counts here.
  const allDepositTxs = new Set(all.map((e) => e.txHash));
  const fees = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: sent.flatMap((s) => s.receipt.logs).filter((l) => eq(l.address, x.usdg)),
    strict: true,
  }).filter(
    (t) =>
      eq(t.args.from, x.payer) &&
      eq(t.args.to, x.fee.to) &&
      t.args.value === x.fee.amount &&
      !taken(t.transactionHash, t.logIndex),
  );
  const fee =
    fees.find((t) => depositTxs.has(t.transactionHash.toLowerCase())) ??
    fees.find((t) => !allDepositTxs.has(t.transactionHash.toLowerCase()));
  if (!fee) return { ok: false, reason: 'no_fee_transfer', depositsFound: true, claims };
  claims.push({
    txHash: fee.transactionHash.toLowerCase(),
    logIndex: fee.logIndex,
    kind: 'fee',
    orderId: feeOrderId,
    amount: fee.args.value,
    block: fee.blockNumber ?? blockOf(fee.transactionHash),
  });
  return done('batch');
}

/** The topics an eth_getLogs search for a USDG fee transfer from `payer` to `feeSafe` uses (both are indexed). */
export const feeTransferTopics = (payer: string, feeSafe: string): Hex[] => [
  TRANSFER_TOPIC,
  pad(payer.toLowerCase() as Hex, { size: 32 }),
  pad(feeSafe.toLowerCase() as Hex, { size: 32 }),
];
