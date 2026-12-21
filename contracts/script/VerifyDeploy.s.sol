// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {Vm} from "forge-std/Vm.sol";
import {KestrelCheckout} from "../src/KestrelCheckout.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";
import {Deploy} from "./Deploy.s.sol";
import {ChainBlock} from "./ChainBlock.sol";

/// @notice Read-only check of a REAL deployment against the LIVE chain (never the simulated state of the deploy
/// run). Reads app/deployments/<chainid>.json (or KESTREL_DEPLOYMENT_FILE) with the shape
///   {chainId, checkout, anchor, owner, feeSafe, usdg, permit2, depository, anchorer, firstHour, block}
/// and checks: chain id, code present, runtime codehash equals this build's artifact (immutable slots masked, so build
/// with the same foundry.toml: bytecode_hash = "none" makes this exact), owners and pending owners, every immutable,
/// the depository allowlist, unpaused, the anchorer and the anchor start hour; then reruns Deploy.checkConfig on live
/// state (on 4663: the pinned USDG and Relay depository, and the real-Safe checks on the owner and fee Safe).
/// Ownership: passes with owner == expected Safe and pendingOwner == 0. PENDING (pendingOwner == expected Safe, not
/// accepted yet) passes only while the current owner is the deployer named in the record's optional `deployer` field.
/// Deploy.s.sol gives ownership straight to the Safe and never writes `deployer`, so for its deployments any PENDING
/// state fails: an interim owner could have used its powers before handing over. Anything else fails.
/// Allowlist: the depository allowlist is a mapping, so it is rebuilt by replaying every DepositoryUpdated log the
/// checkout emitted from the record's `block` to now (eth_getLogs, in chunks of KESTREL_LOG_CHUNK blocks, default
/// 10000). It fails when a log is missing for the recorded depository (logs incomplete: wrong block or RPC), when the
/// replay disagrees with live isDepository, or when any depository other than the recorded one is allowlisted.
/// Record block (L-7 residual): the replay must start at or before creation, so the record's `block` cannot skip an
/// entry added early. Both contracts' first OwnershipTransferred log in the range must be the constructor's
/// (previous owner zero, which only a constructor emits), and the checkout's first DepositoryUpdated log must come
/// from that same creation transaction. A record whose block is after the deploy fails.
/// Block numbers (fork-run finding F1): the record's `block`, the replay's upper bound and the "future" check all use
/// the chain's own numbering (ChainBlock.current(): ArbSys.arbBlockNumber() on 4663 and 46630), the numbering
/// eth_getLogs uses. On those chains a record `block` at or below the EVM's `block.number` (the parent chain's number,
/// about 26.7M on 4663 against about 143.3M of its own on 2026-12-21, and the own count grows far faster) is a parent
/// chain number written by mistake: it fails before any log is read, instead of replaying ~116M blocks.
/// Run: forge script script/VerifyDeploy.s.sol --rpc-url robinhood   (no --broadcast; it sends nothing)
contract VerifyDeploy is Script {
    struct Deployment {
        uint256 chainId;
        address checkout;
        address anchor;
        address owner;
        address feeSafe;
        address usdg;
        address permit2;
        address depository;
        address anchorer;
        uint64 firstHour;
        uint256 deployBlock;
    }

    struct ImmutableRef {
        uint256 length;
        uint256 start;
    }

    error VerifyFailed(string what);

    /// @dev Ownable's OwnershipTransferred(address indexed previousOwner, address indexed newOwner).
    bytes32 internal constant OWNERSHIP_TRANSFERRED = keccak256("OwnershipTransferred(address,address)");

    function run() external returns (bool ownershipPending) {
        string memory path = vm.envOr(
            "KESTREL_DEPLOYMENT_FILE", string.concat("../app/deployments/", vm.toString(block.chainid), ".json")
        );
        Deployment memory d = read(path);
        ownershipPending = check(d, readDeployer(path));
        console.log(ownershipPending ? "VerifyDeploy: OK, ownership PENDING acceptance" : "VerifyDeploy: OK");
    }

    function read(string memory path) public view returns (Deployment memory d) {
        string memory j = vm.readFile(path);
        d.chainId = vm.parseJsonUint(j, ".chainId");
        d.checkout = vm.parseJsonAddress(j, ".checkout");
        d.anchor = vm.parseJsonAddress(j, ".anchor");
        d.owner = vm.parseJsonAddress(j, ".owner");
        d.feeSafe = vm.parseJsonAddress(j, ".feeSafe");
        d.usdg = vm.parseJsonAddress(j, ".usdg");
        d.permit2 = vm.parseJsonAddress(j, ".permit2");
        d.depository = vm.parseJsonAddress(j, ".depository");
        d.anchorer = vm.parseJsonAddress(j, ".anchorer");
        d.firstHour = uint64(vm.parseJsonUint(j, ".firstHour"));
        d.deployBlock = vm.parseJsonUint(j, ".block");
    }

    /// @notice The record's optional `deployer`: the only account allowed to hold ownership while the Safe has not
    /// accepted yet. Zero when absent (Deploy.s.sol records never carry it, because it never uses an interim owner).
    /// @param path Path of the deployment record.
    /// @return deployer The recorded deployer, or address(0).
    function readDeployer(string memory path) public view returns (address deployer) {
        string memory j = vm.readFile(path);
        if (vm.keyExistsJson(j, ".deployer")) deployer = vm.parseJsonAddress(j, ".deployer");
    }

    /// @notice Check a deployment with no recorded deployer: a PENDING ownership state always fails.
    /// @param d The deployment record.
    /// @return ownershipPending Always false when it returns (PENDING fails without a recorded deployer).
    function check(Deployment memory d) public returns (bool ownershipPending) {
        return check(d, address(0));
    }

    /// @notice Check a deployment against live state.
    /// @param d The deployment record.
    /// @param deployer The recorded deployer (zero if none): the only allowed current owner while PENDING.
    /// @return ownershipPending True when either contract still waits for the Safe to accept ownership.
    function check(Deployment memory d, address deployer) public returns (bool ownershipPending) {
        if (block.chainid != d.chainId) revert VerifyFailed("chain id");
        if (ChainBlock.isArbitrum(block.chainid) && d.deployBlock <= block.number) {
            revert VerifyFailed("record block is a parent-chain block number");
        }
        if (d.deployBlock > ChainBlock.current()) revert VerifyFailed("deploy block in the future");
        if (d.checkout.code.length == 0) revert VerifyFailed("checkout has no code");
        if (d.anchor.code.length == 0) revert VerifyFailed("anchor has no code");
        if (_maskedCodehash(d.checkout, "KestrelCheckout") != _artifactCodehash("KestrelCheckout")) {
            revert VerifyFailed("checkout codehash");
        }
        if (_maskedCodehash(d.anchor, "ReceiptAnchor") != _artifactCodehash("ReceiptAnchor")) {
            revert VerifyFailed("anchor codehash");
        }

        KestrelCheckout k = KestrelCheckout(d.checkout);
        ReceiptAnchor a = ReceiptAnchor(d.anchor);
        bool kPending = _owner(k.owner(), k.pendingOwner(), d.owner, deployer, "checkout");
        bool aPending = _owner(a.owner(), a.pendingOwner(), d.owner, deployer, "anchor");
        ownershipPending = kPending || aPending;

        if (address(k.PERMIT2()) != d.permit2) revert VerifyFailed("permit2");
        if (address(k.USDG()) != d.usdg) revert VerifyFailed("usdg");
        if (k.FEE_SAFE() != d.feeSafe) revert VerifyFailed("fee safe");
        if (!k.isDepository(d.depository)) revert VerifyFailed("depository not allowlisted");
        _checkAllowlist(k, d);
        if (k.paused()) revert VerifyFailed("paused");
        if (a.anchorer() != d.anchorer) revert VerifyFailed("anchorer");
        if (a.FIRST_HOUR() != d.firstHour) revert VerifyFailed("first hour");
        if (a.nextHour() < d.firstHour) revert VerifyFailed("next hour");

        // Same pre-deploy rules, now on live state (Safe facts can change after deploy: modules, guard, threshold).
        Deploy rules = new Deploy();
        rules.checkConfig(
            Deploy.Config({
                ownerSafe: d.owner,
                feeSafe: d.feeSafe,
                usdg: d.usdg,
                depository: d.depository,
                permit2: d.permit2,
                anchorer: d.anchorer
            })
        );
    }

    function _owner(address current, address pending, address expected, address deployer, string memory which)
        internal
        pure
        returns (bool isPending)
    {
        if (current == expected) {
            if (pending != address(0)) revert VerifyFailed(string.concat(which, " pending owner"));
            return false;
        }
        if (pending == expected) {
            if (deployer == address(0) || current != deployer) {
                revert VerifyFailed(string.concat(which, " interim owner is not the recorded deployer"));
            }
            return true;
        }
        revert VerifyFailed(string.concat(which, " owner"));
    }

    /// @dev Rebuild the allowlist from DepositoryUpdated logs and compare it with live state: the recorded depository
    /// must have a log (else the logs are incomplete), the replayed value of every named depository must equal live
    /// isDepository, and no depository other than the recorded one may be allowlisted.
    function _checkAllowlist(KestrelCheckout k, Deployment memory d) internal view {
        Vm.EthGetLogs memory created = _creation(address(k), d, "checkout");
        _creation(d.anchor, d, "anchor");
        Vm.EthGetLogs[] memory logs =
            _eventLogs(address(k), KestrelCheckout.DepositoryUpdated.selector, d.deployBlock, ChainBlock.current());
        // the constructor's own entry comes first: a later re-emit of the recorded depository cannot stand in for it
        if (
            logs.length == 0 || logs[0].blockNumber != created.blockNumber
                || logs[0].transactionHash != created.transactionHash || logs[0].logIndex <= created.logIndex
        ) revert VerifyFailed("depository not set at creation");
        address[] memory seen = new address[](logs.length);
        bool[] memory allowed = new bool[](logs.length);
        uint256 n;
        for (uint256 i; i < logs.length; ++i) {
            Vm.EthGetLogs memory l = logs[i];
            if (
                l.emitter != address(k) || l.topics.length != 2
                    || l.topics[0] != KestrelCheckout.DepositoryUpdated.selector || l.data.length != 32 || l.removed
            ) revert VerifyFailed("depository log shape");
            address dep = address(uint160(uint256(l.topics[1])));
            bool on = abi.decode(l.data, (bool));
            uint256 j;
            while (j < n && seen[j] != dep) ++j;
            if (j == n) seen[n++] = dep;
            allowed[j] = on; // logs come in chain order: the last one wins
        }
        bool recorded;
        for (uint256 j; j < n; ++j) {
            if (allowed[j] != k.isDepository(seen[j])) revert VerifyFailed("depository log mismatch");
            if (seen[j] == d.depository) recorded = true;
            else if (allowed[j]) revert VerifyFailed("extra depository allowlisted");
        }
        if (!recorded) revert VerifyFailed("depository log missing");
    }

    /// @dev L-7 residual: the contract's creation must fall inside the replayed range, so the record's `block` is at
    /// or before the deploy. The first OwnershipTransferred log from `block` on must have previous owner zero: only
    /// Ownable's constructor emits that (after a renounce nobody can become owner again). Returns that log.
    function _creation(address c, Deployment memory d, string memory which)
        internal
        view
        returns (Vm.EthGetLogs memory created)
    {
        Vm.EthGetLogs[] memory logs = _eventLogs(c, OWNERSHIP_TRANSFERRED, d.deployBlock, ChainBlock.current());
        if (
            logs.length == 0 || logs[0].emitter != c || logs[0].topics.length != 3 || logs[0].removed
                || logs[0].topics[0] != OWNERSHIP_TRANSFERRED || logs[0].topics[1] != bytes32(0)
        ) revert VerifyFailed(string.concat(which, " creation not in the replayed range (record block after deploy)"));
        return logs[0];
    }

    /// @dev Every `topic0` log of `emitter` in [fromBlock, toBlock], in chain order, read from the RPC in chunks
    /// (public RPCs cap the range of one eth_getLogs). Virtual so local tests, which have no RPC, can feed the logs
    /// they recorded.
    function _eventLogs(address emitter, bytes32 topic0, uint256 fromBlock, uint256 toBlock)
        internal
        view
        virtual
        returns (Vm.EthGetLogs[] memory logs)
    {
        uint256 chunk = vm.envOr("KESTREL_LOG_CHUNK", uint256(10_000));
        if (chunk == 0) revert VerifyFailed("log chunk");
        bytes32[] memory topics = new bytes32[](1);
        topics[0] = topic0;
        for (uint256 from = fromBlock; from <= toBlock; from += chunk) {
            uint256 to = from + chunk - 1;
            if (to > toBlock) to = toBlock;
            logs = _concat(logs, vm.eth_getLogs(from, to, emitter, topics));
        }
    }

    function _concat(Vm.EthGetLogs[] memory x, Vm.EthGetLogs[] memory y)
        internal
        pure
        returns (Vm.EthGetLogs[] memory z)
    {
        if (y.length == 0) return x;
        z = new Vm.EthGetLogs[](x.length + y.length);
        for (uint256 i; i < x.length; ++i) {
            z[i] = x[i];
        }
        for (uint256 i; i < y.length; ++i) {
            z[x.length + i] = y[i];
        }
    }

    /// @dev keccak of the build artifact's runtime code (immutables are zero there).
    function _artifactCodehash(string memory name) internal view returns (bytes32) {
        return keccak256(vm.getDeployedCode(string.concat(name, ".sol:", name)));
    }

    /// @dev keccak of the live runtime code with every immutable slot zeroed, using the artifact's immutable map.
    function _maskedCodehash(address target, string memory name) internal view returns (bytes32) {
        bytes memory code = target.code;
        string memory art = vm.readFile(string.concat("out/", name, ".sol/", name, ".json"));
        string memory base = ".deployedBytecode.immutableReferences";
        string[] memory ids = vm.parseJsonKeys(art, base);
        for (uint256 i; i < ids.length; ++i) {
            ImmutableRef[] memory refs =
                abi.decode(vm.parseJson(art, string.concat(base, ".", ids[i])), (ImmutableRef[]));
            for (uint256 r; r < refs.length; ++r) {
                if (refs[r].start + refs[r].length > code.length) return bytes32(0);
                for (uint256 b; b < refs[r].length; ++b) {
                    code[refs[r].start + b] = 0;
                }
            }
        }
        return keccak256(code);
    }
}
