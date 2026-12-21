import { erc20Abi, type Hex, parseEventLogs, type Transaction, type TransactionReceipt } from 'viem';
import { checkoutEventsAbi, depositoryEventsAbi } from '../checkout/contract';

// The landed check (spec section 3 "Confirmations", section 6): a payment has landed on Robinhood Chain only when its
// receipt says success AND the logs hold an exact USDG Transfer of the recorded amount in from the buyer to the Relay
// depository AND the Kestrel fee Transfer from the buyer to the fee Safe. Anything else is not landed.

export type LandedExpect = {
  usdg: string;
  buyer: string;
  depository: string;
  amountIn: bigint;
  feeRecipient: string;
  feeAmount: bigint;
  /** Depositories the config allows (lower case); the recorded one must be among them. */
  allowedDepositories: readonly string[];
};

export type LandedResult =
  | { landed: true; blockNumber: bigint }
  | {
      landed: false;
      reason:
        | 'reverted'
        | 'depository_not_allowed'
        | 'no_deposit_transfer'
        | 'deposit_amount_mismatch'
        | 'no_fee_transfer'
        | 'fee_amount_mismatch'
        | 'wrong_sender'
        | 'wrong_chain'
        | 'deposit_tx_mismatch'
        | 'fee_tx_mismatch'
        | 'no_checkout_receipt'
        | 'order_hash_mismatch'
        | 'payer_mismatch'
        | 'receipt_mismatch'
        | 'no_deposit_event'
        | 'deposit_mismatch';
    };

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function checkLanded(
  receipt: Pick<TransactionReceipt, 'status' | 'logs' | 'blockNumber'>,
  x: LandedExpect,
): LandedResult {
  if (receipt.status !== 'success') return { landed: false, reason: 'reverted' };
  if (!x.allowedDepositories.some((d) => eq(d, x.depository)))
    return { landed: false, reason: 'depository_not_allowed' };
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter((l) => eq(l.address, x.usdg)),
    strict: true,
  });
  const fromBuyer = transfers.filter((t) => eq(t.args.from, x.buyer));
  const toDepository = fromBuyer.filter((t) => eq(t.args.to, x.depository));
  if (toDepository.length === 0) return { landed: false, reason: 'no_deposit_transfer' };
  if (!toDepository.some((t) => t.args.value === x.amountIn))
    return { landed: false, reason: 'deposit_amount_mismatch' };
  const toFee = fromBuyer.filter((t) => eq(t.args.to, x.feeRecipient));
  if (x.feeAmount > 0n) {
    if (toFee.length === 0) return { landed: false, reason: 'no_fee_transfer' };
    if (!toFee.some((t) => t.args.value === x.feeAmount))
      return { landed: false, reason: 'fee_amount_mismatch' };
  }
  return { landed: true, blockNumber: receipt.blockNumber };
}

export type TxView = Pick<Transaction, 'from' | 'to' | 'value' | 'input' | 'chainId'>;
export type ReceiptView = Pick<TransactionReceipt, 'status' | 'logs' | 'blockNumber'>;

/**
 * The ETH landed check. Native ETH leaves no log, so each recorded call (depositNative with value = amount in, and
 * the plain ETH fee transfer to the fee Safe) must match one submitted transaction EXACTLY: sent by the buyer on the
 * expected chain, same `to`, same `value`, same input, and a success receipt.
 */
export function checkNativeLanded(
  sent: { tx: TxView; receipt: ReceiptView }[],
  x: {
    buyer: string;
    chainId: number;
    deposit: { to: string; value: bigint; data: Hex };
    fee: { to: string; value: bigint; data: Hex };
    allowedDepositories: readonly string[];
  },
): LandedResult {
  if (!x.allowedDepositories.some((d) => eq(d, x.deposit.to)))
    return { landed: false, reason: 'depository_not_allowed' };
  if (sent.some((s) => s.receipt.status !== 'success')) return { landed: false, reason: 'reverted' };
  if (sent.some((s) => !eq(s.tx.from, x.buyer))) return { landed: false, reason: 'wrong_sender' };
  if (sent.some((s) => s.tx.chainId !== undefined && s.tx.chainId !== x.chainId))
    return { landed: false, reason: 'wrong_chain' };
  const matches = (s: { tx: TxView }, c: { to: string; value: bigint; data: Hex }) =>
    !!s.tx.to &&
    eq(s.tx.to, c.to) &&
    s.tx.value === c.value &&
    s.tx.input.toLowerCase() === c.data.toLowerCase();
  const dep = sent.find((s) => matches(s, x.deposit));
  if (!dep) return { landed: false, reason: 'deposit_tx_mismatch' };
  const fee = sent.find((s) => s !== dep && matches(s, x.fee));
  if (!fee) return { landed: false, reason: 'fee_tx_mismatch' };
  // bigint: Math.max does not apply
  let blockNumber = dep.receipt.blockNumber;
  if (fee.receipt.blockNumber > blockNumber) blockNumber = fee.receipt.blockNumber;
  return { landed: true, blockNumber };
}

export type ReceiptReader = {
  getTransactionReceipt(args: { hash: Hex }): Promise<ReceiptView>;
  getTransaction(args: { hash: Hex }): Promise<TxView>;
};

/** Null while the chain has no receipt yet (or the read failed): the caller keeps waiting. */
export async function readReceipt(reader: ReceiptReader, hash: Hex): Promise<ReceiptView | null> {
  try {
    return await reader.getTransactionReceipt({ hash });
  } catch {
    return null;
  }
}

/** Transaction plus receipt, or null while either is missing. */
export async function readSent(
  reader: ReceiptReader,
  hash: Hex,
): Promise<{ tx: TxView; receipt: ReceiptView } | null> {
  const receipt = await readReceipt(reader, hash);
  if (!receipt) return null;
  try {
    return { tx: await reader.getTransaction({ hash }), receipt };
  } catch {
    return null;
  }
}

export type ContractLandedExpect = {
  /** The configured KestrelCheckout: the only emitter whose CheckoutReceipt counts. */
  checkout: string;
  usdg: string;
  /** The order's buyer: CheckoutReceipt.payer and the Relay depositor. */
  buyer: string;
  /** hashOrder of the order rebuilt from the stored row. */
  orderHash: string;
  /** The Relay deposit id in the order (the id depositErc20 carries). */
  depositId: string;
  depository: string;
  depositAmount: bigint;
  feeSafe: string;
  feeAmount: bigint;
  allowedDepositories: readonly string[];
};

/**
 * The contract-path landed check (security review r1a-receipt-01, all on ONE success receipt):
 * 1. a CheckoutReceipt emitted by the configured checkout, 2. whose orderHash is the stored order's hash, 3. whose
 * payer is the buyer (and whose relay id, amount in and fee are the order's), 4. the Relay depository's
 * RelayErc20Deposit with that id, depositor = buyer, USDG, the exact deposit, 5. the exact USDG fee Transfer from the
 * checkout to the fee Safe. 6. (one order per tx hash) is the built_ops unique index on the submitted hash.
 * A CheckoutReceipt alone proves nothing: recordReceipt lets anyone emit one.
 */
export function checkContractLanded(
  receipt: Pick<TransactionReceipt, 'status' | 'logs' | 'blockNumber'>,
  x: ContractLandedExpect,
): LandedResult {
  if (receipt.status !== 'success') return { landed: false, reason: 'reverted' };
  if (!x.allowedDepositories.some((d) => eq(d, x.depository)))
    return { landed: false, reason: 'depository_not_allowed' };
  const fromCheckout = parseEventLogs({
    abi: checkoutEventsAbi,
    eventName: 'CheckoutReceipt',
    logs: receipt.logs.filter((l) => eq(l.address, x.checkout)),
    strict: true,
  });
  if (fromCheckout.length === 0) return { landed: false, reason: 'no_checkout_receipt' };
  const ours = fromCheckout.filter((r) => eq(r.args.orderHash, x.orderHash));
  if (ours.length === 0) return { landed: false, reason: 'order_hash_mismatch' };
  const byBuyer = ours.filter((r) => eq(r.args.payer, x.buyer));
  if (byBuyer.length === 0) return { landed: false, reason: 'payer_mismatch' };
  if (
    !byBuyer.some(
      (r) =>
        eq(r.args.relayRequestId, x.depositId) &&
        r.args.amountIn === x.depositAmount &&
        r.args.fee === x.feeAmount,
    )
  )
    return { landed: false, reason: 'receipt_mismatch' };

  const deposits = parseEventLogs({
    abi: depositoryEventsAbi,
    eventName: 'RelayErc20Deposit',
    logs: receipt.logs.filter((l) => eq(l.address, x.depository)),
    strict: true,
  }).filter((d) => eq(d.args.id, x.depositId));
  if (deposits.length === 0) return { landed: false, reason: 'no_deposit_event' };
  if (
    !deposits.some(
      (d) => eq(d.args.from, x.buyer) && eq(d.args.token, x.usdg) && d.args.amount === x.depositAmount,
    )
  )
    return { landed: false, reason: 'deposit_mismatch' };

  if (x.feeAmount > 0n) {
    const fees = parseEventLogs({
      abi: erc20Abi,
      eventName: 'Transfer',
      logs: receipt.logs.filter((l) => eq(l.address, x.usdg)),
      strict: true,
    }).filter((t) => eq(t.args.from, x.checkout) && eq(t.args.to, x.feeSafe));
    if (fees.length === 0) return { landed: false, reason: 'no_fee_transfer' };
    if (!fees.some((t) => t.args.value === x.feeAmount))
      return { landed: false, reason: 'fee_amount_mismatch' };
  }
  return { landed: true, blockNumber: receipt.blockNumber };
}

/** True when a receipt carries any log from the checkout: the order was paid (or claims to be) on the contract path. */
export const touchesCheckout = (logs: readonly { address: string }[], checkout: string) =>
  !!checkout && logs.some((l) => eq(l.address, checkout));

export type BatchLandedExpect = {
  usdg: string;
  /** The paying account: every deposit's depositor and the sender of every USDG transfer. */
  buyer: string;
  /** Every row of the batch: the deposit id its depositErc20 carried, the depository and the exact amount. */
  rows: readonly { depositId: string; depository: string; amount: bigint }[];
  feeSafe: string;
  /** The summed Kestrel fee of the batch (one USDG transfer). */
  fee: bigint;
  allowedDepositories: readonly string[];
};

/**
 * The bulk landed check, on the ONE success receipt that pays a whole batch: for every row, the depository's
 * RelayErc20Deposit with that row's id (depositor = buyer, USDG, exact amount), once; the USDG the buyer sent to the
 * depositories adds up to exactly the rows; and one USDG transfer of exactly the summed fee from the buyer to the fee
 * Safe. A row is landed only when the whole batch passes: no row is judged on its own.
 */
export function checkBatchLanded(
  receipt: Pick<TransactionReceipt, 'status' | 'logs' | 'blockNumber'>,
  x: BatchLandedExpect,
): LandedResult {
  if (receipt.status !== 'success') return { landed: false, reason: 'reverted' };
  if (x.rows.length === 0) return { landed: false, reason: 'no_deposit_event' };
  const depositories = [...new Set(x.rows.map((r) => r.depository.toLowerCase()))];
  if (!depositories.every((d) => x.allowedDepositories.some((a) => eq(a, d))))
    return { landed: false, reason: 'depository_not_allowed' };
  const events = parseEventLogs({
    abi: depositoryEventsAbi,
    eventName: 'RelayErc20Deposit',
    logs: receipt.logs.filter((l) => depositories.some((d) => eq(l.address, d))),
    strict: true,
  });
  const used = new Set<number>();
  for (const row of x.rows) {
    const i = events.findIndex(
      (e, k) => !used.has(k) && eq(e.address, row.depository) && eq(e.args.id, row.depositId),
    );
    if (i < 0) return { landed: false, reason: 'no_deposit_event' };
    const e = events[i] as (typeof events)[number];
    if (!eq(e.args.from, x.buyer) || !eq(e.args.token, x.usdg) || e.args.amount !== row.amount)
      return { landed: false, reason: 'deposit_mismatch' };
    used.add(i);
  }
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter((l) => eq(l.address, x.usdg)),
    strict: true,
  }).filter((t) => eq(t.args.from, x.buyer));
  const intoDepositories = transfers
    .filter((t) => depositories.some((d) => eq(t.args.to, d)))
    .reduce((s, t) => s + t.args.value, 0n);
  if (intoDepositories !== x.rows.reduce((s, r) => s + r.amount, 0n))
    return { landed: false, reason: 'deposit_amount_mismatch' };
  if (x.fee > 0n) {
    const toFee = transfers.filter((t) => eq(t.args.to, x.feeSafe));
    if (toFee.length === 0) return { landed: false, reason: 'no_fee_transfer' };
    if (toFee.length !== 1 || (toFee[0] as (typeof toFee)[number]).args.value !== x.fee)
      return { landed: false, reason: 'fee_amount_mismatch' };
  }
  return { landed: true, blockNumber: receipt.blockNumber };
}

/**
 * Receipt (required) and transaction (null when unreadable). The matcher needs the transaction on the ETH path only:
 * for the ETH fee (a plain transfer, judged by from/to/value) and for the ETH deposit's funding check (MON-01: the
 * deposit transaction's sender must be the payer). A null transaction fails closed there: the ETH order does not land
 * on this pass and the worker reads it again on the next one.
 */
export async function readLoose(
  reader: ReceiptReader,
  hash: Hex,
): Promise<{ tx: TxView | null; receipt: ReceiptView } | null> {
  const receipt = await readReceipt(reader, hash);
  if (!receipt) return null;
  try {
    return { tx: await reader.getTransaction({ hash }), receipt };
  } catch {
    return { tx: null, receipt };
  }
}
