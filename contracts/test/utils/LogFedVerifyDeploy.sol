// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {VerifyDeploy} from "../../script/VerifyDeploy.s.sol";
import {ChainBlock} from "../../script/ChainBlock.sol";

/// @dev VerifyDeploy for local tests, which have no RPC for eth_getLogs: the test records logs with vm.recordLogs and
/// feeds them here. Everything else (ownership, codehash, immutables, the allowlist replay) is the production code.
/// Each fed log is numbered like eth_getLogs numbers it: the chain's own block (ChainBlock.current()), which on 4663 and
/// 46630 is ArbSys.arbBlockNumber(), not the EVM's `block.number`.
contract LogFedVerifyDeploy is VerifyDeploy {
    Vm.Log[] internal fed;
    uint64[] internal fedBlock;

    /// @dev Append logs recorded at the current block (call after each vm.getRecordedLogs()).
    function feed(Vm.Log[] memory logs) external {
        for (uint256 i; i < logs.length; ++i) {
            fed.push(logs[i]);
            fedBlock.push(uint64(ChainBlock.current()));
        }
    }

    function _eventLogs(address emitter, bytes32 topic0, uint256 fromBlock, uint256 toBlock)
        internal
        view
        override
        returns (Vm.EthGetLogs[] memory out)
    {
        uint256 n;
        for (uint256 i; i < fed.length; ++i) {
            if (_match(i, emitter, topic0, fromBlock, toBlock)) ++n;
        }
        out = new Vm.EthGetLogs[](n);
        n = 0;
        for (uint256 i; i < fed.length; ++i) {
            if (!_match(i, emitter, topic0, fromBlock, toBlock)) continue;
            Vm.EthGetLogs memory l;
            l.emitter = fed[i].emitter;
            l.topics = fed[i].topics;
            l.data = fed[i].data;
            l.blockNumber = fedBlock[i];
            l.logIndex = i;
            out[n++] = l;
        }
    }

    function _match(uint256 i, address emitter, bytes32 topic0, uint256 fromBlock, uint256 toBlock)
        internal
        view
        returns (bool)
    {
        Vm.Log storage l = fed[i];
        return l.emitter == emitter && fedBlock[i] >= fromBlock && fedBlock[i] <= toBlock && l.topics.length > 0
            && l.topics[0] == topic0;
    }
}
