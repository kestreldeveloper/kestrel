// biome-ignore-all lint/suspicious/noExplicitAny: the recorded Relay quotes are rewritten field by field on purpose
// Relay's off-chain API is NOT called by the fork run (a gap the report names). This stands in for it with the three
// live quotes recorded in app/test/fixtures (USDG and ETH on Robinhood Chain to USDT on BNB Chain, USDC on Arbitrum to
// USDG), rewritten for the order's buyer, invoice address, amount and a fresh request id and deposit id, in the exact
// shape the app parses. Status reads (/intents/status/v3) answer from a table the run sets per request id.
// Imported only after the fork run has set the app environment (it loads the app config).
import { encodeFunctionData, erc20Abi, type Hex, keccak256, toHex } from 'viem';
import { depositoryAbi } from '../../src/modules/checkout/guard';
import { microsToWeiUp, weiToMicros } from '../../src/modules/checkout/price';
import { NATIVE, RELAY_CHAIN_NAMES, relayDeps } from '../../src/modules/relay/client';
import ethFixture from '../../test/fixtures/relay-quote-eth-bsc';
import topupFixture from '../../test/fixtures/relay-quote-topup-arbitrum';
import usdgFixture from '../../test/fixtures/relay-quote-usdg-bsc';

/** What Relay "charges" on top of the output in the mocked quotes: 0.04 USD. */
export const RELAY_FEE_MICROS = 40_000n;

export type RelayMock = {
  /** Relay request id -> status the next /intents/status/v3 read returns (default pending). */
  status: Map<string, string>;
  /** Relay request id -> the detail fields the refund matcher reads. */
  detail: Map<string, { inTxHashes: string[]; txHashes: string[] }>;
  quotes: {
    requestId: string;
    depositId: string;
    originChainId: number;
    /** The invoice address and the exact output Relay owes it (destination token units), and what it takes in. */
    recipient: string;
    out: bigint;
    amountIn: bigint;
  }[];
  /** Restores the real transport. */
  restore: () => void;
};

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function installRelayMock(price8: () => Promise<bigint>, usdg: string): RelayMock {
  const real = relayDeps.transport;
  const mock: RelayMock = {
    status: new Map(),
    detail: new Map(),
    quotes: [],
    restore: () => {
      relayDeps.transport = real;
    },
  };
  let n = 0;
  relayDeps.transport = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.startsWith('/quote')) {
      const b = JSON.parse(String(init?.body)) as {
        user: string;
        recipient: string;
        originChainId: number;
        originCurrency: string;
        destinationChainId: number;
        amount: string;
      };
      n += 1;
      const depositId = keccak256(toHex(`fork-run-deposit-${n}-${Date.now()}`));
      const requestId = keccak256(toHex(`fork-run-request-${n}-${Date.now()}`));
      const out = BigInt(b.amount);
      let q: any;
      if (b.originChainId === 4663 && eq(b.originCurrency, NATIVE)) {
        const p = await price8();
        const inMicros = out / 10n ** 12n + RELAY_FEE_MICROS;
        const wei = microsToWeiUp(inMicros, p);
        q = rewrite(ethFixture, {
          ...b,
          depositId,
          requestId,
          out,
          amountIn: wei,
          native: true,
          token: NATIVE,
        });
        q.details.currencyIn.amountUsd = (Number(weiToMicros(wei, p)) / 1e6).toFixed(6);
      } else if (b.originChainId === 4663) {
        const amountIn = out / 10n ** 12n + RELAY_FEE_MICROS;
        q = rewrite(usdgFixture, { ...b, depositId, requestId, out, amountIn, native: false, token: usdg });
      } else {
        // a top-up: the source token has 6 decimals on every pinned source but BNB Chain (18)
        const scale = b.originChainId === 56 ? 10n ** 12n : 1n;
        const amountIn = (out + RELAY_FEE_MICROS) * scale;
        q = rewrite(topupFixture, {
          ...b,
          depositId,
          requestId,
          out,
          amountIn,
          native: false,
          token: b.originCurrency,
        });
      }
      mock.quotes.push({
        requestId,
        depositId,
        originChainId: b.originChainId,
        recipient: b.recipient,
        out,
        amountIn: BigInt(q.details.currencyIn.amount),
      });
      return new Response(JSON.stringify(q), { status: 200 });
    }
    if (url.pathname.startsWith('/intents/status')) {
      const id = (url.searchParams.get('requestId') ?? '').toLowerCase();
      const d = mock.detail.get(id);
      return new Response(
        JSON.stringify({
          status: mock.status.get(id) ?? 'pending',
          inTxHashes: d?.inTxHashes ?? [],
          txHashes: d?.txHashes ?? [],
          originChainId: 4663,
        }),
        { status: 200 },
      );
    }
    if (url.pathname === '/chains')
      return new Response(JSON.stringify({ chains: [{ id: 4663, solverAddresses: [] }] }), { status: 200 });
    return new Response('{"message":"not mocked"}', { status: 404 });
  };
  return mock;
}

function rewrite(
  fixture: unknown,
  p: {
    user: string;
    recipient: string;
    originChainId: number;
    destinationChainId: number;
    depositId: Hex;
    requestId: Hex;
    out: bigint;
    amountIn: bigint;
    native: boolean;
    token: string;
  },
): any {
  const q: any = structuredClone(fixture);
  const originName = RELAY_CHAIN_NAMES[p.originChainId];
  const v2 = q.protocol.v2;
  const depository = String(v2.paymentDetails.depository).toLowerCase() as Hex;
  v2.orderId = p.depositId;
  q.requestId = p.requestId;
  for (const s of q.steps) {
    s.requestId = p.requestId;
    for (const it of s.items) {
      it.data.from = p.user;
      if (it.check) it.check.endpoint = `/intents/status?requestId=${p.requestId}`;
    }
  }
  q.details.sender = p.user;
  q.details.recipient = p.recipient;
  q.details.currencyIn.amount = p.amountIn.toString();
  q.details.currencyOut.amount = p.out.toString();
  v2.paymentDetails.amount = p.amountIn.toString();
  const input = v2.orderData.inputs[0];
  input.payment.amount = p.amountIn.toString();
  for (const r of input.refunds) r.recipient = r.chainId === originName ? p.user : p.recipient;
  v2.orderData.output.payments[0].recipient = p.recipient;
  v2.orderData.output.payments[0].minimumAmount = p.out.toString();
  const items = q.steps.flatMap((s: any) => s.items);
  if (p.native) {
    const dep = items[0].data;
    dep.value = p.amountIn.toString();
    dep.data = encodeFunctionData({
      abi: depositoryAbi,
      functionName: 'depositNative',
      args: [p.user as Hex, p.depositId],
    });
  } else {
    const [approve, deposit] = items.map((i: any) => i.data);
    approve.data = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [depository, p.amountIn],
    });
    deposit.data = encodeFunctionData({
      abi: depositoryAbi,
      functionName: 'depositErc20',
      args: [p.user as Hex, p.token as Hex, p.amountIn, p.depositId],
    });
  }
  return q;
}
