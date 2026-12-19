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
  ALERT_WEBHOOK_URL: z.string().default(''),

  // Verified on chain 2026-12-19 (research/rhc-facts-2026-12-19.md).
  USDG_ADDRESS: optionalAddress,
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

  TELEGRAM_BOT_TOKEN: z.string().default(''),
});

type Env = z.infer<typeof envSchema>;

const SECRET_KEYS = [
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
