# Security

Report a vulnerability privately through this repository's security advisories. Please do not open a public issue.

Scope: the contracts in `contracts/src` and the API in `app/`. Kestrel stores no card numbers, CVVs or expiry dates: they pass through the API in memory only, when the recipient opens their card ("Private card link").

**Review status: not independently audited.** The review rounds named in this file (r1a, r1b, r2, r3 and their finding
ids such as r2-money-01) are internal reviews by the team, not audits. Two automated security reviews were also run for the team on commit
`9cc5830` (not by an audit firm). Their pre-signing findings SDK-01, SDK-03, SDK-04, M-2 and L-3 to L-5 are fixed;
SDK-02 is narrowed, not fixed: the client now refuses a deposit id that differs from the order it holds, but it still
takes the API's first answer on which Relay order that id names. That trust is deliberate and is described under
"Decode before sign" below. A re-score of the same reviews on `fe39822` raised Lows that are fixed in the tree after
it, each with a test that failed before the fix: ACC-02, ACC-03, MON-04, MON-L1, MON-L2, MON-L3, LIM-03, LIM-04,
SDK-05, and repository review findings L-6 (token-CA bot) and L-7 (deploy check); the Info item on the batch
approval re-count is fixed the same way. A final re-score on `e8a18f5` found the first MON-L3 fix incomplete (junk
from many sources, and the per-order post budget, could still keep the buyer's hint out) and one new Low, SDK-06 (the
TypeScript `cardMicros` pin refused a bigint, so the SDK README's own call refused every order); the repository
re-score of the same commit found the L-7 fix incomplete (a deployment record whose block points after the deploy).
All three are fixed in the tree after it, each with a test that failed on `e8a18f5`.
Nothing here is a third-party guarantee.
Scope of the automated reviews: `contracts/src`, `app/`, `sdk/`, `sdk-python/`, the shared decode code and `.github/`.
`web/` was outside one report's scope, and third-party code in `contracts/lib` was not reviewed.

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

**Deploy check** (`contracts/script/VerifyDeploy.s.sol`, repository review L-7). Before an ownership hand-over is
accepted, the record may say PENDING; that passes only while each contract's current owner is the `deployer` the
record names, never any other interim owner. The check also replays every `DepositoryUpdated` log from the record's
block (in `KESTREL_LOG_CHUNK` blocks, default 10000) and fails on a log of the wrong shape, an allowlist that differs
from the replay, or a depository allowlisted beyond the one the record pins. The record's block must reach back to
creation (L-7 residual): the first `OwnershipTransferred` log of each contract in the replayed range must be its
constructor's (previous owner zero), and the checkout's first `DepositoryUpdated` log must come from that same
creation transaction, so a record pointing at a later re-emit of the pinned depository fails. The replay is only as
complete as the logs the RPC returns. Block numbers (fork run finding F1): on Robinhood Chain the EVM's `block.number`
is the parent chain's block number, while eth_getLogs counts the chain's own blocks, so the record's block, the
replay's upper bound and the "future" check all use `ArbSys(0x64).arbBlockNumber()` on 4663 and 46630
(`contracts/script/ChainBlock.sol`; `block.number` on a local chain), and a record whose block is at or below the parent
chain's number fails by name before any log is read. Regressions: `contracts/test/poc/L7VerifyDeployRegression.t.sol`
(including the late-record-block case), `contracts/test/poc/F1L2BlockRegression.t.sol` and
`contracts/test/VerifyDeploy.t.sol`. Every external function of `KestrelCheckout`, `ReceiptAnchor`
and `IRelayDepository` carries NatSpec.

### ReceiptAnchor

Store of hourly Merkle roots of Kestrel's receipts: `hourIndex = unix time / 3600` maps to one root. The roots are
built by the worker's anchoring job over every landed order, whatever the pay path (see Receipt anchoring below; the
contract's NatSpec still says `CheckoutReceipt` events, which is narrower than what is anchored).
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
  no price feed, so a sequencer outage only delays payments. KestrelCheckout refuses an order past its deadline (15
  minutes), but a payment sent as plain wallet calls has no deadline on chain: it can be mined after its order
  expired. The worker finds such a payment for 7 days and a person refunds it ("Payments mined after the order
  expired", below).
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

## Receipt anchoring

The worker's hourly job (`app/src/modules/receipts/`) is the anchorer `ReceiptAnchor` names. It runs every
`ANCHOR_EVERY_SEC` in one worker at a time (Redis lock; correctness does not depend on it).

- **Leaf (`kestrel.receipt.v1`).** One leaf per landed order:
  `keccak256(keccak256(abi.encode(bytes32 keccak256("kestrel.receipt.v1"), uint256 chainId, bytes16 orderId,
  address payer, uint8 payWith, uint256 amountIn, uint256 fee, bytes32 relayRequestId, bytes32 txHash,
  uint64 landedAt)))`: `orderId` is the 32 hex digits after `ord_`; `payWith` 0 is USDG, 1 is ETH; amounts are in the
  pay unit (USDG micros or wei) and `fee = total - amountIn`; `txHash` is the landed payment transaction (zero when none
  was recorded); `landedAt` is the app's landing time in seconds. A field that does not fit its type stops the seal
  (alert); nothing is guessed. The tree is OpenZeppelin's StandardMerkleTree shape: leaves sorted, inner node =
  keccak256 of the sorted pair, so a proof is checked with `MerkleProof.verify`. A leaf hashes 32 bytes and an inner
  node 64, and verifiers rebuild the leaf from the fields, so an inner node is never accepted as a receipt
  (property-tested in `leaf.test.ts`). An hour with no leaves anchors the zero root; one leaf is its own root.
- **Which hour a receipt is in.** Hours are sealed in chain order (`nextHour`), never before the hour ended
  `ANCHOR_LAG_SEC` ago and the chain clock passed its end. Sealing an hour takes every landed order not already in a
  sealed hour whose `landedAt` is before the hour's end, under one advisory lock, and checks that none is left. An
  order whose landing is committed after its hour was sealed therefore goes into the next sealed hour (its leaf keeps
  the real `landedAt`): no receipt can land in an already-anchored hour and be left out. Orders that landed before
  `FIRST_HOUR` go into the first hour. The proof endpoint reports the anchoring hour. Sealed rows (`receipt_hours`,
  `receipt_leaves`) are never edited; the job re-derives the root from the stored leaves before every send and stops
  (critical alert) if they disagree.
- **Sending.** One transaction per hour, contiguous from `nextHour`, at most `ANCHOR_MAX_HOURS_PER_RUN` per run. The
  chain is read first, so a re-run is a no-op. The transaction is simulated, signed, and its hash, nonce and signed
  bytes are stored before the broadcast. After a broadcast that may have reached the node, only those same bytes are
  sent again (dropped or stuck: rebroadcast, warning alert); a new transaction is signed only when the stored one is
  provably dead (reverted, or its nonce used by another transaction with no receipt for it). The contract accepts only
  `nextHour`, so no hour is written twice. The first failure stops the run (no later hour is sent, none skipped).
- **Anchored means safe.** An hour is marked `anchored` (and the proof says `anchored: true`) only once the chain's
  `safe` block holds its root, not on receipt.
- **Never supersede.** If the chain holds another root for a sealed hour (an owner anchor or supersede, or a reorg), the
  hour is marked `mismatch`, a critical alert names both roots, and the job sends nothing until the chain holds the
  sealed root again. Only the owner Safe can `supersede`; the job never calls it. Anchored hours of the last week are
  read back each run, so an owner supersede is caught too.
- **Key.** The anchorer key is an encrypted Web3 v3 keystore (`cast wallet new`) whose path is
  `ANCHORER_KEYSTORE_FILE`; the password is in `ANCHORER_PASSWORD_FILE`. Both owned by `kestrel-worker`, chmod 600 (the
  job refuses group- or world-readable files). Only the paths are in the environment: a key, mnemonic, seed or
  password variable for the anchorer stops the boot (`config.ts`), and the decrypted key lives only in the signer (no
  log, no file, no argument). Without the files, or when they do not open, the job only watches (critical alert) and
  hours are not anchored. A key that is not the contract's `anchorer` sends nothing (critical alert).
- **Alerts and health.** Lag (the oldest finished hour not on chain) over `ANCHOR_ALERT_LAG_SEC` (2 h) is critical.
  `/health` shows `receiptAnchor.lastAnchoredHour` and its lag when anchoring is on.
- **Proofs.** `GET /v1/receipts/{orderId}/proof` (public, rate limited per network) returns the fields, leaf, path,
  root, hour and status. The SDKs (`sdk/src/receipts.ts` `verifyReceiptOnChain`, `sdk-python/kestrel/receipts.py`
  `verify_receipt_on_chain`) rebuild the leaf, fold the path and compare with `ReceiptAnchor.rootOf(hour)` read at the
  `safe` block from the address the caller holds. Shared vectors: `sdk-python/tests/receipt_vectors.json`.
- **Limits.** The database is the only copy of the leaves: a restore that loses `receipt_leaves` rows of hours not yet
  anchored would put those orders into a later hour, and losing anchored rows loses their proofs (the roots stay on
  chain). Backups cover both tables. A gas price rise above a signed transaction's price leaves it pending (stuck
  alert): the job does not re-sign it at a higher price; the owner can wait or clear the nonce.

## Decode before sign (site and SDKs)

The site, the TypeScript SDK and the Python SDK decode the exact calls the API returns before any wallet prompt
(`app/src/shared/decode.ts`, copied byte for byte to `sdk/src/decode.ts` and `web/src/lib/decode.ts`, ported to
`sdk-python/kestrel/decode.py`; `sdk-python/tests/vectors.json` holds the cases all of them must answer the same way,
and the app tests replay it through both ports).

- **Strict wire parsing.** Call values and every shown amount must be canonical decimal strings in `[0, 2^256)`; call
  data must be even-length hex; addresses must be 20-byte hex. A negative, hex, padded, signed or underscored value is
  refused before any sum is taken, and the decode refuses a negative or out-of-range bigint passed in directly.
- **The deposit must pay the expected Relay order.** Every deposit call must carry the deposit id (`depositId` on the
  order or top-up) the client holds; a batch-mode check without one is refused. In contract mode the order's Relay id
  must equal it when one is given.
- **Top-ups are pinned client side.** The source token, decimals and symbol come from a table built into the client per
  chain id (Base, Arbitrum and Ethereum USDC, BNB Chain USDT), never from the response being checked; the chain is the
  wallet's own, every call must be for it, and a top-up carries no fee line.
- **The Python client** sends only to `https` (or `http` on localhost) and follows no redirect, so the API key never
  leaves the configured host (repo audit L-4).
- **The fee is capped client side** (audit SDK-05). The SDKs pin Kestrel's fee rate (150 bps, `KESTREL_FEE_BPS` /
  `max_fee_bps`): the fee line in the decoded calls must not pass that rate of the card amount. When the integrator
  passes the card amount it expects (`cardMicros`, a bigint or a canonical decimal string, audit SDK-06 /
  `card_micros`, an int or a canonical decimal string), the order's card amount must equal it exactly; an
  ETH fee is checked against the deposit with 1% slack for the ETH price. Values the integrator does not pin (the card
  amount when not given) still come from the API.

- **A card's top-up payments** (two-step Provider). `verifyCardTopup` / `verify_card_topup` and the site's
  `decodeCardTopup` refuse a top-up that is not marked as one, names another card order, or shows another amount than
  the one pinned (`cardMicros`: the face value for the first top-up, the amount asked for on a later one), and hold
  the top-up's fee to 1.5% of that amount, on the first top-up together with the fee the card payment already carried
  (a later one is told apart by `creditedTopups` / `credited_topups`; without it the check assumes a first top-up). How
  many top-ups a card had is the API's word on the site. The card payment of a two-step card itself carries no fee and passes the normal check (`sdk-python/tests/vectors.json` has the fee-less cases).

### What the check still takes on the API's word

- **Which Relay order the deposit id names.** The client checks that the deposit pays the id in the order it fetched;
  it does not ask Relay what that order delivers (destination, recipient, amount out). A dishonest API could quote an
  id for a Relay order that pays someone else, and the check would pass. The SDKs accept the id the integrator held
  from the first fetch (`expectDepositId` / `expect_deposit_id`) so a re-fetched order cannot move it, but the first
  answer is trusted. Checking the Relay order itself (`/requests` by id) is not done yet.
- **The fee Safe, the USDG and depository addresses** are what the integrator (or the site's build config) passes in;
  they are not fetched from the API.
- **Prices and the card itself.** The check bounds what leaves the wallet (no more than the total shown, to the
  allowed contracts only); it cannot see whether the Provider issues the card.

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
- **The deposit must be funded by the payer** (audit MON-01). The depository's event names a depositor the caller
  chose, so naming the buyer proves nothing. A USDG deposit counts only with a USDG `Transfer` of the exact amount
  from the payer to that depository in the same transaction, logged before the deposit, and each such `Transfer`
  funds one deposit (two rows need two). An ETH deposit counts only when the payer sent its transaction (`tx.from`),
  as the ETH fee already must. On the contract path the checkout pulls the funds from `msg.sender == payer` itself.
  The funding `Transfer` must be this deposit's own pull: it sits after the depository's previous deposit event in the
  transaction, and it is written to `payment_claims` (kind `funding`) with the deposit, so in a shared bundle another
  order's deposit can never count it (audit MON-04).
  A deposit a stranger funded while naming the buyer is refused (`deposit_mismatch`) on every path: hints, the
  worker's search, the expiry search, one-row org batches and owner attach. So a stranger's deposit can never be
  paired with the buyer's fee: the fee stays free for the buyer's own order. Smart-wallet USDG payments still land
  (the buyer's USDG moves whoever sent the transaction); ETH from a wallet whose transactions a bundler sends does
  not, as before.
- **Each log pays once.** Every deposit and fee the matcher uses is written to `payment_claims` (unique on chain id,
  transaction hash, log index; an ETH fee uses log index -1) in the same database transaction that lands the order. A
  log another order or batch already holds is skipped; a race that reaches the index is a critical alert and nothing
  lands. Reconciliation flags any `deposit:` or `fee:` ledger posting without a claim, and any claim without a posting.
- **Reported hashes are hints, not proof.** `POST /v1/checkout/{id}/submitted` and the batch `submitted` route accept
  any well-formed hash with 202. Hints are kept per source (audit MON-L3: the poster's hashed network on the public
  route, the reporting member on the batch route). The buyer's own source is the network that asked for the quote
  (stored on the order as `client_source`) or the member who created the batch. That source has `PAYMENT_HINTS_MAX`
  reserved slots that only its own posts can replace, its own budget of `PAYMENT_HINTS_PER_MIN` posts a minute that
  no other source counts against, and the worker reads its hints first. Every other source keeps at most
  `PAYMENT_HINTS_MAX` (its own oldest unproven hint dropped first) with its own per-minute budget; together the other
  sources keep at most 8 times `PAYMENT_HINTS_MAX` (the one holding the most gives way, on a tie the one whose newest
  hint is oldest, the poster's own source last) and share a ceiling of 8 times `PAYMENT_HINTS_PER_MIN` posts a
  minute, which never applies to the buyer's source; the worker reads them round-robin. So a poster on any other
  network can neither push out nor block the hints of the network that asked for the quote. A report from a different
  network than the quote's (the buyer changed networks, or an integrator quoted from its own server) counts as another
  source: it keeps its own slots and budget, but enough other sources can push it out, and the order then waits for
  the worker's own search or the owner's attach. The answer's `stored` is true only when every reported hash is kept
  when the call returns; posts past a budget are accepted with `stored: false`. Hints proven to come from the payer
  are never dropped. A hash already reported for another order is accepted too: hints never decide who a transaction
  pays. Hints never mined within `PAYMENT_HINT_DEAD_SEC` stop holding the order.
- **The worker searches on its own.** It reads hints first; when they do not match and the order is older than
  `PAYMENT_SCAN_GRACE_SEC`, it searches `eth_getLogs` over the last `PAYMENT_SCAN_BLOCKS` blocks for the order's
  deposit id from the payer (and, for USDG, the fee transfer). The audit row records whether hints or the search found
  the payment. While the search fails the order is never expired.
- **Payments mined after the order expired** (`app/src/modules/orders/late.ts`). For 7 days after the invoice of an
  expired order (a card, a bulk row or a card load), a job every 5 minutes reads the Relay deposit events of the blocks
  since its last run, once for all these orders and the open ones, and looks for their deposit ids. It stays about 2
  minutes behind the head. An open order's hit is kept until the order lands or expires, so a payment the usual search
  missed (an RPC outage of a few minutes) is not lost. Its place is kept in Redis and moves only after a range was read, so an RPC failure or a restart skips nothing
  (an alert follows after an hour of failures, and a range that fails is asked for in smaller pieces); with the place lost it starts again before the oldest of these orders.
  A hash reported for an expired order is read at once, also after the 7 days. A hit (the order's id, buyer, whole amount and own asset) only says where to look: the same
  matcher as for any payment decides (deposit id, exact amount, token, depository, the buyer's own funds, no log
  claimed by another order), and anything else leaves the order expired. A match claims its logs, writes its ledger
  entries and moves the order to review as `paid_after_expiry`, with one critical alert that names the order and the
  transaction. The worker never issues or loads a card for it, because the Provider invoice is over. The refund rules
  below apply unchanged: Relay's own refund is recorded when it is found, and an owner refund is refused after it and
  while the route is open. A deposit whose fee was not found is taken in without the fee (the alert says so; only the
  deposit can be refunded; for a single order an attach can add the fee). A payment that was found and is still undecided
  after an hour (its receipt cannot be read, for example) is alerted too. A bulk batch that had closed reads `delivering`
  again while a row is in review; `batch.completed` is not sent a second time. When another load of the same card is open, the alert comes at once and the
  order moves to review when that load has ended (one open load per card is a database index). **Limit:** a payment
  first mined more than 7 days after the expiry is seen only when its hash is reported or the owner attaches it.
- **No refund or owner exit without proof.** `refundPlan`, `scripts/refund-review.ts` and `recordOwnerRefund` refuse an
  order with no claimed deposit, one already refunded, and one whose Provider invoice is paid or unreadable; the
  amount is at most what the claims prove (the fee only with a claimed fee). They also refuse while the Relay route is
  not final (pending, waiting or unreadable), and after Relay refunded the deposit itself, so the buyer is never paid
  back twice (audit MON-L2): an owner refund needs Relay's status `success` or `failure`. `recordOwnerRefund` also
  reads the refund transaction on chain before recording it: a successful transaction whose logs hold exactly one USDG
  Transfer from the fee Safe (`FEE_SAFE_ADDRESS`) to the order's payer for exactly the recorded amount, mined after the
  order's claimed deposit, and not a transaction any order claimed as a payment; a hash cannot be recorded twice
  (unique index). An owner refund is USDG only, so an ETH transfer is not accepted as one. Marking a late delivery or a
  Relay refund also needs a claimed deposit. A top-up in review leaves it only when izipay shows it credited (by the
  owner, or by the worker for `topup_not_credited` and `invoice_unreadable_after_bridge`), and a two-step card shown
  delivered goes to `issued`, never straight to `fulfilled`: its face value is still unpaid.
- **An invoice the Provider could not show** (`invoice_unreadable_after_bridge`) is read again by the worker. Every 5
  minutes it reads at most 3 orders in review, in turn. Only the Provider's own answer `paid` (a top-up: credited) puts
  the order back to paid, on the exact row version it read, and the issue call uses the order's one idempotency key.
  Any other answer becomes the review reason, with its own alert, and the worker never touches the order again (a top-up
  paid but not credited is still watched). An owner refund is refused while the worker still watches the order
  (`invoice_unreadable_after_bridge`, `topup_not_credited`), so a buyer cannot get both the refund and the card. izipay
  issues on payment, so the issue step only reads: a failed read there uses no issue attempt, and after 30 minutes the
  order goes to review for the same reason. An answer that breaks a rule (a card paid from our balance) still counts,
  and two of them send the order to review for a person. A read that never left this server (our rate limit, Redis) does
  not send an order to review; one that can never be sent (no key, no top-up support, a bad id, a base URL that does not parse) does while the order waits for its invoice; an order already paid stays `paid` and the daily reconciliation lists it. An order that
  waits longer than 30 minutes this way is listed by the daily reconciliation.
- **Relay's own ETH refund** is closed by the owner with
  `bun scripts/refund-review.ts --match-relay <id> --reason "<text>" [--amount <wei>]`. Relay's status must be `refund`
  and name the order's claimed deposit, and exactly one transaction it names must be a successful plain ETH transfer
  from a Relay address to the payer, mined after the deposit and not a payment on record. The amount is the whole
  deposit; when Relay kept its gas (at most 1%) the owner names the exact wei. A refund paid inside a contract call
  shows no such transfer and stays in review.
- **Owner attach.** A payment the worker could not tie to an order (an ETH fee nobody reported: the order goes to
  review as `deposit_without_fee`) is attached with
  `bun scripts/refund-review.ts --attach-payment <id> --tx <hash> [--tx <hash>] --reason "<text>"`, which runs the same
  matcher, funding rule and claims, and moves review to landed (an expired order: to review, as above). A
  KestrelCheckout payment attaches too: the attach rebuilds the stored order hash and checks the `CheckoutReceipt` as the worker does (audit MON-L1).
- **A paid card counts on the order's buyer** (reviews r2-money-01, r3-money-01). A landed payment proves the buyer's
  own funds moved: the deposit is funded by the buyer (above) and the fee comes from the buyer (a USDG Transfer from
  the buyer, `msg.sender == payer` in KestrelCheckout, or an ETH fee transaction from the buyer), so a stranger
  funding a deposit that names someone else never lands, alone or with the buyer's fee. The API refuses to boot in production with `KESTREL_FEE_BPS=0`, where that proof would be missing.
  The card is committed to the buyer wallet's daily window and to nothing else: the transaction's sender (`tx.from`)
  is never a key, because for smart wallets it is a shared bundler or relayer. One Redis script also drops the
  order's quote hold and its places in the unpaid-order caps, and marks an org order's org as having a paid history.
  A wallet already at its daily cards or USD in paid cards does not get the card counted: the order lands (the money
  is on chain) and goes to review as `wallet_limit_at_payment`. The script answers once per order (a marker kept two
  days, which also keeps an over-limit answer for the landed step), so the worker's retries and an owner attach never
  count a payment twice; when Redis does not answer, the landed step counts it on its next run.
- **Quote binding.** The checkout guard requires the quote's top-level `requestId` and every step's status-check
  request id to equal the steps' request id, and binds the deposit id (the quote's order id) into the server-side
  decode, which refuses a deposit carrying any other id, approvals above the deposits into the same depository, and a
  permit whose EIP-712 domain is not USDG's ("Global Dollar", version "1").

## Card top-up payments (API)

A two-step card (`app/README.md`, Order flow) is a card order plus one top-up order per payment onto the card
(`app/src/modules/checkout/card-topup.ts`). An issued card stays open for top-ups with no deadline and no attempt cap;
after the first (the face value) its payer may top it up again any number of times.

- **Who can build one.** Only the card order's payer: any other wallet gets the same `404` as an unknown order. The
  order id is the capability (as for `GET /v1/checkout/:id`), and the route is rate limited per IP like a quote.
- **What an order id shows.** Whoever holds an order id can read the order with no sign-in and no time limit, cards of a
  bulk batch included. The recipient's card link contains the order id, so the recipient can read it too: the product,
  the card amount and fees, the status, the support id, the Relay request id, and the id and status of the latest load
  payment, which can be read the same way. The answer never names an email, organization, batch or memo. For 3 days
  after a quote it also has the payment data, which shows the paying wallet; after that, and always for a batch card,
  it has neither. The app sets no rate limit on this GET: an id it does
  not know costs one Redis read and one database query.
- **Bound to one card.** Each top-up asks izipay for a top-up of the card stored for that order, with the top-up's own
  order id as idempotency key, and refuses an invoice that would land less than the amount, is already paid, or is
  funded from the izipay balance (`FUNDED_FROM_BALANCE`). One open top-up per card (unique index
  `orders_one_open_topup_leg_uq`); building again returns the open one. One top-up is prepared per payer wallet at a
  time (a Redis lock around the cap check and the izipay call).
- **Paid by the buyer.** A top-up lands only on the payer's own funded Relay deposit (MON-01), the same matcher as every
  payment, with the Kestrel fee in the same operation. The first top-up reserves no limits of its own: the card order
  reserved the velocity windows for the face value. A repeat top-up names its amount (whole cents, inside the
  product's range) and is held to three caps per UTC day on top-ups opened that day, unpaid ones included until they
  expire, expired and refunded ones excluded: per payer wallet (`CARD_TOPUP_PAYER_DAY_MICROS`, 250 USD), per org
  (`CARD_TOPUP_ORG_DAY_MICROS`, 1,250 USD) and across everyone (`CARD_TOPUP_GLOBAL_DAY_MICROS`, 5,000 USD). Builds by
  different payers at the same moment are not serialised, so the org and global caps can be passed by the builds in
  flight at once (each is still a real payment by its payer). A repeat top-up is refused while orders are closed.
- **Fee once.** Each top-up's fee is 1.5% of its amount less the card's credit: fees this card paid and kept (the card
  payment's fee, fulfilled top-ups' fees, and refunded top-ups' fees a refund did not return) less the fee due on its
  delivered top-ups. A refunded top-up's kept fee is used once, by the next top-up.
- **Credited, not just paid.** The card order becomes `fulfilled` only from a top-up izipay reports as credited
  (`completed`); paid but not credited 30 minutes after bridging goes to review with a critical alert. Reconcile flags
  a card on a top-up order and a fulfilled or issued card order without exactly one card. `unfunded` is no longer
  reachable: it is left in the database enum (migration 0010) and no transition names it (a test proves it).
- **Griefing.** Whoever holds the order id and knows the payer's address can build (never sign) a repeat top-up. Its
  unpaid izipay invoice counts on the payer's day cap until it expires (about 30 minutes), so such a person can hold a
  payer's top-up room for that long at a time, from rate-limited networks; they can never move money or end the card.
- **Accepted.** The issue fee is spent once the card is issued; a buyer who never pays the first top-up keeps a
  zero-balance card that can still be loaded at any time.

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
  limit. On the network and org windows (and the unpaid-order cap) a built order counts for 24 h (one hour for the
  cap) whether or not it is paid; the wallet and email windows count payments (below). A reservation older than the hold time is never committed: that build is refused
  ("took too long") instead of counted past a limit.
- **The wallet window counts payments, not quotes** (review r2-money-01). Anyone can name any wallet as the buyer, so
  an unpaid order only holds the buyer wallet until its invoice expires (at most `VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC`,
  30 minutes); the card is committed to the wallet for 24 h when a payment from it lands (see Payment attribution).
  An org quote or batch sees only the wallet's paid cards and that org's own holds, never public holds, so a stranger
  cannot stop an org paying from its known wallet at all, and a retail wallet for at most one invoice lifetime.
- **The recipient email window counts payments too** (audit LIM-01). Anyone can name any email as the recipient, so
  it works like the wallet window: an unpaid card holds the email only until its invoice expires, and the card is
  committed to the email for 24 h when its payment lands (a payment that would pass the email's daily paid limit
  lands and goes to review like one past the wallet's). Public quotes from anyone, together, hold one email at most
  `VELOCITY_EMAIL_HOLD_BUDGET_MIN` (60) minutes in any 24 h, then hold it no longer. Org quotes and batch rows see
  only the email's paid cards and that org's own holds, never public holds, so strangers' quotes cannot stop an org
  paying a person at all.
- **Unpaid-order caps, rationed per client** (reviews r2-money-02, r3-money-02). At most `UNPAID_ORDERS_PER_HOUR`
  (default 240) public orders and `UNPAID_ORDERS_PER_HOUR_ORG` (default 400) org orders and batch rows are built and
  unpaid at once. An order holds its place only until its invoice expires (30 minutes), or until its payment lands.
  Each cap is shared out in the same script, before any Provider or Relay call: one network (IPv4 address or IPv6
  /64) holds at most `UNPAID_SHARE_NET_PCT` (10%) of the public cap and one IPv6 /48 at most `UNPAID_SHARE_NET48_PCT`
  (10%); an org with a landed payment holds at most `UNPAID_SHARE_ORG_PCT` (25%) of the org cap; an org with none
  yet holds at most `UNPAID_SHARE_NEW_ORG_PCT` (5%), and all such orgs together at most `UNPAID_NEW_ORG_POOL_PCT`
  (20%), so orgs with a paid history always have the other 80%. A client past its share gets 429; a full cap gets
  503 `NO_CAPACITY`; a request larger than a share gets 400 saying how many cards fit. `Retry-After` on every refusal
  is the time the counted entries really leave (a quote hold at its invoice expiry, a paid card after 24 h).
- **The Provider's cards per day are rationed** (`app/src/modules/provider/izipay-daily.ts`). izipay caps the cards an
  account issues per UTC day (`IZIPAY_DAILY_CARD_LIMIT`, 50) and every quote opens one; whether unpaid ones count is
  not documented, so a slot comes back only when the request never left this server. One Redis script counts the day
  and each share, all or none: one network (IPv4 address or IPv6 /64) at most `IZIPAY_DAILY_SHARE_NET_PCT` (10%), one
  IPv6 /48 at most `IZIPAY_DAILY_SHARE_NET48_PCT` (10%), an org with a landed payment at most
  `IZIPAY_DAILY_SHARE_PAID_ORG_PCT` (50%) instead of its network's share, and `IZIPAY_DAILY_PAID_RESERVE_PCT` (20%) is
  kept for wallets and orgs that have paid before. A batch takes all its cards or none. Past the day: 503 "sold out for
  today"; past a share: 429. Alerts once a day at 70%, when only the kept part is left, and when full. Known limits:
  about eight networks can still use up the open part with unpaid quotes, and a public quote can name a wallet that has
  paid before, so the kept part is bounded for the public by the network shares, not by proof of the wallet. Two orgs
  that have each landed one payment can hold the whole day, the kept part included, with unpaid quotes (50% each).
  What limits them is the wallet and network windows (`VELOCITY_CARDS_PER_DAY`, 10 per wallet at once, and
  `VELOCITY_CARDS_PER_IP_DAY`, 20 a day per network): 50 cards take a few wallets and three IPv4 networks, or one IPv6
  /48.
- **Quote holds on a wallet are bounded** (review r3-money-04). A wallet counts as held while any unpaid quote holds
  it. Quotes from anyone, together, hold one wallet at most `VELOCITY_WALLET_HOLD_BUDGET_MIN` (60) minutes in any
  24 h; after that, new quotes for it are still limited by every other window but hold the wallet no longer.
- **Self-serve orgs** (r3-money-02). `POST /v1/orgs` is limited to `ORG_CREATE_PER_IP_DAY` (5) a day per network and
  `ORG_CREATE_PER_48_DAY` (20) a day per IPv6 /48. Day-long network limits are sliding 24 h windows keyed on a stable
  hash of the network (audit LIM-02), not calendar days: requests just before and just after 00:00 UTC share one
  window, and `Retry-After` is when the oldest counted request leaves it.
- **Provider lanes for unpaid orders** (reviews r2-money-02, r3-money-03). The invoice-state read when an unpaid order
  expires runs in the `expiry` lane, at most `PROVIDER_EXPIRY_PER_MIN` (default 4) calls a minute and never from the
  fulfilment reserve, so junk orders expiring cannot take the calls a paid order needs. The lane has a floor:
  public quotes stop `PROVIDER_EXPIRY_FLOOR_PER_MIN` (2) calls a minute below their own ceiling. An order is never
  expired without either a successful invoice-state read, or (no read possible) its invoice expiry plus
  `PROVIDER_EXPIRY_NO_READ_GRACE_SEC` (300) AND a final on-chain search over the order's whole life (blocks since it
  was built, at `CHAIN_BLOCKS_PER_SEC_MAX` (10) a second) that finds no payment. A payment found then lands (late:
  review); a failed search leaves the order open.
- **Catalog** (r2-money-02, r3-money-05). `GET /v1/catalog` is served from a per-process cache at most
  `CATALOG_CACHE_SEC` (60) old; a failed Provider call is remembered `CATALOG_FAIL_CACHE_SEC` (10) (the last good
  catalog is served meanwhile when there is one); and one network may ask `CATALOG_RATE_PER_IP_MIN` (60) times a
  minute.
- **ETH fees are never batched.** An ETH fee is a plain transfer the matcher finds only as its own top-level
  transaction to the fee Safe. Inside an EIP-5792 batch (EIP-7702 or ERC-4337) it is an internal call that no log
  shows and the public RPC cannot trace, so an ETH quote with `atomic: true` is refused with a clear message, and the
  site sends ETH orders one transaction at a time.
- **Request rate limits.** Every order-creating POST is limited to `QUOTE_RATE_PER_IP_MIN` requests a minute per
  network (and an IPv6 /48 to `IPV6_48_MULTIPLIER` times that), before authentication or validation, and the org routes (org quote, batch upload, batch pay) to
  `QUOTE_RATE_PER_ORG_MIN` a minute per organization; API keys keep their own per-key limit. Past a limit the answer
  is 429 with `Retry-After`.
- **Fail closed.** When Redis errors or does not answer within 2 s, the reservation and the rate limit both refuse
  with 503 "The service is busy. Please try again shortly." Nothing is sent upstream. (Tests may opt into failing open
  under `NODE_ENV=test` only.)
- **Known limits.** Batches larger than the wallet limit, or than the org's share of the unpaid cap, are refused. A higher, owner-granted tier for
  vetted organizations does not exist yet. The top-up quote window per buyer wallet still counts quotes (a top-up
  is a Relay call, not a card); a stranger can use up a wallet's daily top-up quotes but not its card buying. Wallet
  entries written before the r2 change keep counting until they are 24 h old.

- **Each client has a share of the Provider's public lane** (audit LIM-03). Every `/v1` request runs as its hashed
  client network; a public-lane Provider call also takes a permit from that client's window, at most
  `PROVIDER_PUBLIC_CLIENT_PCT` (default 25%) of the public ceiling a minute, so one client cannot spend the whole
  public lane and refuse every other client's quotes.
- **Loopback and bounded bodies** (audit LIM-04). The API listens on `LISTEN_HOST` (default `127.0.0.1`; Caddy on the
  same host is its only client). The app refuses a body over 1 MB with a JSON 413 before any route reads it, and Bun's
  own limit is 2 MB, so the limits hold even if Caddy is bypassed.

### Limits: the one rule

Only a proven buyer's own payments touch its wallet window, and every global cap is rationed per client. A wallet's
paid cards are what its limit caps; a quote anyone makes only holds it briefly and within a daily budget. Every cap
that all clients share is split so that one network, one /48 or one org can take only its share, and orgs without a
paid history share a small pool. Upstream calls are reserved the same way: fulfilment first, then an expiry floor,
then public quotes.

### Accepted risks (limits)

- **A distributed attack can still fill the shared caps** (defaults). Public cap 240: each IPv4 network builds at
  most 20 cards a day (`VELOCITY_CARDS_PER_IP_DAY`, below its 24-order share), so **12 IPv4 networks** fill it at
  once, or **10 IPv6 /48s** (24 each). Keeping it full all day (each place frees when its 30-minute invoice expires:
  about 11,500 unpaid orders a day) needs about **576 IPv4 networks** or **72 /48s** (160 cards a day each). Org cap
  400: orgs with no landed payment can take only the 80-order pool, which **4 new orgs** fill at once; keeping it full
  all day (50 cards per org a day) takes about **77 new orgs** a day, i.e. **16 networks** at 5 orgs each or **4 /48s**
  at 20. Orgs with a paid history are untouched by that; **4 orgs that have each landed a real, fee-paying card**
  could fill the org cap (100 each). While a cap is full, new public buyers (or new orgs) get 503 with an honest
  `Retry-After`; a client with share left is never refused for another client's use below these numbers.
- **A wallet can be held up to 60 minutes a day** by strangers quoting for it (two 30-minute rounds), then not again
  that day. The same holds for a recipient email on the public route; org routes are never held by strangers.
- **Not built (owner decision):** a buyer signature on the quote (proving the named wallet asked for it) would let
  holds and shares follow the wallet instead of the network.

## Accounts, sessions and privileged actions (API)

How a member proves who they are, and what a stolen session can and cannot do (`app/src/modules/auth/`,
`app/src/modules/orgs/routes.ts`, `app/src/modules/webhooks/routes.ts`; review round 2, r2-ops-01; round 3,
r3-auth-01, -04, -08, -09).

- **Sign-in.** A member signs in with a passkey (user verification required) or a wallet (SIWE, one purpose per
  statement and nonce). A session is a random token, stored hashed, sent as an HttpOnly cookie or a bearer token.
- **Private card link.** A loaded card is delivered by an emailed link with no card data in it. The link's secret sits
  after `#`, so it is in no server log, and is derived from `BATCH_EMAIL_KEY`, not stored. Opening it needs the
  recipient's own address and a 6-digit code sent there (10 minutes, 5 tries, 5 an hour and 10 a day per card). The
  session lasts 15 minutes and allows 20 reads an hour; each read fetches the card from the Provider and answers
  `no-store`. The recipient's address is kept encrypted until the link is sent, or the order expires or is refunded; a
  card issued but never loaded keeps it. Whoever controls the recipient's mailbox can open the card.
- **Step-up for privileged actions.** A session alone never adds a credential or performs an owner action: every owner
  action is in the table below, and every other state-changing route is listed with the reason it needs no step-up in
  `app/src/modules/auth/stepup.routes.test.ts`, which reads the routes from the mounted app (a new route that is in
  neither list fails CI) and checks that each step-up route answers 403 `REAUTH_REQUIRED` to an owner session with no
  proof. The request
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
| Revoke an API key | `POST /v1/orgs/:id/api-keys/:keyId/revoke` | owner | `revoke-api-key` (the key id) |
| Remove a member (owners and approvers included) | `POST /v1/orgs/:id/members/:memberId/remove` | owner | `remove-member` (the member id) |
| Create a webhook | `POST /v1/orgs/:id/webhooks` | owner, or an API key with `webhooks:write` | `manage-webhook` (`create`) |
| Disable a webhook | `POST /v1/orgs/:id/webhooks/:hookId/disable` | owner, or an API key with `webhooks:write` | `manage-webhook` (`disable:<hookId>`) |
| Rotate a webhook secret | `POST /v1/orgs/:id/webhooks/:hookId/rotate` | owner, or an API key with `webhooks:write` | `manage-webhook` (`rotate:<hookId>`) |

- **What stays session-only, and why.** Sign-in and its challenges and nonces (they prove a credential themselves),
  step-up options (they change nothing), sign-out and sign-out-everywhere (they only end access), creating an org and
  accepting an invite (each carries a fresh, purpose-bound credential proof), and the buying routes (checkout quote,
  order proposals, batches, approval requests) that act within the policy an owner set with a step-up. Approving an
  order carries the approver's own passkey assertion or wallet signature over it.
- **Approvals count only while their approvers hold the role** (audit ACC-01). An approval counts when its member is
  still an active owner or approver of the org (not removed, not demoted, not the requester). The count is taken
  again when an approval is added, and again when the approved order or batch is built: a request whose live count
  fell below its threshold is pending again, and one approved for fewer approvals than the current policy needs is
  refused ("Ask for approval again"). Stale approvals stay in the record but are ignored. A batch counts again when
  it spends the approval, under the request's row lock, after the Provider and Relay calls: an approver removed while
  the rows were built no longer carries it.
- **Nobody approves their own API key's order** (audit ACC-03). An order proposed through an API key belongs to the
  member who created that key (and the member who added the key's member): that member cannot approve it, and an
  approval by them does not count.
- **An approval is spent only by the member who asked for it** (audit L-1). Another buyer of the same org naming the
  approval id is refused (403); the approval stays for its requester. An API key with `webhooks:write`
  manages webhooks without a step-up: creating that key needed one, and its changes are audited as the key.
- **A new passkey joins only what its prover holds.** `passkey/add` adds the new credential only to the memberships
  the proving credential belongs to, not to every membership of the session.
- **Never the last credential.** Removing a member's last passkey or wallet is refused (409). A credential removed
  from its last membership has its sessions ended at once.
- **Removing a member.** The member loses the org at once (memberships are read per request), and its passkeys and
  wallets leave with it (the audit row records which): a credential left on no active
  member anywhere has its sessions ended, and the same wallet or passkey can be added to the org again later. `GET /v1/orgs/:id/members/:memberId/credentials`
  lists them (the member for their own, owners for any member).
- **Sign out everywhere.** `POST /v1/auth/sessions/revoke-all` ends every session of every credential of the person.
- **What recovery leaves.** API keys and webhooks belong to the org, not to the credential that confirmed them, so
  removing a credential or signing out everywhere does not revoke them. Both answers (`confirmedByThisCredential`,
  `confirmedByYourCredentials`) and their audit rows (`apiKeysLeft`, `webhooksLeft`) list the ones still active whose
  creation that credential confirmed, for an owner to revoke. Open invites are different (audit ACC-02): removing a
  member, or demoting an owner, withdraws the open invites it made (`invitesRevoked`, and the code stops working);
  removing a credential and signing out everywhere list the open invites the person made (`invites`, audit
  `invitesLeft`).
- **Audit and notice.** Each credential add or remove, API key create or revoke, member add, role change, member
  removal, policy change, webhook create, disable or rotate, and sign-out-everywhere writes an `auth_audit` row (actor,
  target, the proving credential; an API key actor is `api_key:<keyId>`). The row is written in the same database
  transaction as the action: if it cannot be written, the action is rolled back (no unaudited change).
  `GET /v1/orgs/:id/audit` shows owners every row of their org and other members the rows by or about them. Each
  credential add or remove also raises an operator alert keyed to the member (`credential-added:` or
  `credential-removed:`); there is no member email yet.
- **JSON only.** The routes that read their body through `jsonBody` (auth, orgs, batches, webhooks) refuse a body sent
  with another content type (415), so a cross-site form post cannot reach them.

## Developer sandbox

- **A separate instance, not a mode.** The sandbox (`KESTREL_ENV=sandbox`) runs the same build with its own database,
  Redis db, env file, Unix user and units. The order, payment and settlement code has no sandbox branch: the setting is
  read only by the config checks, the Provider choice, the API key format, `/health`, the OpenAPI document and the
  sandbox routes (`app/src/lib/environment.ts`).
- **It refuses to start** (`app/src/config.ts`) unless the chain is 46630, the Provider is the mock and live writes are
  off, and with any Provider key that is not a sandbox key, a Provider secret, a receipt anchor, an anchorer keystore, a
  database whose name does not contain `sandbox`, or Redis db 0 (the live queues). So chain 4663 refuses the setting.
  The live instance is as strict as before: production refuses the mock Provider and sandbox Provider keys.
- **Keys do not cross.** `kst_test_` keys are refused live and `kst_` keys are refused in the sandbox by format, before
  any database read, so the answer never depends on whether the key exists. Every route that reads a Bearer key goes
  through that one check (`authenticateKey`).
- **Test keys without sign-up.** `POST /v1/sandbox/keys` makes an organization and a key for anyone, only there: 5 an
  hour per network, 20 per IPv6 /48 and 500 a day in all. No wallet or passkey can sign in to that organization. Its key
  can register webhooks, under the same outbound address checks as live.
- **Simulated orders** (`app/src/modules/sandbox/`) exist only there: the routes are not mounted live, and each function
  refuses outside the sandbox. Their two chain steps are written to the audit log as `simulated`, they carry no
  transaction hash, calls or ledger entry, and only orders made there can be moved. Routes that return calls to sign
  are refused in the sandbox, because a top-up quote is for real money on another chain.
- **Shared with the live box:** the machine, the Postgres and Redis servers (the Redis password opens every db) and the
  Bun binary. The units cannot see `/etc/kestrel`, run as `kestrel-sandbox` and have lower CPU and memory limits. Run
  it on another machine if that is not enough.

## Card secrets (Provider)

- **In memory only.** A card's number, expiry and CVV (`izipayCardDetails`, izipay `GET /cards/{id}?live=1`) and
  card codes (izipay `card.otp`) are never stored, cached or logged: no row, Redis key, event payload or log line holds
  them. The details pass through memory to one place, the recipient's private link, after a code sent to their address
  (`app/src/modules/delivery`). Provider events are reduced to ids before they are stored; the logger
  redacts `number`, `cvv`, `expMonth`, `expYear`, `codes` and `otp` at the first three depths. A test issues a card on
  the izipay mock, reads its details, sends a webhook that carries a number and a code, logs the details on purpose,
  then scans every Redis key, the `provider_events` table and the captured log for a card-number shape and the code.
- **Provider keys.** The izipay key, signing secret and webhook secret are `#OWNER` lines in `/etc/kestrel/api.env`,
  never defaults and never in git; a sandbox key (`izpk_test_`) is refused in production. Each request signature is
  sent once (a Redis guard), and a webhook is accepted only with a valid HMAC of the raw body.
- **Cardholder emails.** izipay gets the recipient's own address with each card order (it sends payment verification
  codes there). Kestrel stores a hash of it with the order, and the address itself, encrypted, only until the private
  card link has been sent.

## Server secrets (ops)

- **No secret on a command line.** Command lines are readable by every local user (`ps`, `/proc/<pid>/cmdline`).
  `kestrel-watch.sh` gives redis-cli the Redis password in `REDISCLI_AUTH` (read from a `kestrel-watch` 0600 file) and
  gives curl the webhook URL as a config on stdin (`curl -K -`). `provision.sh` matches and writes the Redis password
  through a pattern file and awk's environment, never a grep or sed argument (r2-ops-02).
- **Token-CA bot trusts Telegram, not its spool** (`app/scripts/token-ca/token_ca.py`, repository review L-6). The
  unprivileged listener writes each `/token` request to a spool, so the spooled sender, chat and address are claims.
  Before it commits anything the pipeline reads the message again from Telegram (a reply to it, with
  `allow_sending_without_reply` off) and requires the same chat, the same sender (not a bot), a message at most an
  hour old and the same address; a forged spool entry is refused.
- **Least environment.** The watch and alert units load only `/etc/kestrel/watch.env` (root:kestrel-watch 0640:
  health URL, Redis host, port and password file path, webhook URL), never `api.env` or `db.env`.
- **One source for the alert webhook.** `ALERT_WEBHOOK_URL` is set in `/etc/kestrel/api.env` only. `watch.env` is a
  derived copy: kestrel-watch and kestrel-alert@ re-sync it as root before every run
  (`ExecStartPre=-+/usr/local/lib/kestrel/provision.sh --watch-env-sync`; it rewrites the file only when api.env or
  redis.pass changed, and a failed sync never stops the alert run), and `provision.sh --watch-env` writes it on each
  deploy. A rotated webhook therefore reaches the Redis-independent watch within a minute, with no deploy (r3-auth-02;
  `app/scripts/server/watch-env-sync.test.sh`).
