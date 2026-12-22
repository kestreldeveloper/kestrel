// The outside services of the local site stack (web/checks/fork-site.sh), on one port of this machine:
//   /relay   Relay's quote and status API, from relay-mock.ts. A request turns to `success` only once the depository on
//            the local chain emitted a deposit with its id and the exact amount quoted, as the real solver waits for it.
//   /izipay  the card Provider in two-step mode, from izipay-mock.ts, with signed webhooks to the API. An invoice is paid
//            only by a bridged Relay request to its address for its exact amount; the card is issued 20 seconds later.
//   /mail    the mail service. Messages stay in memory; GET /inbox lists them.
// Started by fork-site.sh with the same environment as the API.
import { parseAbi, parseEventLogs } from 'viem';
import { config } from '../../src/config';
import { depositoryEventsAbi } from '../../src/modules/checkout/contract';
import { ethUsdPrice8 } from '../../src/modules/checkout/price';
import { relayDeps } from '../../src/modules/relay/client';
import { DEPOSITORY, Fork, USDG } from './chain';
import { createIzipayMock } from './izipay-mock';
import { installRelayMock } from './relay-mock';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`site stand-ins: ${k} is not set`);
  return v;
};
/** The depository's deposit events: the app reads the token one; the ETH one is the same with no token. */
const depositEvents = [
  ...depositoryEventsAbi,
  ...parseAbi(['event RelayNativeDeposit(address from, uint256 amount, bytes32 id)']),
];
const STEP_MS = 3_000;
/** izipay issues 30 to 90 s after payment. Longer than the order page's 10 s refresh, so "issued" shown early is seen. */
const ISSUE_MS = 20_000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const fork = new Fork(config.PUBLIC_RPC_URL, 4663, 'robinhood-fork');
await fork.assertLocalFork();
const relay = installRelayMock(() => ethUsdPrice8(), USDG);
const izipay = createIzipayMock({
  apiKey: env('PROVIDER_API_KEY_COPY'),
  apiSecret: env('PROVIDER_API_SECRET_COPY'),
  webhook: { url: env('PROVIDER_WEBHOOK_URL'), secret: env('PROVIDER_WEBHOOK_SECRET_COPY') },
});
const mail: { at: string; to: string; subject: string; text: string }[] = [];
const units = (d: string) => {
  const [w = '0', f = ''] = d.split('.');
  return BigInt(w) * 10n ** 18n + BigInt(f.padEnd(18, '0'));
};
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function payInvoice(q: (typeof relay.quotes)[number]): Promise<void> {
  const s = izipay.control.state();
  const card = s.cards.find((c) => eq(c.payment.pay_address, q.recipient));
  const topup = s.topups.find((t) => eq(t.payment.pay_address, q.recipient));
  const owed = card?.payment.pay_amount ?? topup?.payment.pay_amount;
  if (!owed || units(owed) !== q.out)
    throw new Error(`Relay paid ${q.out} to ${q.recipient}, the invoice asks ${owed ?? 'nothing'}`);
  await wait(STEP_MS);
  if (card) {
    await izipay.control.pay(card.card_id);
    await wait(ISSUE_MS);
    await izipay.control.issue(card.card_id);
  } else if (topup) await izipay.control.payTopup(topup.topup_id);
}

const settled = new Set<string>();
const problems: string[] = [];
let from = await fork.pub.getBlockNumber();
async function settle(): Promise<void> {
  const head = await fork.pub.getBlockNumber({ cacheTime: 0 });
  if (head < from) return;
  const logs = await fork.pub.getLogs({ address: DEPOSITORY, fromBlock: from, toBlock: head });
  from = head + 1n;
  for (const e of parseEventLogs({ abi: depositEvents, logs, strict: true })) {
    const q = relay.quotes.find((x) => eq(x.depositId, e.args.id));
    if (!q || settled.has(q.requestId)) continue;
    if (q.amountIn !== e.args.amount) {
      problems.push(`deposit ${e.args.id}: ${e.args.amount} arrived, ${q.amountIn} was quoted`);
      continue;
    }
    settled.add(q.requestId);
    void wait(STEP_MS)
      .then(() => {
        relay.detail.set(q.requestId.toLowerCase(), { inTxHashes: [e.transactionHash], txHashes: [] });
        relay.status.set(q.requestId.toLowerCase(), 'success');
        return payInvoice(q);
      })
      .catch((err) => problems.push((err as Error).message));
  }
}
setInterval(() => void settle().catch((err) => problems.push((err as Error).message)), 1_000);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(env('STANDIN_PORT')),
  async fetch(req) {
    const url = new URL(req.url);
    const rest = (p: string) => url.pathname.slice(p.length) + url.search;
    const body = req.method === 'POST' ? await req.text() : undefined;
    if (url.pathname.startsWith('/relay/'))
      return relayDeps.transport(`https://api.relay.link${rest('/relay')}`, { method: req.method, body });
    if (url.pathname.startsWith('/izipay/'))
      return izipay.handle(
        new Request(`https://izipay.me${rest('/izipay')}`, {
          method: req.method,
          headers: req.headers,
          body,
        }),
      );
    if (url.pathname === '/mail/emails' && body) {
      const m = JSON.parse(body) as { to: string[]; subject: string; text: string };
      mail.push({ at: new Date().toISOString(), to: m.to[0] ?? '', subject: m.subject, text: m.text });
      return Response.json({ id: String(mail.length) });
    }
    if (url.pathname === '/inbox') {
      const to = url.searchParams.get('to');
      const list = to ? mail.filter((m) => eq(m.to, to)) : mail;
      if (url.searchParams.has('json')) return Response.json(list);
      return new Response(
        list
          .map((m) => `${m.at}\nTo: ${m.to}\nSubject: ${m.subject}\n\n${m.text}\n`)
          .reverse()
          .join('\n----\n\n') || 'No mail yet.\n',
        { headers: { 'content-type': 'text/plain; charset=utf-8' } },
      );
    }
    if (url.pathname === '/state') {
      const { cards, topups, hooks, unauthorized } = izipay.control.state();
      return Response.json({ cards, topups, hooks, unauthorized, problems });
    }
    return new Response('not found', { status: 404 });
  },
});
console.log(`stand-ins on 127.0.0.1:${server.port}`);
