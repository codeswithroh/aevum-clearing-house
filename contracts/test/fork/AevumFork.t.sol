// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {ClearingHouse} from "../../src/ClearingHouse.sol";
import {AgentIdentityRegistry} from "../../src/AgentIdentityRegistry.sol";

interface IFiatToken {
    function configureMinter(address minter, uint256 allowance) external returns (bool);
    function mint(address to, uint256 amount) external returns (bool);
    function masterMinter() external view returns (address);
    function RECEIVE_WITH_AUTHORIZATION_TYPEHASH() external view returns (bytes32);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// @notice The full flow against the real tUSD8 on a fork of Aevum testnet.
///         Run with `make test-fork` (forks https://rpc-test.qday.info).
contract AevumForkTest is Test {
    IERC20 constant TUSD8 = IERC20(0x456569838f1d43009A91ebA4263147Afd7233483);

    function _fund(address to, uint256 amount) internal {
        address mm = IFiatToken(address(TUSD8)).masterMinter();
        vm.startPrank(mm);
        IFiatToken(address(TUSD8)).configureMinter(mm, amount);
        IFiatToken(address(TUSD8)).mint(to, amount);
        vm.stopPrank();
    }

    function _settleOne(ClearingHouse ch, address payer, address payee, address session, uint256 key) internal {
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](1);
        bytes[] memory sigs = new bytes[](1);
        vs[0] = ClearingHouse.Voucher(payer, payee, session, 2.5e6, 500);
        bytes32 vh = keccak256(abi.encode(ch.VOUCHER_TYPEHASH(), payer, payee, session, uint128(2.5e6), uint64(500)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", ch.domainSeparator(), vh)));
        sigs[0] = abi.encodePacked(r, s, v);
        ch.settle(vs, sigs);
    }

    function test_fork_gasless_deposit_netting_and_withdrawal_with_real_tusd8() public {
        assertEq(block.chainid, 44005, "run against Aevum testnet");
        AgentIdentityRegistry reg = new AgentIdentityRegistry();
        ClearingHouse ch = new ClearingHouse(TUSD8, IERC721(address(reg)), 60, 120, address(this));

        (address alice, uint256 aliceKey) = makeAddrAndKey("alice");
        (address bob,) = makeAddrAndKey("bob");
        (address aliceSession, uint256 aliceSessionKey) = makeAddrAndKey("alice.session");
        _fund(alice, 5e6);

        // Gasless deposit with tUSD8's own EIP-3009 implementation.
        bytes32 nonce = keccak256("fork-deposit");
        uint256 validBefore = block.timestamp + 600;
        bytes32 sh = keccak256(
            abi.encode(
                IFiatToken(address(TUSD8)).RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                alice,
                address(ch),
                5e6,
                0,
                validBefore,
                nonce
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            aliceKey, keccak256(abi.encodePacked("\x19\x01", IFiatToken(address(TUSD8)).DOMAIN_SEPARATOR(), sh))
        );
        ch.depositWithAuthorization(alice, 5e6, 0, validBefore, nonce, v, r, s);
        assertEq(ch.balanceOf(alice), 5e6);
        assertEq(TUSD8.balanceOf(address(ch)), 5e6);

        vm.startPrank(bob);
        ch.join(reg.register(""));
        vm.stopPrank();
        vm.prank(alice);
        ch.grantSession(
            aliceSession,
            ClearingHouse.SessionParams(0.01e6, 5e6, 5e6, 3600, uint64(block.timestamp + 1 days), true)
        );

        _settleOne(ch, alice, bob, aliceSession, aliceSessionKey);
        assertEq(ch.balanceOf(bob), 2.5e6);

        vm.prank(bob);
        ch.requestWithdrawal(2.5e6);
        vm.warp(block.timestamp + 60);
        vm.prank(bob);
        ch.executeWithdrawal();
        assertEq(TUSD8.balanceOf(bob), 2.5e6);
        assertEq(TUSD8.balanceOf(address(ch)), 2.5e6);
    }
}
