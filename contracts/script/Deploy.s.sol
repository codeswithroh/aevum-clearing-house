// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {ClearingHouse} from "../src/ClearingHouse.sol";
import {AgentIdentityRegistry} from "../src/AgentIdentityRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice Deploys the ERC-8004 identity registry and the ClearingHouse.
///         On Aevum (44005) and on `make fork` (440050) it uses the real tUSD8; on a plain anvil
///         chain it deploys MockUSD8. Env: WITHDRAW_DELAY (s, default 60), REVOKE_GRACE (s, default 120),
///         REGISTRY (reuse an existing ERC-8004 registry instead of deploying one).
contract Deploy is Script {
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function run() external {
        uint64 withdrawalDelay = uint64(vm.envOr("WITHDRAW_DELAY", uint256(60)));
        uint64 revokeGrace = uint64(vm.envOr("REVOKE_GRACE", uint256(120)));
        address registry = vm.envOr("REGISTRY", address(0));

        vm.startBroadcast();
        address token = TUSD8;
        if (block.chainid != 44005 && block.chainid != 440050) token = address(new MockUSD8());
        if (registry == address(0)) registry = address(new AgentIdentityRegistry());
        ClearingHouse ch = new ClearingHouse(
            IERC20(token), IERC721(registry), withdrawalDelay, revokeGrace, msg.sender
        );
        vm.stopBroadcast();

        console2.log("TOKEN=%s", token);
        console2.log("REGISTRY=%s", registry);
        console2.log("CLEARING_HOUSE=%s", address(ch));
        console2.log("DEPLOY_BLOCK=%s", block.number);
    }
}
