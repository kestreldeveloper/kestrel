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
