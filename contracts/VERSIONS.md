# Toolchain and EVM version

- solc 0.8.28, optimizer on (10,000 runs), `bytecode_hash = "none"` (see foundry.toml)
- Foundry forge/cast 1.8.4
- Libraries: see lib/VERSIONS.md (OpenZeppelin 5.7.0, forge-std, permit2 interfaces)
- `evm_version = "cancun"`: proven on chain below, so it stays.

## Cancun opcodes on Robinhood Chain (checked 2026-12-19, read-only eth_call, nothing deployed)

Init code, run as a contract-creation `eth_call` (no `to`):

```
602a 5f 5d      PUSH1 0x2a, PUSH0, TSTORE      tstore(0, 42)        (PUSH0, TSTORE)
5f 5c           PUSH0, TLOAD                   tload(0) -> 42       (TLOAD)
5f 52           PUSH0, MSTORE                  mstore(0, 42)
6020 5f 6020 5e PUSH1 32, PUSH0, PUSH1 32, MCOPY  mcopy(32, 0, 32)   (MCOPY)
6020 6020 f3    RETURN(32, 32)                 returns the copied word
```

Commands and output:

```
$ cast call --rpc-url https://rpc.mainnet.chain.robinhood.com --create 0x602a5f5d5f5c5f5260205f60205e60206020f3
0x000000000000000000000000000000000000000000000000000000000000002a   # not-a-key
$ cast call --rpc-url https://rpc.testnet.chain.robinhood.com --create 0x602a5f5d5f5c5f5260205f60205e60206020f3
0x000000000000000000000000000000000000000000000000000000000000002a   # not-a-key
```

The value 42 can only come back if PUSH0, TSTORE, TLOAD and MCOPY all executed (memory at 32 starts as zero, so
MCOPY must have copied it). Chain ids at the time: 4663 (block 142114798) and 46630 (block 166861619).

Controls:

```
$ cast call --rpc-url https://rpc.mainnet.chain.robinhood.com --create 0xfe
Error: server returned an error response: error code -32000: invalid opcode: INVALID
$ cast call --rpc-url https://rpc.mainnet.chain.robinhood.com --create 0x5f495f5260205ff3     # BLOBHASH(0)
0x0000000000000000000000000000000000000000000000000000000000000000   # not-a-key
```

So an invalid opcode is reported as such, and BLOBHASH (Cancun) executes. Result: all Cancun opcodes tested work on
4663 and 46630; `evm_version = "cancun"` is kept.

## Permit2 test fixture

`test/fixtures/permit2.runtime.hex` is the runtime code of Permit2 at 0x000000000022D473030F116dDEE9F6B43aC78BA3 on
4663, read with `cast code` on 2026-12-19 (stored without the 0x prefix). Unit tests etch it at the canonical address
so every signature test runs through the real Permit2 code. Its keccak256 at capture:
`0x5208783f52488f7d3493e5e38311ab707c1d75457fe472a19b0b4d57d66a7fca` # not-a-key

## Safe and Relay depository test fixtures (read from 4663 on 2026-12-20)

Runtime code stored without the 0x prefix, read with `cast code --rpc-url https://rpc.mainnet.chain.robinhood.com`.
Unit tests etch them so the deploy script's Safe checks run against the real Safe 1.4.1 code (fork tests use the
contracts already on chain and the official SafeProxyFactory instead). keccak256 at capture, equal to `cast codehash`:

- `test/fixtures/safe-l2-1.4.1.runtime.hex`: SafeL2 1.4.1 singleton 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762
  `0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff` # not-a-key
- `test/fixtures/safe-proxy-1.4.1.runtime.hex`: SafeProxy runtime (made by SafeProxyFactory 1.4.1), from the live
  Safe 0x8a8643e604e71436b5bb1fd37e48e9d7751847b0
  `0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c` # not-a-key
- `test/fixtures/relay-depository.runtime.hex`: Relay depository 0x4cD00E387622C35bDDB9b4c962C136462338BC31
  `0xc8b9128d5bc2534ff2b2d7a45fd35a657ec345f5b9ad1d7a05b47b73d1ef4b07` # not-a-key
- `test/fixtures/deployment.example.json`: shape of `app/deployments/<chainid>.json` read by VerifyDeploy (dummy
  checkout/anchor/Safe addresses).

## Post-deploy verification and source publication

`Deploy.s.sol` writes `app/deployments/<chainid>.json` itself when run with `--broadcast` (override the path with
`KESTREL_DEPLOYMENT_FILE`); commit that file. It holds
`{chainId, checkout, anchor, owner, feeSafe, usdg, permit2, depository, anchorer, firstHour, block}`. Then run the
read-only check against the LIVE chain (it sends nothing):

```
forge build
forge script script/VerifyDeploy.s.sol --rpc-url robinhood
# another file: KESTREL_DEPLOYMENT_FILE=path/to/file.json forge script script/VerifyDeploy.s.sol --rpc-url robinhood
```

It fails unless the runtime codehash of both contracts equals this build's artifact (immutables masked, so build with
this foundry.toml), owners are the Safe with no pending owner (or, before acceptance, pendingOwner is the Safe, reported
as PENDING), every immutable, the allowlist, the anchorer and FIRST_HOUR match the file, and Deploy.checkConfig passes
on live state (real-Safe checks included).

Publish source to Sourcify (documented here, NOT run yet; run after the deploy, then re-check):

```
# KestrelCheckout(owner, permit2, usdg, feeSafe, depository)
forge verify-contract --verifier sourcify --chain-id 4663 --compiler-version 0.8.28 \
  --constructor-args $(cast abi-encode "constructor(address,address,address,address,address)" \
    $OWNER_SAFE 0x000000000022D473030F116dDEE9F6B43aC78BA3 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 \
    $FEE_SAFE 0x4cD00E387622C35bDDB9b4c962C136462338BC31) \
  $CHECKOUT src/KestrelCheckout.sol:KestrelCheckout
# ReceiptAnchor(owner, anchorer)
forge verify-contract --verifier sourcify --chain-id 4663 --compiler-version 0.8.28 \
  --constructor-args $(cast abi-encode "constructor(address,address)" $OWNER_SAFE $ANCHORER) \
  $ANCHOR src/ReceiptAnchor.sol:ReceiptAnchor
# re-check: match, creationMatch and runtimeMatch must all be exact_match
curl -s https://sourcify.dev/server/v2/contract/4663/$CHECKOUT
curl -s https://sourcify.dev/server/v2/contract/4663/$ANCHOR
```
