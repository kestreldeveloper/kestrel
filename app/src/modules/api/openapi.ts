import type { Hono } from 'hono';
import { config } from '../../config';
import { isSandbox } from '../../lib/environment';
import type { Env } from '../../lib/http';

// Public API description (OpenAPI 3.1). The test in openapi.test.ts fails if a path here is not served, so the
// document cannot drift ahead of the code.

const str = { type: 'string' } as const;
const micros = {
  type: 'string',
  pattern: '^\\d+$',
  description: 'USD with 6 decimals, as a string',
} as const;
const address = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' } as const;
const call = {
  type: 'object',
  required: ['to', 'data', 'value'],
  properties: {
    to: address,
    data: { type: 'string' },
    value: { type: 'string' },
    chainId: { type: 'integer' },
  },
} as const;
const error = {
  description: 'Error',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: { error: { type: 'object', properties: { code: str, message: str } } },
      },
    },
  },
} as const;
const json = (schema: object) => ({ 'application/json': { schema } });

const hex32 = { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' } as const;
const units = { type: 'string', pattern: '^\\d+$' } as const;
/** KestrelCheckout path (USDG orders while the contract is configured): one permit signature, one transaction. */
const CheckoutContract = {
  type: 'object',
  description:
    'For wallets without atomic batching. Decode `call` against `order` and `permitTypedData` (decode before sign), ' +
    'sign `permitTypedData` (EIP-2612 USDG permit: owner = buyer, spender = `address`, value = deposit + fee), put ' +
    'v, r, s into `call` (zero in the template), send that one transaction, then POST its hash to /submitted.',
  required: ['address', 'order', 'orderHash', 'permitTypedData', 'call'],
  properties: {
    address,
    order: {
      type: 'object',
      properties: {
        orderId: hex32,
        relayRequestId: hex32,
        payer: address,
        depository: address,
        depositAmount: units,
        feeAmount: units,
        feeSafe: address,
        deadline: units,
      },
    },
    orderHash: hex32,
    permitTypedData: {
      type: 'object',
      properties: {
        domain: {
          type: 'object',
          properties: { name: str, version: str, chainId: { type: 'integer' }, verifyingContract: address },
        },
        types: { type: 'object' },
        primaryType: { const: 'Permit' },
        message: {
          type: 'object',
          properties: { owner: address, spender: address, value: units, nonce: units, deadline: units },
        },
      },
    },
    call,
  },
} as const;

const Order = {
  type: 'object',
  required: [
    'orderId',
    'status',
    'lockedUntil',
    'fees',
    'pay',
    'relayRequestId',
    'depositId',
    'batchHash',
    'calls',
  ],
  properties: {
    orderId: str,
    productId: str,
    status: str,
    lockedUntil: { type: 'string', format: 'date-time' },
    fees: {
      type: 'object',
      properties: {
        cardMicros: micros,
        providerFeeMicros: micros,
        relayFeeMicros: micros,
        kestrelFeeMicros: micros,
        totalMicros: micros,
        maxTotalMicros: micros,
      },
    },
    pay: {
      type: 'object',
      properties: { asset: { enum: ['USDG', 'ETH'] }, amount: str, decimals: { type: 'integer' } },
    },
    ethUsdPrice8: str,
    relayRequestId: str,
    depositId: hex32,
    batchHash: str,
    calls: { type: 'array', items: call },
    contract: CheckoutContract,
  },
} as const;

/** GET /v1/checkout/{id}: the order, or what is kept of it once its quote is gone. */
const StoredOrder = {
  ...Order,
  description:
    'With `quoteExpired: true` the answer is read from the order record: the quote is no longer kept (3 days), or the ' +
    'order is one card of a bulk batch, which is paid as a whole. It then cannot be paid from this answer: `calls` is ' +
    'empty, `contract`, `depositId` and `batchHash` are absent and `lockedUntil` is not in the future. `progress` ' +
    'still says where the order is and whether its card can be loaded. `expired`: no payment was found before the ' +
    'invoice ended. It does not prove that nothing was paid: a payment mined later (searched for 7 days, and whenever ' +
    'its hash is reported) moves the order to `review`, to be refunded; no card is issued for it.',
  required: Order.required.filter((k) => k !== 'depositId' && k !== 'batchHash'),
  properties: { ...Order.properties, quoteExpired: { type: 'boolean' }, progress: { type: 'object' } },
} as const;

const Product = {
  type: 'object',
  properties: {
    id: str,
    network: { enum: ['visa', 'mastercard'] },
    region: str,
    minUsdMicros: micros,
    maxUsdMicros: micros,
    feeBps: { type: 'integer' },
    feeFlatMicros: micros,
    loadFeeFlatMicros: {
      ...micros,
      description:
        'The part of feeFlatMicros that every load of the card pays; the rest is charged once, when the card is issued. Absent for a card that is issued with its balance.',
    },
    applePay: { type: 'boolean' },
    expiryMonths: {
      type: 'integer',
      description:
        'Usual months from issue to expiry, read on a live Visa and not confirmed for Mastercard. The date on the card is the one that counts.',
    },
    rules: {
      type: 'string',
      description: "The Provider's rules and bank fees for this card. Show them to the buyer before payment.",
    },
  },
} as const;

const Topup = {
  type: 'object',
  properties: {
    topupId: str,
    buyer: address,
    originChainId: { type: 'integer' },
    token: address,
    usdgMicros: micros,
    amountIn: str,
    decimals: { type: 'integer' },
    relayRequestId: str,
    depositId: hex32,
    batchHash: str,
    calls: { type: 'array', items: call },
  },
} as const;

// Organizations, sign-in and API keys. Org routes take a signed-in member (session cookie or
// `Authorization: Bearer kss_...`) or an org API key (`Authorization: Bearer kst_...`).
const obj = { type: 'object' } as const;
const pathId = (name: string) => ({ name, in: 'path', required: true, schema: str });
const orgId = pathId('id');
const ok = (description: string) => ({ description, content: json(obj) });
const body = (required: string[], properties: Record<string, unknown>) => ({
  required: true,
  content: json({ type: 'object', required, properties }),
});
const orgAuth = { '401': error, '403': error };
const credential = {
  description: 'A new passkey (`{ kind: "passkey", registration }`) or a signed wallet sign-in message',
  type: 'object',
} as const;
const orgOrder = {
  buyer: address,
  productId: str,
  amountUsd: str,
  recipientEmail: str,
  cardholderName: str,
  payWith: { enum: ['USDG', 'ETH'], default: 'USDG' },
  memo: str,
  costCenter: str,
} as const;

function orgPaths() {
  return {
    '/v1/auth/passkey/register-options': {
      post: {
        summary: 'WebAuthn options to create a passkey',
        responses: { '200': ok('Options'), '429': error, '503': error },
      },
    },
    '/v1/auth/passkey/login-options': {
      post: {
        summary: 'WebAuthn options to sign in with a passkey',
        responses: { '200': ok('Options'), '429': error, '503': error },
      },
    },
    '/v1/auth/passkey/login': {
      post: {
        summary: 'Sign in with a passkey',
        requestBody: body(['assertion'], { assertion: obj, bearer: { type: 'boolean' } }),
        responses: { '200': ok('Signed in'), '401': error, '429': error },
      },
    },
    '/v1/auth/wallet/nonce': {
      post: {
        summary: 'A single-use nonce for a wallet sign-in message',
        responses: { '200': ok('Nonce'), '429': error },
      },
    },
    '/v1/auth/wallet/login': {
      post: {
        summary: 'Sign in with a signed wallet message (EIP-4361)',
        requestBody: body(['message', 'signature'], {
          message: str,
          signature: str,
          bearer: { type: 'boolean' },
        }),
        responses: { '200': ok('Signed in'), '401': error, '429': error },
      },
    },
    '/v1/auth/logout': { post: { summary: 'End the session', responses: { '200': ok('Signed out') } } },
    '/v1/auth/session': {
      get: { summary: 'Who is signed in, and their organizations', responses: { '200': ok('Session') } },
    },
    '/v1/orgs': {
      post: {
        summary: 'Create an organization; the creator becomes its owner and is signed in',
        requestBody: body(['name', 'credential'], { name: str, credential, bearer: { type: 'boolean' } }),
        responses: { '201': ok('Organization'), '400': error, '401': error, '429': error },
      },
    },
    '/v1/orgs/{id}': {
      get: {
        summary: 'An organization',
        parameters: [orgId],
        responses: { '200': ok('Organization'), ...orgAuth },
      },
    },
    '/v1/orgs/{id}/members': {
      get: {
        summary: 'Members and their credentials',
        parameters: [orgId],
        responses: { '200': ok('Members'), ...orgAuth },
      },
      post: {
        summary: 'Add a member by wallet, or create a single-use invite code (owners)',
        parameters: [orgId],
        requestBody: body(['role'], {
          role: { enum: ['owner', 'approver', 'buyer', 'viewer'] },
          label: str,
          wallet: address,
        }),
        responses: { '201': ok('Member'), '409': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/members/{memberId}/role': {
      post: {
        summary: 'Change a member role (owners; the last owner stays)',
        parameters: [orgId, pathId('memberId')],
        requestBody: body(['role'], { role: { enum: ['owner', 'approver', 'buyer', 'viewer'] } }),
        responses: { '200': ok('Member'), '404': error, '409': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/members/{memberId}/remove': {
      post: {
        summary: 'Remove a member (owners; the last owner stays)',
        parameters: [orgId, pathId('memberId')],
        responses: { '200': ok('Removed'), '404': error, '409': error, ...orgAuth },
      },
    },
    '/v1/invites/accept': {
      post: {
        summary: 'Accept an invite code with a new passkey or a wallet signature',
        requestBody: body(['code', 'credential'], { code: str, credential, bearer: { type: 'boolean' } }),
        responses: { '200': ok('Member'), '400': error, '404': error, '429': error },
      },
    },
    '/v1/orgs/{id}/policy': {
      get: {
        summary: 'The spending policy and its version; 404 when the organization has none',
        parameters: [orgId],
        responses: { '200': ok('Policy'), '404': error, ...orgAuth },
      },
      post: {
        summary:
          'Replace the whole spending policy (owners). Amounts are USD strings; null means no limit, and a field left out is reset. Send expectedVersion (the version you read, null for none) to get 409 instead of overwriting a newer policy',
        parameters: [orgId],
        requestBody: body([], {
          maxPerCardUsd: str,
          budgetPeriod: { enum: ['day', 'week', 'month', null] },
          budgetUsd: str,
          approvalThreshold: { type: 'integer', minimum: 0 },
          approvalAboveUsd: str,
          allowedProducts: { type: ['array', 'null'], items: str },
          allowedRegions: { type: ['array', 'null'], items: str },
          memoRequired: { type: 'boolean' },
          costCenterRequired: { type: 'boolean' },
          expectedVersion: { type: ['integer', 'null'], minimum: 0 },
        }),
        responses: { '200': ok('Policy'), '400': error, '409': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/orders': {
      get: {
        summary: "The organization's orders, newest first",
        parameters: [
          orgId,
          { name: 'limit', in: 'query', schema: { type: 'integer' } },
          { name: 'before', in: 'query', schema: str },
        ],
        responses: {
          '200': {
            description: 'Orders',
            content: json({
              type: 'object',
              properties: {
                orders: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      orderId: str,
                      status: str,
                      productId: str,
                      amountMicros: micros,
                      totalMicros: { ...micros, description: "This order's own payment, loads not included" },
                      loadPaidMicros: {
                        ...micros,
                        description:
                          "Total of the card's paid load payments (refunded ones left out); 0 when it has none",
                      },
                      payWith: { enum: ['USDG', 'ETH'] },
                      memberId: str,
                      memo: { type: ['string', 'null'] },
                      costCenter: { type: ['string', 'null'] },
                      approvalRequestId: { type: ['string', 'null'] },
                      createdAt: { type: 'string', format: 'date-time' },
                    },
                  },
                },
              },
            }),
          },
          ...orgAuth,
        },
      },
    },
    '/v1/orgs/{id}/checkout/quote': {
      post: {
        summary: 'Build a card order for the organization, checked against its policy and approvals',
        parameters: [orgId],
        requestBody: body(['buyer', 'productId', 'amountUsd', 'recipientEmail'], {
          ...orgOrder,
          approvalRequestId: str,
        }),
        responses: {
          '201': { description: 'Order built', content: json(Order) },
          '400': error,
          '409': error,
          ...orgAuth,
        },
      },
    },
    '/v1/orgs/{id}/approvals': {
      get: {
        summary: 'Open approval requests, newest first (up to 50): waiting, or approved and not spent yet',
        parameters: [orgId],
        responses: { '200': ok('Open requests'), ...orgAuth },
      },
      post: {
        summary: 'Check an order against the policy; opens an approval request when approvals are needed',
        parameters: [orgId],
        requestBody: body(['buyer', 'productId', 'amountUsd', 'recipientEmail'], orgOrder),
        responses: { '200': ok('Allowed'), '201': ok('Approval request'), '400': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/approvals/{requestId}': {
      get: {
        summary: 'An approval request, with the challenge approvers sign',
        parameters: [orgId, pathId('requestId')],
        responses: { '200': ok('Approval request'), '404': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/approvals/{requestId}/options': {
      post: {
        summary: "WebAuthn options whose challenge is this request's approval challenge",
        parameters: [orgId, pathId('requestId')],
        responses: { '200': ok('Options'), '404': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/approvals/{requestId}/approve': {
      post: {
        summary: 'Approve with a passkey assertion or a wallet signature over the approval message',
        parameters: [orgId, pathId('requestId')],
        requestBody: { required: true, content: json(obj) },
        responses: { '200': ok('Approval status'), '400': error, '404': error, '409': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/api-keys': {
      get: {
        summary: 'API keys (prefix only)',
        parameters: [orgId],
        responses: { '200': ok('Keys'), ...orgAuth },
      },
      post: {
        summary: 'Create an API key; the key is shown once',
        parameters: [orgId],
        requestBody: body(['name', 'scopes'], {
          name: str,
          scopes: {
            type: 'array',
            items: {
              enum: ['orders:read', 'orders:write', 'batches:write', 'webhooks:write', 'ledger:read'],
            },
          },
          rateLimitPerMin: { type: 'integer' },
        }),
        responses: { '201': ok('Key'), '400': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/api-keys/{keyId}/revoke': {
      post: {
        summary: 'Revoke an API key at once',
        parameters: [orgId, pathId('keyId')],
        responses: { '200': ok('Revoked key'), '404': error, ...orgAuth },
      },
    },
    ...webhookPaths(),
    ...batchPaths(),
  };
}

// Bulk card batches: upload a CSV (or JSON rows), get a report per row, ask for approval over the batch hash, then pay
// every row with ONE atomic wallet batch (an approve per Relay depository, one deposit per row, one summed fee).
const BatchView = {
  type: 'object',
  properties: {
    batchId: { type: 'string', pattern: '^bat_[0-9a-f]{32}$' },
    status: {
      enum: [
        'building',
        'awaiting_approval',
        'awaiting_payment',
        'paid',
        'delivering',
        'completed',
        'partial',
        'failed',
      ],
    },
    rows: { type: 'integer' },
    ok: { type: 'integer' },
    failed: { type: 'integer' },
    totalUsd: str,
    totalMicros: micros,
    csvHash: str,
    approvalRequestId: { type: ['string', 'null'] },
    payer: { type: ['string', 'null'] },
    payTxHash: { type: ['string', 'null'] },
    payLockedUntil: { type: ['string', 'null'], format: 'date-time' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
    completedAt: {
      type: ['string', 'null'],
      format: 'date-time',
      description:
        'When every card first had its final state and `batch.completed` was sent (once). If a payment is found after ' +
        'the cards expired, `status` is `delivering` again while they are in review, and this time stays.',
    },
  },
} as const;
const RowReport = {
  type: 'object',
  required: ['row', 'ok', 'reason'],
  properties: { row: { type: 'integer' }, ok: { type: 'boolean' }, reason: { type: ['string', 'null'] } },
} as const;
const BatchPayment = {
  type: 'object',
  description:
    'One payment for the whole batch. Decode every call (decodeBulkBatch) before the signature: each deposit must ' +
    'match its row (deposit id and amount) and the fee must be the summed fee. Send the calls as ONE atomic batch.',
  properties: {
    batchId: str,
    payer: address,
    lockedUntil: { type: 'integer', description: 'Unix ms; pay before this' },
    batchHash: hex32,
    calls: { type: 'array', items: call },
    total: units,
    fee: units,
    cardMicros: units,
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          row: { type: 'integer' },
          orderId: str,
          productId: str,
          amountMicros: units,
          depositId: hex32,
          amountIn: units,
          kestrelFeeMicros: units,
          providerFeeMicros: units,
        },
      },
    },
  },
} as const;

/** Cards a day one buyer gets: their share of the Provider's day (izipay-daily.ts), or our own limit when lower. */
const dayShare = (pct: number, own: number) =>
  Math.min(own, Math.max(1, Math.floor((config.IZIPAY_DAILY_CARD_LIMIT * pct) / 100)));

function batchPaths() {
  const batchId = pathId('batchId');
  const csvColumns = 'Columns: product, amount (USD), recipient_email, memo?, cost_center?, region?';
  return {
    '/v1/orgs/{id}/batches': {
      post: {
        summary: 'Upload a bulk batch (CSV or JSON rows, at most 200 rows and 256 KB); every row is checked',
        description:
          `${csvColumns}. Strict RFC 4180 CSV. A buyer or owner, or an API key with batches:write. ` +
          'Re-uploading the same rows while the batch is building refreshes its report. Accepts Idempotency-Key. ' +
          `Daily limits apply when it is paid: ${config.VELOCITY_CARDS_PER_DAY} cards and ` +
          `${config.VELOCITY_USD_PER_DAY / 1_000_000n} USD per paying wallet, ${config.VELOCITY_CARDS_PER_EMAIL_DAY} ` +
          `cards per recipient email, ${dayShare(config.IZIPAY_DAILY_SHARE_NET_PCT, config.VELOCITY_CARDS_PER_IP_DAY)} per ` +
          'network for a first order and ' +
          `${dayShare(config.IZIPAY_DAILY_SHARE_PAID_ORG_PCT, config.VELOCITY_CARDS_PER_ORG_DAY)} for an organization ` +
          `that has paid before. The Provider issues at most ${config.IZIPAY_DAILY_CARD_LIMIT} cards a day in all.`,
        parameters: [orgId],
        requestBody: {
          required: true,
          content: {
            'text/csv': { schema: str },
            'application/json': {
              schema: {
                oneOf: [
                  { type: 'object', required: ['csv'], properties: { csv: str } },
                  { type: 'object', required: ['rows'], properties: { rows: { type: 'array', items: obj } } },
                ],
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'The batch and a report per row',
            content: json({
              type: 'object',
              properties: { batch: BatchView, report: { type: 'array', items: RowReport } },
            }),
          },
          '400': error,
          '409': error,
          '503': error,
          ...orgAuth,
        },
      },
      get: {
        summary: 'Bulk batches of the organization, newest first',
        parameters: [
          orgId,
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
          { name: 'before', in: 'query', schema: { type: 'string', format: 'date-time' } },
        ],
        responses: {
          '200': {
            description: 'Batches',
            content: json({ type: 'object', properties: { batches: { type: 'array', items: BatchView } } }),
          },
          ...orgAuth,
        },
      },
    },
    '/v1/orgs/{id}/batches/{batchId}': {
      get: {
        summary: 'One batch with the status of every row, and its payment once built',
        parameters: [orgId, batchId],
        responses: {
          '200': {
            description: 'Batch, rows and payment',
            content: json({
              type: 'object',
              properties: {
                batch: BatchView,
                rows: { type: 'array', items: obj },
                payment: { oneOf: [BatchPayment, { type: 'null' }] },
              },
            }),
          },
          '404': error,
          ...orgAuth,
        },
      },
    },
    '/v1/orgs/{id}/batches/{batchId}/report.csv': {
      get: {
        summary:
          'Report as CSV: row, product, amount, status, reason, last4, support id (never card numbers or codes)',
        description:
          "Cells starting with = + - @ tab or CR are prefixed with ' so spreadsheets show them as text.",
        parameters: [orgId, batchId],
        responses: {
          '200': { description: 'CSV', content: { 'text/csv': { schema: str } } },
          '404': error,
          ...orgAuth,
        },
      },
    },
    '/v1/orgs/{id}/batches/{batchId}/approval': {
      post: {
        summary:
          "Run the org's policy on the whole batch: allowed, or an n-of-m approval request over the batch hash",
        parameters: [orgId, batchId],
        responses: {
          '200': ok('Allowed: pay next'),
          '202': ok('Approval request created (approvers use /v1/orgs/{id}/approvals/{requestId}/approve)'),
          '403': error,
          '409': error,
          '401': error,
        },
      },
    },
    '/v1/orgs/{id}/batches/{batchId}/pay': {
      post: {
        summary:
          'Build the ONE payment for the batch (atomic wallet batch); a wallet without batching pays 1 row only',
        parameters: [orgId, batchId],
        requestBody: body(['buyer', 'atomic'], { buyer: address, atomic: { type: 'boolean' } }),
        responses: {
          '200': { description: 'The payment to decode and sign', content: json(BatchPayment) },
          '400': error,
          '409': error,
          '502': error,
          '503': error,
          ...orgAuth,
        },
      },
    },
    '/v1/orgs/{id}/batches/{batchId}/submitted': {
      post: {
        summary:
          'Report the transaction that paid the batch (a hint): every row is found and checked on chain by its own ' +
          'deposit id, whether or not the hint is right. Any well-formed hint is accepted and never blocks another.',
        parameters: [orgId, batchId],
        requestBody: body(['txHash'], {
          txHash: hex32,
          feeTxHash: { ...hex32, description: 'Only for a 1-row batch sent call by call' },
        }),
        responses: {
          '202': ok(
            'Accepted as a hint (`stored` true only when every hash is kept; false: no row is waiting or expired, over the ' +
              'per-minute budget, or not kept)',
          ),
          '400': error,
          '404': error,
          '409': error,
          ...orgAuth,
        },
      },
    },
  };
}

// Outgoing webhooks (spec section 5). Managed by an org owner (signed in) or an API key with `webhooks:write`.
const WEBHOOK_EVENT_TYPES = [
  'card.delivered',
  'card.activated',
  'card.failed',
  'batch.completed',
  'order.paid',
  'order.review',
] as const;
const Webhook = {
  type: 'object',
  properties: {
    webhookId: str,
    url: str,
    events: { type: 'array', items: { enum: WEBHOOK_EVENT_TYPES } },
    active: { type: 'boolean' },
    disabledReason: { type: ['string', 'null'], enum: ['owner', 'failing', null] },
    disabledAt: { type: ['string', 'null'], format: 'date-time' },
    consecutiveFailures: { type: 'integer' },
    createdAt: { type: 'string', format: 'date-time' },
    secretRotatedAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;
const WebhookWithSecret = {
  ...Webhook,
  properties: {
    ...Webhook.properties,
    secret: {
      type: 'string',
      pattern: '^whsec_',
      description: 'The signing secret. Shown only in this answer.',
    },
    notice: str,
  },
} as const;
const webhookHeaders = {
  'kestrel-signature': {
    description:
      't=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + raw body)>. Reject t more than 300 s off.',
    required: true,
    schema: str,
  },
  'kestrel-event-id': {
    description: 'The event id (evt_...); the same on every retry.',
    required: true,
    schema: str,
  },
} as const;

function webhookEvent(type: string, data: object, description: string) {
  return {
    post: {
      summary: type,
      description:
        `${description} POSTed as JSON to every active endpoint subscribed to ${type}, one at a time per endpoint, ` +
        'oldest event first; a 2xx within 10 s is success. Up to 8 attempts over about 24 hours; redirects are not ' +
        'followed. Ids, statuses and last 4 only: never a card number, an email or a name.',
      parameters: Object.entries(webhookHeaders).map(([name, h]) => ({ name, in: 'header', ...h })),
      requestBody: {
        required: true,
        content: json({
          type: 'object',
          required: ['id', 'type', 'created', 'data'],
          properties: {
            id: { type: 'string', pattern: '^evt_[0-9a-f]{32}$' },
            type: { const: type },
            created: { type: 'integer', description: 'Unix seconds when the event happened' },
            data,
          },
        }),
      },
      responses: { '200': { description: 'Any 2xx acknowledges the event' } },
    },
  };
}

const orderEventData = (status: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: ['orderId', 'status'],
  properties: { orderId: str, status: { const: status }, ...extra },
});
const cardEventData = (status: string) => ({
  type: 'object',
  required: ['orderId', 'status', 'cardId'],
  properties: { orderId: str, status: { const: status }, cardId: str, last4: str, supportId: str },
});

/** OpenAPI 3.1 `webhooks`: the events Kestrel sends. */
export function webhookEvents() {
  return {
    'order.paid': webhookEvent(
      'order.paid',
      orderEventData('paid'),
      'The card Provider was paid for the order.',
    ),
    'order.review': webhookEvent(
      'order.review',
      orderEventData('review', { supportId: str }),
      'The order needs a person (do not pay again); quote the support id.',
    ),
    'card.delivered': webhookEvent('card.delivered', cardEventData('delivered'), 'The card was emailed.'),
    'card.activated': webhookEvent(
      'card.activated',
      cardEventData('activated'),
      'The Provider reported that the card is active. The current Provider does not report activation, so this event is not sent.',
    ),
    'card.failed': webhookEvent(
      'card.failed',
      cardEventData('failed'),
      'The card could not be issued or delivered.',
    ),
    'batch.completed': webhookEvent(
      'batch.completed',
      {
        type: 'object',
        required: ['batchId', 'status', 'rows', 'ok', 'failed'],
        properties: {
          batchId: str,
          status: str,
          rows: { type: 'integer' },
          ok: { type: 'integer' },
          failed: { type: 'integer' },
        },
      },
      'Every row of a bulk batch reached a final state.',
    ),
  };
}

function webhookPaths() {
  const hookId = pathId('hookId');
  return {
    '/v1/orgs/{id}/webhooks': {
      get: {
        summary: 'Webhook endpoints (no secrets)',
        parameters: [orgId],
        responses: {
          '200': {
            description: 'Endpoints',
            content: json({ type: 'object', properties: { webhooks: { type: 'array', items: Webhook } } }),
          },
          ...orgAuth,
        },
      },
      post: {
        summary: 'Add a webhook endpoint; the signing secret is shown once',
        description:
          'https on port 443 only, no user name or password in the URL, and the host must resolve to public ' +
          'addresses only (checked again before every delivery). 409 when the server has no webhook signing key.',
        parameters: [orgId],
        requestBody: body(['url', 'events'], {
          url: { type: 'string', format: 'uri' },
          events: { type: 'array', minItems: 1, items: { enum: WEBHOOK_EVENT_TYPES } },
        }),
        responses: {
          '201': { description: 'Endpoint and its secret', content: json(WebhookWithSecret) },
          '400': error,
          '409': error,
          ...orgAuth,
        },
      },
    },
    '/v1/orgs/{id}/webhooks/{hookId}/disable': {
      post: {
        summary: 'Disable an endpoint; deliveries still waiting are dropped',
        parameters: [orgId, hookId],
        responses: { '200': { description: 'Endpoint', content: json(Webhook) }, '404': error, ...orgAuth },
      },
    },
    '/v1/orgs/{id}/webhooks/{hookId}/rotate': {
      post: {
        summary: 'Replace the signing secret; the new one is shown once and the old one stops at once',
        parameters: [orgId, hookId],
        responses: {
          '200': { description: 'Endpoint and its new secret', content: json(WebhookWithSecret) },
          '404': error,
          '409': error,
          ...orgAuth,
        },
      },
    },
  };
}

/** Served by the sandbox only, so documented by the sandbox only. */
function sandboxPaths() {
  const view = {
    type: 'object',
    properties: {
      orderId: str,
      simulated: { const: true },
      status: { type: 'string', enum: ['built', 'bridged', 'paid', 'fulfilled', 'review', 'expired'] },
      productId: str,
      fees: { type: 'object' },
      invoiceExpiresAt: { type: 'string', format: 'date-time' },
      card: { type: ['object', 'null'], properties: { status: str, last4: { type: ['string', 'null'] } } },
      reviewReason: { type: ['string', 'null'] },
      supportId: { type: ['string', 'null'] },
      createdAt: { type: 'string', format: 'date-time' },
    },
  };
  const id = [{ name: 'id', in: 'path', required: true, schema: str }];
  return {
    '/v1/sandbox/keys': {
      post: {
        summary:
          'A new test organization and its first API key, with every scope. No sign-up; the key is shown once',
        security: [],
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['name'],
            additionalProperties: false,
            properties: { name: { type: 'string', minLength: 1, maxLength: 80 } },
          }),
        },
        responses: {
          '201': {
            description: 'The key; Kestrel keeps only its hash',
            content: json({
              type: 'object',
              properties: { orgId: str, key: str, keyId: str, scopes: { type: 'array', items: str } },
            }),
          },
          '400': error,
          '429': error,
        },
      },
    },
    '/v1/sandbox/orders': {
      post: {
        summary:
          'Create a simulated order (sandbox key with orders:write); policy, budget and approvals apply',
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['buyer', 'productId', 'amountUsd', 'recipientEmail'],
            properties: {
              buyer: address,
              productId: str,
              amountUsd: { type: 'string', pattern: '^\\d{1,6}(\\.\\d{1,2})?$' },
              recipientEmail: { type: 'string', description: 'Kept as a hash only. Nothing is sent to it.' },
              memo: str,
              costCenter: str,
              approvalRequestId: str,
            },
          }),
        },
        responses: {
          '201': { description: 'Order built; it has no calls to sign', content: json(view) },
          '400': error,
          '401': error,
          '403': error,
          '409': error,
        },
      },
    },
    '/v1/sandbox/orders/{id}': {
      get: {
        summary: 'A simulated order (orders:read)',
        parameters: id,
        responses: { '200': { description: 'Order', content: json(view) }, '401': error, '404': error },
      },
    },
    '/v1/sandbox/orders/{id}/move': {
      post: {
        summary: 'Move a simulated order one step (orders:write); its webhooks are sent as on the live API',
        description:
          'pay: the payment arrives and the card is issued (order.paid). deliver: the card is delivered ' +
          '(card.delivered). fail: before pay, the order goes to review (order.review); after it, the card fails ' +
          '(card.failed).',
        parameters: id,
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['step'],
            properties: { step: { enum: ['pay', 'deliver', 'fail'] } },
          }),
        },
        responses: {
          '200': { description: 'Order after the step', content: json(view) },
          '401': error,
          '404': error,
          '409': error,
        },
      },
    },
  };
}

/** The OpenAPI 3.1 document of the public API (openapi.test.ts checks every path in it is served). */
export function openApiDocument() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Kestrel API',
      version: config.APP_VERSION,
      description:
        'Prepaid Visa and Mastercard cards paid in USDG or ETH on Robinhood Chain. The buyer signs every payment; ' +
        'Kestrel never holds the card price. Decode the returned calls before asking for a signature.\n\n' +
        'API keys: a live key starts with kst_ and works only on the live server. A sandbox key starts with kst_test_ ' +
        'and works only on the sandbox server, which has its own organizations and keys: get one with POST /v1/sandbox/keys. ' +
        'Each server answers 401 to the other kind. GET /health says which one you reached (environment: live or ' +
        'sandbox).\n\n' +
        'The sandbox runs on Robinhood Chain testnet (46630) with a mock card Provider. No money moves and no card is ' +
        'real. The routes that return calls to sign answer 409 there, because no payment route serves testnet; create ' +
        'an order with POST /v1/sandbox/orders and move it with POST /v1/sandbox/orders/{id}/move (steps pay, deliver ' +
        'and fail). The openapi.json served by the sandbox documents them.',
    },
    servers: [
      {
        url: 'https://api.get-kestrel.com',
        description: 'Live: Robinhood Chain (4663), real cards and payments',
      },
      {
        url: 'https://sandbox-api.get-kestrel.com',
        description: 'Sandbox: Robinhood Chain testnet (46630), mock Provider, kst_test_ keys only',
      },
    ],
    paths: {
      '/health': { get: { summary: 'Service health', responses: { '200': { description: 'OK' } } } },
      '/v1/catalog': {
        get: {
          summary: 'Card products with their rules and bank fees, the Kestrel fee and the ways to pay',
          responses: {
            '200': {
              description: 'Catalog',
              content: json({
                type: 'object',
                properties: { products: { type: 'array', items: Product } },
              }),
            },
          },
        },
      },
      '/v1/checkout/quote': {
        post: {
          summary: 'Price a card and build the calls the buyer signs',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['buyer', 'productId', 'amountUsd', 'recipientEmail'],
              properties: {
                buyer: address,
                productId: str,
                amountUsd: { type: 'string', pattern: '^\\d{1,6}(\\.\\d{1,2})?$' },
                recipientEmail: str,
                cardholderName: str,
                payWith: { enum: ['USDG', 'ETH'], default: 'USDG' },
              },
            }),
          },
          responses: {
            '201': { description: 'Order built', content: json(Order) },
            '400': error,
            '409': error,
            '503': error,
          },
        },
      },
      '/v1/checkout/{id}': {
        get: {
          summary: 'An order',
          parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
          responses: { '200': { description: 'Order', content: json(StoredOrder) }, '404': error },
        },
      },
      '/v1/card-link/code': {
        post: {
          summary:
            "Email a 6-digit code to a card's recipient. The link in their email carries the order id and the token; " +
            'the answer is the same whether or not the address matches.',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['orderId', 'token', 'email'],
              properties: { orderId: str, token: str, email: str },
            }),
          },
          responses: { '202': { description: 'Accepted' }, '400': error, '429': error },
        },
      },
      '/v1/card-link/open': {
        post: {
          summary: 'Exchange the emailed code (10 minutes, 5 tries) for a 15-minute session on one card',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['orderId', 'token', 'code'],
              properties: { orderId: str, token: str, code: str },
            }),
          },
          responses: {
            '200': {
              description: 'Session',
              content: json({
                type: 'object',
                required: ['session', 'expiresInSec', 'card'],
                properties: {
                  session: str,
                  expiresInSec: { type: 'integer' },
                  card: {
                    type: 'object',
                    properties: { productId: str, last4: { ...str, nullable: true }, amountMicros: units },
                  },
                },
              }),
            },
            '400': error,
            '401': error,
            '429': error,
          },
        },
      },
      '/v1/card-link/details': {
        post: {
          summary: 'The card, read from the Provider for this answer only; never stored, logged or cached',
          requestBody: {
            required: true,
            content: json({ type: 'object', required: ['session'], properties: { session: str } }),
          },
          responses: {
            '200': {
              description: 'Card details',
              content: json({
                type: 'object',
                required: ['number', 'expMonth', 'expYear', 'cvv'],
                properties: { number: str, expMonth: str, expYear: str, cvv: str },
              }),
            },
            '401': error,
            '429': error,
          },
        },
      },
      '/v1/receipts/{orderId}/proof': {
        get: {
          summary:
            "Merkle proof of a landed order's receipt in its hourly root on ReceiptAnchor. Check it yourself: " +
            'rebuild the leaf from `receipt` (encoding kestrel.receipt.v1, SECURITY.md), fold `proof` and compare ' +
            'with ReceiptAnchor.rootOf(hour) on chain (SDK: verifyReceiptOnChain). `pending`: landed, its hour not ' +
            'sealed yet; `sealed`: not in the safe block yet; `anchored`: the safe block holds `root`; `mismatch`: ' +
            'the chain holds another root (being corrected by the owner).',
          parameters: [{ name: 'orderId', in: 'path', required: true, schema: str }],
          responses: {
            '200': {
              description: 'Receipt proof',
              content: json({
                type: 'object',
                required: ['orderId', 'status', 'chainId', 'anchor', 'hour', 'anchored'],
                properties: {
                  orderId: str,
                  status: { enum: ['pending', 'sealed', 'anchored', 'mismatch'] },
                  chainId: { type: 'integer' },
                  anchor: { ...address, nullable: true },
                  version: { enum: ['kestrel.receipt.v1'] },
                  hour: { type: 'integer', nullable: true },
                  hourStart: str,
                  receipt: {
                    type: 'object',
                    properties: {
                      chainId: { type: 'integer' },
                      orderId: str,
                      payer: address,
                      payWith: { enum: ['USDG', 'ETH'] },
                      amountIn: units,
                      fee: units,
                      relayRequestId: hex32,
                      txHash: hex32,
                      landedAt: { type: 'integer' },
                    },
                  },
                  leaf: hex32,
                  proof: { type: 'array', items: hex32 },
                  root: hex32,
                  leafCount: { type: 'integer' },
                  anchored: { type: 'boolean' },
                  anchorTx: { ...hex32, nullable: true },
                },
              }),
            },
            '404': error,
            '429': error,
          },
        },
      },
      '/v1/topup/quote': {
        post: {
          summary:
            'Move USDC from Base, Arbitrum or Ethereum, or USDT from BNB Chain, into USDG on Robinhood Chain',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['buyer', 'originChainId', 'amountUsd'],
              properties: { buyer: address, originChainId: { enum: [1, 56, 8453, 42161] }, amountUsd: str },
            }),
          },
          responses: {
            '201': { description: 'Top-up built', content: json(Topup) },
            '400': error,
            '503': error,
          },
        },
      },
      '/v1/checkout/{id}/submitted': {
        post: {
          summary:
            'Report the payment transaction(s) as hints: one hash for a batch, or the deposit and fee hashes. The ' +
            "server finds the order's own payment on chain by its deposit id; a hint only says where to look first. " +
            'Any well-formed hint is accepted (202), never blocks a later one, and cannot change the outcome. An expired ' +
            'order is checked at once: its own payment, mined late, moves it to review for a refund.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['txHashes'],
                  properties: {
                    txHashes: { type: 'array', items: str, minItems: 1, maxItems: 2 },
                    userOpHash: str,
                  },
                },
              },
            },
          },
          responses: {
            '202': {
              description:
                'Accepted; `stored` is true only when every reported hash is kept (false: the order is not waiting or expired, ' +
                'over the budget, or not kept). The network that asked for the quote has its own budget and reserved ' +
                'hint slots (MON-L3).',
            },
            '404': { description: 'No such order' },
            '409': { description: 'The order is one row of a bulk batch (report on the batch)' },
          },
        },
      },
      '/v1/ledger': {
        get: {
          summary:
            "The caller's ledger statement for a period (double entry, USD micros as strings), as JSON or CSV",
          description:
            'Needs an API key that may read the ledger. `to` given as a day includes that whole day. CSV columns keep ' +
            'their order: id, ts, org_id, order_id, entry_ref, account, debit_micros, credit_micros, asset, ' +
            'asset_amount, chain, cost_center (totals: account, opening_micros, debit_micros, credit_micros, ' +
            'closing_micros).',
          parameters: [
            {
              name: 'from',
              in: 'query',
              schema: str,
              description: 'YYYY-MM-DD or a time with a zone; default the first day of this month (UTC)',
            },
            {
              name: 'to',
              in: 'query',
              schema: str,
              description: 'YYYY-MM-DD (inclusive) or a time; default now',
            },
            { name: 'format', in: 'query', schema: { enum: ['json', 'csv'], default: 'json' } },
            { name: 'part', in: 'query', schema: { enum: ['entries', 'totals'], default: 'entries' } },
          ],
          responses: {
            '200': {
              description: 'Statement',
              content: {
                ...json({
                  type: 'object',
                  properties: {
                    orgId: { type: ['string', 'null'] },
                    from: str,
                    to: str,
                    columns: { type: 'array', items: str },
                    rows: { type: 'array', items: { type: 'object' } },
                    totals: { type: 'array', items: { type: 'object' } },
                  },
                }),
                'text/csv': { schema: str },
              },
            },
            '400': error,
            '401': error,
          },
        },
      },
      '/v1/topup/{id}': {
        get: {
          summary: 'A top-up',
          parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
          responses: { '200': { description: 'Top-up', content: json(Topup) }, '404': error },
        },
      },
      ...orgPaths(),
      ...(isSandbox() ? sandboxPaths() : {}),
    },
    webhooks: webhookEvents(),
  };
}

/** Mounts GET /v1/openapi.json, which serves `openApiDocument()`. */
export function apiDocs(app: Hono<Env>): void {
  app.get('/v1/openapi.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json(openApiDocument());
  });
}
