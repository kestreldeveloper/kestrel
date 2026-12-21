# Kestrel SDK

Typed client for the Kestrel API. Every order and top-up comes back as the exact calls the buyer signs; check them
with `verifyOrder` / `verifyTopup` before you ask for a signature. The check is the same code the server runs, and the
Python SDK (`sdk-python/`) runs a port of it that answers every shared test vector the same way.

```ts
import { Kestrel, verifyOrder, verifyTopup } from 'kestrel-cards-sdk';

const k = new Kestrel({ baseUrl: 'https://api.example' });
const order = await k.quote({ buyer, productId: 'visa-us-virtual', amountUsd: '50', recipientEmail: 'pay@acme.co' });
const lines = verifyOrder(order, buyer, feeSafe); // throws DecodeRefused if anything is off
// keep order.depositId; when you fetch the order again, pass it so the deposit cannot move to another Relay order:
verifyOrder(await k.order(order.orderId), buyer, feeSafe, order.depositId);
// show lines and order.fees, then send order.calls from the buyer's wallet

// a top-up from another chain: pass the chain the wallet is on now, not the one in the response
const t = await k.topup({ buyer, originChainId: 42161, amountUsd: '50' });
verifyTopup(t, buyer, walletChainId);
```

What the check refuses:
- any value, amount or calldata that is not canonical (a negative, hex, padded or signed number, odd-length hex);
- a deposit that does not carry the order's `depositId` (or the `expectDepositId` you pass);
- a top-up whose token, decimals or chain differ from the table built into the SDK (`TOPUP_SOURCES`: Base, Arbitrum
  and Ethereum USDC, BNB Chain USDT), any call for a chain other than the wallet's, and any fee line on a top-up;
- more than the total shown, a fee to any address but the `feeSafe` you pass, or a call to any other contract.

What the check cannot see:
- **Which Relay order the deposit id names.** It checks that the deposit pays the id in the answer you fetched (and the
  id you held, when you pass one); it does not ask Relay where that order delivers. The first answer from the API is
  trusted for that.
- **Your `feeSafe`, USDG and depository addresses** are inputs: pin them in your code, do not read them from the API.

Not independently audited; see `SECURITY.md` at the repository root for the review status and the full list of limits.
