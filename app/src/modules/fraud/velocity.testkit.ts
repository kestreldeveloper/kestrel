// Test support for the velocity regression and property tests (review r1b area A): the app with the mock Provider,
// a stubbed Relay, call counters on every upstream call, and org and batch helpers. Never imported by app code.
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { getDb } from '../../db/client';
import { getRedis } from '../../lib/redis';
import { softAuthenticator } from '../accounts/testkit';
import { authSettings } from '../auth/service';
import { withStepUp } from '../auth/stepup.testkit';
import { batchKeySettings } from '../batches/crypto';
import { depositoryAbi } from '../checkout/guard';
import { checkoutSettings } from '../checkout/service';
import { getProvider, ProviderError } from '../provider';
import { type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';

export const ORIGIN = 'http://localhost:3000';
const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
export const FEE_SAFE = '0x3333333333333333333333333333333333333333';

/** The live Relay quote rebuilt for another buyer, recipient and amount, with its own request id. */
export function quoteFor(p: {
  buyer: string;
  recipient: string;
  outUnits: bigint;
  amountIn: bigint;
}): RelayQuote {
  // biome-ignore lint/suspicious/noExplicitAny: fixture surgery
  const q = RelayQuoteResponse.parse(structuredClone(fixture)) as RelayQuote & { protocol: { v2: any } };
  const v2 = q.protocol.v2;
  const rid = `0x${randomBytes(32).toString('hex')}`;
  v2.orderId = rid;
  // a real quote names one request id everywhere: top level, each step and each step's status check (r1b-money-04)
  (q as { requestId?: string }).requestId = rid;
  for (const s of q.steps) {
    s.requestId = rid;
    for (const it of s.items) {
      const check = (it as { check?: { endpoint: string } }).check;
      if (check) check.endpoint = `/intents/status?requestId=${rid}`;
    }
  }
  q.details.recipient = p.recipient;
  q.details.currencyIn.amount = p.amountIn.toString();
  q.details.currencyOut.amount = p.outUnits.toString();
  v2.paymentDetails.amount = p.amountIn.toString();
  v2.orderData.inputs[0].payment.amount = p.amountIn.toString();
  for (const r of v2.orderData.inputs[0].refunds)
    r.recipient = r.chainId === 'robinhood' ? p.buyer : p.recipient;
  v2.orderData.output.payments[0].recipient = p.recipient;
  v2.orderData.output.payments[0].minimumAmount = p.outUnits.toString();
  const [approve, deposit] = q.steps.map((s) => s.items[0]?.data);
  if (!approve || !deposit) throw new Error('fixture shape');
  approve.data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [DEPOSITORY, p.amountIn],
  });
  deposit.data = encodeFunctionData({
    abi: depositoryAbi,
    functionName: 'depositErc20',
    args: [p.buyer as Hex, USDG as Hex, p.amountIn, rid as Hex],
  });
  return q;
}

/** Upstream call counters and failure switches (the property test flips the switches at random). */
export const upstream = {
  providerQuotes: 0,
  invoices: 0,
  relayQuotes: 0,
  /** Return true to make that call fail. */
  failQuote: (): boolean => false,
  failInvoice: (): boolean => false,
  failRelay: (): boolean => false,
  /** Milliseconds each Relay quote takes (the race window between check and record). */
  relayDelayMs: 0,
  reset() {
    this.providerQuotes = 0;
    this.invoices = 0;
    this.relayQuotes = 0;
    this.failQuote = () => false;
    this.failInvoice = () => false;
    this.failRelay = () => false;
    this.relayDelayMs = 0;
  },
};

const provider = getProvider();
const realQuote = provider.quote.bind(provider);
const realInvoice = provider.createInvoice.bind(provider);
const realFetch = relayDeps.fetch;
const real = {
  feeSafe: checkoutSettings.feeSafe,
  batchKey: batchKeySettings.key,
  origins: authSettings.origins,
  rpId: authSettings.rpId,
};

/** Installs the stubs and counters. */
export function installStubs(): void {
  provider.quote = async (productId, amountMicros) => {
    upstream.providerQuotes++;
    if (upstream.failQuote()) throw new ProviderError('not_sent', 'unavailable');
    return realQuote(productId, amountMicros);
  };
  provider.createInvoice = async (req) => {
    upstream.invoices++;
    if (upstream.failInvoice()) throw new ProviderError('unknown', 'unavailable');
    return realInvoice(req);
  };
  relayDeps.fetch = async (_url, init) => {
    upstream.relayQuotes++;
    if (upstream.relayDelayMs) await Bun.sleep(upstream.relayDelayMs);
    if (upstream.failRelay()) return new Response('{"message":"test"}', { status: 500 });
    const b = JSON.parse(String(init?.body));
    const out = BigInt(b.amount);
    return new Response(
      JSON.stringify(
        quoteFor({
          buyer: b.user,
          recipient: b.recipient,
          outUnits: out,
          amountIn: out / 10n ** 12n + 40_000n,
        }),
      ),
      { status: 200 },
    );
  };
  checkoutSettings.feeSafe = () => FEE_SAFE;
  batchKeySettings.key = () => 'cd'.repeat(32);
  authSettings.origins = () => [ORIGIN];
  authSettings.rpId = () => 'localhost';
}

export function removeStubs(): void {
  provider.quote = realQuote;
  provider.createInvoice = realInvoice;
  relayDeps.fetch = realFetch;
  checkoutSettings.feeSafe = real.feeSafe;
  batchKeySettings.key = real.batchKey;
  authSettings.origins = real.origins;
  authSettings.rpId = real.rpId;
}

/** Empties every table and key the order routes touch. */
export async function resetState(): Promise<void> {
  await getDb().execute(
    sql`TRUNCATE approvals, approval_requests, api_keys, auth_sessions, batch_rows, batches, webhook_deliveries,
        webhook_endpoints, org_orders, member_credentials, org_policies, org_members, orgs, audit_log, refunds,
        payment_claims, payment_hints, receipts, ledger_entries, cards, provider_events, built_ops, orders
        RESTART IDENTITY CASCADE`,
  );
  await clearKeys('rl:*', 'fraud:vel:*', 'orgs:*', 'provider:*', 'idem:*', 'checkout:*');
  upstream.reset();
}

export async function clearKeys(...patterns: string[]): Promise<void> {
  const redis = getRedis();
  for (const p of patterns) {
    const keys = await redis.keys(p);
    if (keys.length) await redis.del(...keys);
  }
}

export const app = createApp();
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
export type Res = { status: number; body: Record<string, any>; headers: Headers };

export async function call(
  method: string,
  path: string,
  opts: { body?: unknown; token?: string; ip?: string; type?: string } = {},
): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': opts.type ?? 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.ip) headers['x-forwarded-for'] = opts.ip;
  const r = await app.request(path, {
    method,
    headers,
    body:
      opts.body === undefined
        ? undefined
        : typeof opts.body === 'string'
          ? opts.body
          : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let body: Res['body'] = {};
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: r.status, body, headers: r.headers };
}

export const wallet = (n: number) => `0x${(n + 1).toString(16).padStart(40, '0')}`;

/** POST /v1/checkout/quote for one card. */
export const quote = (p: { buyer: string; email: string; usd?: string; ip?: string }) =>
  call('POST', '/v1/checkout/quote', {
    ip: p.ip,
    body: { buyer: p.buyer, productId: 'visa-us-virtual', amountUsd: p.usd ?? '20', recipientEmail: p.email },
  });

/** A new self-serve org (owner signs up with a passkey) with the default policy. */
export async function newOrg(
  name = 'Acme',
  o: { ip?: string; keepOrgCreate?: boolean } = {},
): Promise<{ orgId: string; token: string }> {
  const auth = softAuthenticator();
  const opts = await call('POST', '/v1/auth/passkey/register-options', {
    body: { label: 'owner' },
    ip: o.ip,
  });
  const res = await call('POST', '/v1/orgs', {
    ip: o.ip,
    body: {
      name,
      credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
      bearer: true,
    },
  });
  if (res.status !== 201) throw new Error(`org create ${res.status} ${JSON.stringify(res.body)}`);
  const org = { orgId: res.body.org.orgId as string, token: res.body.session.token as string };
  // owner actions carry a step-up from the owner's passkey (r2-ops-01)
  const body = await withStepUp(app, {
    token: org.token,
    signer: { auth },
    purpose: 'set-policy',
    orgId: org.orgId,
    body: {},
  });
  const pol = await call('POST', `/v1/orgs/${org.orgId}/policy`, { body, token: org.token });
  if (pol.status >= 300) throw new Error(`policy ${pol.status} ${JSON.stringify(pol.body)}`);
  // the request counters start again for the test, except (keepOrgCreate) the org-creation counters
  if (o.keepOrgCreate) {
    const keys = (await getRedis().keys('rl:*')).filter((k) => !k.includes('org-create'));
    if (keys.length) await getRedis().del(...keys);
  } else await clearKeys('rl:*');
  return org;
}

/** POST /v1/orgs/:id/checkout/quote for one card. */
export const orgQuote = (
  o: { orgId: string; token: string },
  p: { buyer: string; email: string; usd?: string; ip?: string },
) =>
  call('POST', `/v1/orgs/${o.orgId}/checkout/quote`, {
    token: o.token,
    ip: p.ip,
    body: { buyer: p.buyer, productId: 'visa-us-virtual', amountUsd: p.usd ?? '20', recipientEmail: p.email },
  });

/** Uploads rows (one per email) and pays the batch from `buyer`; returns the pay answer (or the upload's on failure). */
export async function batchPay(
  o: { orgId: string; token: string },
  p: { buyer: string; emails: string[]; usd?: string; usds?: string[]; memo?: string; ip?: string },
): Promise<Res> {
  const csv = ['product,amount,recipient_email,memo,cost_center,region']
    .concat(
      p.emails.map((e, i) => `visa-us-virtual,${p.usds?.[i] ?? p.usd ?? '20'},${e.trim()},${p.memo ?? ''},,`),
    )
    .join('\r\n');
  const up = await call('POST', `/v1/orgs/${o.orgId}/batches`, {
    body: csv,
    token: o.token,
    ip: p.ip,
    type: 'text/csv',
  });
  if (up.status !== 201) return up;
  const batchId = up.body.batch.batchId as string;
  const ask = await call('POST', `/v1/orgs/${o.orgId}/batches/${batchId}/approval`, {
    token: o.token,
    ip: p.ip,
  });
  if (ask.status >= 300) return ask;
  return call('POST', `/v1/orgs/${o.orgId}/batches/${batchId}/pay`, {
    token: o.token,
    ip: p.ip,
    body: { buyer: p.buyer, atomic: true },
  });
}
