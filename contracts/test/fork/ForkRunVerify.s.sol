// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console} from "forge-std/Script.sol";
import {VerifyDeploy} from "../../script/VerifyDeploy.s.sol";

/// @notice Fork run only (contracts/script/fork-run.sh): VerifyDeploy's own checks with `block.number` set to the
/// chain's own block number first. On Robinhood Chain (an Arbitrum Orbit chain) the EVM's `block.number` is the parent
/// chain's block number, while the record's `block` and every eth_getLogs range are in the chain's own numbers, so the
/// plain VerifyDeploy cannot pass on 4663 (the fork run reports this). Run with --sig "runL2()" and KESTREL_L2_BLOCK.
contract ForkRunVerify is VerifyDeploy {
    function runL2() external returns (bool ownershipPending) {
        vm.roll(vm.envUint("KESTREL_L2_BLOCK"));
        string memory path = vm.envString("KESTREL_DEPLOYMENT_FILE");
        Deployment memory d = read(path);
        ownershipPending = check(d, readDeployer(path));
        console.log(ownershipPending ? "VerifyDeploy: OK, ownership PENDING acceptance" : "VerifyDeploy: OK");
    }
}
