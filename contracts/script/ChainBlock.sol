// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev Arbitrum's ArbSys precompile (Robinhood Chain is an Arbitrum Orbit chain).
interface IArbSys {
    function arbBlockNumber() external view returns (uint256);
}

/// @notice The chain's own block number, the one eth_blockNumber, eth_getLogs, receipts and the explorer count.
/// On Robinhood Chain (4663, testnet 46630) the EVM's `block.number` is the parent chain's block number (on 4663 about
/// 26.7M while eth_blockNumber is about 143.3M, read on chain 2026-12-21), so a block number taken from `block.number`
/// can never be compared with an RPC block number. There the number comes from ArbSys(0x64).arbBlockNumber() (forge
/// and anvil serve it on both chains, checked with a forge script against both public RPCs and a fork). Any other
/// chain (31337, local anvil) uses `block.number`. On 4663 and 46630 a missing or malformed ArbSys answer reverts
/// rather than falling back to the parent number.
library ChainBlock {
    uint256 internal constant MAINNET = 4663;
    uint256 internal constant TESTNET = 46630;
    address internal constant ARB_SYS = address(100);

    error NoArbSys(uint256 chainId);

    /// @notice True on the chains whose `block.number` is the parent chain's (Robinhood Chain and its testnet).
    function isArbitrum(uint256 chainId) internal pure returns (bool) {
        return chainId == MAINNET || chainId == TESTNET;
    }

    /// @notice The current block in the chain's own numbering.
    function current() internal view returns (uint256) {
        if (!isArbitrum(block.chainid)) return block.number;
        (bool ok, bytes memory ret) = ARB_SYS.staticcall(abi.encodeCall(IArbSys.arbBlockNumber, ()));
        if (!ok || ret.length != 32) revert NoArbSys(block.chainid);
        return abi.decode(ret, (uint256));
    }
}
