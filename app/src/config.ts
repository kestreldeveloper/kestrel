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

/** Robinhood Chain mainnet, testnet, local fork. */
export const ALLOWED_CHAIN_IDS = [4663, 46630, 31337] as const;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  ROLE: z.enum(['api', 'worker', 'migrate']).default('api'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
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

  // Verified on chain 2026-12-19 (research/rhc-facts-2026-12-19.md).
  USDG_ADDRESS: address.default('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'),
  PERMIT2_ADDRESS: address.default('0x000000000022D473030F116dDEE9F6B43aC78BA3'),
  FEE_SAFE_ADDRESS: optionalAddress,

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
  /** Velocity per buyer wallet, recipient email, and client IP, per rolling 24 h. */
  VELOCITY_CARDS_PER_DAY: z.coerce.number().int().min(1).max(10_000).default(10),
  VELOCITY_USD_PER_DAY: z.coerce.bigint().positive().default(2_000_000_000n),
  /** The same recipient email may get at most this many cards a day (batch anomaly, spec section 7). */
  VELOCITY_CARDS_PER_EMAIL_DAY: z.coerce.number().int().min(1).max(1000).default(3),

  TELEGRAM_BOT_TOKEN: z.string().default(''),
});

type Env = z.infer<typeof envSchema>;

const SECRET_KEYS = [
  'RELAY_API_KEY',
  'PROVIDER_API_KEY',
  'PROVIDER_API_SECRET',
  'PROVIDER_WEBHOOK_SECRET',
  'TELEGRAM_BOT_TOKEN',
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

/** Parses env and splits secrets from config. Throws ConfigError carrying variable names only. */
export function loadConfig(env: Record<string, string | undefined>): { config: Config; secrets: Secrets } {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError([...new Set(result.error.issues.map((i) => String(i.path[0] ?? 'environment')))]);
  }
  const parsed = result.data;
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
