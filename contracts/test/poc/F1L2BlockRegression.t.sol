// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {VerifyDeploy} from "../../script/VerifyDeploy.s.sol";
import {KestrelCheckout} from "../../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../../src/ReceiptAnchor.sol";
import {Permit2Signer} from "../utils/CheckoutBase.sol";
import {SafeKit} from "../utils/SafeKit.sol";
import {MockUSDG} from "../utils/Mocks.sol";

/// @dev Stands in for Arbitrum's ArbSys precompile (0x64): the chain's own block number, a fixed distance ahead of the
/// EVM's `block.number` (the parent chain's number on Robinhood Chain). Forge serves its own ArbSys on 4663 and 46630
/// (it answers `block.number` in a local test, and code etched at 0x64 is not run), so tests route the call here with
/// vm.mockFunction.
contract ArbSysStub {
    uint256 public immutable OFFSET;

    constructor(uint256 offset) {
        OFFSET = offset;
    }

    function arbBlockNumber() external view returns (uint256) {
        return block.number + OFFSET;
    }
}

/// @dev VerifyDeploy with eth_getLogs answered from logs the test recorded, each numbered the way the RPC numbers it on
/// Robinhood Chain: the chain's own block (ArbSys at 0x64), never the EVM's `block.number`. Self-contained (it does not
/// use the shared log-fed helper), so this file compiles against the pre-fix scripts and shows the failing run.
contract RpcNumberedVerifyDeploy is VerifyDeploy {
    Vm.Log[] internal fed;
    uint256[] internal fedBlock;

    function feed(Vm.Log[] memory logs) external {
        uint256 own = ArbSysStub(address(100)).arbBlockNumber();
        for (uint256 i; i < logs.length; ++i) {
            fed.push(logs[i]);
            fedBlock.push(own);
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
            if (_hit(i, emitter, topic0, fromBlock, toBlock)) ++n;
        }
        out = new Vm.EthGetLogs[](n);
        n = 0;
        for (uint256 i; i < fed.length; ++i) {
            if (!_hit(i, emitter, topic0, fromBlock, toBlock)) continue;
            Vm.EthGetLogs memory l;
            l.emitter = fed[i].emitter;
            l.topics = fed[i].topics;
            l.data = fed[i].data;
            l.blockNumber = uint64(fedBlock[i]);
            l.logIndex = uint64(i);
            out[n++] = l;
        }
    }

    function _hit(uint256 i, address emitter, bytes32 topic0, uint256 fromBlock, uint256 toBlock)
        internal
        view
        returns (bool)
    {
        Vm.Log storage l = fed[i];
        return l.emitter == emitter && fedBlock[i] >= fromBlock && fedBlock[i] <= toBlock && l.topics.length > 0
            && l.topics[0] == topic0;
    }
}

/// F1 regression (fork run 2026-12-21): on Robinhood Chain 4663 the EVM's `block.number` is the parent chain's block
/// number, while eth_getLogs counts the chain's own blocks. Deploy.s.sol wrote `block.number` as the record's `block`
/// and VerifyDeploy replayed logs up to `block.number`, so VerifyDeploy could never pass on 4663. A local copy of the
/// 4663 world (chain id 4663, pinned USDG and Relay depository, real Safe 1.4.1 code) with ArbSys mocked at 0x64 and an
/// own block number different from `block.number` (the numbers the fork run read), routed with vm.mockFunction. Each test FAILS on f8a5625 and
/// PASSES once both scripts use the chain's own block number.
contract F1L2BlockRegressionTest is Permit2Signer, SafeKit {
    string internal constant DIR = "cache/deployments";
    address internal constant MAINNET_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    uint256 internal constant PARENT_BLOCK = 26_678_542; // EVM block.number at the deploy (parent chain)
    uint256 internal constant OWN_BLOCK = 143_299_469; // eth_getLogs / receipt block of the same deploy

    Deploy internal script;
    RpcNumberedVerifyDeploy internal verifier;
    Deploy.Config internal cfg;
    KestrelCheckout internal k;
    ReceiptAnchor internal a;

    function setUp() public {
        vm.warp(1_766_160_000);
        vm.roll(PARENT_BLOCK);
        vm.chainId(4663);
        vm.mockFunction(
            address(100),
            address(new ArbSysStub(OWN_BLOCK - PARENT_BLOCK)),
            abi.encodeCall(ArbSysStub.arbBlockNumber, ())
        );
        _etchPermit2();
        script = new Deploy();
        verifier = new RpcNumberedVerifyDeploy();
        vm.etch(MAINNET_USDG, address(new MockUSDG()).code);
        vm.etch(script.MAINNET_RELAY_DEPOSITORY(), _fixture("relay-depository.runtime.hex"));
        cfg = Deploy.Config({
            ownerSafe: _makeSafe("owner", 3, 2),
            feeSafe: _makeSafe("fee", 3, 2),
            usdg: MAINNET_USDG,
            depository: script.MAINNET_RELAY_DEPOSITORY(),
            permit2: PERMIT2_ADDR,
            anchorer: makeAddr("anchorJob")
        });
        vm.recordLogs();
        (k, a) = script.deploy(cfg);
        verifier.feed(vm.getRecordedLogs());
        vm.createDir(DIR, true);
    }

    function _record(string memory name) internal returns (string memory path) {
        path = string.concat(DIR, "/", name, ".json");
        if (vm.exists(path)) vm.removeFile(path);
        script.writeDeployment(cfg, k, a, path);
    }

    /// The record's `block` is the chain's own block of the deploy (what receipts and the explorer show), not the
    /// parent chain's number the EVM reports as `block.number`.
    function test_f1_recordCarriesTheChainsOwnBlock() public {
        string memory path = _record("f1-own-block");
        VerifyDeploy.Deployment memory d = verifier.read(path);
        vm.removeFile(path);
        assertEq(block.number, PARENT_BLOCK);
        assertEq(d.deployBlock, OWN_BLOCK, "record block is not the chain's own block");
    }

    /// The record Deploy wrote passes VerifyDeploy against logs numbered like the RPC numbers them, also after the
    /// chain moved on.
    function test_f1_verifyDeployPassesOnTheWrittenRecord() public {
        string memory path = _record("f1-roundtrip");
        VerifyDeploy.Deployment memory d = verifier.read(path);
        vm.removeFile(path);
        vm.roll(block.number + 7);
        assertFalse(verifier.check(d));
    }

    /// With the chain's own creation block VerifyDeploy passes; with the parent chain's number it fails, before any log
    /// is read, with a message that names the mistake.
    function test_f1_verifyDeployPassesWithOwnBlockFailsWithParentBlock() public {
        VerifyDeploy.Deployment memory d = VerifyDeploy.Deployment({
            chainId: 4663,
            checkout: address(k),
            anchor: address(a),
            owner: cfg.ownerSafe,
            feeSafe: cfg.feeSafe,
            usdg: cfg.usdg,
            permit2: cfg.permit2,
            depository: cfg.depository,
            anchorer: cfg.anchorer,
            firstHour: a.FIRST_HOUR(),
            deployBlock: OWN_BLOCK
        });
        vm.roll(block.number + 3);
        assertFalse(verifier.check(d));

        d.deployBlock = PARENT_BLOCK;
        vm.expectRevert(
            abi.encodeWithSelector(VerifyDeploy.VerifyFailed.selector, "record block is a parent-chain block number")
        );
        verifier.check(d);
    }
}
