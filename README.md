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
- `web/`: the website at get-kestrel.com (see [Website](#website)): marketing pages, checkout, order page and the org workspace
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
- `GET /health`: liveness, environment (`live` or `sandbox`), chain id and run state.
- `POST /v1/webhooks/provider`: signed card Provider events (HMAC-SHA256 of the raw body in `x-izipay-signature`, or
  `x-provider-signature`).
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
- Receipts: `GET /v1/receipts/:orderId/proof` (public): a landed order's receipt, its Merkle path and the hourly root
  the worker anchors on ReceiptAnchor; the SDKs' `verifyReceiptOnChain` / `verify_receipt_on_chain` check it against
  the chain (SECURITY.md, Receipt anchoring).
- `GET /v1/ledger` (API key with `ledger:read`); `GET /v1/openapi.json`.

### Developer sandbox
A separate instance of the same build for outside developers, at `https://sandbox-api.get-kestrel.com` once it is
deployed: Robinhood Chain testnet (46630), the mock Provider, its own database, Redis db, env file and units. It is not
a mode of the live API. `KESTREL_ENV=sandbox` marks it, and the process refuses to start with that setting on any other
chain, with a live Provider key or live writes, or on the live database or Redis db (SECURITY.md, Developer sandbox).

- **Keys.** The sandbox has its own organizations and keys. Its keys start with `kst_test_`; live keys keep the
  `kst_` format. Each API answers 401 to the other kind and says which kind it was sent.
- **Orders.** `POST /v1/sandbox/orders` (`orders:write`) makes a simulated order under the organization's real policy,
  budget and approvals. `POST /v1/sandbox/orders/:id/move` with `{"step":"pay"}` issues the card, `"deliver"` delivers
  it and `"fail"` sends the order to review (before `pay`) or fails the card (after it). `GET /v1/sandbox/orders/:id`
  reads it. The signed webhooks (`order.paid`, `order.review`, `card.delivered`, `card.failed`) are the real ones.
- **What cannot work there.** Relay has no route on testnet and testnet USDG cannot be minted, so no real quote can be
  paid. Checkout quotes, bulk batch payments and wallet top-ups answer 409, a simulated order has no calls to sign, no
  ledger entry and no on-chain receipt, and nothing is emailed. Test the decode step (`verifyOrder`) with the SDKs'
  shared vectors.
- **First key.** `POST /v1/sandbox/keys` with `{"name":"My app"}` answers with a new test organization and an API key
  with every scope, shown once. No sign-up; at most 5 an hour per network. The live API has no such route.

## Order flow (two-step card)
With a Provider whose face value is a separate top-up (izipay; `faceValue: 'topup'` in the adapter), a card is one
card order plus one top-up order per payment onto it, all on the normal order machine
(`app/src/modules/orders/states.ts`):

| Order | States | Pays | Kestrel fee |
| --- | --- | --- | --- |
| Card order (`leg: card`) | built, landed, bridged, paid, **issued**, then **fulfilled** | izipay's issue invoice (10 USD) plus the Relay fee | none |
| Top-up (`leg: topup`, `parentOrderId` = the card order) | built, landed, bridged, paid, fulfilled (or expired, refunded, review) | izipay's top-up invoice for the amount (2.5% plus 0.10 USD) plus the Relay fee | 1.5% of the amount, less the card's fee credit |

1. The buyer quotes and pays the card order as today. Its quote shows the expected second payment
   (`topupEstimate`) and says plainly that the card is issued first and then loaded by a second payment. When izipay
   issues the card, the worker stores it and moves the order `paid -> issued`: the card exists with a zero balance.
2. `GET /v1/checkout/:id` returns `progress.topup`: `due` (the first top-up is still to pay), `available` (a top-up can
   be built now), `credited` (how many top-ups are on the card) and the latest top-up. The card order's payer calls
   `POST /v1/checkout/:id/topup` (`buyer`, `payWith`, `atomic`, and `amountUsd` for a repeat top-up). The API asks
   izipay for a top-up invoice for the card, bound to the card order and to the new order id (izipay's idempotency
   key), and returns a normal order with the calls to sign. Another wallet gets `404`, as for an unknown order. One
   top-up can be open per card (a database index enforces it); asking again returns the open one while it can still
   be signed.
3. The worker treats the top-up like any payment: it must land with its own Relay deposit from the payer, bridge, and
   then wait for izipay to report the top-up `completed` (the card is credited) before `paid -> fulfilled`. The first
   credited top-up moves the card order `issued -> fulfilled`; that move needs a credited top-up in code
   (`TOPUP_CREDITED_ONLY`).
4. **No deadline, repeatable.** An issued card stays open for top-ups for as long as it exists: there is no window and
   no attempt cap, and no state ends a card for an unpaid top-up (`unfunded` is left in the database enum only; no
   transition reaches it). The first top-up is the face value the card was quoted for. After it, the payer may top the
   same card up again any number of times, one open at a time, naming the amount (whole cents, inside the product's
   range). Each top-up is its own payment with its own Kestrel fee in the same operation.
5. **Daily caps.** Repeat top-ups are held to three caps per UTC day, in USD put on cards: per payer wallet
   (`CARD_TOPUP_PAYER_DAY_MICROS`, default 250 USD), per org for an org's cards (`CARD_TOPUP_ORG_DAY_MICROS`, default
   1,250 USD) and across everyone (`CARD_TOPUP_GLOBAL_DAY_MICROS`, default 5,000 USD). Every top-up opened that day
   counts, the first ones too, except expired and refunded ones; the first top-up itself is never refused by them (its
   amount was checked on the velocity windows with the card). A refusal says what is left ("You can top up 20 USD more
   today."). While orders are closed (wind-down) a repeat top-up is refused; a first top-up still completes its card.
6. Expiry and refunds follow the first payment: an unpaid top-up expires with its price lock or invoice; a top-up whose
   Relay order fails or refunds is refunded in USDG on Robinhood Chain to the paying wallet, and its Kestrel fee stays
   as credit on the card for the next top-up; a top-up izipay has been paid for but has not credited 30 minutes after
   bridging goes to review (`topup_not_credited`) with a critical alert for the team; the worker looks again every
   5 minutes and closes it once izipay shows it credited. The card order waits in `issued`
   while its first top-up is open.

The site's order page offers the second signature when the order is `issued`, decodes the top-up before the wallet
sees it (`web/src/lib/cardTopup.ts`: a top-up of this card, for this card amount, fee within 1.5% in total), and the
SDKs do the same with `cardTopup` plus `verifyCardTopup` / `card_topup` plus `verify_card_topup`
(`sdk-python/tests/card_topup_vectors.json` is shared by both); for a repeat top-up pass its amount as `cardMicros`.
A one-invoice Provider (the mock) keeps the single payment with the fee.

## Card Provider (izipay)
The live Provider is izipay (D7), in `app/src/modules/provider/izipay.ts`; `PROVIDER_MODE=mock` and
`PROVIDER_LIVE_WRITES=false` stay the defaults, and invoice, issue, cancel and top-up refuse before any call while
writes are off.
- **Mapping.** An order's Provider invoice is izipay's card issue invoice (`POST /cards/issue`, `pay_currency
  usdtbsc`, USDT on BNB Chain); Kestrel's invoice id is the izipay card id, and invoice state, issue and status all
  read `GET /cards/{id}`. izipay issues on payment, so `issue` only checks the card is paid and belongs to the order.
  izipay has no resend or cancel: both refuse (`RESEND_UNSUPPORTED`, `ALREADY_DELIVERED`, `CANCEL_UNSUPPORTED`).
- **Money rules.** Kestrel never asks izipay to pay from the account balance; any answer funded from the balance, or a
  first answer already paid with no invoice, is refused (`FUNDED_FROM_BALANCE`). An invoice on another network, with
  no expiry or above the issue fee plus the network fee is never shown as payable.
- **Fees.** Quote = izipay issue fee (10 USD) + the smallest whole-cent top-up that lands the face value at 2.5% plus
  0.10 USD network fee (half-up cents, as izipay answers); minimum top-up 5 USD.
- **Two payments per card.** izipay's issue invoice pays the issue fee only, and the face value is a second top-up
  invoice izipay opens only after the card is issued (`409 CARD_NOT_READY` before). So a card order is paid in two
  signatures, both from the same wallet; Kestrel never holds the money between them (D4). See Order flow below.
- **Cardholder email.** izipay requires one and sends its payment verification codes there, so it gets the recipient's
  own address.
- **Cards per day.** New cards stop at izipay's account limit `IZIPAY_DAILY_CARD_LIMIT` (50 a day on the live plan,
  shared with any other user of the same izipay account), per UTC day, with "sold out for today" (503). A quote counts
  when it is made, paid or not: izipay does not document whether unpaid issue requests count. One network takes at most
  10% of the day, an organization that has paid before 50%, and 20% is kept for buyers who have paid before
  (`IZIPAY_DAILY_SHARE_*_PCT`, `IZIPAY_DAILY_PAID_RESERVE_PCT`). The team is alerted once at 70% and once when it is
  full.
- **Card delivery.** izipay never emails the card number. Once a card is loaded, Kestrel emails the recipient a private
  link; they confirm a code sent to the same address and see the card (`app/src/modules/delivery`). Live mode needs
  `BATCH_EMAIL_KEY`, `MAIL_API_KEY` and `MAIL_FROM`.
- **Checks.** `bun test src/modules/provider`; the fork run with `FORK_RUN_PROVIDER=live` runs the order path through
  the adapter against the recorded-response mock (`app/scripts/fork-run/izipay-mock.ts`, no network);
  `bun scripts/izipay-sandbox.ts` is a read-only sandbox smoke (sandbox key only; balance, card list, a tampered
  signature, catalog, quote).

## Checks
```bash
cd app && bun run typecheck && bunx biome check . && bun test src
cd contracts && forge build && forge test
cd web && bun install --frozen-lockfile --ignore-scripts && bun run lint && bun run typecheck && bun run test && bun run build
cd sdk && bun test && cd ../sdk-python && python3 -I -m unittest discover -s tests -t .
.github/scripts/ci-local.sh   # every CI job on this machine (logs and the commit sha in .ci-local/logs/<time>/)
```

Fork run (not a CI job: it reads the public RPCs to fork them, and sends only to its own local anvil):
```bash
bash contracts/script/fork-run.sh   # every transaction Kestrel sends or asks a user to sign, on local forks of 4663 and Arbitrum
```
It starts anvil (4663 at the latest block on 127.0.0.1:18700, Arbitrum One on :18701), Postgres (:5483) and Redis
(:6433), deploys with `Deploy.s.sol`, checks with VerifyDeploy, runs the owner Safe setters, every buyer path through
the app's own builders, SDK checks and worker (Relay API and Provider mocked), refund matching, and receipt anchoring by the worker's own
hourly job (sealing, anchoring, a proof checked against the chain, an owner supersede caught), then stops
each process by its pid. Results: `contracts/cache/fork-run/result.json` and `tables.md`. Keys come from anvil's public
test mnemonic (indexes 40 to 56) and are fork-only.

### Git hooks
The hooks are committed in `.githooks/`; point each clone at them once:
```bash
git config core.hooksPath .githooks    # or: bash .github/scripts/setup-hooks.sh (also sets the executable bits)
```
- `pre-commit`: the public guard (`.githooks/public-guard.sh`).
- `commit-msg`: refuses a message that names an AI tool or carries a co-author trailer.
- `pre-push`: tests exactly the commit being pushed, not the working tree. It refuses the push when the working tree
  has uncommitted changes, exports each pushed sha with `git archive` into a fresh temporary directory, runs that
  commit's `.github/scripts/ci-local.sh --fail-fast` there, and refuses the push on the first failed job. The logs are
  copied to `.ci-local/logs/<timestamp>-<sha>/`, and their `HEAD` file names the pushed sha. It needs everything the
  local CI needs (Bun, Foundry, Python, semgrep, gitleaks, slither, Postgres `kestrel_test` and Redis on localhost).
  The GitHub jobs skip themselves on a private copy of the repository, so there this hook is the CI on every push. The only supported skip
  is explicit and printed: `KESTREL_SKIP_PREPUSH=1 git push`; a skipped commit still needs a green `ci-local.sh` run
  before any release. (`git push --no-verify` bypasses every hook; do not use it.)

## Deploy
From a fresh clone, in this order. Nothing here holds a secret: keys stay in an encrypted keystore or a hardware
wallet on the deployer's machine, and server secrets are typed into `/etc/kestrel/*.env` on the server only.
Broadcast only with the owner's go.

1. **Clone and toolchain.** Install the pinned versions (`.tool-versions`, `.github/.tool-versions`, `web/.nvmrc`:
   Bun 1.4.5, Foundry 1.8.4, Python 3.12, Node 24 for `web/`), then:
   ```bash
   git clone <repo-url> kestrel && cd kestrel
   bash .github/scripts/setup-hooks.sh
   .github/scripts/ci-local.sh            # every job green on the commit you will deploy
   ```
2. **Contracts: build and test.** `contracts/lib` is vendored (no submodules).
   ```bash
   cd contracts && forge build && forge test --no-match-path 'test/fork/*'
   ```
3. **Deploy (`contracts/script/Deploy.s.sol`).** The owner is the owner Safe from the constructor (no transfer step);
   the deployer key only pays gas. Environment (exported in the shell, not written to a file in the repo):
   `ROBINHOOD_RPC_URL` (or `ROBINHOOD_TESTNET_RPC_URL` for 46630), `KESTREL_OWNER_SAFE`, `KESTREL_FEE_SAFE`,
   `KESTREL_USDG`, `KESTREL_RELAY_DEPOSITORY`, optional `KESTREL_ANCHORER` (zero: only the owner anchors) and
   `KESTREL_PERMIT2` (default: canonical Permit2). The script refuses any chain but 4663, 46630 and 31337 and checks
   the pinned USDG, depository and Safe facts before anything is sent.
   ```bash
   cd contracts
   forge script script/Deploy.s.sol --rpc-url robinhood                        # dry run, sends nothing
   forge script script/Deploy.s.sol --rpc-url robinhood --broadcast --account <keystore-name>
   ```
   With `--broadcast` it writes `app/deployments/<chainId>.json` (or `KESTREL_DEPLOYMENT_FILE`), the record the API,
   VerifyDeploy and this README read. Its `block` is Robinhood Chain's own block number (`ArbSys.arbBlockNumber()`,
   the number the explorer and receipts show), not the EVM's `block.number`, which on 4663 is the parent chain's.
4. **Verify (`contracts/script/VerifyDeploy.s.sol`, read-only, never `--broadcast`).** Checks the live chain against
   the record: code and codehash, every immutable, the owner and pending owner of both contracts (it fails on any
   owner other than the recorded Safe, except a pending hand-over from the `deployer` the record names), unpaused, the
   anchorer and the anchor start hour. The depository allowlist is a mapping, so it is rebuilt from the checkout's
   `DepositoryUpdated` logs read from the record's `block` to the chain's current block through the RPC (both in
   Robinhood Chain's own block numbers): it fails when that replay finds a depository beyond the recorded one, disagrees
   with live state, or does not start at or before both contracts' creation (the constructors' ownership logs and the
   checkout's first allowlist entry must be inside it), and on a record `block` that is the parent chain's number. It is only as complete as
   the logs the RPC returns, and it does not check what the recorded depository itself does.
   ```bash
   forge script script/VerifyDeploy.s.sol --rpc-url robinhood
   ```
5. **Record the addresses.** Regenerate the "Deployments" section from the record and commit both together:
   ```bash
   python3 .github/scripts/readme-deployments.py && python3 .github/scripts/readme-deployments.py --check
   git add app/deployments README.md
   ```
6. **Provision the server** (fresh Ubuntu or Debian, as root, from a copy of `app/scripts/server`):
   ```bash
   ./provision.sh --preflight                          # what it would do
   ./provision.sh --domain <domain> --repo-url <git url>
   ./provision.sh --deploy-key                         # add the printed public key as a read-only deploy key
   ```
   It writes `/etc/kestrel/db.env` itself and `/etc/kestrel/api.env` and `worker.env` from
   `app/scripts/server/env.example`. Fill every `#OWNER` line there on the server (`FEE_SAFE_ADDRESS`,
   `ALERT_WEBHOOK_URL`, `RECEIPT_ANCHOR_ADDRESS` from the deployment record, and in `worker.env` the anchorer's
   `ANCHORER_KEYSTORE_FILE` and `ANCHORER_PASSWORD_FILE`: an encrypted keystore from `cast wallet new` and its password
   file, both `kestrel-worker`-owned and chmod 600, for the address the owner Safe set as ReceiptAnchor's anchorer), set
   `CHECKOUT_ADDRESS` from the deployment record, and keep `PROVIDER_MODE=mock` until go.
   After DNS points at the box: `./provision.sh --enable-caddy`.
7. **Deploy the app** (as root on the server, from the pinned copy). It refuses while an `#OWNER` line or `__DOMAIN__`
   is left, runs the migrations first (`kestrel-migrate.service`), then starts `kestrel-api` and `kestrel-worker` and
   checks `/health` by content (version = the sha, chain id); on any failure it goes back to the previous release.
   ```bash
   KESTREL_ALLOW_REAL_DEPLOY=1 /usr/local/lib/kestrel/deploy.sh --sha <40-hex commit on origin/main>
   /usr/local/lib/kestrel/deploy.sh --check
   ```
8. **Site (`web/`).** Deployed on Vercel from this repository; see [Website](#website).

### Developer sandbox (optional, off by default)
`app/scripts/server/sandbox/` holds its env example, units, Caddy site and one script. `provision.sh` and `deploy.sh`
know nothing of it, and it starts nothing until each step is run on the server as root:
```bash
cd app/scripts/server/sandbox
./sandbox.sh --preflight                                              # what it would do
./sandbox.sh --provision                                              # user, database, env, units (not enabled)
KESTREL_ALLOW_SANDBOX_DEPLOY=1 ./sandbox.sh --deploy --sha <40-hex>   # a sha that is already healthy live
./sandbox.sh --enable-caddy                                           # after the A record sandbox-api.<domain>
./sandbox.sh --off                                                    # stop and disable it; data stays
```

## Website
`web/` is the website at get-kestrel.com: a TanStack Start app (Vite, server-rendered shell, React pages). The design,
copy and animations are the design team's; the pages that move money run on the real API through `src/lib/`:

| Route | Uses |
| --- | --- |
| `/`, `/pricing`, `/blog`, `/blog/<guide>`, `/waitlist`, `/docs`, `/case-study`, `/privacy`, `/terms` | static content; the interest form stores only in the visitor's browser |
| `/checkout` | `GET /v1/catalog`, `POST /v1/checkout/quote` (or `POST /v1/orgs/:id/checkout/quote` and `POST /v1/orgs/:id/approvals` from the workspace), decode-before-sign, `POST /v1/checkout/:id/submitted`, cross-chain top-up via `POST /v1/topup/quote` |
| `/order`, `/order/:id` | `GET /v1/checkout/:id`; loading the card: `POST /v1/checkout/:id/topup`, decoded before signing |
| `/status` | `GET /v1/health`, `GET /v1/catalog`, the chain's RPC |
| `/contracts` | `src/config/contracts.json` (deployment record) |
| `/dashboard` | sign-in (`/v1/auth/*`, passkey or wallet), create or join an org, then orders, bulk batches, approvals, ledger and audit log, team, API keys, webhooks, policy, support, each under `/v1/orgs/:id/...`; owner changes ask for a fresh passkey or wallet proof. Card pools say "not available at launch". |

The browser keeps the session token in sessionStorage for the tab only. The sample workspace with invented data
(`src/kestrel/dashboard.jsx`) is built only with `VITE_DEMO=1` and is never the get-kestrel.com build.

Settings (Vercel project, root directory `web`, framework TanStack Start; `web/vercel.json` pins the install and build
commands). Environment variables, all read at build time:
- `VITE_API_URL`: API origin, default `https://api.get-kestrel.com`; it is also the only API host in the CSP.
- `VITE_FEE_SAFE`: the fee Safe address; empty refuses every checkout, so a build with `SITE_LAUNCHED=1` fails without it.
- `VITE_WC_PROJECT_ID`: WalletConnect project id (optional; adds WalletConnect hosts to the CSP).
- `SITE_LAUNCHED`: leave unset until launch. Unset, every response carries `X-Robots-Tag: noindex, nofollow` and
  `/robots.txt` disallows everything; `SITE_LAUNCHED=1` and a redeploy lifts both.

Headers (CSP limited to the API, the RPCs and Relay hosts checkout uses, HSTS, frame denial, referrer and permissions
policy) are set for every path in `web/site-headers.ts`, through the build's route rules and the server.

Checks: `bun run lint`, `typecheck`, `test` and `build` run in CI. The browser checks need Chrome and a local server:
`bun run build && bun run start` (port 5192) then `bun run checks` (every route at 390, 768, 1280 and 1920 px, headers,
robots, removed claims, and the signed-in workspace, checkout and order pages against an invented API answered in the
browser); `bun run dev:demo` (port 5193) then `bun run checks:demo` for the sample workspace's own suite.
Screenshots go to `web/checks/results/`. Font licences: `web/licenses/fonts-OFL.txt`.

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
