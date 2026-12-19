# Vendored dependencies

Installed without git metadata (copied from the Spindle base, `.git` removed, tests/docs/audits pruned).
Compiler: solc 0.8.28, evm cancun. Pins match the comment block in `../foundry.toml`.

| Library | Version | Commit |
|---|---|---|
| forge-std | master at install (2026-10-23) | 9964d28dd139cbceb8a7c7c3e182c29cd9888bfd |
| openzeppelin-contracts | v5.7.0 | cab19933c33c2ad1d4c7a84864a3601dddfd16f3 |
| permit2 | main at install (2026-10-23) | cc56ad0f3439c502c246fc5cfcc3db92bb8b7219 |
| solmate (permit2 dependency) | permit2's submodule pin | see permit2 |
| kernel (zerodevapp/kernel) | v3.3 | cd697c7e21715d015e0643af22310a99aa17433b |
| solady (kernel dependency) | kernel v3.3 submodule pin | 3f2f5345261904463f5429c9031c3d2185c0f4fe |
| ExcessivelySafeCall (kernel dependency) | kernel v3.3 submodule pin | 81cd99ce3e69117d665d7601c330ea03b97acce0 |

Permit2 sources need solc 0.8.17, so only its interfaces are imported; its bytecode on chain is used as is.

Kernel v3.3 is vendored from the GitHub tarball of the commit above (the source chain-facts F11 matched byte for byte
against the implementation on 99901). Only `src/`, `LICENSE.txt` and `test/base/erc4337Util.sol` (EntryPoint v0.7
creation code, deployed through the deterministic deployer in tests) are kept. Kernel is used only by tests: the
policy imports its interfaces; nothing here deploys Kernel.

account-abstraction: eth-infinitism/account-abstraction v0.7.0, from the npm package @account-abstraction/contracts@0.7.0
(`npm pack`, 2026-12-08). Only `samples/VerifyingPaymaster.sol` and the core/interfaces files it imports are kept (GPL-3.0,
see lib/account-abstraction/LICENSE.md). Fork only: todo 20's ForkDeploy deploys it on the local anvil (chain 31337) as
the verifying paymaster the fork's sponsor proxy signs for; nothing here is deployed to a real chain.
- openzeppelin-contracts: contracts/mocks/docs removed (example contracts, never imported).
