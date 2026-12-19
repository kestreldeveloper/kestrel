# Kestrel SDK

Typed client for the Kestrel API. Every order and top-up comes back as the exact calls the buyer signs; check them
with `verifyOrder` / `verifyTopup` before you ask for a signature. The check is the same code the server runs.

```ts
import { Kestrel, verifyOrder } from 'kestrel-cards-sdk';

const k = new Kestrel({ baseUrl: 'https://api.example' });
const order = await k.quote({ buyer, productId: 'visa-us-virtual', amountUsd: '50', recipientEmail: 'pay@acme.co' });
const lines = verifyOrder(order, buyer, feeSafe); // throws if anything is off
// show lines and order.fees, then send order.calls from the buyer's wallet
```
