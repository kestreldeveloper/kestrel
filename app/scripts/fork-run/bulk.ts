// biome-ignore-all lint/suspicious/noExplicitAny: wire objects are handled as JSON, as a client receives them
// The bulk flow of the fork run (FORK_RUN_BULK=1): an organization uploads a CSV of three cards, one wallet pays the
// batch in one transaction, the worker issues three cards at 0, and the same wallet loads two of them. Then a single
// card order whose Redis record is deleted before its card is loaded.
// Every step goes through the HTTP routes (createApp) and the real BullMQ worker (startOrderWorker); nothing calls
// advanceOrder. The Provider and Relay are the run's own stand-ins, and each one answers "paid" only for a deposit found
// on the fork with the id and the exact amount that was quoted. The Provider's webhooks are signed and posted to the app.
// Imported by run.ts after it has set the app environment.
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  type LocalAccount,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  type TransactionReceipt,
} from 'viem';
import { createApp } from '../../src/app';
import { getDb } from '../../src/db/client';
import { cards, orders, paymentClaims } from '../../src/db/schema';
import { getRedis } from '../../src/lib/redis';
import { softAuthenticator } from '../../src/modules/accounts/testkit';
import { authSettings } from '../../src/modules/auth/service';
import { batchKeySettings } from '../../src/modules/batches/crypto';
import { depositoryEventsAbi } from '../../src/modules/checkout/contract';
import { closeOrdersQueue, startOrderWorker } from '../../src/modules/orders/worker';
import { httpSettings } from '../../src/modules/provider/http';
import { webhookSettings } from '../../src/modules/provider/webhooks';
import { callsFromWire, decodeBulkBatch } from '../../src/shared/decode';
import { check, conclude, DEPOSITORY, type Fork, USDG } from './chain';
import { createIzipayMock } from './izipay-mock';
import type { RelayMock } from './relay-mock';

/** The batch executor a browser wallet delegates to for EIP-5792 (EIP7702StatelessDeleGator, live on 4663). */
const BATCHER: Address = '0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B';
/** ERC-7821 mode: one batch, all or nothing. */
const BATCH_MODE = `0x01${'00'.repeat(31)}` as Hex;
const FACES = [25_000_000n, 40_500_000n, 60_000_000n];
const CSV = [
  'product,amount,recipient_email,memo,cost_center',
  'mastercard_online,25,bulk-one@example.com,first,ops',
  'mastercard_online,40.50,bulk-two@example.com,second,ops',
  'mastercard_online,60,bulk-three@example.com,third,ops',
].join('\r\n');
const WAIT_MS = 90_000;

type WireCall = { to: Address; data: Hex; value: string };
type Res = { status: number; text: string; body: any };
const lower = (s: string) => s.toLowerCase();
const units = (d: string) => {
  const [w = '0', f = ''] = d.split('.');
  return BigInt(w) * 10n ** 18n + BigInt(f.padEnd(18, '0'));
};

export async function bulkFlow(p: {
  fork: Fork;
  relay: RelayMock;
  buyer: LocalAccount;
  other: LocalAccount;
  feeSafe: Address;
  sdk: { verifyOrder: any; verifyCardTopup: any };
}): Promise<Record<string, unknown>> {
  const { fork, relay, buyer, other, feeSafe, sdk } = p;
  const me = lower(buyer.address) as Address;
  const app = createApp();
  const http = async (method: string, path: string, body?: unknown, token?: string, type?: string) => {
    const r = await app.request(path, {
      method,
      headers: {
        'content-type': type ?? 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await r.text();
    let json: any = {};
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON: the text is kept
    }
    return { status: r.status, text, body: json } as Res;
  };
  /** The step's answer, or an error that names what the app said. */
  const need = (what: string, r: Res, status: number) => {
    if (r.status !== status) throw new Error(`bulk: ${what}: HTTP ${r.status} ${r.text.slice(0, 400)}`);
    return r.body;
  };
  const until = async (what: string, read: () => Promise<string>, want: string) => {
    const end = Date.now() + WAIT_MS;
    let got = await read();
    while (got !== want && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      got = await read();
    }
    check(area, what, want, got);
    if (got !== want) throw new Error(`bulk: ${what}: still ${got} after ${WAIT_MS / 1000}s`);
  };
  const statusOf = async (id: string) =>
    String((await http('GET', `/v1/checkout/${id}`)).body.progress?.status);

  let area = 'bulk: order';
  const hookSecret = randomBytes(32).toString('hex');
  const hooks: number[] = [];
  const provider = createIzipayMock({
    apiKey: 'izpk_test_fork_run_only',
    apiSecret: 'izps_fork_run_only',
    webhook: {
      url: '/v1/webhooks/provider',
      secret: hookSecret,
      post: async (url, init) => {
        const r = await app.request(url, init);
        hooks.push(r.status);
        return r;
      },
    },
  });
  const before = {
    fetch: httpSettings.fetch,
    secret: webhookSettings.secret,
    key: batchKeySettings.key,
    origins: authSettings.origins,
    rpId: authSettings.rpId,
  };
  httpSettings.fetch = (url, init) => {
    if (!url.startsWith('https://izipay.me/api/v1/'))
      throw new Error(`fork run: unexpected Provider URL ${url}`);
    return provider.fetch(url, init);
  };
  const batchKey = randomBytes(32).toString('hex');
  webhookSettings.secret = () => hookSecret;
  batchKeySettings.key = () => batchKey;
  authSettings.origins = () => ['http://localhost:3000'];
  authSettings.rpId = () => 'localhost';

  /** The wallet's one signature: every call in one transaction (the first one also delegates the account). */
  const payAll = async (what: string, calls: WireCall[]) => {
    const wallet = fork.wallet(buyer);
    const upgraded = await fork.pub.getCode({ address: buyer.address });
    const hash = await wallet.sendTransaction({
      to: buyer.address,
      data: encodeFunctionData({
        abi: parseAbi(['function execute(bytes32 mode, bytes data) payable']),
        functionName: 'execute',
        args: [
          BATCH_MODE,
          encodeAbiParameters(parseAbiParameters('(address,uint256,bytes)[]'), [
            calls.map((c) => [c.to, BigInt(c.value), c.data] as const),
          ]),
        ],
      }),
      ...(upgraded
        ? {}
        : {
            authorizationList: [
              await wallet.signAuthorization({ contractAddress: BATCHER, executor: 'self' } as never),
            ],
          }),
    } as never);
    const receipt = await fork.pub.waitForTransactionReceipt({ hash });
    fork.record(area, what, receipt);
    if (receipt.status !== 'success') throw new Error(`bulk: ${what} reverted (${hash})`);
    return receipt;
  };
  /** Relay fills, then the Provider sees its invoice paid: only what this receipt deposited, at the quoted amount. */
  const settle = async (receipt: TransactionReceipt): Promise<number> => {
    const deposits = parseEventLogs({ abi: depositoryEventsAbi, logs: receipt.logs, strict: true });
    let n = 0;
    for (const e of deposits) {
      if (lower(e.address) !== lower(DEPOSITORY)) continue;
      const q = relay.quotes.find((x) => lower(x.depositId) === lower((e.args as any).id));
      if (!q || q.amountIn !== (e.args as any).amount) throw new Error('bulk: a deposit nobody quoted');
      const s = provider.control.state();
      const card = s.cards.find((c) => lower(c.payment.pay_address) === lower(q.recipient));
      const load = s.topups.find((t) => lower(t.payment.pay_address) === lower(q.recipient));
      const owed = card?.payment.pay_amount ?? load?.payment.pay_amount;
      if (!owed || units(owed) !== q.out) throw new Error('bulk: the invoice asks another amount');
      relay.status.set(lower(q.requestId), 'success');
      if (card) {
        await provider.control.pay(card.card_id);
        await provider.control.issue(card.card_id);
      } else if (load) await provider.control.payTopup(load.topup_id);
      n++;
    }
    return n;
  };
  /** Builds the load payment of a card through the API, checks it, signs it and waits for the worker. */
  const load = async (orderId: string, faceMicros: bigint, feePaid: string) => {
    const r = await http('POST', `/v1/checkout/${orderId}/topup`, { buyer: me, atomic: true });
    const leg = need(`load ${orderId}`, r, 201);
    const lines = sdk.verifyCardTopup(leg, me, feeSafe, {
      parentOrderId: orderId,
      cardMicros: faceMicros,
      cardPaymentFeeMicros: feePaid,
      depositId: relay.quotes.at(-1)?.depositId,
      asset: 'USDG',
    }).lines as { kind: string }[];
    const receipt = await payAll(`load ${faceMicros} micros (${leg.calls.length} calls)`, leg.calls);
    need(
      'report the load payment',
      await http('POST', `/v1/checkout/${leg.orderId}/submitted`, { txHashes: [receipt.transactionHash] }),
      202,
    );
    await until('the load payment lands', () => statusOf(leg.orderId), 'landed');
    check(area, 'one deposit on chain, credited by the Provider', '1', String(await settle(receipt)));
    await until('the load payment is fulfilled', () => statusOf(leg.orderId), 'fulfilled');
    await until('its card order is fulfilled', () => statusOf(orderId), 'fulfilled');
    conclude([receipt.transactionHash], `load payment fulfilled; card order ${orderId} fulfilled`);
    return { leg, kinds: lines.map((l) => l.kind).join(), total: BigInt(leg.pay.amount) };
  };
  const balanceOnCard = async (orderId: string) => {
    const [c] = await getDb().select().from(cards).where(eq(cards.orderId, orderId));
    return provider.control.state().cards.find((x) => x.card_id === c?.providerCardId)?.balance ?? 'no card';
  };

  await fork.fundToken('fund', USDG, DEPOSITORY, buyer.address, 500_000_000n);
  const usdgAtStart = await fork.balanceOf(USDG, buyer.address);
  const safeAtStart = await fork.balanceOf(USDG, feeSafe);
  const worker = await startOrderWorker();
  try {
    // ---- the organization, the file, the one payment
    const auth = softAuthenticator();
    const opts = need(
      'passkey options',
      await http('POST', '/v1/auth/passkey/register-options', { label: 'owner' }),
      200,
    );
    const made = need(
      'create the organization',
      await http('POST', '/v1/orgs', {
        name: 'Fork run',
        credential: { kind: 'passkey', registration: auth.register(opts.challenge) },
        bearer: true,
      }),
      201,
    );
    const orgId = made.org.orgId as string;
    const token = made.session.token as string;
    const up = need(
      'upload the CSV',
      await http('POST', `/v1/orgs/${orgId}/batches`, CSV, token, 'text/csv'),
      201,
    );
    check(area, 'CSV of 3 cards: every row valid', '3 of 3', `${up.batch.ok} of ${up.batch.rows}`);
    const batchPath = `/v1/orgs/${orgId}/batches/${up.batch.batchId}`;
    const batch = async () => need('read the batch', await http('GET', batchPath, undefined, token), 200);
    const ask = need('ask for approval', await http('POST', `${batchPath}/approval`, {}, token), 200);
    check(area, 'policy of a new organization', 'allow', String(ask.decision));
    const pay = need(
      'build the payment',
      await http('POST', `${batchPath}/pay`, { buyer: me, atomic: true }, token),
      200,
    );
    const rows = pay.rows as {
      orderId: string;
      depositId: Hex;
      amountIn: string;
      amountMicros: string;
      kestrelFeeMicros: string;
    }[];
    const shown = decodeBulkBatch(
      callsFromWire(pay.calls),
      { buyer: me, usdg: USDG, depositories: [DEPOSITORY], feeSafe },
      BigInt(pay.total),
      {
        rows: rows.map((r) => ({ depositId: r.depositId, amount: BigInt(r.amountIn) })),
        fee: BigInt(pay.fee),
      },
    );
    check(
      area,
      'site decode of the batch payment',
      'approve,deposit,deposit,deposit,fee',
      shown.lines.map((l) => l.kind).join(),
    );
    check(area, 'batch state before payment', 'awaiting_payment', (await batch()).batch.status);
    const early = await http('POST', `/v1/checkout/${rows[0]?.orderId}/topup`, { buyer: me });
    check(area, 'a card cannot be loaded before it is issued', '409', String(early.status));

    const paid = await payAll('batch payment of 3 cards, one transaction', pay.calls);
    check(
      area,
      'USDG that left the wallet = the total shown',
      pay.total,
      String(usdgAtStart - (await fork.balanceOf(USDG, buyer.address))),
    );
    check(
      area,
      'fee Safe received the batch fee',
      pay.fee,
      String((await fork.balanceOf(USDG, feeSafe)) - safeAtStart),
    );
    need(
      'report the payment',
      await http('POST', `${batchPath}/submitted`, { txHash: paid.transactionHash }, token),
      202,
    );
    for (const [i, r] of rows.entries())
      await until(`card ${i + 1}: the worker lands it`, () => statusOf(r.orderId), 'landed');
    await until('batch state once paid', async () => (await batch()).batch.status, 'paid');
    const claims = await getDb()
      .select()
      .from(paymentClaims)
      .where(eq(paymentClaims.txHash, lower(paid.transactionHash)));
    check(
      area,
      'chain logs claimed by the batch',
      '3 deposits, 1 fee',
      `${claims.filter((c) => c.kind === 'deposit').length} deposits, ${claims.filter((c) => c.kind === 'fee').length} fee`,
    );

    // ---- three cards at 0
    check(area, 'deposits filled and invoices paid', '3', String(await settle(paid)));
    for (const [i, r] of rows.entries())
      await until(`card ${i + 1}: the worker issues it`, () => statusOf(r.orderId), 'issued');
    conclude([paid.transactionHash], 'batch landed (3 deposits, 1 fee); 3 cards issued at 0');
    for (const [i, r] of rows.entries()) {
      check(area, `card ${i + 1}: balance at the Provider`, '0.000000', await balanceOnCard(r.orderId));
      const inRedis = await getRedis().exists(`checkout:order:${r.orderId}`);
      const one = await http('GET', `/v1/checkout/${r.orderId}`);
      const t = one.body.progress?.topup;
      check(
        area,
        `card ${i + 1}: GET answers from Postgres (no Redis record)`,
        `redis 0; 200; issued; expired quote; 0 calls; ${FACES[i]}; load due`,
        `redis ${inRedis}; ${one.status}; ${one.body.status}; ${one.body.quoteExpired ? 'expired quote' : 'live quote'}; ${one.body.calls?.length} calls; ${one.body.fees?.cardMicros}; ${t?.due && t?.available ? 'load due' : 'no load'}`,
      );
      const leaked = [up.batch.batchId, orgId, 'bulk-', me].filter((s) => lower(one.text).includes(s));
      check(
        area,
        `card ${i + 1}: GET names no batch, organization, email or wallet`,
        'none',
        leaked.length ? `${leaked.length} named` : 'none',
      );
    }
    check(area, 'batch state with 3 unloaded cards', 'delivering', (await batch()).batch.status);

    // ---- another wallet
    area = 'bulk: another wallet';
    const unknown = await http('POST', `/v1/checkout/ord_${'0'.repeat(32)}/topup`, { buyer: other.address });
    for (const [i, r] of rows.entries()) {
      const no = await http('POST', `/v1/checkout/${r.orderId}/topup`, { buyer: other.address });
      check(
        area,
        `card ${i + 1}: refused, as an unknown order is`,
        `404 ${unknown.body.error?.message}`,
        `${no.status} ${no.body.error?.message}`,
      );
    }
    const legs = async () =>
      (await getDb().select().from(orders)).filter((o) => rows.some((r) => r.orderId === o.parentOrderId));
    check(area, 'no load payment was created', '0', String((await legs()).length));

    // ---- load cards 1 and 2, leave card 3
    let loads = 0n;
    for (const i of [0, 1]) {
      area = `bulk: load card ${i + 1}`;
      const r = rows[i] as (typeof rows)[number];
      const done = await load(r.orderId, FACES[i] as bigint, r.kestrelFeeMicros);
      check(area, 'no second Kestrel fee (paid with the batch)', 'approve,deposit', done.kinds);
      const want = `${(FACES[i] as bigint) / 1_000_000n}.${String((FACES[i] as bigint) % 1_000_000n).padStart(6, '0')}`;
      check(area, 'balance at the Provider = the card amount', want, await balanceOnCard(r.orderId));
      loads += done.total;
    }
    area = 'bulk: after the loads';
    const third = rows[2] as (typeof rows)[number];
    await until('cards delivered in the batch', async () => String((await batch()).batch.ok), '2');
    const end = await batch();
    check(
      area,
      'order of each row',
      'fulfilled,fulfilled,issued',
      end.rows.map((r: any) => r.orderStatus).join(),
    );
    check(
      area,
      'state of each row',
      'delivered,delivered,delivering',
      end.rows.map((r: any) => r.status).join(),
    );
    check(
      area,
      'batch: open, 2 delivered, 0 failed',
      'delivering;2;0;not completed',
      `${end.batch.status};${end.batch.ok};${end.batch.failed};${end.batch.completedAt ? 'completed' : 'not completed'}`,
    );
    check(area, 'card 3 still at 0', '0.000000', await balanceOnCard(third.orderId));
    const t3 = (await http('GET', `/v1/checkout/${third.orderId}`)).body.progress;
    check(area, 'card 3 can still be loaded', 'issued;true', `${t3.status};${t3.topup.due}`);
    check(
      area,
      'USDG that left the wallet = batch + 2 loads',
      String(BigInt(pay.total) + loads),
      String(usdgAtStart - (await fork.balanceOf(USDG, buyer.address))),
    );

    // ---- a single card whose Redis record is gone
    area = 'single card: Redis record deleted';
    // every request of the run comes from one address, held to QUOTE_RATE_PER_IP_MIN order requests a minute: the limit
    // stays as it is and this part starts in a fresh minute
    await new Promise((r) => setTimeout(r, 61_000));
    const single = need(
      'quote a single card',
      await http('POST', '/v1/checkout/quote', {
        buyer: me,
        productId: 'mastercard_online',
        amountUsd: '30',
        recipientEmail: 'single@example.com',
        payWith: 'USDG',
        atomic: true,
      }),
      201,
    );
    sdk.verifyOrder(single, me, feeSafe, {
      depositId: relay.quotes.at(-1)?.depositId,
      cardMicros: 30_000_000n,
      asset: 'USDG',
    });
    const tx = await payAll('single card payment', single.calls);
    need(
      'report the card payment',
      await http('POST', `/v1/checkout/${single.orderId}/submitted`, { txHashes: [tx.transactionHash] }),
      202,
    );
    await until('the card payment lands', () => statusOf(single.orderId), 'landed');
    await settle(tx);
    await until('the worker issues the card', () => statusOf(single.orderId), 'issued');
    conclude([tx.transactionHash], 'single card issued at 0');
    check(
      area,
      'Redis record deleted',
      '1',
      String(await getRedis().del(`checkout:order:${single.orderId}`)),
    );
    const kept = await http('GET', `/v1/checkout/${single.orderId}`);
    check(
      area,
      'GET answers from Postgres',
      '200;issued;true;0;true',
      `${kept.status};${kept.body.status};${kept.body.quoteExpired};${kept.body.calls?.length};${kept.body.progress?.topup?.due}`,
    );
    const no = await http('POST', `/v1/checkout/${single.orderId}/topup`, { buyer: other.address });
    check(area, 'another wallet is refused', '404', String(no.status));
    await load(single.orderId, 30_000_000n, single.fees.kestrelFeeMicros);
    check(
      area,
      'balance at the Provider = the card amount',
      '30.000000',
      await balanceOnCard(single.orderId),
    );

    area = 'bulk: Provider stand-in';
    const s = provider.control.state();
    check(area, 'cards issued, loads credited', '4;3', `${s.cards.length};${s.topups.length}`);
    check(area, 'Provider calls refused for a bad signature', '0', String(s.unauthorized));
    check(area, 'webhooks the app did not accept', '0', String(hooks.filter((h) => h !== 200).length));
    return { orgId, batchId: up.batch.batchId, total: pay.total, fee: pay.fee, webhooks: hooks.length };
  } finally {
    await worker.close();
    await closeOrdersQueue();
    httpSettings.fetch = before.fetch;
    webhookSettings.secret = before.secret;
    batchKeySettings.key = before.key;
    authSettings.origins = before.origins;
    authSettings.rpId = before.rpId;
  }
}
