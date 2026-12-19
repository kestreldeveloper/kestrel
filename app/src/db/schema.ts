import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// Spec section 8, the order lane (todo 05): orders, the built payments, Provider events, cards, ledger, refunds and
// an audit log. Money is bigint micros (USD and USDG both have 6 decimals). No PAN, CVV or expiry has a column here.

export const ORDER_STATUSES = [
  'quoted',
  'built',
  'landed',
  'bridged',
  'paid',
  'fulfilled',
  'refunded',
  'expired',
  'review',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const orderStatus = pgEnum('order_status', ORDER_STATUSES);
export const txState = pgEnum('tx_state', ['none', 'submitted', 'landed', 'reverted', 'refused']);
export const payWith = pgEnum('pay_with', ['USDG', 'ETH']);
export const refundSource = pgEnum('refund_source', ['relay', 'provider', 'owner']);

const micros = (name: string) => bigint(name, { mode: 'bigint' });
/** Amounts in the pay unit (USDG micros or ETH wei): wei can pass int64, so these are numeric(78, 0). */
const units = (name: string) => numeric(name, { precision: 78, scale: 0, mode: 'bigint' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id'),
    kind: text('kind', { enum: ['single', 'batch'] })
      .notNull()
      .default('single'),
    status: orderStatus('status').notNull(),
    /** Bumped on every transition: the optimistic check. */
    version: integer('version').notNull().default(0),
    payerAddress: text('payer_address').notNull(),
    productId: text('product_id').notNull(),
    /** Face value on the card. */
    amountMicros: micros('amount_micros').notNull(),
    providerFeeMicros: micros('provider_fee_micros').notNull(),
    relayFeeMicros: micros('relay_fee_micros').notNull(),
    kestrelFeeMicros: micros('kestrel_fee_micros').notNull(),
    /** What the buyer pays with; amount_in and total are in its unit (USDG micros or wei). */
    payWith: payWith('pay_with').notNull().default('USDG'),
    /** Into the Relay depository (exact), in the pay unit. */
    amountIn: units('amount_in').notNull(),
    /** Deposit plus Kestrel fee, in the pay unit. */
    total: units('total').notNull(),
    /** Chainlink ETH/USD (8 decimals) an ETH order was priced at. */
    ethUsdPrice8: units('eth_usd_price8'),
    totalMicros: micros('total_micros').notNull(),
    maxTotalMicros: micros('max_total_micros').notNull(),
    originChain: integer('origin_chain').notNull(),
    originAsset: text('origin_asset').notNull(),
    relayRequestId: text('relay_request_id').notNull(),
    providerInvoiceId: text('provider_invoice_id').notNull(),
    invoiceExpiresAt: ts('invoice_expires_at').notNull(),
    lockedUntil: ts('locked_until').notNull(),
    recipientEmailHash: text('recipient_email_hash').notNull(),
    txHash: text('tx_hash'),
    userOpHash: text('user_op_hash'),
    /** Provider issue calls made with idem key = order id (at most 2: the first and one retry). */
    issueAttempts: integer('issue_attempts').notNull().default(0),
    reviewReason: text('review_reason'),
    /** Shown to the buyer and support while in review. */
    supportId: text('support_id'),
    landedAt: ts('landed_at'),
    bridgedAt: ts('bridged_at'),
    paidAt: ts('paid_at'),
    fulfilledAt: ts('fulfilled_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('orders_relay_request_id_uq').on(t.relayRequestId),
    uniqueIndex('orders_provider_invoice_id_uq').on(t.providerInvoiceId),
    uniqueIndex('orders_tx_hash_uq').on(t.txHash),
    index('orders_status_idx').on(t.status),
  ],
);

/** Every built operation, recorded before it left the server. One open payment per order (partial unique index). */
export const builtOps = pgTable(
  'built_ops',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id),
    /** Batch hash of the calls the buyer signs. */
    hash: text('hash').notNull(),
    nonce: text('nonce'),
    relayRequestId: text('relay_request_id').notNull(),
    payWith: payWith('pay_with').notNull().default('USDG'),
    /** In the pay unit (USDG micros or wei). */
    amountIn: units('amount_in').notNull(),
    depository: text('depository').notNull(),
    feeRecipient: text('fee_recipient').notNull(),
    /** Kestrel fee in the pay unit. */
    feeAmount: units('fee_amount').notNull(),
    calls: jsonb('calls').notNull(),
    open: boolean('open').notNull().default(true),
    txHash: text('tx_hash'),
    /** ETH orders only: the separate fee transaction (a wallet_sendCalls batch without atomic support is 2 txs). */
    feeTxHash: text('fee_tx_hash'),
    txState: txState('tx_state').notNull().default('none'),
    txReason: text('tx_reason'),
    submittedAt: ts('submitted_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('built_ops_one_open_per_order').on(t.orderId).where(sql`${t.open}`),
    uniqueIndex('built_ops_hash_uq').on(t.hash),
    uniqueIndex('built_ops_tx_hash_uq').on(t.txHash),
    uniqueIndex('built_ops_fee_tx_hash_uq').on(t.feeTxHash),
  ],
);

export const providerEvents = pgTable(
  'provider_events',
  {
    /** The Provider's event id (unique: a replay is stored once). */
    id: text('id').primaryKey(),
    event: text('event').notNull(),
    providerCardId: text('provider_card_id'),
    providerInvoiceId: text('provider_invoice_id'),
    payloadHash: text('payload_hash').notNull(),
    orderId: text('order_id'),
    receivedAt: ts('received_at').notNull(),
    processedAt: ts('processed_at'),
    ts: ts('ts').notNull().defaultNow(),
  },
  (t) => [index('provider_events_card_idx').on(t.providerCardId)],
);

/** Card id, last 4 and status only: the Provider emails the credentials. */
export const cards = pgTable(
  'cards',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id),
    batchId: text('batch_id'),
    providerCardId: text('provider_card_id').notNull(),
    productId: text('product_id').notNull(),
    amountMicros: micros('amount_micros').notNull(),
    last4: text('last4'),
    status: text('status', { enum: ['pending', 'delivered', 'activated', 'cancelled', 'failed'] })
      .notNull()
      .default('pending'),
    deliveredAt: ts('delivered_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('cards_provider_card_id_uq').on(t.providerCardId),
    uniqueIndex('cards_order_id_uq').on(t.orderId),
  ],
);

/** Double entry in USD micros: every posting is a pair with the same `entry_ref`, debit total = credit total. */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    entryRef: text('entry_ref').notNull(),
    orgId: text('org_id'),
    orderId: text('order_id').references(() => orders.id),
    account: text('account').notNull(),
    /** USD micros. */
    debit: micros('debit').notNull().default(sql`0`),
    credit: micros('credit').notNull().default(sql`0`),
    /** The same amount in the asset's own unit (USDG micros or wei). */
    assetAmt: units('asset_amt').notNull(),
    asset: text('asset').notNull(),
    chain: integer('chain').notNull(),
    ts: ts('ts').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ledger_entries_ref_account_uq').on(t.entryRef, t.account),
    index('ledger_entries_order_idx').on(t.orderId),
  ],
);

export const refunds = pgTable(
  'refunds',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id),
    asset: text('asset').notNull(),
    amount: micros('amount').notNull(),
    toAddress: text('to_address').notNull(),
    txHash: text('tx_hash').notNull(),
    source: refundSource('source').notNull(),
    reason: text('reason').notNull(),
    ts: ts('ts').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('refunds_tx_hash_uq').on(t.txHash), uniqueIndex('refunds_order_id_uq').on(t.orderId)],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    orderId: text('order_id'),
    actor: text('actor', { enum: ['api', 'worker', 'provider', 'owner'] }).notNull(),
    action: text('action').notNull(),
    fromStatus: orderStatus('from_status'),
    toStatus: orderStatus('to_status'),
    detail: jsonb('detail').notNull().default({}),
    ts: ts('ts').notNull().defaultNow(),
  },
  (t) => [index('audit_log_order_idx').on(t.orderId)],
);

/** CheckoutReceipt events (KestrelCheckout, spec section 3). Filled by the contracts lane's indexer; see recordCheckoutReceipt. */
export const receipts = pgTable(
  'receipts',
  {
    orderHash: text('order_hash').notNull(),
    orderId: text('order_id').references(() => orders.id),
    relayRequestId: text('relay_request_id').notNull(),
    amountIn: units('amount_in').notNull(),
    fee: units('fee').notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    block: bigint('block', { mode: 'bigint' }).notNull(),
    anchoredRoot: text('anchored_root'),
    ts: ts('ts').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('receipts_tx_log_uq').on(t.txHash, t.logIndex),
    index('receipts_order_hash_idx').on(t.orderHash),
    index('receipts_relay_request_id_idx').on(t.relayRequestId),
  ],
);
