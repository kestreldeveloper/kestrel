# Kestrel

Prepaid Visa and Mastercard cards for teams, paid in USDG or ETH on Robinhood Chain. One card, a CSV batch or an API
call; the buyer's one signature pays the card provider's invoice and the Kestrel fee. Kestrel never holds the card
price and never stores card numbers.

Status: scaffold. Modules land one todo at a time.

## Layout
- `app/`: API and worker (Bun, Hono, Drizzle, viem)
- `contracts/`: KestrelCheckout and ReceiptAnchor (Foundry)
- `web/`: storefront and org console
- `sdk/`: TypeScript client with the pre-signing check (not published)
- `sdk-python/`: Python client with the same check (not published)
- `.tool-versions`: pinned Bun, Python and Node versions

## Requirements
Bun 1.4.5, Foundry 1.8.4, Node 24 (site), Python 3.12 (Python SDK); pinned in `.tool-versions` and `web/.nvmrc`; Postgres (kestrel_test) and Redis on localhost for the app tests.

### Configuration
All settings are environment variables read in `app/src/config.ts`. The card Provider runs as a mock until
`PROVIDER_MODE=live`; live money calls stay refused until `PROVIDER_LIVE_WRITES=true`. Production refuses the mock and
sandbox keys at boot.

## API
- `GET /health`: liveness and chain id.
- `POST /v1/webhooks/provider`: signed card Provider events (HMAC-SHA256 of the raw body in `x-provider-signature`).

## Checks
```bash
cd app && bun run typecheck && bunx biome check . && bun test src
cd contracts && forge build && forge test
```

## Deployments
None yet.
