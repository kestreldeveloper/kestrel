# Kestrel

Prepaid Visa and Mastercard cards for teams, paid in USDG or ETH on Robinhood Chain. One card, a CSV batch or an API
call; the buyer's one signature pays the card provider's invoice and the Kestrel fee. Kestrel never holds the card
price and never stores card numbers.

Status: in development, not deployed. Security work so far is internal review rounds (r1a, r1b, r2, r3) plus two
automated security reviews run for the team on commit `9cc5830` (not by an audit firm); the code is **not independently
audited** and none of these reviews is an audit.
See [SECURITY.md](SECURITY.md).

## Layout
- `app/`: API and worker (Bun, Hono, Drizzle, viem)
- `contracts/`: KestrelCheckout and ReceiptAnchor (Foundry)
- `web/`: storefront and org console
- `sdk/`: TypeScript client with the pre-signing check (not published; see [sdk/README.md](sdk/README.md))
- `sdk-python/`: Python client with the same check (not published; the same limits apply)
- `.tool-versions`: pinned Bun, Python and Node versions

## Requirements
Bun 1.4.5, Foundry 1.8.4, Node 24 (site), Python 3.12 (Python SDK); pinned in `.tool-versions` and `web/.nvmrc`; Postgres (kestrel_test) and Redis on localhost for the app tests.

### Configuration
All settings are environment variables read in `app/src/config.ts`. The card Provider runs as a mock until
`PROVIDER_MODE=live`; live money calls stay refused until `PROVIDER_LIVE_WRITES=true`. Production refuses the mock and
sandbox keys at boot.

## API
The routes `app/src/app.ts` mounts. `GET /v1/openapi.json` describes the public ones.
- `GET /health`: liveness, chain id and run state.
- `POST /v1/webhooks/provider`: signed card Provider events (HMAC-SHA256 of the raw body in `x-provider-signature`).
- Checkout: `GET /v1/catalog`; `POST /v1/checkout/quote`, `GET /v1/checkout/:id`, `POST /v1/checkout/:id/submitted`;
  `POST /v1/topup/quote`, `GET /v1/topup/:id`. Orders and top-ups carry the exact calls to sign and the Relay
  `depositId` the deposit must carry.
- Sign-in: `POST /v1/auth/passkey/register-options`, `/passkey/add`, `/passkey/login-options`, `/passkey/login`,
  `/wallet/nonce`, `/wallet/login`, `/step-up/options`, `/logout`, `/sessions/revoke-all`; `GET /v1/auth/session`.
- Organizations: `POST /v1/orgs`, `GET /v1/orgs/:id`; members (`GET`/`POST /v1/orgs/:id/members`,
  `/members/:memberId/role`, `/members/:memberId/remove`, `/members/:memberId/credentials` with `DELETE` or `POST
  .../credentials/:credentialId/remove`); `POST /v1/invites/accept`; `GET /v1/orgs/:id/audit`; `GET`/`POST
  /v1/orgs/:id/policy`; `GET /v1/orgs/:id/orders`; `POST /v1/orgs/:id/checkout/quote`; approvals (`POST
  /v1/orgs/:id/approvals`, `GET .../approvals/:requestId`, `POST .../options`, `POST .../approve`); API keys (`GET`/`POST
  /v1/orgs/:id/api-keys`, `POST .../api-keys/:keyId/revoke`).
- Batches: `GET`/`POST /v1/orgs/:id/batches`, `GET .../batches/:batchId`, `GET .../report.csv`, `POST .../approval`,
  `POST .../pay`, `POST .../submitted`.
- Org webhooks: `GET`/`POST /v1/orgs/:id/webhooks`, `POST .../webhooks/:hookId/disable`, `POST .../rotate`.
- `GET /v1/ledger` (API key with `ledger:read`); `GET /v1/openapi.json`.

## Checks
```bash
cd app && bun run typecheck && bunx biome check . && bun test src
cd contracts && forge build && forge test
cd web && bun install --frozen-lockfile --ignore-scripts && bun run lint && bun run test && bun run build
cd sdk && bun test && cd ../sdk-python && python3 -I -m unittest discover -s tests -t .
.github/scripts/ci-local.sh   # every CI job on this machine
```

## Deployments
None yet.

### Deploy status and scope
- **Status:** nothing is deployed on any chain or host, and no SDK is published. This section lists the contract
  addresses once a chain file in `app/deployments/` names them.
- **What will be published:** KestrelCheckout and ReceiptAnchor on Robinhood Chain (4663), verified on the explorer;
  the API from `app/`; the site from `web/`. The SDKs stay unpublished until a release says otherwise.
- **Scope of the automated security reviews on `9cc5830`:** `contracts/src` (KestrelCheckout, ReceiptAnchor), `app/` (API,
  worker, scripts and server units), `sdk/`, `sdk-python/`, the shared decode (`app/src/shared/decode.ts`, copied to
  `sdk/src/decode.ts` and `web/src/lib/decode.ts`, ported to `sdk-python/kestrel/decode.py`) and `.github/` (CI and
  hooks). `web/` was outside one report's scope. Third-party code in `contracts/lib` was not reviewed.
