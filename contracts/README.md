# Contracts

KestrelCheckout and ReceiptAnchor (Foundry, solc 0.8.28, EVM Cancun). Neither is upgradeable. What each function may do,
the invariants and the known risks are in [SECURITY.md](../SECURITY.md); library versions are in
[VERSIONS.md](VERSIONS.md) and [lib/VERSIONS.md](lib/VERSIONS.md).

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

Next: the server (steps 6 and 7) in [app/README.md](../app/README.md#server) and the site in [web/README.md](../web/README.md).

## Fork run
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
