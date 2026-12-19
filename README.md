# Kestrel

Prepaid Visa and Mastercard cards for teams, paid in USDG or ETH on Robinhood Chain. One card, a CSV batch or an API
call; the buyer's one signature pays the card provider's invoice and the Kestrel fee. Kestrel never holds the card
price and never stores card numbers.

Status: scaffold. Modules land one todo at a time.

## Layout
- `app/`: API and worker (Bun, Hono, Drizzle, viem)
- `contracts/`: KestrelCheckout and ReceiptAnchor (Foundry)
- `web/`: storefront and org console

## Requirements
Bun 1.4.5, Foundry 1.8.4, Postgres (kestrel_test) and Redis on localhost for the app tests.

## Deployments
None yet.
