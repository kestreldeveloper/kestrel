# Security

Report a vulnerability privately through this repository's security advisories. Please do not open a public issue.

Scope: the contracts in `contracts/src` and the API in `app/`. Kestrel stores no card numbers, CVVs or expiry dates.

## Contracts

Two contracts on Robinhood Chain (mainnet 4663, testnet 46630), source in `contracts/src`, solc 0.8.28, EVM Cancun
(proven on both chains, see `contracts/VERSIONS.md`). Neither is upgradeable.

### KestrelCheckout

What it does: a wallet buyer signs one Permit2 `PermitWitnessTransferFrom` whose witness is the order hash. The order
binds the order id, the Relay request id, the payer, the depository, the deposit amount, the fee amount, the fee Safe
and a deadline, and the payer must be the account sending the transaction (`order.payer == msg.sender`). In one
transaction `pay()` pulls exactly deposit + fee in USDG from the buyer, approves the depository for
exactly the deposit, calls `depositErc20(depositor = buyer, USDG, deposit, id = Relay request id)`, sends the fee to
the fee Safe and emits `CheckoutReceipt(orderHash, relayRequestId, payer, amountIn, fee)`. Any failure reverts the
whole transaction, so nothing moves.

`payWithPermit()` does the same with USDG's own EIP-2612 permit instead of Permit2. That permit does not contain the
order; the order is authorised by the payer sending the transaction themselves (`order.payer == msg.sender`, and only
`msg.sender`'s USDG can move).
If someone submits the buyer's permit first, the existing allowance is used, so that front-run cannot block the buyer.

`recordReceipt()` lets a passkey smart account end its own payment batch with the same `CheckoutReceipt` event. It is
permissionless, stores nothing and moves nothing; `payer` is always the caller.

Guarantees, each covered by unit, fuzz, invariant or fork tests:
- After every `pay`/`payWithPermit` the contract's USDG balance and its allowance to the depository are exactly what
  they were before. Buyer funds never stay in the contract between transactions.
- The buyer is always the Relay depositor, so Relay refunds go to the buyer, never to Kestrel or this contract.
- Each order id and each Relay request id can be used once per payer (on top of Permit2's own nonce). Used ids are
  keyed by `keccak256(abi.encode(payer, id))`, so a stranger who learns a buyer's ids cannot use them up: the stranger
  can only send an order whose payer is the stranger, which touches the stranger's own key and never the buyer's. An
  order paid through one path cannot be paid again through the other.
- A tampered order (amounts, split, request id, payer, depository, fee Safe), a signature for another spender, a
  submitter other than `order.payer`, an expired deadline, a wrong token or a permit for any amount other than
  deposit + fee is refused.
- Only allowlisted depositories can be called; a depository that pulls less than approved or sends tokens back makes
  the payment revert. Reentrancy into `pay`, `payWithPermit` and `rescue` is blocked.
- Stray tokens sent to the contract do not block checkouts.

Roles:
- **Owner**: a Safe (Ownable2Step: a new owner must accept; renouncing is disabled). It can `pause`/`unpause` new
  payments, add or remove depositories (only addresses with code can be added), and `rescue` tokens sent to the
  contract by mistake. Rescue always pays the immutable fee Safe; the owner cannot choose another destination.
- **Fee Safe**: immutable, set at deploy. Receives fees only.

What the owner cannot do: move a buyer's USDG (buyers approve Permit2 or sign a permit, never the owner), change the
fee Safe, change USDG or Permit2, change an order, or redirect a deposit. Pausing only stops new `pay` and
`payWithPermit` calls; payments already made are not affected, and `recordReceipt` keeps working.

Owner risk to know: the owner could allowlist a malicious contract as a "depository". Every order names its depository,
and a payment can only use the depository its own order names: in `pay()` the buyer's Permit2 signature covers the
whole order (depository included); in `payWithPermit()` the USDG permit does not cover the order, which is instead
authorised by the payer sending the transaction (`order.payer == msg.sender`), so the depository is whatever the
payer's own wallet submitted. The site refuses to build or prompt for an order naming a depository it does not know, so
a malicious entry only affects a buyer whose own transaction or signature names it. Owner setters (`pause`,
`setDepository`, `rescue`) take effect immediately, with no delay; allowlist changes emit `DepositoryUpdated`, so watch
them. The deploy script pins the Relay depository on 4663 by address and runtime codehash.

### ReceiptAnchor

Store of hourly Merkle roots over `CheckoutReceipt` events: `hourIndex = unix time / 3600` maps to one root.
Anchoring is contiguous from `FIRST_HOUR`, the immutable hour of deploy: each anchor must be for exactly `nextHour`
(the last anchored hour + 1), only after that hour has ended, so nothing before deploy can be written and no hour can
be skipped or written twice. An hour with no receipts is anchored with the zero root. Writers: the owner (the same
Safe, Ownable2Step, renounce disabled) and one anchorer address the owner names (the hourly job; zero means owner
only). The anchorer can only append. A wrong root is corrected only by the owner with `supersede(hour, root, reason)`:
the old root stays in `history(hour)` and `Superseded(hour, oldRoot, newRoot, reason)` is emitted; the anchorer
cannot supersede. A compromised anchorer can append wrong roots for the next hours (visible on chain, correctable by
the owner, who can also replace the anchorer at any time); it cannot backfill, skip ahead or change existing roots.

### Known risks and limits

- **Relay solver trust.** The deposit goes to Relay's depository; delivery of the Provider payment on the destination
  chain depends on Relay's solvers. If the route fails, Relay refunds the depositor (the buyer). Kestrel cannot
  recover funds from Relay on a buyer's behalf. The depository address is checked on chain (`cast code`) before it is
  allowlisted, and the fork tests pay into the real one.
- **USDG issuer controls.** USDG is an upgradeable proxy controlled by its issuer (24 h timelock on upgrades). The
  issuer can freeze addresses or change the token. A frozen buyer, depository, fee Safe or checkout contract makes
  payments revert (no funds are lost by the contract, which holds none). A USDG upgrade can change behaviour; the
  balance checks in `pay` revert if a transfer ever delivers less than asked.
- **Sequencer.** Robinhood Chain has a single sequencer and no L2 sequencer uptime feed on 4663. These contracts read
  no price feed, so a sequencer outage only delays payments; deadlines in orders are short (15 minutes) and a late
  order is refused rather than paid.
- **Receipts are not proof of a Kestrel order on their own.** Anyone can call `recordReceipt` with any values
  (`payer` is always the caller), and one transaction can emit several receipts. The backend treats an order as paid
  only when ALL of these hold for a `CheckoutReceipt`:
  1. the emitter is the deployed KestrelCheckout address (from the deployment file);
  2. `orderHash` equals the hash of the order the backend stored for this checkout (`hashOrder`, payer included);
  3. `payer` equals the wallet the order was issued to;
  4. the same transaction has the Relay depository's deposit event with that Relay request id, depositor = payer and
     exactly the order's deposit amount;
  5. the same transaction has the exact USDG fee `Transfer` to `FEE_SAFE` (none when the fee is zero);
  6. each log credits at most one order, and each order id and Relay request id is credited once.
- **No on-chain fee cap.** The fee is whatever the buyer signed. The server's quote guard and the site's pre-signature
  check limit it; the contract only guarantees the fee goes to the fee Safe.

## Privileged functions

Every function that changes state or is limited to a role, inherited ones included. CI fails when a contract gains one
that is not in this table, or when the "Who can call" column disagrees with the source
(`contracts/script/ci/privileged-functions.py --check`). Every owner setter takes effect immediately, with no delay.

<!-- privileged:start -->
| Contract | Function | Who can call | What it does |
| --- | --- | --- | --- |
| KestrelCheckout | `pay()` | payer (`order.payer == msg.sender`) | Pays an order with a Permit2 witness signature: deposit to the order's depository, fee to the fee Safe. |
| KestrelCheckout | `payWithPermit()` | payer (`order.payer == msg.sender`) | Same payment with USDG's EIP-2612 permit (or an existing allowance). |
| KestrelCheckout | `recordReceipt()` | anyone | Emits a `CheckoutReceipt` with `payer` = the caller; stores and moves nothing. |
| KestrelCheckout | `pause()` | owner | Stops new `pay` and `payWithPermit` calls. |
| KestrelCheckout | `unpause()` | owner | Allows them again. |
| KestrelCheckout | `setDepository()` | owner | Adds (code required) or removes a depository from the allowlist; emits `DepositoryUpdated`. |
| KestrelCheckout | `rescue()` | owner | Sends tokens sent to the contract by mistake to the immutable fee Safe. |
| KestrelCheckout | `renounceOwnership()` | owner | Always reverts: renouncing is disabled. |
| KestrelCheckout | `transferOwnership()` | owner | Offers ownership to a new account (Ownable2Step); nothing changes until it accepts. |
| KestrelCheckout | `acceptOwnership()` | pending owner | Completes an ownership transfer. |
| ReceiptAnchor | `anchor()` | owner or anchorer | Appends the root of exactly `nextHour`, only after that hour has ended. |
| ReceiptAnchor | `supersede()` | owner | Replaces an anchored root with a reason; the old root stays in `history`. |
| ReceiptAnchor | `setAnchorer()` | owner | Names or clears (zero) the anchoring account. |
| ReceiptAnchor | `renounceOwnership()` | owner | Always reverts: renouncing is disabled. |
| ReceiptAnchor | `transferOwnership()` | owner | Offers ownership to a new account (Ownable2Step); nothing changes until it accepts. |
| ReceiptAnchor | `acceptOwnership()` | pending owner | Completes an ownership transfer. |
<!-- privileged:end -->

## Invariants

Each is an `invariant_` function in `contracts/test/Invariants.t.sol`, run by an adversarial handler (200 runs x depth
500). CI fails when one named here is missing from the tests, or a test invariant is not named here
(`contracts/script/ci/check-invariants.py`).

<!-- invariants:start -->
| Test contract | Invariant | What it guarantees |
| --- | --- | --- |
| `CheckoutInvariantTest` | `invariant_valueConserved` | Every successful payment is exactly deposit + fee out of the payer, split exactly between the depository and the fee Safe; a malicious depository never keeps tokens. |
| `CheckoutInvariantTest` | `invariant_noBalanceNoAllowance` | The checkout never keeps buyer funds or leaves an allowance to any depository. |
| `CheckoutInvariantTest` | `invariant_oneDepositPerOrder` | One deposit per successful payment, and the used-id storage matches the payments that succeeded. |
| `CheckoutInvariantTest` | `invariant_onlyPayerUsesIds` | No one but its payer can use up an order id or Relay request id. |
| `CheckoutInvariantTest` | `invariant_rolesFixed` | Owner, fee Safe and the allowlist never change under attacker calls. |
| `AnchorInvariantTest` | `invariant_contiguous` | Anchored hours are exactly `FIRST_HOUR .. nextHour - 1`, with no gap. |
| `AnchorInvariantTest` | `invariant_rolesRespected` | Strangers, retired roles and the anchorer never supersede or anchor out of turn. |
| `AnchorInvariantTest` | `invariant_rootsMatchGhost` | Every anchored hour holds the last root written by a successful anchor or supersede, its history is every replaced root, and it was anchored only after it ended. |
<!-- invariants:end -->

## Payment attribution (API)

How the API decides that an on-chain payment belongs to an order (`app/src/modules/orders/attribution.ts`,
`payments.ts`, `advance.ts`).

- **One matcher for every pay path.** USDG atomic batch, USDG deposit and fee sent apart, ETH, KestrelCheckout
  `payWithPermit` and bulk batches all go through `matchPayment`. An order lands only on the Relay depository's own
  deposit event (`RelayErc20Deposit` or `RelayNativeDeposit`, from an allow-listed depository) that carries the
  order's deposit id, names the payer as depositor and moves the exact amount of the right asset, plus the exact fee to
  the fee Safe: a USDG `Transfer` from the payer (in the deposit's own transaction, or a transaction with no Relay
  deposit in it), a whole ETH transaction from the payer, or, on the contract path, the checkout's transfer in the same
  receipt with exactly one `CheckoutReceipt` for the stored order hash. A `Transfer` to the depository alone never
  counts.
- **Each log pays once.** Every deposit and fee the matcher uses is written to `payment_claims` (unique on chain id,
  transaction hash, log index; an ETH fee uses log index -1) in the same database transaction that lands the order. A
  log another order or batch already holds is skipped; a race that reaches the index is a critical alert and nothing
  lands. Reconciliation flags any `deposit:` or `fee:` ledger posting without a claim, and any claim without a posting.
- **Reported hashes are hints, not proof.** `POST /v1/checkout/{id}/submitted` and the batch `submitted` route accept
  any well-formed hash with 202. At most `PAYMENT_HINTS_MAX` hints are kept per order or batch (the oldest unproven
  dropped first) and posts past `PAYMENT_HINTS_PER_MIN` are accepted but not stored. A hash already reported for
  another order is accepted too: hints never decide who a transaction pays, and a stranger's post can neither block nor
  replace the buyer's. Hints never mined within `PAYMENT_HINT_DEAD_SEC` stop holding the order.
- **The worker searches on its own.** It reads hints first; when they do not match and the order is older than
  `PAYMENT_SCAN_GRACE_SEC`, it searches `eth_getLogs` over the last `PAYMENT_SCAN_BLOCKS` blocks for the order's
  deposit id from the payer (and, for USDG, the fee transfer). The audit row records whether hints or the search found
  the payment. While the search fails the order is never expired.
- **No refund or owner exit without proof.** `refundPlan`, `scripts/refund-review.ts` and `recordOwnerRefund` refuse an
  order with no claimed deposit, one already refunded, and one whose Provider invoice is paid or unreadable; the
  amount is at most what the claims prove (the fee only with a claimed fee). Marking a late delivery or a Relay refund
  also needs a claimed deposit.
- **Owner attach.** A payment the worker could not tie to an order (an ETH fee nobody reported: the order goes to
  review as `deposit_without_fee`) is attached with
  `bun scripts/refund-review.ts --attach-payment <id> --tx <hash> [--tx <hash>] --reason "<text>"`, which runs the same
  matcher and claims, and moves review to landed.
- **A paid card counts on the wallet that paid it** (review r2-money-01). When an order lands, the matcher's deposit
  transaction gives the sender (`tx.from`); the card is committed to that wallet's daily window (the buyer's, unless
  someone else sent the deposit) in one Redis script that also drops the order's quote hold and its unpaid-order
  entry. A wallet already at its daily cards or USD in paid cards does not get the card counted: the order lands (the
  money is on chain) and goes to review as `wallet_limit_at_payment`. The script answers once per order (a marker
  kept two days), so the worker's retries and an owner attach never count a payment twice; when Redis does not answer,
  the landed step counts it on its next run.
- **Quote binding.** The checkout guard requires the quote's top-level `requestId` and every step's status-check
  request id to equal the steps' request id, and binds the deposit id (the quote's order id) into the server-side
  decode, which refuses a deposit carrying any other id, approvals above the deposits into the same depository, and a
  permit whose EIP-712 domain is not USDG's ("Global Dollar", version "1").

## Velocity and rate limits (API)

How the API caps what one client, wallet, recipient or organization can order (`app/src/modules/fraud/velocity.ts`,
`app/src/lib/ratelimit.ts`; reviews r1b area A, r2-money-01 and r2-money-02).

- **One reservation before any upstream call.** Every order-creating route (public quote, org quote, top-up quote,
  batch pay) reserves its cards and USD in ONE Redis Lua script before any Provider or Relay call. The script checks
  every window the order touches and adds the reservation to all of them, or to none, so parallel requests cannot pass
  a limit together. A batch reserves every row at once and is refused whole when any window would pass its limit.
- **Windows (rolling 24 h).** Buyer wallet: `VELOCITY_CARDS_PER_DAY` cards and `VELOCITY_USD_PER_DAY` that the wallet
  PAYS (see below). Client network: `VELOCITY_CARDS_PER_IP_DAY` and `VELOCITY_USD_PER_IP_DAY`, its own setting, keyed
  by the IPv4 address or the IPv6 /64 (IPv4-mapped IPv6 counts as the IPv4 address), stored hashed. An IPv6 client
  also counts in its /48 at `IPV6_48_MULTIPLIER` (default 8) times the /64 limits, so one site cannot multiply its
  limit by rotating /64s; IPv4 has one tier. Recipient email: `VELOCITY_CARDS_PER_EMAIL_DAY` and
  `VELOCITY_USD_PER_EMAIL_DAY`, keyed by the address trimmed, lowercased and without a `+tag`. Organization (org
  quotes and batches): `VELOCITY_CARDS_PER_ORG_DAY` and `VELOCITY_USD_PER_ORG_DAY`, set by Kestrel; an org's own
  policy can only be stricter. Top-up quotes (one Relay call each): `TOPUP_QUOTES_PER_BUYER_DAY` per buyer wallet and
  `TOPUP_QUOTES_PER_IP_DAY` per network.
- **Commit, release, expiry.** A reservation is committed when the order is built, before it is stored. A build that
  fails before the Provider invoice is asked for releases it; one that fails after (the invoice exists, the upstream
  budget is spent) keeps counting until `VELOCITY_HOLD_SEC` has passed, so failing quotes cannot be repeated without
  limit. On the network, email and org windows (and the unpaid-order cap) a built order counts for 24 h (one hour for
  the cap) whether or not it is paid. A reservation older than the hold time is never committed: that build is refused
  ("took too long") instead of counted past a limit.
- **The wallet window counts payments, not quotes** (review r2-money-01). Anyone can name any wallet as the buyer, so
  an unpaid order only holds the buyer wallet until its invoice expires (at most `VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC`,
  30 minutes); the card is committed to the wallet for 24 h when a payment from it lands (see Payment attribution).
  An org quote or batch sees only the wallet's paid cards and that org's own holds, never public holds, so a stranger
  cannot stop an org paying from its known wallet at all, and a retail wallet for at most one invoice lifetime.
- **Unpaid-order cap** (review r2-money-02). At most `UNPAID_ORDERS_PER_HOUR` (default 240) public orders built and
  not yet paid in any hour, checked in the same script before any Provider or Relay call; past it public quotes get
  503 `NO_CAPACITY` with `Retry-After` (seconds until the oldest one leaves the hour). Org quotes and batch rows have
  their own share, `UNPAID_ORDERS_PER_HOUR_ORG` (default 400), so a public flood never stops them. A payment removes
  its order from the cap.
- **Provider lanes for unpaid orders** (review r2-money-02). The invoice-state read when an unpaid order expires runs
  in the `expiry` lane, at most `PROVIDER_EXPIRY_PER_MIN` (default 4) calls a minute and never from the fulfilment
  reserve, so junk orders expiring cannot take the calls a paid order needs. When no permit is left, the order expires
  on the invoice's own expiry time once `PROVIDER_EXPIRY_NO_READ_GRACE_SEC` (default 300) have passed after it
  (reconciliation still catches an invoice paid elsewhere). `GET /v1/catalog` is served from a per-process cache at
  most `CATALOG_CACHE_SEC` (default 60) old.
- **Request rate limits.** Every order-creating POST is limited to `QUOTE_RATE_PER_IP_MIN` requests a minute per
  network (and an IPv6 /48 to `IPV6_48_MULTIPLIER` times that), before authentication or validation, and the org routes (org quote, batch upload, batch pay) to
  `QUOTE_RATE_PER_ORG_MIN` a minute per organization; API keys keep their own per-key limit. Past a limit the answer
  is 429 with `Retry-After`.
- **Fail closed.** When Redis errors or does not answer within 2 s, the reservation and the rate limit both refuse
  with 503 "The service is busy. Please try again shortly." Nothing is sent upstream. (Tests may opt into failing open
  under `NODE_ENV=test` only.)
- **Known limits.** Batches larger than the wallet limit are refused for every org. A higher, owner-granted tier for
  vetted organizations does not exist yet. The top-up quote window per buyer wallet still counts quotes (a top-up
  is a Relay call, not a card); a stranger can use up a wallet's daily top-up quotes but not its card buying. Wallet
  entries written before the r2 change keep counting until they are 24 h old.

## Accounts, sessions and privileged actions (API)

How a member proves who they are, and what a stolen session can and cannot do (`app/src/modules/auth/`,
`app/src/modules/orgs/routes.ts`; review round 2, r2-ops-01).

- **Sign-in.** A member signs in with a passkey (user verification required) or a wallet (SIWE, one purpose per
  statement and nonce). A session is a random token, stored hashed, sent as an HttpOnly cookie or a bearer token.
- **Step-up for privileged actions.** A session alone never adds a credential or performs an owner action. The request
  must carry `stepUp`: a passkey assertion (user verification required) from a credential the acting member already
  holds, or a wallet SIWE message with that action's own statement. The client asks
  `POST /v1/auth/step-up/options` with the purpose, the org, the target and the exact body; the challenge (or wallet
  nonce) is single use, lives 5 minutes, and is bound to that purpose, org, target, a hash of the body and the
  session that asked for it. Any other body, target, session or purpose is refused (403). A missing proof answers 403
  `REAUTH_REQUIRED`. Step-up options are limited to 30 a minute per session.

| Action | Route | Who | Step-up purpose (target) |
| --- | --- | --- | --- |
| Add a passkey | `POST /v1/auth/passkey/add` | the member | `add-passkey` (the new credential id) |
| Remove a passkey or wallet | `DELETE /v1/orgs/:id/members/:memberId/credentials/:credentialId` (or `POST .../remove`) | the member for their own, an owner for any member | `remove-credential` (`memberId:credentialId`) |
| Invite or add a member or wallet | `POST /v1/orgs/:id/members` | owner | `add-member` |
| Change a role | `POST /v1/orgs/:id/members/:memberId/role` | owner | `set-role` (the member id) |
| Change the spending policy | `POST /v1/orgs/:id/policy` | owner | `set-policy` |
| Create an API key | `POST /v1/orgs/:id/api-keys` | owner | `create-api-key` |

- **A new passkey joins only what its prover holds.** `passkey/add` adds the new credential only to the memberships
  the proving credential belongs to, not to every membership of the session.
- **Never the last credential.** Removing a member's last passkey or wallet is refused (409). A credential removed
  from its last membership has its sessions ended at once. `GET /v1/orgs/:id/members/:memberId/credentials`
  lists them (the member for their own, owners for any member).
- **Sign out everywhere.** `POST /v1/auth/sessions/revoke-all` ends every session of every credential of the person.
- **Audit and notice.** Each credential add or remove, API key create or revoke, member add, role change, member
  removal, policy change and sign-out-everywhere writes an `auth_audit` row (actor, target, the proving credential).
  `GET /v1/orgs/:id/audit` shows owners every row of their org and other members the rows by or about them. Each
  credential add or remove also raises an operator alert keyed to the member (`credential-added:` or
  `credential-removed:`); there is no member email yet.
- **JSON only.** The routes that read their body through `jsonBody` (auth, orgs, batches, webhooks) refuse a body sent
  with another content type (415), so a cross-site form post cannot reach them.

## Server secrets (ops)

- **No secret on a command line.** Command lines are readable by every local user (`ps`, `/proc/<pid>/cmdline`).
  `kestrel-watch.sh` gives redis-cli the Redis password in `REDISCLI_AUTH` (read from a `kestrel-watch` 0600 file) and
  gives curl the webhook URL as a config on stdin (`curl -K -`). `provision.sh` matches and writes the Redis password
  through a pattern file and awk's environment, never a grep or sed argument (r2-ops-02).
- **Least environment.** The watch and alert units load only `/etc/kestrel/watch.env` (root:kestrel-watch 0640:
  health URL, Redis host, port and password file path, webhook URL), written by `provision.sh --watch-env` on each
  deploy, never `api.env` or `db.env`.
