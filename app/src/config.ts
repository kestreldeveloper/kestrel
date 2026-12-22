import { z } from 'zod';

// Every environment read in the app lives in this file (check-layout fails on process.env elsewhere).
// Later todos add keys here, one block each.

const csv = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
const boolean = (defaultValue: boolean) =>
  z
    .enum(['true', 'false'])
    .default(String(defaultValue) as 'true' | 'false')
    .transform((value) => value === 'true');
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const optionalAddress = z.union([address, z.literal('')]).default('');
/** A chain id from a fixed allow list (anything else, such as another project's chain, is refused at boot). */
const chainId = (defaultId: number, allowed: readonly number[]) =>
  z.coerce
    .number()
    .int()
    .refine((id) => allowed.includes(id), { message: `chain id must be one of ${allowed.join(', ')}` })
    .default(defaultId);

/** One izipay cardholder email slot: its 1-based list position is the slot number. */

/** Robinhood Chain mainnet, testnet, local fork. */
export const ALLOWED_CHAIN_IDS = [4663, 46630, 31337] as const;

/** Provider sandbox and test keys by prefix (spec section 2): they never run in production. */
export const SANDBOX_KEY = /^(sk_test_|test_|sandbox_|mock_|[a-z]+_test_)/i;
/** The one chain the developer sandbox runs on. */
export const SANDBOX_CHAIN_ID = 46630;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  /**
   * `sandbox` marks the separate developer instance (own database, Redis db and env file): Robinhood Chain testnet, the
   * mock Provider, simulated payments. It is never a switch inside the live API: sandboxProblems() refuses the boot
   * unless every setting is a sandbox one.
   */
  KESTREL_ENV: z.enum(['live', 'sandbox']).default('live'),
  ROLE: z.enum(['api', 'worker', 'migrate']).default('api'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  /** Interface the API listens on (audit LIM-04): loopback, behind Caddy on the same host. */
  LISTEN_HOST: z.string().min(1).default('127.0.0.1'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1).default('postgres://localhost/kestrel_dev'),
  TEST_DATABASE_URL: z.string().default(''),
  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
  CORS_ORIGINS: csv,
  APP_VERSION: z.string().default('0.0.0'),

  // Chain: Robinhood Chain (D1). The public RPC keeps only about 10 minutes of state; RPC_URLS adds private ones.
  CHAIN_ID: chainId(4663, ALLOWED_CHAIN_IDS),
  RPC_URLS: csv,
  PUBLIC_RPC_URL: z.string().default('https://rpc.mainnet.chain.robinhood.com'),
  /** Behind Kestrel's own proxy only: trust X-Forwarded-For from it. */
  TRUST_PROXY: boolean(true),
  /** Browser origins allowed to call the public API (comma list, exact https origins). Empty: same origin only. */
  WEB_ORIGINS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .refine(
      (l) => l.every((o) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o) && o !== '*'),
      'WEB_ORIGINS: exact origins only',
    ),
  ALERT_WEBHOOK_URL: z.string().default(''),
  /** The worker touches this file every 30 s (kestrel-watch alerts when it goes quiet). Empty: no heartbeat. */
  WORKER_HEARTBEAT_FILE: z.string().default(''),
  /** Wind-down switch: while this file exists (or ORDERS_CLOSED=true), every order-creating route answers 503. */
  ORDERS_CLOSED_FILE: z.string().default('/etc/kestrel/ORDERS_CLOSED'),
  ORDERS_CLOSED: boolean(false),

  // Verified on chain 2026-12-19 (research/rhc-facts-2026-12-19.md).
  USDG_ADDRESS: address.default('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'),
  PERMIT2_ADDRESS: address.default('0x000000000022D473030F116dDEE9F6B43aC78BA3'),
  FEE_SAFE_ADDRESS: optionalAddress,
  /** KestrelCheckout on this chain. Set: USDG orders also offer the one-transaction permit path. Empty: batch only. */
  CHECKOUT_ADDRESS: optionalAddress,
  // Payment attribution (security review r1b-money-01..03): reported hashes are hints; the worker finds the payment.
  /** Blocks back from the head the worker searches for an order's Relay deposit (the public RPC keeps ~10 minutes). */
  PAYMENT_SCAN_BLOCKS: z.coerce.number().int().min(10).max(100_000).default(2400),
  /** Seconds after the order is built before the worker searches the chain itself (hints are read at once). */
  PAYMENT_SCAN_GRACE_SEC: z.coerce.number().int().min(0).max(3600).default(30),
  /** Live transaction hash hints kept per order or batch (the oldest unproven one is dropped past this). */
  PAYMENT_HINTS_MAX: z.coerce.number().int().min(1).max(20).default(5),
  /** Hint posts per order or batch per minute; past it the post is still accepted (202) but not stored. */
  PAYMENT_HINTS_PER_MIN: z.coerce.number().int().min(1).max(600).default(20),
  /** A hint with no transaction on chain after this many seconds is dead (never read again). */
  PAYMENT_HINT_DEAD_SEC: z.coerce.number().int().min(10).max(86_400).default(120),

  // Todo 02: card Provider (spec section 2). Mock until a Provider is chosen (BACKLOG C1).
  PROVIDER_MODE: z.enum(['mock', 'live']).default('mock'),
  /** Live only: money-moving calls (invoice, issue, cancel) are refused before any I/O while this is false. */
  PROVIDER_LIVE_WRITES: boolean(false),
  PROVIDER_BASE_URL: z.string().default(''),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
  /** Provider calls per minute (shared Redis budget, under the Provider's own limit). */
  PROVIDER_RATE_PER_MIN: z.coerce.number().int().min(1).max(600).default(24),
  PROVIDER_API_KEY: z.string().default(''),
  PROVIDER_API_SECRET: z.string().default(''),
  PROVIDER_WEBHOOK_SECRET: z.string().default(''),

  // D7: the live Provider is izipay (same account and setup as the earlier card project). PROVIDER_BASE_URL empty means
  // https://izipay.me/api/v1; PROVIDER_API_KEY is the izipay key (izpk_live_ or izpk_test_), PROVIDER_API_SECRET its
  // signing secret (izps_), PROVIDER_WEBHOOK_SECRET the webhook signing secret.
  /** Separates card state per izipay account (sandbox and live never share it). */
  IZIPAY_ACCOUNT_REF: z
    .string()
    .regex(/^[a-z0-9_-]{1,32}$/)
    .default('default'),
  /** izipay's cards-per-day account limit (live plan read 2026-12-21: 50); new invoices stop at it, per UTC day. */
  IZIPAY_DAILY_CARD_LIMIT: z.coerce.number().int().min(1).max(10_000).default(50),
  /** Percent of that day one client network (IPv4 address or IPv6 /64), and one IPv6 /48, may take. */
  IZIPAY_DAILY_SHARE_NET_PCT: z.coerce.number().int().min(1).max(100).default(10),
  IZIPAY_DAILY_SHARE_NET48_PCT: z.coerce.number().int().min(1).max(100).default(10),
  /** Percent of that day one organisation with a landed payment may take (instead of its network's share). */
  IZIPAY_DAILY_SHARE_PAID_ORG_PCT: z.coerce.number().int().min(1).max(100).default(50),
  /** Percent of that day kept for wallets and organisations that have paid before (0: none). */
  IZIPAY_DAILY_PAID_RESERVE_PCT: z.coerce.number().int().min(0).max(90).default(20),
  /** izipay card types sold as products; online types only (mastercard_applepay is closed, kept as an option). */
  IZIPAY_CARD_TYPES: csv,
  /** izipay issue fee per online card (10 USD). */
  IZIPAY_ISSUE_FEE_MICROS: z.coerce.bigint().min(0n).max(100_000_000n).default(10_000_000n),
  /** izipay top-up fee (fee_pct) in basis points (live plan read 2026-12-21: 2.5% top-up commission). */
  IZIPAY_TOPUP_FEE_BPS: z.coerce.number().int().min(0).max(2000).default(250),
  /** Largest card face value sold (USD micros). izipay's smallest top-up is 5 USD. */
  IZIPAY_MAX_CARD_MICROS: z.coerce.bigint().min(5_000_000n).max(10_000_000_000n).default(1_000_000_000n),

  // Todo 03: checkout (spec section 3). Relay is public, no key.
  RELAY_API_URL: z.string().url().default('https://api.relay.link'),
  /** Relay contracts the buyer's batch may call on 4663 (depository seen in a live quote 2026-12-19), lower case. */
  RELAY_ALLOWED_TARGETS: z
    .string()
    .default('0x4cd00e387622c35bddb9b4c962c136462338bc31')
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean),
    ),
  /** Kestrel fee in bps of the card face value (decide-first 8). */
  KESTREL_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(150),
  /** Most Relay may add above the Provider's price: flat (USD micros) plus bps of it; a dearer quote is refused. */
  RELAY_MAX_FEE_MICROS: z.coerce.bigint().nonnegative().default(2_000_000n),
  RELAY_MAX_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(100),
  /** Price lock (spec: 15 min). */
  PRICE_LOCK_SEC: z.coerce.number().int().min(60).max(3600).default(900),
  /** Never build a payment with less than this left on the Provider invoice (spec: 10 min). */
  MIN_INVOICE_LEFT_SEC: z.coerce.number().int().min(60).max(3600).default(600),
  /**
   * Two-step card Provider (izipay): an issued card stays open for top-ups with no deadline and no attempt cap; each
   * top-up is a separate payment by the card order's payer. Repeat top-ups (after the first, which loads the face value
   * the card was quoted and velocity-checked for) are capped per UTC day, in USD micros of the amount put on the card:
   * per payer wallet, per org (an org's cards together), and across everyone. Every top-up opened that day counts
   * toward them, the first ones too, except those that expired or were refunded. Defaults: 250 USD per payer and 5,000
   * USD in all per day; an org 5 times a payer.
   */
  CARD_TOPUP_PAYER_DAY_MICROS: z.coerce.bigint().positive().default(250_000_000n),
  CARD_TOPUP_ORG_DAY_MICROS: z.coerce.bigint().positive().default(1_250_000_000n),
  CARD_TOPUP_GLOBAL_DAY_MICROS: z.coerce.bigint().positive().default(5_000_000_000n),

  /** Chainlink ETH/USD on Robinhood Chain (8 decimals, no sequencer feed). */
  CHAINLINK_ETH_USD: address.default('0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9'),
  /** Refuse an ETH price older than this (fail closed). */
  ETH_PRICE_MAX_AGE_SEC: z.coerce.number().int().min(60).max(86_400).default(3_900),
  /** Chainlink and Relay may disagree on the ETH price by at most this before a re-quote (spec: 0.5%). */
  ETH_PRICE_MAX_DIFF_BPS: z.coerce.number().int().min(1).max(500).default(50),
  /** Relay API key: set, quotes use POST /quote/v3 (keyless /quote is throttled since 2026-12-11, retired 2027-02-23). */
  RELAY_API_KEY: z.string().default(''),

  // Fraud checks (spec section 7). Country lists are ISO 3166 alpha-2, upper case.
  /** The country database (DB-IP Lite, mmdb) the server provision installs. */
  GEOIP_DB_PATH: z.string().min(1).default('/var/lib/kestrel-geoip/dbip-country-lite.mmdb'),
  /** A database built longer ago than this is stale and the country check treats every request as unknown. */
  GEOIP_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(365).default(75),
  GEOIP_WARN_DAYS: z.coerce.number().int().min(1).max(364).default(21),
  /** An unknown country refuses a card. Unset: true in production, false elsewhere (spec: fail closed in production). */
  CARD_GEO_FAIL_CLOSED: z
    .enum(['', 'true', 'false'])
    .default('')
    .transform((v) => (v === '' ? null : v === 'true')),
  /** Card orders refused here, on top of the OFAC comprehensively sanctioned set; the Provider's region list adds more. */
  CARD_BLOCKED_COUNTRIES: z
    .string()
    .default('RU,BY')
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean),
    ),
  /** OFAC SDN list: older than this many days (from its last successful download, or the committed snapshot's date)
   * refuses new quotes while fail-closed is on. */
  SANCTIONS_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  /** A stale list refuses quotes. Unset: true in production, false elsewhere. */
  SANCTIONS_FAIL_CLOSED: z
    .enum(['', 'true', 'false'])
    .default('')
    .transform((v) => (v === '' ? null : v === 'true')),
  /** A downloaded list smaller than the loaded one by more than this percent is refused (and alerts) instead of loaded. */
  SANCTIONS_MAX_SHRINK_PCT: z.coerce.number().int().min(0).max(100).default(10),
  /** Velocity per buyer wallet, recipient email, and client IP, per rolling 24 h. */
  VELOCITY_CARDS_PER_DAY: z.coerce.number().int().min(1).max(10_000).default(10),
  VELOCITY_USD_PER_DAY: z.coerce.bigint().positive().default(2_000_000_000n),
  /** The same recipient email may get at most this many cards a day (batch anomaly, spec section 7). */
  VELOCITY_CARDS_PER_EMAIL_DAY: z.coerce.number().int().min(1).max(1000).default(3),

  TELEGRAM_BOT_TOKEN: z.string().default(''),

  // Organizations (spec section 4): sign-in, approvals, API keys.
  /** Exact browser origins where members sign with passkeys or wallets. Empty: passkey and wallet sign-in refuse. */
  AUTH_ORIGINS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .refine(
      (l) => l.every((o) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o)),
      'AUTH_ORIGINS: exact origins only',
    ),
  /** WebAuthn relying party id (the site's host name). Empty: passkey sign-in refuses. */
  WEBAUTHN_RP_ID: z.string().default(''),
  SESSION_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  /** An approval request not completed within this many hours expires. */
  APPROVAL_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(72),
  /** Requests per minute for a new API key, unless the owner sets another. */
  API_KEY_RATE_PER_MIN: z.coerce.number().int().min(1).max(6000).default(120),

  // Passkey smart accounts (Kernel v3.1 + WebAuthn validator, ERC-4337 v0.7). Off until a bundler is configured.
  ACCOUNTS_ENABLED: boolean(false),
  /** Verified on 4663 on 2026-12-19 (docs/research/chain-facts.md). Re-check with cast before using another chain. */
  ENTRYPOINT_ADDRESS: address.default('0x0000000071727De22E5E9d8BAf0edAc6f37da032'),
  KERNEL_FACTORY_ADDRESS: address.default('0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419'),
  WEBAUTHN_VALIDATOR_ADDRESS: address.default('0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69'),
  /** RIP-7212 P-256 precompile at 0x100 (live on 4663). False makes the validator verify in Solidity (local forks). */
  WEBAUTHN_USE_PRECOMPILE: boolean(true),
  /** Gas sponsorship (spec section 12: a few USD a day). Off unless switched on with a bundler that can sponsor. */
  SPONSOR_ENABLED: boolean(false),
  SPONSOR_DAILY_BUDGET_USD_MICROS: z.coerce.bigint().nonnegative().default(3_000_000n),
  SPONSOR_MAX_OP_USD_MICROS: z.coerce.bigint().nonnegative().default(250_000n),
  SPONSOR_PER_ORG_DAILY_OPS: z.coerce.number().int().min(0).max(1000).default(10),
  /** ERC-4337 bundler (and paymaster) JSON-RPC URL. It carries an API key, so it is a secret. */
  BUNDLER_URL: z.string().default(''),

  // Outgoing webhooks (spec section 5). The key encrypts each endpoint's signing secret (AES-256-GCM): 32 bytes as 64
  // hex characters or base64. Empty: endpoints cannot be created and nothing is delivered.
  WEBHOOK_SECRET_KEY: z
    .string()
    .default('')
    .refine(
      (v) =>
        v === '' ||
        /^[0-9a-fA-F]{64}$/.test(v) ||
        (/^[A-Za-z0-9+/_-]{43}=?$/.test(v) && Buffer.from(v, 'base64').length === 32),
      'WEBHOOK_SECRET_KEY: 32 bytes as hex or base64',
    ),

  // Bulk card batches (spec section 5). Recipient emails wait encrypted (AES-256-GCM) between upload and payment, then
  // are cleared; this is that key: 32 bytes as 64 hex characters or base64. Empty: bulk uploads are refused.
  BATCH_EMAIL_KEY: z
    .string()
    .default('')
    .refine(
      (v) =>
        v === '' ||
        /^[0-9a-fA-F]{64}$/.test(v) ||
        (/^[A-Za-z0-9+/_-]{43}=?$/.test(v) && Buffer.from(v, 'base64').length === 32),
      'BATCH_EMAIL_KEY: 32 bytes as hex or base64',
    ),
  // Private card link (delivery module): mail goes through Resend's HTTP API. Empty key or sender: nothing is sent, and
  // production refuses live card writes (a paid card nobody can open).
  MAIL_API_KEY: z.string().default(''),
  /** Sender on a domain verified with the mail service, for example `Kestrel <cards@example.com>`. */
  MAIL_FROM: z.string().max(200).default(''),
  /** The site the link opens, exact origin. */
  CARD_LINK_ORIGIN: z
    .string()
    .default('https://get-kestrel.com')
    .refine((v) => {
      try {
        const u = new URL(v);
        return u.origin === v && (u.protocol === 'https:' || u.hostname === 'localhost');
      } catch {
        return false;
      }
    }, 'CARD_LINK_ORIGIN: an exact https origin'),
  /** Most rows in one batch (one payment); 200 at most so the one wallet batch stays far under the gas limit. */
  BATCH_MAX_ROWS: z.coerce.number().int().min(1).max(200).default(200),

  // Velocity reservations and quote rate limits (review r1b area A). Every order-creating route reserves its cards and
  // USD on the wallet, email, network (IPv4 address or IPv6 /64) and organization windows before any upstream call.
  /** Cards and USD (micros) per client network per rolling 24 h (separate from the wallet limit). */
  VELOCITY_CARDS_PER_IP_DAY: z.coerce.number().int().min(1).max(10_000).default(20),
  VELOCITY_USD_PER_IP_DAY: z.coerce.bigint().positive().default(4_000_000_000n),
  /** USD (micros) per recipient email per rolling 24 h. */
  VELOCITY_USD_PER_EMAIL_DAY: z.coerce.bigint().positive().default(2_000_000_000n),
  /** Cards and USD (micros) per organization per rolling 24 h, set by Kestrel (an org cannot raise it). */
  VELOCITY_CARDS_PER_ORG_DAY: z.coerce.number().int().min(1).max(100_000).default(50),
  VELOCITY_USD_PER_ORG_DAY: z.coerce.bigint().positive().default(10_000_000_000n),
  /** A reservation that is neither committed (order built) nor released expires after this many seconds. */
  VELOCITY_HOLD_SEC: z.coerce.number().int().min(60).max(3600).default(600),
  /** Top-up quotes (one Relay quote each) per buyer wallet and per client network per rolling 24 h. */
  TOPUP_QUOTES_PER_BUYER_DAY: z.coerce.number().int().min(1).max(10_000).default(20),
  TOPUP_QUOTES_PER_IP_DAY: z.coerce.number().int().min(1).max(10_000).default(50),
  /** Requests per minute to the order-creating routes per client network, and per organization. 429 past it. */
  QUOTE_RATE_PER_IP_MIN: z.coerce.number().int().min(1).max(6000).default(10),
  QUOTE_RATE_PER_ORG_MIN: z.coerce.number().int().min(1).max(6000).default(30),
  // Review r2 (r2-money-01, r2-money-02).
  /** IPv6 second tier: every /64 of one /48 also counts in a /48 bucket at this many times the /64 limits. */
  IPV6_48_MULTIPLIER: z.coerce.number().int().min(1).max(1000).default(8),
  /** The longest an unpaid quote holds its buyer wallet's window (it ends at the invoice expiry, never later). */
  VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC: z.coerce.number().int().min(60).max(1800).default(1800),
  /** Built orders not yet paid, per rolling hour, for all public quotes together; past it 503 + Retry-After. */
  UNPAID_ORDERS_PER_HOUR: z.coerce.number().int().min(1).max(100_000).default(240),
  /** The same cap for org quotes and batch rows (a separate share, so a public flood never stops batches). */
  UNPAID_ORDERS_PER_HOUR_ORG: z.coerce.number().int().min(1).max(100_000).default(400),
  /** GET /v1/catalog is served from a server-side cache this many seconds old at most (0: no cache). */
  CATALOG_CACHE_SEC: z.coerce.number().int().min(0).max(3600).default(60),

  // Background-job isolation (review r1b area B). Three BullMQ queues with their own workers: money (advance, sweep,
  // Provider events, settlement), webhooks (emit, drain, sweep) and topups (status poller).
  WORKER_MONEY_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  WORKER_WEBHOOK_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  WORKER_TOPUP_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
  /** Provider calls per minute only fulfilment (issue, status of paid orders) may use; quotes stop below it. */
  PROVIDER_FULFIL_RESERVE_PER_MIN: z.coerce.number().int().min(0).max(600).default(8),
  /**
   * Provider calls per minute for expiring unpaid orders (the invoice-state read at expiry), outside the fulfilment
   * reserve. When none is left, the order expires on the invoice's own expiry plus PROVIDER_EXPIRY_NO_READ_GRACE_SEC.
   */
  PROVIDER_EXPIRY_PER_MIN: z.coerce.number().int().min(0).max(600).default(4),
  PROVIDER_EXPIRY_NO_READ_GRACE_SEC: z.coerce.number().int().min(0).max(7200).default(300),
  /** Relay calls per minute (all lanes), and the part of it only fulfilment may use. */
  RELAY_RATE_PER_MIN: z.coerce.number().int().min(1).max(6000).default(100),
  RELAY_FULFIL_RESERVE_PER_MIN: z.coerce.number().int().min(0).max(6000).default(40),
  /** Relay status reads per minute the top-up poller may make (inside the non-reserved part). */
  TOPUP_RELAY_CALLS_PER_MIN: z.coerce.number().int().min(1).max(6000).default(30),
  /** Wall time one top-up poll run may take before it stops (the rest wait for the next run, oldest due first). */
  TOPUP_TICK_BUDGET_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  /** One webhook delivery attempt gives up after this long; one slower than WEBHOOK_SLOW_MS counts toward disable. */
  WEBHOOK_DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30_000).default(5_000),
  WEBHOOK_SLOW_MS: z.coerce.number().int().min(100).max(30_000).default(2_500),
  /** One drain run stops after this many deliveries or this much wall time, then queues the next run. */
  WEBHOOK_DRAIN_MAX_DELIVERIES: z.coerce.number().int().min(1).max(100).default(10),
  WEBHOOK_DRAIN_BUDGET_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  /** Drains of one organization running at once (its other endpoints wait a moment). */
  WEBHOOK_ORG_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** After a failed attempt the endpoint is not tried again for this long (its other deliveries wait too). */
  WEBHOOK_ENDPOINT_BACKOFF_MS: z.coerce.number().int().min(1000).max(3_600_000).default(30_000),

  // Review r3 (velocity and limits): only a proven buyer's own payments touch its wallet window, and every global cap
  // is rationed per client. Shares are percent of UNPAID_ORDERS_PER_HOUR (public) or UNPAID_ORDERS_PER_HOUR_ORG (org).
  /** Unpaid public orders at once from one network (IPv4 address or IPv6 /64), and from one IPv6 /48. */
  UNPAID_SHARE_NET_PCT: z.coerce.number().int().min(1).max(100).default(10),
  UNPAID_SHARE_NET48_PCT: z.coerce.number().int().min(1).max(100).default(10),
  /** Unpaid org orders at once for one org with a landed payment, and for one org with none yet. */
  UNPAID_SHARE_ORG_PCT: z.coerce.number().int().min(1).max(100).default(25),
  UNPAID_SHARE_NEW_ORG_PCT: z.coerce.number().int().min(1).max(100).default(5),
  /** All orgs with no landed payment together (the rest of the org cap is always left to orgs that have paid). */
  UNPAID_NEW_ORG_POOL_PCT: z.coerce.number().int().min(1).max(100).default(20),
  /** Minutes of unpaid-quote holds one buyer wallet gives out per rolling 24 h, all quoters together (then: no hold). */
  VELOCITY_WALLET_HOLD_BUDGET_MIN: z.coerce.number().int().min(0).max(1440).default(60),
  /** Provider calls per minute kept for the expiry lane: public quotes stop this far below their own ceiling. */
  PROVIDER_EXPIRY_FLOOR_PER_MIN: z.coerce.number().int().min(0).max(600).default(2),
  /** Audit LIM-03: percent of the Provider public-lane ceiling one client network may use per minute (at least 1). */
  PROVIDER_PUBLIC_CLIENT_PCT: z.coerce.number().int().min(1).max(100).default(25),
  /** Upper bound on blocks per second, to size the final payment search over an order's whole life (measured ~8.4). */
  CHAIN_BLOCKS_PER_SEC_MAX: z.coerce.number().min(0.1).max(100).default(10),
  /** A failed Provider catalog call is remembered this long (the last good catalog is served meanwhile, if any). */
  CATALOG_FAIL_CACHE_SEC: z.coerce.number().int().min(0).max(600).default(10),
  /** GET /v1/catalog requests per minute per client network (IPv4 address or IPv6 /64). */
  CATALOG_RATE_PER_IP_MIN: z.coerce.number().int().min(1).max(6000).default(60),
  /** Self-serve org creations (POST /v1/orgs) per rolling day per network, and per IPv6 /48. */
  ORG_CREATE_PER_IP_DAY: z.coerce.number().int().min(1).max(10_000).default(5),
  ORG_CREATE_PER_48_DAY: z.coerce.number().int().min(1).max(10_000).default(20),
  /** Minutes of PUBLIC unpaid-quote holds one recipient email takes per rolling 24 h (after that: no hold). Audit LIM-01. */
  VELOCITY_EMAIL_HOLD_BUDGET_MIN: z.coerce.number().int().min(0).max(1440).default(60),

  // Receipt anchoring (SECURITY.md "Receipt anchoring"): the worker seals each finished hour's landed orders into a
  // Merkle root and anchors it on ReceiptAnchor. The anchorer key is an encrypted keystore (Web3 v3, what
  // `cast wallet new` writes) read from a file with its password in another file (both chmod 600, owned by the worker
  // user); no key or password is ever taken from the environment. Address empty: no anchoring and no monitor.
  // Keystore or password file empty: the job only watches (lag alerts, root checks) and sends nothing.
  RECEIPT_ANCHOR_ADDRESS: optionalAddress,
  ANCHORER_KEYSTORE_FILE: z.string().default(''),
  ANCHORER_PASSWORD_FILE: z.string().default(''),
  /** An hour is sealed only this long after it ends, so every order that landed in it is committed. */
  ANCHOR_LAG_SEC: z.coerce.number().int().min(60).max(3000).default(600),
  /** How often the worker runs the anchor job. */
  ANCHOR_EVERY_SEC: z.coerce.number().int().min(10).max(3600).default(60),
  /** Most hours anchored in one run (catch-up after downtime continues on the next run). */
  ANCHOR_MAX_HOURS_PER_RUN: z.coerce.number().int().min(1).max(168).default(24),
  /** Alert when the oldest finished hour has waited longer than this for its anchor. */
  ANCHOR_ALERT_LAG_SEC: z.coerce.number().int().min(600).max(86_400).default(7200),
  /** An anchor transaction still pending after this long is alerted on and rebroadcast as signed, never re-signed. */
  ANCHOR_TX_STUCK_SEC: z.coerce.number().int().min(60).max(3600).default(600),
  /** GET /v1/receipts/{orderId}/proof requests per minute per client network. */
  RECEIPT_PROOF_RATE_PER_IP_MIN: z.coerce.number().int().min(1).max(6000).default(60),
});

/**
 * Names that would carry the anchorer's key or password in the environment. Refused at boot: the key lives only in
 * the encrypted keystore file and its password only in the password file.
 */
export const FORBIDDEN_SECRET_ENV =
  /^(ANCHOR|ANCHORER|RECEIPT_ANCHOR)_.*(PRIVATE_?KEY|MNEMONIC|SEED|PASSWORD|PASSPHRASE)$/;

type Env = z.infer<typeof envSchema>;

const SECRET_KEYS = [
  'RELAY_API_KEY',
  'PROVIDER_API_KEY',
  'PROVIDER_API_SECRET',
  'PROVIDER_WEBHOOK_SECRET',
  'TELEGRAM_BOT_TOKEN',
  'BUNDLER_URL',
  'WEBHOOK_SECRET_KEY',
  'BATCH_EMAIL_KEY',
  'MAIL_API_KEY',
] as const;

type SecretKey = (typeof SECRET_KEYS)[number];
export type Secrets = Readonly<Pick<Env, SecretKey>>;
export type Config = Readonly<Omit<Env, SecretKey>>;

export class ConfigError extends Error {
  constructor(public readonly variables: string[]) {
    super(`Invalid backend configuration: ${variables.join(', ')}`);
  }
}

/** Drops a secret from process.env once its value has been captured (child processes and dumps then lack it). */
export function scrubSecretFromEnv(key: SecretKey): void {
  delete process.env[key];
}

/**
 * The settings that stop an instance marked KESTREL_ENV=sandbox from booting. Database and Redis are checked too: a
 * sandbox on the live database or on Redis db 0 (the live queues) would touch real orders.
 */
function sandboxProblems(e: Env): string[] {
  const bad: string[] = [];
  if (e.CHAIN_ID !== SANDBOX_CHAIN_ID) bad.push('CHAIN_ID');
  if (e.PROVIDER_MODE !== 'mock') bad.push('PROVIDER_MODE');
  if (e.PROVIDER_LIVE_WRITES) bad.push('PROVIDER_LIVE_WRITES');
  if (e.PROVIDER_API_KEY && !SANDBOX_KEY.test(e.PROVIDER_API_KEY)) bad.push('PROVIDER_API_KEY');
  // the mock Provider signs nothing, and a signing secret does not say which account it belongs to
  if (e.PROVIDER_API_SECRET) bad.push('PROVIDER_API_SECRET');
  // simulated orders are never anchored, and the sandbox holds no key
  if (e.RECEIPT_ANCHOR_ADDRESS) bad.push('RECEIPT_ANCHOR_ADDRESS');
  if (e.ANCHORER_KEYSTORE_FILE) bad.push('ANCHORER_KEYSTORE_FILE');
  const path = (url: string) => {
    try {
      return new URL(url).pathname.slice(1);
    } catch {
      return '';
    }
  };
  if (!/sandbox/.test(path(e.DATABASE_URL))) bad.push('DATABASE_URL');
  if (!/^[1-9]\d*$/.test(path(e.REDIS_URL))) bad.push('REDIS_URL');
  return bad;
}

/** Parses env and splits secrets from config. Throws ConfigError carrying variable names only. */
export function loadConfig(env: Record<string, string | undefined>): { config: Config; secrets: Secrets } {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError([...new Set(result.error.issues.map((i) => String(i.path[0] ?? 'environment')))]);
  }
  const parsed = result.data;
  const leaked = Object.keys(env).filter((k) => FORBIDDEN_SECRET_ENV.test(k) && env[k]);
  if (leaked.length) throw new ConfigError(leaked);
  if (parsed.KESTREL_ENV === 'sandbox') {
    const problems = sandboxProblems(parsed);
    if (problems.length) throw new ConfigError(['KESTREL_ENV', ...problems]);
  }
  // r3-money-01: a landed payment proves the buyer paid only through the fee, which must come from the buyer. With a
  // zero fee a stranger could pay a deposit naming any wallet and put a paid card on it, so production refuses it.
  if (parsed.NODE_ENV === 'production' && parsed.KESTREL_FEE_BPS === 0)
    throw new ConfigError(['KESTREL_FEE_BPS']);
  // a live card is worth nothing to its recipient without the emailed link
  if (parsed.NODE_ENV === 'production' && parsed.PROVIDER_LIVE_WRITES) {
    const missing = (['BATCH_EMAIL_KEY', 'MAIL_API_KEY', 'MAIL_FROM'] as const).filter((k) => !parsed[k]);
    if (missing.length) throw new ConfigError([...missing]);
  }
  const secrets = {} as Record<string, unknown>;
  const rest: Record<string, unknown> = { ...parsed };
  for (const key of SECRET_KEYS) {
    secrets[key] = parsed[key];
    delete rest[key];
  }
  return { config: Object.freeze(rest) as Config, secrets: Object.freeze(secrets) as Secrets };
}

function loadOrExit() {
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

const loaded = loadOrExit();
export const config: Config = loaded.config;
export const secrets: Secrets = loaded.secrets;
