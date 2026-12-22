import { config, secrets } from '../../config';
import { getRedis } from '../../lib/redis';
import { currentLane, laneWindows, takePermit } from '../../lib/upstream';
import { parseProviderJson, readLimited, record, sha256, signRequest } from './domain';
import { ProviderError } from './types';

export const IZIPAY_BASE_URL = 'https://izipay.me/api/v1';

// Signed HTTP client for the live Provider (ported from the earlier card project). Never reached in mock mode.

/** Injectable for tests; production uses the global fetch. */
export const httpSettings = {
  fetch: (input: string, init: RequestInit) => fetch(input, init),
  /** D7: izipay's one base URL for sandbox and live keys (the key prefix decides the mode). */
  baseUrl: () => config.PROVIDER_BASE_URL || IZIPAY_BASE_URL,
  apiKey: () => secrets.PROVIDER_API_KEY,
  apiSecret: () => secrets.PROVIDER_API_SECRET,
  liveWrites: () => config.PROVIDER_LIVE_WRITES,
  ratePerMin: () => config.PROVIDER_RATE_PER_MIN,
  /** Calls per minute only fulfilment (issue, status of paid orders) may use; public quotes stop below it. */
  fulfilReservePerMin: () => config.PROVIDER_FULFIL_RESERVE_PER_MIN,
  /** The `expiry` lane's own cap (expiring unpaid orders), inside the non-reserved part. */
  expiryPerMin: () => config.PROVIDER_EXPIRY_PER_MIN,
  /** r3-money-03: calls per minute only the expiry lane may use (public quotes stop below them). */
  expiryFloorPerMin: () => config.PROVIDER_EXPIRY_FLOOR_PER_MIN,
  /** LIM-03: one client's share of the public lane, in percent of its ceiling. */
  publicClientPct: () => config.PROVIDER_PUBLIC_CLIENT_PCT,
};

/** The Provider's per-minute budget split by lane (lib/upstream.ts). */
export const providerBudget = () => ({
  perMin: httpSettings.ratePerMin(),
  fulfilReserve: httpSettings.fulfilReservePerMin(),
  laneCaps: { expiry: httpSettings.expiryPerMin() },
  laneFloors: { expiry: httpSettings.expiryFloorPerMin() },
  publicClientPct: httpSettings.publicClientPct(),
});

const FORK_CHAIN_IDS: readonly number[] = [31337];
const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/** https only; plain http only to a loopback mock on a fork chain outside production. */
export function baseAllowed(base: URL, env: { nodeEnv: string; chainId: number }): boolean {
  if (base.protocol === 'https:') return true;
  return (
    base.protocol === 'http:' &&
    LOOPBACK.has(base.hostname) &&
    env.nodeEnv !== 'production' &&
    FORK_CHAIN_IDS.includes(env.chainId)
  );
}

/** Money-moving calls are refused before any I/O while live writes are off. */
export function assertWritesAllowed(): void {
  if (!httpSettings.liveWrites()) throw new ProviderError('not_sent', 'writes_off');
}

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const code = record(record(JSON.parse(await readLimited(response, 16 * 1024))).error).code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Codes where an earlier request with this key may still complete: never rejected, never re-keyed. */
const IN_FLIGHT_CODES = new Set(['DUPLICATE_REQUEST', 'PENDING_REVIEW', 'TOPUP_PENDING_REVIEW']);
/** izipay codes where it did not and will not act on this request (safe to refund the order). */
const REJECTED_CODES = new Set(['DAILY_LIMIT_REACHED', 'CARD_TYPE_UNAVAILABLE', 'CARD_NOT_READY']);

export async function providerRequest(
  method: 'GET' | 'POST',
  path: string,
  body = '',
  idempotencyKey?: string,
): Promise<unknown> {
  const apiKey = httpSettings.apiKey();
  const apiSecret = httpSettings.apiSecret();
  if (!apiKey || !apiSecret) throw new ProviderError('not_sent', 'unavailable', 'NO_API_KEY');
  let base: URL;
  try {
    base = new URL(httpSettings.baseUrl());
  } catch {
    // a setup problem, never "try again" like the Redis failures below
    throw new ProviderError('not_sent', 'invalid_response', 'BAD_BASE_URL');
  }
  const redis = getRedis();
  let url: string;
  let timestamp = '';
  let signature = '';
  try {
    if (!baseAllowed(base, { nodeEnv: config.NODE_ENV, chainId: config.CHAIN_ID }))
      throw new ProviderError('not_sent', 'invalid_response');
    const prefix = base.pathname.replace(/\/+$/, '');
    url = `${base.origin}${prefix}${path}`;
    // the budget is split by lane (lib/upstream.ts): a public quote flood never takes fulfilment's reserve
    if ((await redis.exists('provider:cooldown')) === 1) throw new ProviderError('not_sent', 'rate');
    const allowed = await takePermit(laneWindows('provider', currentLane(), providerBudget()));
    if (!allowed) throw new ProviderError('not_sent', 'rate');
    // a signature is never sent twice: an identical request in the same second waits for the next second
    for (let attempt = 0; ; attempt++) {
      timestamp = Math.floor(Date.now() / 1000).toString();
      signature = signRequest(apiSecret, timestamp, method, `${prefix}${path}`, body);
      if (await redis.set(`provider:signature:${sha256(signature)}`, '1', 'EX', 305, 'NX')) break;
      if (attempt >= 2) throw new ProviderError('not_sent', 'rate');
      await new Promise((r) => setTimeout(r, 1005 - (Date.now() % 1000)));
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('not_sent');
  }
  try {
    const response = await httpSettings.fetch(url, {
      method,
      body: method === 'POST' ? body : undefined,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'x-timestamp': timestamp,
        'x-signature': signature,
        ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
      },
      signal: AbortSignal.timeout(config.PROVIDER_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!response.ok) {
      const code = await errorCode(response);
      if (response.status === 429) {
        // izipay's cards-per-day cap is a business answer (nothing issued), not a per-minute throttle
        if (code === 'DAILY_LIMIT_REACHED') throw new ProviderError('rejected', 'rate', code);
        await redis.set('provider:cooldown', '1', 'EX', 60).catch(() => {});
        throw new ProviderError('unknown', 'rate', code);
      }
      if (code && IN_FLIGHT_CODES.has(code)) throw new ProviderError('unknown', 'unavailable', code);
      const rejected =
        [400, 401, 403, 404, 409, 422].includes(response.status) || (!!code && REJECTED_CODES.has(code));
      throw new ProviderError(
        rejected ? 'rejected' : 'unknown',
        response.status === 400 || response.status === 422 ? 'validation' : 'unavailable',
        code,
      );
    }
    const envelope = record(parseProviderJson(await readLimited(response)));
    if (envelope.success !== true || !('data' in envelope))
      throw new ProviderError('unknown', 'invalid_response');
    return envelope.data;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    // never include fetch causes, response text, request bytes or secrets in errors
    throw new ProviderError('unknown');
  }
}
