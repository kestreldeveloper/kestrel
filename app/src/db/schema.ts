import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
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
  // Two-step card Provider (izipay): the card is issued at 0 and waits for its face-value top-up (a second payment,
  // its own order row with leg = 'topup'). An issued card stays open for top-ups with no deadline.
  'issued',
  // UNUSED: kept only because migration 0010 added it to the database enum (Postgres cannot drop an enum value).
  // No transition leads here (orders/states.ts; checkout/card-topup.test.ts proves it): a card is never cut off for
  // an unpaid top-up.
  'unfunded',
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
    /** The bulk batch this order is one row of (kind batch); null for a single order. */
    batchId: text('batch_id'),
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
    /**
     * Audit MON-L3: the hint source that asked for the quote (the client network, hashed as payment_hints.source).
     * Its payment hints get reserved slots and their own post budget, so no other source can push out or block the
     * buyer's report. Null when the network was not known.
     */
    clientSource: text('client_source'),
    txHash: text('tx_hash'),
    userOpHash: text('user_op_hash'),
    /** Provider issue calls made with idem key = order id (at most 2: the first and one retry). */
    issueAttempts: integer('issue_attempts').notNull().default(0),
    reviewReason: text('review_reason'),
    /** Shown to the buyer and support while in review. */
    supportId: text('support_id'),
    /**
     * Two-step card Provider: 'card' is the order the buyer quoted (its payment is the Provider's issue invoice when
     * `topupRequired`); 'topup' is the second payment that puts the card's face value on it (parent = the card order).
     */
    leg: text('leg', { enum: ['card', 'topup'] })
      .notNull()
      .default('card'),
    /** leg 'topup': the card order this payment tops up. */
    parentOrderId: text('parent_order_id'),
    /** leg 'card': the Provider issues the card at 0 and the face value is a second, top-up payment. */
    topupRequired: boolean('topup_required').notNull().default(false),
    /** leg 'card': top-up payments built for this card (a count only: there is no cap on top-ups). */
    topupAttempts: integer('topup_attempts').notNull().default(0),
    /** leg 'card', topupRequired: when the Provider issued the card (top-ups may be built from here on). */
    issuedAt: ts('issued_at'),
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
    index('orders_tx_hash_idx').on(t.txHash),
    index('orders_status_idx').on(t.status),
    index('orders_batch_idx').on(t.batchId),
    /** Receipt anchoring seals landed orders by landing time. */
    index('orders_landed_at_idx').on(t.landedAt),
    index('orders_parent_idx').on(t.parentOrderId),
    /** One open top-up payment per card order: an open, landed or reviewed top-up blocks a new one. */
    uniqueIndex('orders_one_open_topup_leg_uq')
      .on(t.parentOrderId)
      .where(sql`leg = 'topup' and status in ('built', 'landed', 'bridged', 'paid', 'review')`),
    check(
      'orders_leg_ck',
      sql`${t.leg} in ('card', 'topup') and (${t.leg} = 'card') = (${t.parentOrderId} is null)`,
    ),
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
    /** How the payment landed: `batch` (the signed calls: one atomic wallet batch or user operation, or a bulk
     * batch) or `contract` (KestrelCheckout.payWithPermit). Null until it lands. */
    payPath: text('pay_path', { enum: ['batch', 'contract'] }),
    submittedAt: ts('submitted_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('built_ops_pay_path_ck', sql`${t.payPath} in ('batch', 'contract')`),
    uniqueIndex('built_ops_one_open_per_order').on(t.orderId).where(sql`${t.open}`),
    uniqueIndex('built_ops_hash_uq').on(t.hash),
    index('built_ops_tx_hash_idx').on(t.txHash),
    index('built_ops_fee_tx_hash_idx').on(t.feeTxHash),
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

/**
 * The private card link of one card order. The recipient email waits encrypted (AES-256-GCM, bound to the order) until
 * the link is accepted by the mail service, or the order ends without a card; then it is cleared and only the hash on
 * the order stays. No card number, code or link is ever stored.
 */
export const cardLinks = pgTable(
  'card_links',
  {
    orderId: text('order_id')
      .primaryKey()
      .references(() => orders.id),
    emailEnc: text('email_enc'),
    attempts: integer('attempts').notNull().default(0),
    nextAt: ts('next_at').notNull().defaultNow(),
    sentAt: ts('sent_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('card_links_due_idx').on(t.nextAt).where(sql`email_enc is not null`)],
);

/** Card id, last 4 and status only. The recipient sees the card through its private link (card_links). */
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

// ---------------------------------------------------------------------------------------------------------------------
// Organizations (spec sections 4, 5 and 8, the orgs lane): orgs, members and their sign-in credentials, spending
// policies, approval requests and approvals, API keys, sessions, and the tables the bulk and webhook lane fills
// (webhook_endpoints, batches, batch_rows). No email of a member is required; recipient emails are only ever hashed.

export const MEMBER_ROLES = ['owner', 'approver', 'buyer', 'viewer', 'api'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const memberRole = pgEnum('member_role', MEMBER_ROLES);
export const credentialKind = pgEnum('credential_kind', ['passkey', 'wallet']);
export const BUDGET_PERIODS = ['day', 'week', 'month'] as const;
export const budgetPeriod = pgEnum('budget_period', BUDGET_PERIODS);
export const APPROVAL_STATUSES = ['pending', 'approved', 'used', 'refused', 'expired'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
export const approvalStatus = pgEnum('approval_status', APPROVAL_STATUSES);

export const orgs = pgTable('orgs', {
  /** org_ + 32 hex. */
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** The org's smart account (Kernel v3.1 passkey account) or Safe on Robinhood Chain, lower case; null until known. */
  accountAddress: text('account_address'),
  accountKind: text('account_kind', { enum: ['kernel', 'safe'] }),
  tier: text('tier').notNull().default('standard'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const orgMembers = pgTable(
  'org_members',
  {
    /** mem_ + 32 hex. */
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id),
    role: memberRole('role').notNull(),
    /** A label the owner chose (not an email). */
    label: text('label').notNull().default(''),
    /** A pending invite: sha256 of the one-time code; cleared when the invite is accepted. */
    inviteHash: text('invite_hash'),
    inviteExpiresAt: ts('invite_expires_at'),
    addedBy: text('added_by'),
    addedAt: ts('added_at').notNull().defaultNow(),
    removedAt: ts('removed_at'),
  },
  (t) => [index('org_members_org_idx').on(t.orgId), uniqueIndex('org_members_invite_uq').on(t.inviteHash)],
);

/** How a member signs: a passkey (P-256 public key) or a wallet address. The same passkey or wallet may sit in many orgs. */
export const memberCredentials = pgTable(
  'member_credentials',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id),
    memberId: text('member_id')
      .notNull()
      .references(() => orgMembers.id),
    kind: credentialKind('kind').notNull(),
    /** Passkey: the WebAuthn credential id (base64url) and the uncompressed P-256 key as two 32-byte hex words. */
    credentialId: text('credential_id'),
    pubX: text('pub_x'),
    pubY: text('pub_y'),
    rpId: text('rp_id'),
    /** Last seen signature counter (0 for authenticators that do not count). */
    counter: integer('counter').notNull().default(0),
    /** Passkey: the WebAuthn user handle (base64url of 32 random bytes) it was registered under (r1b-access-03). */
    userHandle: text('user_handle'),
    /** Wallet: lower case address. */
    walletAddress: text('wallet_address'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('member_credentials_org_passkey_uq').on(t.orgId, t.credentialId),
    uniqueIndex('member_credentials_org_wallet_uq').on(t.orgId, t.walletAddress),
    index('member_credentials_credential_idx').on(t.credentialId),
    index('member_credentials_wallet_idx').on(t.walletAddress),
    index('member_credentials_member_idx').on(t.memberId),
  ],
);

/** One spending policy per org. Null limits mean no limit of that kind; an org without a row may not buy (fail closed). */
export const orgPolicies = pgTable('org_policies', {
  orgId: text('org_id')
    .primaryKey()
    .references(() => orgs.id),
  /** Most one card may carry (face value, USD micros). */
  maxPerCardMicros: micros('max_per_card_micros'),
  budgetPeriod: budgetPeriod('budget_period'),
  /** Most the org may spend in one budget period (face value, USD micros, UTC periods). */
  budgetMicros: micros('budget_micros'),
  /** n of the n-of-m approval rule (m is the org's live owner and approver count); 0 means no approval needed. */
  approvalThreshold: integer('approval_threshold').notNull().default(0),
  /** Orders at or under this total need no approval; null means every order needs the n approvals. */
  approvalAboveMicros: micros('approval_above_micros'),
  /** Product ids and regions allowed; null means any. */
  allowedProducts: jsonb('allowed_products').$type<string[] | null>(),
  allowedRegions: jsonb('allowed_regions').$type<string[] | null>(),
  memoRequired: boolean('memo_required').notNull().default(false),
  costCenterRequired: boolean('cost_center_required').notNull().default(false),
  version: integer('version').notNull().default(0),
  updatedBy: text('updated_by'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** An order or batch waiting for approvers. subject_hash binds every approval to the exact proposal. */
export const approvalRequests = pgTable(
  'approval_requests',
  {
    /** apr_ + 32 hex. */
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id),
    kind: text('kind', { enum: ['order', 'batch'] }).notNull(),
    subjectHash: text('subject_hash').notNull(),
    requestedBy: text('requested_by')
      .notNull()
      .references(() => orgMembers.id),
    totalMicros: micros('total_micros').notNull(),
    threshold: integer('threshold').notNull(),
    status: approvalStatus('status').notNull().default('pending'),
    /** The proposal as shown to approvers (product, amount, memo, cost center; the recipient email only as a hash). */
    summary: jsonb('summary').notNull().default({}),
    batchId: text('batch_id'),
    /** Set when the approved request was spent on an order. */
    orderId: text('order_id'),
    usedAt: ts('used_at'),
    expiresAt: ts('expires_at').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('approval_requests_org_idx').on(t.orgId),
    uniqueIndex('approval_requests_order_uq').on(t.orderId),
  ],
);

/** One approval per approver per request: a passkey assertion (or wallet signature) over the request's challenge. */
export const approvals = pgTable(
  'approvals',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    requestId: text('request_id')
      .notNull()
      .references(() => approvalRequests.id),
    memberId: text('member_id')
      .notNull()
      .references(() => orgMembers.id),
    kind: credentialKind('kind').notNull(),
    /** The base64url challenge that was signed (derived from the request id and subject hash). */
    challenge: text('challenge').notNull(),
    /** Passkey credential id, or the wallet address. */
    signer: text('signer').notNull(),
    /** The signature as received: the WebAuthn assertion response, or { signature } for a wallet. */
    sig: jsonb('sig').notNull(),
    ts: ts('ts').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('approvals_request_member_uq').on(t.requestId, t.memberId)],
);

/** Org-scoped API keys. Only a sha256 of the key and its first characters are kept; the key is shown once. */
export const apiKeys = pgTable(
  'api_keys',
  {
    /** key_ + 32 hex. */
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id),
    /** The org member (role api) that acts for this key. */
    memberId: text('member_id')
      .notNull()
      .references(() => orgMembers.id),
    name: text('name').notNull().default(''),
    /** kst_ (sandbox: kst_test_) plus the first 8 characters of the secret: tells keys apart, never enough to use one. */
    prefix: text('prefix').notNull(),
    hash: text('hash').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    /** Requests per minute for this key. */
    rateLimit: integer('rate_limit').notNull(),
    createdBy: text('created_by'),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastUsedAt: ts('last_used_at'),
    revokedAt: ts('revoked_at'),
  },
  (t) => [
    uniqueIndex('api_keys_hash_uq').on(t.hash),
    index('api_keys_prefix_idx').on(t.prefix),
    index('api_keys_org_idx').on(t.orgId),
  ],
);

/** Sign-in sessions (passkey or wallet). Only the sha256 of the token is stored. */
export const authSessions = pgTable(
  'auth_sessions',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    tokenHash: text('token_hash').notNull(),
    kind: credentialKind('kind').notNull(),
    /** Passkey credential id or lower case wallet address. */
    principal: text('principal').notNull(),
    ipHash: text('ip_hash'),
    createdAt: ts('created_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('auth_sessions_token_uq').on(t.tokenHash),
    index('auth_sessions_expires_idx').on(t.expiresAt),
  ],
);

/** Outgoing webhooks (filled by the webhooks lane). The signing secret is kept encrypted; its hash finds duplicates. */
export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    /** whk_ + 32 hex. */
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id),
    url: text('url').notNull(),
    secretHash: text('secret_hash').notNull(),
    secretEnc: text('secret_enc').notNull(),
    events: jsonb('events').$type<string[]>().notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: ts('created_at').notNull().defaultNow(),
    /** Failed delivery attempts in a row (reset by any success); at 20 the endpoint is disabled. */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    disabledAt: ts('disabled_at'),
    /** 'owner' (disabled by a member or key) or 'failing' (20 failed attempts in a row). */
    disabledReason: text('disabled_reason'),
    secretRotatedAt: ts('secret_rotated_at'),
  },
  (t) => [index('webhook_endpoints_org_idx').on(t.orgId)],
);

export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'delivered', 'failed'] as const;

/**
 * One event for one endpoint. `body` is the exact JSON that is signed and sent (ids, statuses and last 4 only: never a
 * card number, an email or a name). Attempts are made one at a time per endpoint, oldest event first.
 */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    endpointId: text('endpoint_id')
      .notNull()
      .references(() => webhookEndpoints.id),
    orgId: text('org_id').notNull(),
    /** evt_ + 32 hex, the same for every endpoint that gets the event. */
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    body: text('body').notNull(),
    eventAt: ts('event_at').notNull(),
    status: text('status', { enum: WEBHOOK_DELIVERY_STATUSES }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    /** HTTP status of the last attempt (null: no answer). */
    lastCode: integer('last_code'),
    /** Short reason of the last failed attempt (timeout, blocked_address, http_500, ...). */
    lastError: text('last_error'),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    lastAttemptAt: ts('last_attempt_at'),
    deliveredAt: ts('delivered_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('webhook_deliveries_endpoint_event_uq').on(t.endpointId, t.eventId),
    index('webhook_deliveries_due_idx').on(t.status, t.nextAttemptAt),
    index('webhook_deliveries_endpoint_idx').on(t.endpointId, t.status, t.eventAt),
  ],
);

export const BATCH_STATUSES = [
  'building',
  'awaiting_approval',
  'awaiting_payment',
  'paid',
  'delivering',
  'completed',
  'partial',
  'failed',
] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

/**
 * A bulk CSV order (the bulk lane). `building` holds the validated rows (or the row report when some are invalid);
 * approval binds to the batch hash; ONE payment (one atomic wallet batch) pays every row; then each row is an order
 * (orders.batch_id) and the status rolls up from them. completed_at is set once, when batch.completed was emitted.
 */
export const batches = pgTable(
  'batches',
  {
    /** bat_ + 32 hex. */
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id),
    createdBy: text('created_by').references(() => orgMembers.id),
    csvHash: text('csv_hash').notNull(),
    rows: integer('rows').notNull().default(0),
    ok: integer('ok').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    totalMicros: micros('total_micros').notNull().default(sql`0`),
    status: text('status', { enum: BATCH_STATUSES }).notNull().default('building'),
    approvalRequestId: text('approval_request_id'),
    reportRef: text('report_ref'),
    /** The paying account (lower case) once the payment is built. */
    payer: text('payer'),
    /** Batch hash of the calls the payer signs (one per batch). */
    payHash: text('pay_hash'),
    /** The exact calls, as returned to the payer. */
    payCalls: jsonb('pay_calls'),
    /** Deposits plus the summed Kestrel fee, in USDG micros. */
    payTotal: units('pay_total'),
    payFee: units('pay_fee'),
    payLockedUntil: ts('pay_locked_until'),
    /** The one transaction (atomic batch or user operation bundle) that pays every row. */
    payTxHash: text('pay_tx_hash'),
    /** A one-row batch sent call by call (no atomic batching): the fee transaction; null otherwise. */
    payFeeTxHash: text('pay_fee_tx_hash'),
    paySubmittedAt: ts('pay_submitted_at'),
    completedAt: ts('completed_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('batches_org_idx').on(t.orgId),
    uniqueIndex('batches_org_csv_uq').on(t.orgId, t.csvHash),
    uniqueIndex('batches_pay_hash_uq').on(t.payHash),
    index('batches_pay_tx_hash_idx').on(t.payTxHash),
    index('batches_pay_fee_tx_hash_idx').on(t.payFeeTxHash),
  ],
);

/** One CSV row of a batch. The recipient email is only hashed here. */
export const batchRows = pgTable(
  'batch_rows',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    batchId: text('batch_id')
      .notNull()
      .references(() => batches.id),
    rowNo: integer('row_no').notNull(),
    emailHash: text('email_hash').notNull(),
    amountMicros: micros('amount_micros').notNull(),
    productId: text('product_id'),
    name: text('name'),
    memo: text('memo'),
    costCenter: text('cost_center'),
    /** The card region the row asked for (or the product's), as validated. */
    region: text('region'),
    /** The recipient email, AES-256-GCM under BATCH_EMAIL_KEY bound to (batch, row); cleared once the row's invoice
     * is created (the Provider then holds it, Kestrel keeps the hash only). */
    emailEnc: text('email_enc'),
    status: text('status', {
      enum: ['pending', 'invalid', 'invoiced', 'paid', 'fulfilled', 'failed', 'review', 'refunded'],
    })
      .notNull()
      .default('pending'),
    error: text('error'),
    orderId: text('order_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('batch_rows_batch_row_uq').on(t.batchId, t.rowNo),
    index('batch_rows_order_idx').on(t.orderId),
  ],
);

/** What an org order carries beyond the buyer path (orders.org_id holds the org). */
export const orgOrders = pgTable(
  'org_orders',
  {
    orderId: text('order_id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id),
    memberId: text('member_id')
      .notNull()
      .references(() => orgMembers.id),
    amountMicros: micros('amount_micros').notNull(),
    memo: text('memo'),
    costCenter: text('cost_center'),
    approvalRequestId: text('approval_request_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('org_orders_org_created_idx').on(t.orgId, t.createdAt)],
);

/**
 * Payment attribution (security review r1b-money-01..03): every on-chain log that pays for an order or a bulk batch,
 * claimed once. A deposit is the Relay depository's RelayErc20Deposit / RelayNativeDeposit log carrying the order's own
 * deposit id; a fee is the exact USDG Transfer to the fee Safe (log_index of that log), or for ETH the plain fee
 * transaction itself (log_index -1: a native transfer has no log). Written in the same database transaction as the
 * landed transition; the unique index makes a second credit of the same log impossible, across every order and batch.
 */
export const paymentClaims = pgTable(
  'payment_claims',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    chainId: integer('chain_id').notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    /**
     * deposit: the Relay deposit event; fee: the Kestrel fee transfer; funding (audit MON-04): the payer's USDG
     * Transfer that funded a deposit, so one Transfer funds one deposit across all orders, not only within one match.
     */
    kind: text('kind', { enum: ['deposit', 'fee', 'funding'] }).notNull(),
    /** The order the log pays (a deposit always has one; a bulk batch's one fee transfer has none). */
    orderId: text('order_id').references(() => orders.id),
    batchId: text('batch_id'),
    /** In the pay unit (USDG micros or wei). */
    amount: units('amount').notNull(),
    asset: text('asset', { enum: ['USDG', 'ETH'] }).notNull(),
    /** How the worker found it: a reported hash (hint), its own eth_getLogs search (logs), or the owner (owner). */
    source: text('source', { enum: ['hint', 'logs', 'owner'] }).notNull(),
    block: bigint('block', { mode: 'bigint' }).notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('payment_claims_kind_ck', sql`${t.kind} in ('deposit', 'fee', 'funding')`),
    check('payment_claims_owner_ck', sql`${t.orderId} is not null or ${t.batchId} is not null`),
    uniqueIndex('payment_claims_log_uq').on(t.chainId, t.txHash, t.logIndex),
    index('payment_claims_order_idx').on(t.orderId),
    index('payment_claims_batch_idx').on(t.batchId),
  ],
);

/**
 * Transaction hashes reported for an order or a batch (POST .../submitted). Hints only: the worker reads them first,
 * then searches the chain itself; a hint never blocks another one and never decides an outcome. `ours` marks a hint
 * whose transaction was seen from the payer or carrying the payer's logs (kept when the per-order cap evicts);
 * `dead` a hint that never showed up or carries nothing for the order.
 */
export const paymentHints = pgTable(
  'payment_hints',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    orderId: text('order_id').references(() => orders.id),
    batchId: text('batch_id'),
    txHash: text('tx_hash').notNull(),
    userOpHash: text('user_op_hash'),
    /**
     * Who reported it (audit MON-L3): a hash of the poster's network for the public checkout, the member for a batch,
     * '' when unknown. The hint window is per source, so junk from one source never pushes out another's hint.
     */
    source: text('source').notNull().default(''),
    state: text('state', { enum: ['new', 'ours', 'dead'] })
      .notNull()
      .default('new'),
    createdAt: ts('created_at').notNull().defaultNow(),
    checkedAt: ts('checked_at'),
  },
  (t) => [
    check('payment_hints_owner_ck', sql`${t.orderId} is not null or ${t.batchId} is not null`),
    uniqueIndex('payment_hints_order_tx_uq').on(t.orderId, t.source, t.txHash),
    uniqueIndex('payment_hints_batch_tx_uq').on(t.batchId, t.source, t.txHash),
    index('payment_hints_tx_idx').on(t.txHash),
  ],
);

/**
 * Security audit (r2-ops-01): every credential add or removal, every privileged owner action (API keys, members,
 * roles, policy) and every "sign out everywhere", with who did it and which credential confirmed it (the step-up).
 * Members and owners read their org's rows (GET /v1/orgs/:id/audit). Never holds a secret: credential ids and wallet
 * addresses are public identifiers, API keys appear by id only.
 */
export const AUTH_AUDIT_ACTIONS = [
  'credential.add',
  'credential.remove',
  'api_key.create',
  'api_key.revoke',
  'member.add',
  'member.role',
  'member.remove',
  'policy.set',
  'sessions.revoke_all',
  // r3-auth-01: webhook changes (owner sessions with a step-up, or a webhooks:write API key)
  'webhook.create',
  'webhook.disable',
  'webhook.rotate',
] as const;
export type AuthAuditAction = (typeof AUTH_AUDIT_ACTIONS)[number];

export const authAudit = pgTable(
  'auth_audit',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    /** Null for events that are not about one org (sign out everywhere). */
    orgId: text('org_id').references(() => orgs.id),
    /** The acting member in that org (null when the actor is not a member of it). */
    actorMemberId: text('actor_member_id'),
    /** passkey:<credential id> or wallet:<address> of the session that acted. */
    actorPrincipal: text('actor_principal').notNull(),
    action: text('action', { enum: AUTH_AUDIT_ACTIONS }).notNull(),
    targetMemberId: text('target_member_id'),
    /** The credential that confirmed the action (step-up), when one was required. */
    proofKind: credentialKind('proof_kind'),
    proofId: text('proof_id'),
    detail: jsonb('detail').notNull().default({}),
    ts: ts('ts').notNull().defaultNow(),
  },
  (t) => [
    index('auth_audit_org_ts_idx').on(t.orgId, t.ts),
    index('auth_audit_target_idx').on(t.targetMemberId),
  ],
);

// ---------------------------------------------------------------------------------------------------------------------
// Receipt anchoring (SECURITY.md "Receipt anchoring"): every landed order gets one leaf, sealed into exactly one hour;
// the hourly job anchors each sealed hour's root on ReceiptAnchor. Sealed rows are never edited: a late receipt goes
// into the next hour that is not sealed yet, so no receipt is ever left out and none is anchored twice.

export const RECEIPT_HOUR_STATUSES = ['sealed', 'anchored', 'mismatch'] as const;
export type ReceiptHourStatus = (typeof RECEIPT_HOUR_STATUSES)[number];

/** One row per sealed hour (hour = unix seconds / 3600, the ReceiptAnchor hour index). */
export const receiptHours = pgTable(
  'receipt_hours',
  {
    hour: bigint('hour', { mode: 'number' }).primaryKey(),
    /** The Merkle root of the hour's leaves; the zero root for an hour with none. */
    root: text('root').notNull(),
    leafCount: integer('leaf_count').notNull(),
    /** sealed (not on chain yet), anchored (the chain holds this root), mismatch (the chain holds another root). */
    status: text('status', { enum: RECEIPT_HOUR_STATUSES }).notNull().default('sealed'),
    /** The root last read from the chain for this hour (set when anchored or mismatched). */
    chainRoot: text('chain_root'),
    /** The job's anchor transaction: hash, nonce and signed bytes, stored before it is broadcast. Only these bytes
     * are ever sent again for the hour (receipts/anchor.ts); they hold no secret (a signed public transaction). */
    txHash: text('tx_hash'),
    txNonce: integer('tx_nonce'),
    txRaw: text('tx_raw'),
    txSentAt: ts('tx_sent_at'),
    sealedAt: ts('sealed_at').notNull().defaultNow(),
    anchoredAt: ts('anchored_at'),
    /** Last time the job read the chain root of this anchored hour back (owner supersedes show up as a mismatch). */
    verifiedAt: ts('verified_at'),
  },
  (t) => [
    check('receipt_hours_status_ck', sql`${t.status} in ('sealed', 'anchored', 'mismatch')`),
    index('receipt_hours_status_idx').on(t.status),
  ],
);

/** One leaf per landed order: the receipt fields as sealed and their leaf hash. The order id is unique: one hour. */
export const receiptLeaves = pgTable(
  'receipt_leaves',
  {
    orderId: text('order_id').primaryKey(),
    hour: bigint('hour', { mode: 'number' }).notNull(),
    leaf: text('leaf').notNull(),
    /** The leaf's fields (receipts/leaf.ts ReceiptFields), amounts as decimal strings. */
    fields: jsonb('fields').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('receipt_leaves_hour_idx').on(t.hour)],
);
