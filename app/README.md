# App: API and worker

Bun, Hono, Drizzle and viem. The API builds quotes and serves the site and the SDKs; the worker settles orders. Setup,
settings and the route table are in the [main README](../README.md); security notes are in [SECURITY.md](../SECURITY.md).

## API routes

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

## Developer sandbox

A separate instance of the same build for outside developers, at `https://sandbox-api.get-kestrel.com`: Robinhood Chain testnet (46630), the mock Provider, its own database, Redis db, env file and units. It is not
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

| Order                                                   | States                                                                 | Pays                                                                           | Kestrel fee                                    |
| ------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------- |
| Card order (`leg: card`)                                | built, landed, bridged, paid, **issued**, then **fulfilled**           | izipay's issue invoice (10 USD) plus the Relay fee                             | none                                           |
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
6. Expiry and refunds follow the first payment: an unpaid top-up expires with its price lock or invoice (paid later, it
   goes to review as `paid_after_expiry` for a refund, like a card order or a bulk row; `SECURITY.md`); a top-up whose
   Relay order fails or refunds is refunded in USDG on Robinhood Chain to the paying wallet, and its Kestrel fee stays
   as credit on the card for the next top-up; a top-up izipay does not show as credited 30 minutes after
   bridging goes to review (`topup_not_credited`) with a critical alert for the team; the worker looks again every
   5 minutes and closes it once izipay shows it credited (any answer but paid: item 7). The card order waits in `issued`
   while its first top-up is open.
7. **izipay cannot be read.** A bridged card order or top-up whose invoice cannot be read for 30 minutes goes to review
   (`invoice_unreadable_after_bridge`) with a critical alert. A read our own rate limit or Redis stopped does not count:
   the order stays `bridged` and is tried again. The worker looks again every 5 minutes, at most 3 orders a run in turn
   (`topup_not_credited` ones included): paid (a top-up: credited) moves the order on as usual; failed, expired or
   (a card order) still unpaid becomes the new review reason with one more alert, and from then on only a person moves the order.
   The same holds for a paid card order while izipay makes the card: a failed read uses no issue attempt, the order
   stays `paid`, and after 30 minutes it goes to review for the same reason and is checked in the same way.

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

## Server

Steps 1 to 5 (toolchain and contracts) are in [contracts/README.md](../contracts/README.md).

### 6. Provision the server

On a fresh Ubuntu or Debian, as root, from a copy of `app/scripts/server`:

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

### 7. Deploy the app

As root on the server, from the pinned copy. It refuses while an `#OWNER` line or `__DOMAIN__`
is left, runs the migrations first (`kestrel-migrate.service`), then starts `kestrel-api` and `kestrel-worker` and
checks `/health` by content (version = the sha, chain id); on any failure it goes back to the previous release.

```bash
KESTREL_ALLOW_REAL_DEPLOY=1 /usr/local/lib/kestrel/deploy.sh --sha <40-hex commit on origin/main>
/usr/local/lib/kestrel/deploy.sh --check
```

### Developer sandbox server (optional, off by default)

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
