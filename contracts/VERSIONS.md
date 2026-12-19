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
