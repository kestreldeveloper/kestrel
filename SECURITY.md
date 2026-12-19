# Security

Report a vulnerability privately through this repository's security advisories. Please do not open a public issue.

Scope: the contracts in `contracts/src` and the API in `app/`. Kestrel stores no card numbers, CVVs or expiry dates.

## Contracts

Two contracts on Robinhood Chain (mainnet 4663, testnet 46630), source in `contracts/src`, solc 0.8.28, EVM Cancun
(proven on both chains, see `contracts/VERSIONS.md`). Neither is upgradeable.

### KestrelCheckout

What it does: a wallet buyer signs one Permit2 `PermitWitnessTransferFrom` whose witness is the order hash. The order
binds the order id, the Relay request id, the depository, the deposit amount, the fee amount, the fee Safe and a
deadline. In one transaction `pay()` pulls exactly deposit + fee in USDG from the buyer, approves the depository for
exactly the deposit, calls `depositErc20(depositor = buyer, USDG, deposit, id = Relay request id)`, sends the fee to
the fee Safe and emits `CheckoutReceipt(orderHash, relayRequestId, payer, amountIn, fee)`. Any failure reverts the
whole transaction, so nothing moves.

`payWithPermit()` does the same with USDG's own EIP-2612 permit instead of Permit2. That permit does not contain the
order; the order is authorised by the buyer sending the transaction themselves (only `msg.sender`'s USDG can move).
If someone submits the buyer's permit first, the existing allowance is used, so that front-run cannot block the buyer.

`recordReceipt()` lets a passkey smart account end its own payment batch with the same `CheckoutReceipt` event. It is
permissionless, stores nothing and moves nothing; `payer` is always the caller.

Guarantees, each covered by unit, fuzz, invariant or fork tests:
- After every `pay`/`payWithPermit` the contract's USDG balance and its allowance to the depository are exactly what
  they were before. Buyer funds never stay in the contract between transactions.
- The buyer is always the Relay depositor, so Relay refunds go to the buyer, never to Kestrel or this contract.
- Each order id and each Relay request id can be paid once (on top of Permit2's own nonce). An order paid through one
  path cannot be paid again through the other.
- A tampered order (amounts, split, request id, depository, fee Safe), a signature for another spender, a different
  submitter, an expired deadline, a wrong token or a permit for any amount other than deposit + fee is refused.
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

Owner risk to know: the owner could allowlist a malicious contract as a "depository". Each order names its depository
and the buyer's signature covers it, and the site refuses to prompt for any target it does not know, so a malicious
entry only affects buyers who sign an order naming it. Allowlist changes emit `DepositoryUpdated`; watch them.

### ReceiptAnchor

Append-only store of hourly Merkle roots over `CheckoutReceipt` events: `hourIndex = unix time / 3600` maps to one
root. A root can only be written after its hour has ended, never twice, never edited or removed. Writers: the owner
(the same Safe, Ownable2Step, renounce disabled) and one anchorer address the owner names (the hourly job; zero means
owner only). The anchorer can only append. A compromised anchorer can write a wrong root for an hour nobody has
anchored yet; it cannot change existing roots, and the owner can replace the anchorer at any time.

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
- **Self-reported receipts.** Anyone can call `recordReceipt` with any values, but `payer` is always the caller. The
  backend must match a receipt to the exact USDG `Transfer` from that payer to the depository in the same transaction
  before treating an order as paid.
- **No on-chain fee cap.** The fee is whatever the buyer signed. The server's quote guard and the site's pre-signature
  check limit it; the contract only guarantees the fee goes to the fee Safe.
