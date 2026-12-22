/**
 * izipay mock for tests and the fork run (D7). Answers with the shapes the izipay sandbox gave on 2026-12-09 (recorded
 * in app/src/modules/provider/izipay.test.ts) and checks the bearer key and the request HMAC exactly as izipay does:
 * X-Timestamp within 5 minutes, X-Signature = HMAC-SHA256(secret, "ts\nMETHOD\npath_with_query\nbody"), each signature
 * accepted once. Idempotent on X-Idempotency-Key. Keeps cards, invoices and top-ups in memory.
 *
 *   izipay API (under /api/v1): POST /cards/issue, GET /cards/:id[?live=1], GET /cards, POST /cards/:id/topup,
 *   GET /topups/:id, GET /balance.
 *   Controls (no HTTP): pay(cardId) (the invoice is paid; issue_status paid_pending_issue), issue(cardId) (issued),
 *   fail(cardId), payTopup(topupId), state().
 *
 * Two ways in: `createIzipayMock(...).fetch` replaces the adapter's fetch in process (httpSettings.fetch), so the
 * real adapter and signed client run with no socket; or run this file to serve it on 127.0.0.1 (plain http is only
 * accepted by the adapter on a fork chain id outside production):
 *   IZIPAY_MOCK_PORT=18742 PROVIDER_API_KEY=... PROVIDER_API_SECRET=... bun scripts/fork-run/izipay-mock.ts
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { supplierFeeOf } from '../../src/modules/provider/izipay-domain';

type Card = {
  card_id: string;
  client_card_ref: string;
  card_type: string;
  issue_status: 'pending_payment' | 'paid_pending_issue' | 'issued' | 'failed';
  last4: string | null;
  balance: bigint;
  payment: {
    payment_id: string;
    pay_address: string;
    pay_amount: string;
    expires_at: string;
    status: string;
  };
};
type Topup = {
  topup_id: string;
  card_id: string;
  amount: bigint;
  status: 'pending' | 'completed' | 'failed';
  payment: { payment_id: string; pay_address: string; pay_amount: string; expires_at: string };
};

export type IzipayMockOptions = {
  apiKey: string;
  apiSecret: string;
  /** Signed webhooks (X-Izipay-Signature) go here when set. */
  webhook?: { url: string; secret: string; post?: (url: string, init: RequestInit) => Promise<Response> };
  issueFeeUsd?: string;
  topupFeeBps?: number;
  invoiceTtlMs?: number;
  now?: () => number;
};

const dec = (m: bigint): string => `${m / 1_000_000n}.${(m % 1_000_000n).toString().padStart(6, '0')}`;
const micros = (d: string): bigint => {
  const [w = '0', f = ''] = d.split('.');
  return BigInt(w) * 1_000_000n + BigInt(`${f}000000`.slice(0, 6));
};
const ok = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
const fail = (status: number, code: string) =>
  Response.json(
    { success: false, error: { code, message: code.toLowerCase().replaceAll('_', ' ') } },
    { status },
  );

export function createIzipayMock(opts: IzipayMockOptions) {
  const now = opts.now ?? Date.now;
  const ttl = opts.invoiceTtlMs ?? 30 * 60_000;
  const cards = new Map<string, Card>();
  const topups = new Map<string, Topup>();
  const idem = new Map<string, { status: number; data: unknown }>();
  const seenSignatures = new Set<string>();
  const hooks: { type: string; status: number }[] = [];
  const requests: { method: string; path: string }[] = [];
  let seq = 0;
  let unauthorized = 0;
  const id = (p: string) => `${p}${now().toString(36)}${(++seq).toString(36)}`;
  const address = (seed: string) => `0x${createHash('sha256').update(seed).digest('hex').slice(0, 40)}`;

  async function webhook(type: string, data: Record<string, string>): Promise<void> {
    if (!opts.webhook) return;
    const body = JSON.stringify({ id: id('evt_'), type, created: Math.floor(now() / 1000), data });
    const sig = createHmac('sha256', opts.webhook.secret).update(body).digest('hex');
    const post = opts.webhook.post ?? ((u: string, i: RequestInit) => fetch(u, i));
    try {
      const r = await post(opts.webhook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-izipay-signature': sig,
          'x-izipay-timestamp': String(Math.floor(now() / 1000)),
          'x-izipay-event': type,
        },
        body,
      });
      hooks.push({ type, status: r.status });
    } catch {
      hooks.push({ type, status: 0 });
    }
  }

  function authorized(req: Request, url: URL, body: string): boolean {
    if (req.headers.get('authorization') !== `Bearer ${opts.apiKey}`) return false;
    const ts = req.headers.get('x-timestamp') ?? '';
    const sig = req.headers.get('x-signature') ?? '';
    if (!/^[a-f0-9]{64}$/.test(sig) || Math.abs(now() / 1000 - Number(ts)) > 300) return false;
    const want = createHmac('sha256', opts.apiSecret)
      .update(`${ts}\n${req.method}\n${url.pathname}${url.search}\n${body}`)
      .digest();
    if (!timingSafeEqual(want, Buffer.from(sig, 'hex'))) return false;
    if (seenSignatures.has(sig)) return false;
    seenSignatures.add(sig);
    return true;
  }

  const cardView = (c: Card, live = false) => ({
    card_id: c.card_id,
    client_card_ref: c.client_card_ref,
    card_type: c.card_type,
    issue_status: c.issue_status,
    ...(c.issue_status === 'pending_payment'
      ? { payment: { ...c.payment, pay_currency: 'usdtbsc', network: 'bsc' } }
      : {}),
    ...(c.issue_status === 'issued'
      ? {
          card: {
            last4: c.last4,
            balance: dec(c.balance),
            status: 'active',
            // fake test values only (a 2-series Mastercard test range shape), never a real card
            ...(live
              ? { number: `222100000000${c.last4}`, cvv: '123', exp_month: '12', exp_year: '2029' }
              : {}),
          },
        }
      : {}),
  });

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const body = req.method === 'POST' ? await req.text() : '';
    const path = url.pathname.replace(/^\/api\/v1/, '');
    requests.push({ method: req.method, path: path + url.search });
    if (!authorized(req, url, body)) {
      unauthorized++;
      return fail(401, 'INVALID_SIGNATURE');
    }
    const key = req.headers.get('x-idempotency-key');
    if (req.method === 'POST' && key && idem.has(key)) {
      const prior = idem.get(key) as { status: number; data: unknown };
      return ok({ ...(prior.data as object), duplicate: true }, prior.status);
    }
    const remember = (status: number, data: unknown) => {
      if (req.method === 'POST' && key) idem.set(key, { status, data });
      return ok(data, status);
    };
    const at = (method: string, re: RegExp): string | null =>
      req.method === method ? (path.match(re)?.[1] ?? null) : null;
    let m: string | null;
    if (req.method === 'POST' && path === '/cards/issue') {
      const b = JSON.parse(body) as Record<string, unknown>;
      if (typeof b.cardholder_email !== 'string' || !b.cardholder_email.includes('@'))
        return fail(400, 'VALIDATION_ERROR');
      if (b.pay_currency === 'balance') return fail(400, 'MOCK_REFUSES_BALANCE');
      if (b.card_type === 'mastercard_applepay') return fail(403, 'CARD_TYPE_UNAVAILABLE');
      const cardId = id('card_');
      const c: Card = {
        card_id: cardId,
        client_card_ref: String(b.client_card_ref ?? ''),
        card_type: String(b.card_type ?? 'mastercard_online'),
        issue_status: 'pending_payment',
        last4: null,
        balance: 0n,
        payment: {
          payment_id: id('pay_'),
          pay_address: address(cardId),
          pay_amount: opts.issueFeeUsd ?? '10',
          expires_at: new Date(now() + ttl).toISOString(),
          status: 'waiting',
        },
      };
      cards.set(cardId, c);
      return remember(201, cardView(c));
    }
    if (req.method === 'GET' && path === '/balance') return ok({ balance: '0.00', currency: 'USD' });
    if (req.method === 'GET' && path === '/cards')
      return ok({ cards: [...cards.values()].map((c) => cardView(c)), page: 1, total: cards.size });
    m = at('POST', /^\/cards\/([\w-]+)\/topup$/);
    if (m) {
      const c = cards.get(m);
      if (!c) return fail(404, 'CARD_NOT_FOUND');
      if (c.issue_status !== 'issued') return fail(409, 'CARD_NOT_READY');
      const b = JSON.parse(body) as Record<string, unknown>;
      const amount = micros(String(b.amount));
      if (amount < 5_000_000n) return fail(400, 'AMOUNT_TOO_SMALL');
      const t: Topup = {
        topup_id: id('ctopup_'),
        card_id: c.card_id,
        amount,
        status: 'pending',
        payment: {
          payment_id: id('pay_'),
          pay_address: address(`topup:${c.card_id}:${seq}`),
          pay_amount: dec(amount),
          expires_at: new Date(now() + ttl).toISOString(),
        },
      };
      topups.set(t.topup_id, t);
      return remember(201, {
        topup_id: t.topup_id,
        status: 'pending',
        payment: { ...t.payment, pay_currency: 'usdtbsc', network: 'bsc' },
      });
    }
    m = at('GET', /^\/topups\/([\w-]+)$/);
    if (m) {
      const t = topups.get(m);
      if (!t) return fail(404, 'TOPUP_NOT_FOUND');
      return ok({ topup_id: t.topup_id, status: t.status });
    }
    m = at('GET', /^\/cards\/([\w-]+)$/);
    if (m) {
      const c = cards.get(m);
      if (!c) return fail(404, 'CARD_NOT_FOUND');
      return ok(cardView(c, url.searchParams.get('live') === '1'));
    }
    return fail(404, 'NOT_FOUND');
  }

  const card = (cardId: string) => {
    const c = cards.get(cardId);
    if (!c) throw new Error(`izipay mock: no card ${cardId}`);
    return c;
  };
  const control = {
    /** The issue invoice is paid (izipay then issues 30-90 s later: call issue()). */
    async pay(cardId: string) {
      const c = card(cardId);
      if (c.issue_status !== 'pending_payment') throw new Error('izipay mock: invoice not open');
      c.issue_status = 'paid_pending_issue';
      c.payment.status = 'finished';
      await webhook('card.paid', { card_id: c.card_id, client_card_ref: c.client_card_ref });
    },
    async issue(cardId: string) {
      const c = card(cardId);
      if (c.issue_status !== 'paid_pending_issue') throw new Error('izipay mock: card not paid');
      c.issue_status = 'issued';
      c.last4 = String(1000 + (seq % 9000));
      await webhook('card.issued', { card_id: c.card_id, client_card_ref: c.client_card_ref });
    },
    async fail(cardId: string) {
      card(cardId).issue_status = 'failed';
      await webhook('card.failed', { card_id: cardId });
    },
    async payTopup(topupId: string) {
      const t = topups.get(topupId);
      if (t?.status !== 'pending') throw new Error('izipay mock: top-up not open');
      t.status = 'completed';
      const c = card(t.card_id);
      // izipay's recorded rule, in whole cents
      c.balance += supplierFeeOf(t.amount, opts.topupFeeBps ?? 250).onCardMicros;
      await webhook('topup.completed', { card_id: c.card_id, topup_id: t.topup_id });
    },
    state: () => ({
      cards: [...cards.values()].map((c) => ({ ...c, balance: dec(c.balance) })),
      topups: [...topups.values()].map((t) => ({ ...t, amount: dec(t.amount) })),
      hooks: [...hooks],
      requests: [...requests],
      unauthorized,
    }),
  };

  return {
    handle,
    control,
    /** Drop-in for the adapter's fetch (httpSettings.fetch): answers in process, no socket. */
    fetch: (url: string, init: RequestInit) => handle(new Request(url, init)),
  };
}

if (import.meta.main) {
  const env = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`izipay mock: ${k} is not set`);
    return v;
  };
  const mock = createIzipayMock({
    apiKey: env('PROVIDER_API_KEY'),
    apiSecret: env('PROVIDER_API_SECRET'),
    ...(process.env.WEBHOOK_URL
      ? { webhook: { url: process.env.WEBHOOK_URL, secret: env('PROVIDER_WEBHOOK_SECRET') } }
      : {}),
  });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: Number(env('IZIPAY_MOCK_PORT')),
    fetch: mock.handle,
  });
  console.log(`izipay mock on 127.0.0.1:${server.port}`);
}
