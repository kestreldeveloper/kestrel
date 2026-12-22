<p align="center">
  <a href="https://get-kestrel.com"><img src="web/public/brand/kestrel-official-banner.png" alt="A hand holding a black Kestrel card in warm light" width="100%"></a>
</p>

# Kestrel

[![ci](https://github.com/kestreldeveloper/kestrel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kestreldeveloper/kestrel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Website: [get-kestrel.com](https://get-kestrel.com) | Docs: [get-kestrel.com/docs](https://get-kestrel.com/docs) | SDK: [sdk/README.md](sdk/README.md) | Security: [SECURITY.md](SECURITY.md) | Changes: [CHANGELOG.md](CHANGELOG.md)

Smart contracts, backend services, SDKs and website for Kestrel: prepaid Visa and Mastercard cards for teams, paid in
USDG or ETH on Robinhood Chain (chain ID `4663`).

Send one card, a CSV batch or an API call. The buyer's own wallet pays the card provider's invoice through Relay and the
recipient gets the card by email. Every payment is decoded and checked against the quote before the wallet signs. Kestrel
never holds the card price and never stores card numbers.

## Status

The website and the developer sandbox are online, and the contracts are on Robinhood Chain mainnet (see
[Deployments](#deployments)). Card orders are not open yet. The code is **not independently audited**: security work so
far is internal review rounds and automated reviews, described in [SECURITY.md](SECURITY.md).

## Layout

```
contracts/    Solidity contracts (Foundry), deploy and check scripts in contracts/script
app/          Bun services: API, worker, migrations; server scripts in app/scripts/server
web/          The website at get-kestrel.com: marketing pages, checkout and the team workspace
sdk/          TypeScript client with the pre-signing check (not published yet)
sdk-python/   Python client with the same check (not published yet)
.github/      CI workflow and repository checks
.githooks/    Pre-commit guard and the pre-push test run
```

### Contracts (`contracts/src`)

| Contract | What it does |
| --- | --- |
| `KestrelCheckout` | Pays the Relay deposit for a card and the Kestrel fee in one transaction, from one signature. It never keeps funds |
| `ReceiptAnchor` | Stores one receipt root an hour, so anyone can check a Kestrel receipt against the chain |

Neither contract is upgradeable. OpenZeppelin v5.7.0 and the other libraries are vendored in `contracts/lib`. Deploy steps
and the fork run are in [contracts/README.md](contracts/README.md).

### Services (`app/src`)

| Service | Entry | What it does |
| --- | --- | --- |
| API | `bin/server.ts` | Catalog, quotes, orders, organizations, approvals, API keys and receipts (Hono, versioned under `/v1`) |
| Worker | `bin/worker.ts` | Settles orders: finds the payment on chain, follows it to the card provider, delivers the card and webhooks, anchors receipts |
| Migrate | `bin/migrate.ts` | Applies the Drizzle migrations from `app/drizzle` |

Other folders: `modules/` (one per area), `shared/` (the decode code the SDKs and the site share), `db/` (schema and
client), `lib/` (RPC pool, rate limits, queues, alerts). How a card order moves from quote to delivery is in
[app/README.md](app/README.md#order-flow-two-step-card).

## Deployments
**Robinhood Chain (`4663`)**, deployed at block 144,158,212. Every address is in [`app/deployments/4663.json`](app/deployments/4663.json).

| Contract | Address | Verified source |
| --- | --- | --- |
| `KestrelCheckout` | [`0xec35b1C658700EEA457bf7a32717601Ab6972169`](https://robinhoodchain.blockscout.com/address/0xec35b1C658700EEA457bf7a32717601Ab6972169) | [Sourcify](https://repo.sourcify.dev/4663/0xec35b1C658700EEA457bf7a32717601Ab6972169) |
| `ReceiptAnchor` | [`0x37023035AF54AA9Aeefc9B406602bD514d6AC292`](https://robinhoodchain.blockscout.com/address/0x37023035AF54AA9Aeefc9B406602bD514d6AC292) | [Sourcify](https://repo.sourcify.dev/4663/0x37023035AF54AA9Aeefc9B406602bD514d6AC292) |
| `Owner Safe` | [`0xE2fB32b5f69c59436aa5f80b24f99fFb2a8F1FaC`](https://robinhoodchain.blockscout.com/address/0xE2fB32b5f69c59436aa5f80b24f99fFb2a8F1FaC) | Safe 2-of-3 wallet |
| `Fee Safe` | [`0xE86a26892C9f356ABF5150258048000B22799060`](https://robinhoodchain.blockscout.com/address/0xE86a26892C9f356ABF5150258048000B22799060) | Safe 2-of-3 wallet |

This section is generated from the files (`python3 .github/scripts/readme-deployments.py`).

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability, and for the privileged functions, trust assumptions, invariants
and known risks. CI builds and tests every package and runs Slither, Semgrep and Gitleaks on every push.

## Requirements

- [Bun](https://bun.sh) 1.4.5
- [Foundry](https://getfoundry.sh) 1.8.4 (solc 0.8.28 is set in `foundry.toml`)
- Node 24 for the website, Python 3.12 for the Python client (versions are pinned in `.tool-versions` and `web/.nvmrc`)
- Postgres and Redis

## Contracts

```sh
cd contracts
forge build
forge test
```

## Services

```sh
cd app
bun install
bun run migrate      # set up the database
bun run dev          # API
bun run worker
```

## Website

```sh
cd web
bun install
bun run dev          # http://localhost:5190
```

Routes, build settings and browser checks are in [web/README.md](web/README.md).

### Configuration

All config comes from environment variables and is checked at startup (`app/src/config.ts`). The main ones:

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://localhost/kestrel_dev` | Postgres |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Queues and rate limits |
| `CHAIN_ID` | `4663` | `46630` is Robinhood Chain testnet |
| `PUBLIC_RPC_URL` | Robinhood Chain public RPC | |
| `RPC_URLS` | empty | Comma-separated private RPCs, used first |
| `PORT` | `8080` | API port, on `127.0.0.1` unless `LISTEN_HOST` is set |
| `WEB_ORIGINS` | empty | Comma-separated site origins allowed to call the API |
| `PROVIDER_MODE` | `mock` | `live` uses the real card provider |
| `PROVIDER_LIVE_WRITES` | `false` | Live money calls are refused until this is `true` |
| `KESTREL_FEE_BPS` | `150` | Kestrel fee, 1.5% |
| `FEE_SAFE_ADDRESS` | empty | Safe that receives the fee |
| `CHECKOUT_ADDRESS` | empty | `KestrelCheckout`; empty turns the one-transaction path off |
| `RECEIPT_ANCHOR_ADDRESS` | empty | `ReceiptAnchor`; empty turns anchoring off |
| `LOG_LEVEL` | `info` | |

Every server setting is described in [`app/scripts/server/env.example`](app/scripts/server/env.example). Never commit
`.env` files or keys; they are ignored by `.gitignore`.

### Deployment file

`app/deployments/<chain id>.json` is the one record of deployed contracts. The deploy script writes it, and the table under
[Deployments](#deployments) is generated from it and checked by CI.

## API

Routes are versioned under `/v1`, except `/health`. The OpenAPI document is at `/v1/openapi.json`; the full list is in
[app/README.md](app/README.md#api-routes).

| Route | |
| --- | --- |
| `GET /health` | Service status |
| `GET /v1/catalog` | Cards on offer, with limits and fees |
| `POST /v1/checkout/quote`, `GET /v1/checkout/{id}` | Quote a card, then follow the order |
| `POST /v1/checkout/{id}/topup` | Load a card that has been issued |
| `POST /v1/topup/quote` | Bring USDG in from another chain |
| `/v1/orgs/{id}/...` | Members, spend policy, approvals, batches, API keys and webhooks |
| `GET /v1/ledger` | Ledger export (API key) |
| `GET /v1/receipts/{orderId}/proof` | Receipt and its proof against the chain |

Developers can try the API on Robinhood Chain testnet, with a mock card provider and no real money, at
`https://sandbox-api.get-kestrel.com`. See [Developer sandbox](app/README.md#developer-sandbox).

## Checks

```sh
cd app && bun run typecheck && bunx biome check . && bun test src
cd contracts && forge build && forge test
cd web && bun run lint && bun run typecheck && bun run test && bun run build
cd sdk && bun test
cd sdk-python && python3 -I -m unittest discover -s tests -t .
.github/scripts/ci-local.sh   # every CI job on this machine
```

The commit and push hooks are described in [.githooks/README.md](.githooks/README.md).

## License

[MIT](LICENSE)
