# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- One limits rule: a paid card counts only on the order's own buyer (smart-wallet payments through a shared sender no longer collide), and every global unpaid-order cap is shared out per network, per IPv6 /48 and per organization, with new organizations in a small pool; unpaid orders leave the cap when their invoice expires; quotes can hold a wallet for at most 60 minutes a day; expiry checks keep a reserved budget and never expire an order without a final on-chain search; organization creation is rate limited; ETH payments are not offered in batched wallet calls.
- Every owner action that changes members, API keys or webhooks needs a fresh proof from an existing credential, enforced by a test that classifies every route; webhook changes are audited and every audit row is written with its action; removed members are signed out and can be re-added; the server watcher follows the alert address in the main settings.
- A wallet's daily limit now counts what it actually pays; a stranger's unpaid quotes hold a wallet for at most one invoice lifetime and never affect company orders; a global cap on unpaid orders, a wider IPv6 network tier, a separate budget for expiry checks so paid orders always get card-provider calls, and a cached catalog.
- Sensitive account actions (adding a passkey or member, changing a role or policy, creating an API key, removing a passkey) need a fresh proof from a credential the member already holds; every such action is written to an audit log; members can list and remove passkeys and sign out everywhere; the server watcher keeps its secrets off process command lines.
- Spending limits hold under any load: every order route reserves cards and dollars per wallet, email, network and organization in one atomic step before calling the card provider or Relay; failed quotes count; IPv6 is grouped by network; every quote route is rate limited; a whole batch is checked against the buyer's limits.
- Background work is isolated: order and settlement jobs, webhooks and top-up checks run on separate queues with time limits, slow webhook endpoints are switched off, top-up checks back off, and part of the card provider and Relay call budget is kept for issuing cards.
- Payments are matched to orders on chain: an order counts as paid only with its own Relay deposit from its own buyer and the exact fee; every on-chain log is claimed once across all orders and batches; reported hashes are hints and the worker finds payments itself; refunds need a proven deposit; owners can attach a real payment to a stuck order.
- Alerts reach the team even when Redis is down; a one-minute watcher checks the API, worker, database, Redis and the sanctions list; the sanctions list refreshes itself; the close switch covers every order route; each passkey gets its own user handle; sign-in messages state their purpose.
- CI runs every check it names: ABI export checked against the contracts, admin-only functions and invariants listed in SECURITY.md checked against the code, a deploy record written by the deploy script and verified; stored secrets pin the AES-GCM tag length.
- Bulk card orders from CSV: up to 200 rows checked against the organization's rules, approved, paid in one wallet batch that is decoded line by line before signing, tracked live, with a downloadable report.
- Contracts hardened after the first review: an order names its payer and only that wallet can use its ids; hourly receipt roots are written in order with an owner correction that keeps history; the deploy script accepts only real multi-signer Safes and the pinned Relay contract; a verify script checks a live deployment.
- Outgoing webhooks for organizations: order paid or in review, card delivered, activated or failed; signed, encrypted secrets, address checks before every send, retries for about a day; verify helpers in both SDKs.
- Checkout through the Kestrel contract for wallets that cannot batch: one permit signature and one transaction, checked before signing in the site and SDKs and matched on chain before the order counts as paid. Off until the contract address is set.
- Organizations: passkey and wallet sign-in, members and roles, spending rules (per-card max, budgets, products, regions, memo, cost center), n-of-m approvals bound to the order, API keys with scopes and rate limits. Passkey smart accounts and capped gas sponsorship are built and switched off.
- Settlement: daily reconciliation of orders, ledger, Provider invoices and receipts; strict Relay refund matching; ledger statements as JSON or CSV (GET /v1/ledger, API key with ledger:read); Idempotency-Key on payment POSTs; owner exits for a card delivered late.
- Python SDK in the repo with the same pre-signing check as the TypeScript SDK (shared test vectors).
- Server kit: provision (Postgres, Redis, Caddy, country database), deploy with migrations and automatic rollback, API and worker services, backups, a wind-down switch that stops new quotes while open orders settle. /token address bot for the team group.
- Contracts: KestrelCheckout (one Permit2 or USDG-permit signature pays the Relay deposit and the fee in one transaction, buyer is always the depositor, each order paid once) and ReceiptAnchor (hourly write-once roots). 76 tests plus 5 fork tests on live Robinhood Chain; Cancun opcodes proven on both chains.
- Orders are stored in Postgres and settled by a worker: landed check on chain (one batched or deposit+fee transactions for USDG, both exact for ETH), Relay status, Provider payment, one guarded card issue, review state with a support id, ledger rows, owner refund script that prints an unsigned Safe transaction.
- POST /v1/checkout/:id/submitted records the payment hashes; top-up status shows the Relay route; CORS allowlist for the site (WEB_ORIGINS).
- Website: storefront, checkout with decode-before-sign, pay from another chain, order and status pages, contracts page.
- Fraud checks before any order is built: country gate (sanctioned and blocked regions, unknown refused in production), OFAC SDN wallet screening (official source, Redis, committed snapshot as seed), daily velocity per wallet, email and IP.
- OpenAPI at GET /v1/openapi.json (a test fails if a documented path is not served); TypeScript SDK in sdk/ with verifyOrder/verifyTopup (same decode code as the server); orders show the most the total may reach.
- Pay with ETH (one native Relay deposit, Chainlink and Relay prices within 0.5%) and top up from Base, Arbitrum, Ethereum or BNB Chain; GET /v1/catalog, POST /v1/topup/quote; Relay /quote/v3 with an API key.
- Single-card checkout: Relay EXACT_OUTPUT quote from USDG to the card invoice, quote guard bound to the Relay order, decode before sign, 15-minute price lock, POST /v1/checkout/quote and GET /v1/checkout/:id.
- Card Provider adapter: one Provider-agnostic interface (catalogue, quote, invoice, issue, status, resend, cancel),
  a mock Provider for tests and the fork, a signed live client (https only, rate budget, each signature sent once)
  and a signed Provider webhook that stores event ids only.
- Backend scaffold on Robinhood Chain (4663, testnet 46630): config, logging, RPC pool, rate limits, health route.
