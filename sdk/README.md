# Kestrel SDK

Typed client for the Kestrel API. Every order and top-up comes back as the exact calls the buyer signs; check them
with `verifyOrder` / `verifyTopup` before you ask for a signature. The check is the same code the server runs, and the
Python SDK (`sdk-python/`) runs a port of it that answers every shared test vector the same way.

```ts
import { Kestrel, verifyCardTopup, verifyOrder, verifyTopup } from 'kestrel-cards-sdk';

const k = new Kestrel({ baseUrl: 'https://api.example' });
const order = await k.quote({ buyer, productId: 'visa-us-virtual', amountUsd: '50', recipientEmail: 'pay@acme.co' });
// pin what you asked for: the card amount (USD micros) and the asset. The fee is held to KESTREL_FEE_BPS (150 bps).
const lines = verifyOrder(order, buyer, feeSafe, { cardMicros: 50_000_000n, asset: 'USDG' }); // throws DecodeRefused
// keep order.depositId; when you fetch the order again, pass it so the deposit cannot move to another Relay order:
verifyOrder(await k.order(order.orderId), buyer, feeSafe, { depositId: order.depositId, cardMicros: 50_000_000n });
// after 3 days, and for the cards of a batch, k.order answers with quoteExpired and no calls: read its progress and load
// the card, but it cannot be paid and verifyOrder refuses it
// show lines and order.fees, then send order.calls from the buyer's wallet

// the developer sandbox (simulated orders, no money) is another baseUrl with its own kst_test_ API keys; it has no
// calls to sign, so verifyOrder has nothing to check there. See the backend README, Developer sandbox.

// a top-up from another chain: pass the chain the wallet is on now, not the one in the response
const t = await k.topup({ buyer, originChainId: 42161, amountUsd: '50' });
verifyTopup(t, buyer, walletChainId);

// a two-step card (order.topupRequired): the card is issued first, with no Kestrel fee, and loaded by a second
// payment. Once (await k.order(id)).progress?.topup?.due, build and check that payment (the card balance) the same way
const leg = await k.cardTopup(order.orderId, { buyer });
verifyCardTopup(leg, buyer, feeSafe, { parentOrderId: order.orderId, cardMicros: 50_000_000n, asset: 'USDG' });
// the same card can be topped up again later (progress.topup.available), any number of times within the daily caps
const more = await k.cardTopup(order.orderId, { buyer, amountUsd: '25' });
// creditedTopups: how many it already had (progress.topup.credited). A fee paid with the card counts toward the first only
verifyCardTopup(more, buyer, feeSafe, { parentOrderId: order.orderId, cardMicros: 25_000_000n, asset: 'USDG', creditedTopups: 1 });
```

What the check refuses:
- any value, amount or calldata that is not canonical (a negative, hex, padded or signed number, odd-length hex);
- a deposit that does not carry the order's `depositId` (or the `expectDepositId` you pass);
- a top-up whose token, decimals or chain differ from the table built into the SDK (`TOPUP_SOURCES`: Base, Arbitrum
  and Ethereum USDC, BNB Chain USDT), any call for a chain other than the wallet's, and any fee line on a top-up;
- more than the total shown, a fee to any address but the `feeSafe` you pass, or a call to any other contract;
- a fee above `KESTREL_FEE_BPS` (150 bps, the published rate; pass `maxFeeBps` to choose another). Without
  `cardMicros` the rate is applied to the deposit (worth at least the card, with 1% slack for the ETH price); with
  `cardMicros` on a USDG order the fee must be at most exactly ceil(card x bps / 10000), and the order's card amount
  must be the one you pass (`cardMicros` is a bigint, as above, or a canonical decimal string such as `'50000000'`;
  a negative or malformed value is refused). With `asset`, an order in the other asset is refused. The Python SDK takes the same pins
  as keyword arguments: `verify_order(order, buyer, fee_safe, deposit_id, card_micros=..., asset=..., max_fee_bps=...)`.

What the check cannot see:
- **Which Relay order the deposit id names.** It checks that the deposit pays the id in the answer you fetched (and the
  id you held, when you pass one); it does not ask Relay where that order delivers. The first answer from the API is
  trusted for that.
- **Your `feeSafe`, USDG and depository addresses** are inputs: pin them in your code, do not read them from the API.
  Kestrel publishes its fee Safe address with each deployment (`app/deployments/<chain>.json` in the repository, and
  the README "Deployments" section); copy it from there into your code once, not from an API answer.
- **The amount and unit you did not pin.** Without `cardMicros` and `asset`, the card amount, the payment asset and
  the total come from the answer being checked; only the fee rate and the destinations are held to your pins. On an
  ETH order the fee in wei is checked against the deposit, not against a price you hold.

Not independently audited; see `SECURITY.md` at the repository root for the review status and the full list of limits.
