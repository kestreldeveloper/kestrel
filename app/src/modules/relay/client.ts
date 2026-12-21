import { z } from 'zod';
import { config, secrets } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { currentLane, laneWindows, takePermit } from '../../lib/upstream';

// Relay client (ported from the earlier card project), cut to Kestrel's use: an EXACT_OUTPUT quote that pays a
// Provider invoice from the buyer's USDG on Robinhood Chain, and the request status. Public API, no key.

const Currency = z.object({ amount: z.string().regex(/^\d+$/) }).passthrough();
const Item = z.object({
  /** Where Relay says to poll this step's status (`/intents/status?requestId=...`); the guard binds it. */
  check: z.object({ endpoint: z.string() }).passthrough().optional(),
  data: z
    .object({
      to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
      data: z.string().regex(/^0x[0-9a-fA-F]*$/),
      value: z.string().regex(/^\d+$/).default('0'),
      chainId: z.number().int(),
    })
    .passthrough(),
});
const Step = z
  .object({ id: z.string(), kind: z.string(), items: z.array(Item).min(1), requestId: z.string().optional() })
  .passthrough();
export const RelayQuoteResponse = z
  .object({
    steps: z.array(Step).min(1),
    details: z
      .object({ recipient: z.string().optional(), currencyIn: Currency, currencyOut: Currency })
      .passthrough(),
    protocol: z.unknown().optional(),
  })
  .passthrough();
export type RelayQuote = z.infer<typeof RelayQuoteResponse>;

/** The Relay budget per rolling minute (lib/upstream.ts): fulfilment keeps a reserve public quotes cannot use. */
export const relayBudget = {
  perMin: () => config.RELAY_RATE_PER_MIN,
  fulfilReserve: () => config.RELAY_FULFIL_RESERVE_PER_MIN,
  topupsPerMin: () => config.TOPUP_RELAY_CALLS_PER_MIN,
};

/**
 * Every Relay request takes one permit for the lane it runs in. A refused one never leaves the process: the caller
 * sees a 429, which every Relay caller already handles (a quote says "try again", a status read is 'unknown'). The
 * top-up poller takes its permits itself before each status read (orders/topups.ts), so its lane is not metered twice.
 */
async function budgetedFetch(input: string, init?: RequestInit): Promise<Response> {
  const lane = currentLane();
  if (lane !== 'topups') {
    let ok = false;
    try {
      ok = await takePermit(
        laneWindows('relay', lane, {
          perMin: relayBudget.perMin(),
          fulfilReserve: relayBudget.fulfilReserve(),
        }),
      );
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'relay budget unreadable');
    }
    if (!ok) return new Response('{"message":"kestrel relay budget"}', { status: 429 });
  }
  return relayDeps.transport(input, init);
}

/** Injectable for tests: `transport` is the raw HTTP call, `fetch` the budgeted one every caller uses. */
export const relayDeps = {
  transport: (input: string, init?: RequestInit) => fetch(input, init),
  fetch: budgetedFetch,
};

/** Relay's protocol chain names (checked live 2026-12-19). */
export const RELAY_CHAIN_NAMES: Record<number, string> = {
  4663: 'robinhood',
  56: 'bnb',
  8453: 'base',
  42161: 'arbitrum',
  1: 'ethereum',
};

/** The zero address is Relay's id for a chain's native coin (ETH on Robinhood Chain). */
export const NATIVE = '0x0000000000000000000000000000000000000000';

/**
 * POST /quote/v3 moved each step's single transaction from `steps[].items[].data` to `steps[].data` and the request
 * id to the top level (Relay migration guide, read 2026-12-19). Normalise to one shape; anything else fails the parse.
 */
export function normaliseQuote(body: unknown): unknown {
  if (!body || typeof body !== 'object') return body;
  const b = body as { requestId?: unknown; steps?: unknown };
  if (!Array.isArray(b.steps)) return body;
  return {
    ...b,
    steps: b.steps.map((s: Record<string, unknown>) =>
      Array.isArray(s.items) || !s.data
        ? { ...s, requestId: s.requestId ?? b.requestId }
        : { ...s, items: [{ data: s.data }], requestId: s.requestId ?? b.requestId },
    ),
  };
}

/** EXACT_OUTPUT: exactly `outUnits` of `destCurrency` on `destChainId` to `recipient`, paid from `user`. */
export async function quoteRelay(p: {
  user: string;
  recipient: string;
  originChainId: number;
  originCurrency: string;
  destChainId: number;
  destCurrency: string;
  outUnits: bigint;
}): Promise<RelayQuote> {
  const key = secrets.RELAY_API_KEY;
  let res: Response;
  try {
    res = await relayDeps.fetch(`${config.RELAY_API_URL}${key ? '/quote/v3' : '/quote'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
      body: JSON.stringify({
        user: p.user,
        recipient: p.recipient,
        refundTo: p.user,
        originChainId: p.originChainId,
        destinationChainId: p.destChainId,
        originCurrency: p.originCurrency,
        destinationCurrency: p.destCurrency,
        amount: p.outUnits.toString(),
        tradeType: 'EXACT_OUTPUT',
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay is unreachable.');
  }
  const body = await res.json().catch(() => null);
  if (res.status === 429)
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Too many quotes right now. Please try again in a minute.');
  if (!res.ok) throw new AppError('UPSTREAM_UNAVAILABLE', `Relay quote failed (${res.status}).`);
  const parsed = RelayQuoteResponse.safeParse(normaliseQuote(body));
  if (!parsed.success) throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay quote has an unexpected shape.');
  return parsed.data;
}

/** Pay a Provider invoice from USDG (or ETH) on Robinhood Chain. */
export function quoteInvoicePay(p: {
  user: string;
  recipient: string;
  destChainId: number;
  destCurrency: string;
  outUnits: bigint;
  payWith?: 'USDG' | 'ETH';
}): Promise<RelayQuote> {
  return quoteRelay({
    ...p,
    originChainId: config.CHAIN_ID === 31337 ? 4663 : config.CHAIN_ID,
    originCurrency: p.payWith === 'ETH' ? NATIVE : config.USDG_ADDRESS,
  });
}

/** The Relay request id of a quote (every step carries the same one), or null. */
export function quoteRequestId(q: RelayQuote): string | null {
  const ids = new Set(q.steps.map((s) => s.requestId).filter((x): x is string => typeof x === 'string'));
  if (ids.size !== 1) return null;
  const [id] = [...ids];
  return id && /^0x[0-9a-fA-F]{64}$/.test(id) ? id.toLowerCase() : null;
}

export type RelayRequestState = 'waiting' | 'pending' | 'success' | 'refund' | 'failure' | 'unknown';

/** GET /intents/status/v3. Any read failure is 'unknown' (the caller keeps polling). */
export async function relayRequestStatus(requestId: string): Promise<RelayRequestState> {
  try {
    const res = await relayDeps.fetch(
      `${config.RELAY_API_URL}/intents/status/v3?requestId=${encodeURIComponent(requestId)}`,
      { method: 'GET', signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return 'unknown';
    const status = String(((await res.json()) as { status?: unknown })?.status ?? '').toLowerCase();
    if (status === 'success') return 'success';
    if (status === 'refund' || status === 'refunded') return 'refund';
    if (status === 'failure' || status === 'failed') return 'failure';
    if (status === 'waiting') return 'waiting';
    if (status === 'pending' || status === 'submitted' || status === 'delayed') return 'pending';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
