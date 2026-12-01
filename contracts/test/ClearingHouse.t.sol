// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {Base, MockSmartAccount} from "./Base.t.sol";
import {ClearingHouse} from "../src/ClearingHouse.sol";

contract ClearingHouseTest is Base {
    // ═══════════════════════════════ money in / out ═══════════════════════════════

    function test_deposit_and_delayed_withdrawal() public {
        Agent memory a = newAgent("a", 10 * ONE);
        assertEq(ch.balanceOf(a.member), 10 * ONE);
        assertEq(ch.totalDeposits(), 10 * ONE);

        vm.prank(a.member);
        ch.requestWithdrawal(4 * ONE);
        assertEq(ch.available(a.member), 6 * ONE, "pending stops counting as headroom");

        vm.prank(a.member);
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.NotReady.selector, uint64(block.timestamp + WITHDRAW_DELAY)));
        ch.executeWithdrawal();

        vm.warp(block.timestamp + WITHDRAW_DELAY);
        vm.prank(a.member);
        assertEq(ch.executeWithdrawal(), 4 * ONE);
        assertEq(usd.balanceOf(a.member), 4 * ONE);
        assertEq(ch.balanceOf(a.member), 6 * ONE);
        assertEq(ch.totalDeposits(), 6 * ONE);
    }

    function test_settlement_takes_priority_over_pending_withdrawal() public {
        Agent memory a = newAgent("a", 10 * ONE);
        Agent memory b = newAgent("b", 0);
        vm.prank(a.member);
        ch.requestWithdrawal(10 * ONE);
        pay(a, b.member, 7 * ONE, 7); // signed before the payer tried to leave
        vm.warp(block.timestamp + WITHDRAW_DELAY);
        vm.prank(a.member);
        assertEq(ch.executeWithdrawal(), 3 * ONE, "only what is left after settlement");
        assertEq(ch.balanceOf(b.member), 7 * ONE);
    }

    function test_withdrawal_works_while_paused() public {
        Agent memory a = newAgent("a", 5 * ONE);
        vm.prank(a.member);
        ch.requestWithdrawal(5 * ONE);
        ch.setPaused(true);
        vm.warp(block.timestamp + WITHDRAW_DELAY);
        vm.prank(a.member);
        ch.executeWithdrawal();
        assertEq(usd.balanceOf(a.member), 5 * ONE);
    }

    function test_gasless_deposit_with_authorization() public {
        (address alice, uint256 key) = makeAddrAndKey("alice");
        usd.mint(alice, 3 * ONE);
        bytes32 nonce = keccak256("n1");
        bytes32 structHash = keccak256(
            abi.encode(
                usd.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), alice, address(ch), 3 * ONE, 0, block.timestamp + 60, nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usd.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        vm.prank(makeAddr("relayer"));
        ch.depositWithAuthorization(alice, 3 * ONE, 0, block.timestamp + 60, nonce, v, r, s);
        assertEq(ch.balanceOf(alice), 3 * ONE);
    }

    // ═══════════════════════════════ identity ═══════════════════════════════

    function test_join_requires_owning_the_agent() public {
        address alice = makeAddr("alice");
        vm.prank(alice);
        uint256 id = registry.register("ipfs://alice");
        vm.prank(makeAddr("mallory"));
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.NotAgentOwner.selector, id));
        ch.join(id);
        vm.prank(alice);
        ch.join(id);
        assertEq(ch.agentIdOf(alice), id);
        assertEq(ch.memberOfAgent(id), alice);
    }

    // ═══════════════════════════════ settlement & netting ═══════════════════════════════

    function test_cumulative_vouchers_clear_only_the_delta() public {
        Agent memory a = newAgent("a", 10 * ONE);
        Agent memory b = newAgent("b", 0);
        pay(a, b.member, 2 * ONE, 100);
        (uint128 gross,) = pay(a, b.member, 5 * ONE, 250);
        assertEq(gross, 3 * ONE);
        assertEq(ch.balanceOf(a.member), 5 * ONE);
        assertEq(ch.balanceOf(b.member), 5 * ONE);
        (uint128 amt, uint64 calls) = ch.cleared(a.member, b.member);
        assertEq(amt, 5 * ONE);
        assertEq(calls, 250);
    }

    function test_replayed_or_older_voucher_is_stale() public {
        Agent memory a = newAgent("a", 10 * ONE);
        Agent memory b = newAgent("b", 0);
        ClearingHouse.Voucher memory v = voucher(a, b.member, 5 * ONE, 5);
        bytes memory sig = sign(a.sessionKey, v);
        settle1(v, sig);
        vm.expectEmit(true, true, true, true);
        emit ClearingHouse.VoucherRejected(2, a.member, b.member, a.session, ClearingHouse.Reject.Stale);
        (uint128 gross,) = settle1(v, sig);
        assertEq(gross, 0);
        assertEq(ch.balanceOf(b.member), 5 * ONE);
    }

    /// The headline property: a payment cycle nets to zero, so it clears with zero collateral.
    function test_cycle_clears_with_zero_collateral() public {
        Agent memory a = newAgent("a", 0);
        Agent memory b = newAgent("b", 0);
        Agent memory c = newAgent("c", 0);
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](3);
        bytes[] memory ss = new bytes[](3);
        vs[0] = voucher(a, b.member, 12 * ONE, 40);
        vs[1] = voucher(b, c.member, 12 * ONE, 40);
        vs[2] = voucher(c, a.member, 12 * ONE, 40);
        ss[0] = sign(a.sessionKey, vs[0]);
        ss[1] = sign(b.sessionKey, vs[1]);
        ss[2] = sign(c.sessionKey, vs[2]);
        (uint128 gross, uint128 net) = ch.settle(vs, ss);
        assertEq(gross, 36 * ONE);
        assertEq(net, 0, "nothing had to move");
    }

    /// Liquidity recycling: 1 tUSD8 of collateral supports 100 tUSD8 of payments when income arrives
    /// in the same epoch.
    function test_liquidity_recycles_within_an_epoch() public {
        Agent memory a = newAgent("a", 1 * ONE);
        Agent memory b = newAgent("b", 0);
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](2);
        bytes[] memory ss = new bytes[](2);
        vs[0] = voucher(a, b.member, 100 * ONE, 1000);
        vs[1] = voucher(b, a.member, 99 * ONE, 990);
        ss[0] = sign(a.sessionKey, vs[0]);
        ss[1] = sign(b.sessionKey, vs[1]);
        (uint128 gross, uint128 net) = ch.settle(vs, ss);
        assertEq(gross, 199 * ONE);
        assertEq(net, 1 * ONE);
        assertEq(ch.balanceOf(a.member), 0);
        assertEq(ch.balanceOf(b.member), 1 * ONE);
    }

    function test_insolvent_batch_reverts() public {
        Agent memory a = newAgent("a", 1 * ONE);
        Agent memory b = newAgent("b", 0);
        ClearingHouse.Voucher memory v = voucher(a, b.member, 3 * ONE, 3);
        bytes memory sig = sign(a.sessionKey, v);
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](1);
        bytes[] memory ss = new bytes[](1);
        vs[0] = v;
        ss[0] = sig;
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.Insolvent.selector, a.member, 2 * ONE));
        ch.settle(vs, ss);
    }

    function test_forged_signature_is_rejected_without_a_strike() public {
        Agent memory a = newAgent("a", 10 * ONE);
        Agent memory b = newAgent("b", 0);
        (, uint256 mallory) = makeAddrAndKey("mallory");
        ClearingHouse.Voucher memory v = voucher(a, b.member, 5 * ONE, 5);
        (uint128 gross,) = settle1(v, sign(mallory, v));
        assertEq(gross, 0);
        assertEq(ch.sessionOf(a.session).strikes, 0, "can't frame a session with a forged voucher");
    }

    function test_session_cannot_spend_another_members_balance() public {
        Agent memory a = newAgent("a", 10 * ONE);
        Agent memory b = newAgent("b", 10 * ONE);
        // b's session key signs a voucher claiming a is the payer.
        ClearingHouse.Voucher memory v = ClearingHouse.Voucher(a.member, b.member, b.session, 5 * ONE, 5);
        (uint128 gross,) = settle1(v, sign(b.sessionKey, v));
        assertEq(gross, 0);
        assertEq(ch.balanceOf(a.member), 10 * ONE);
    }

    function test_fee_goes_to_recipient() public {
        address op = makeAddr("operator");
        ch.setFee(50, op);
        Agent memory a = newAgent("a", 100 * ONE);
        Agent memory b = newAgent("b", 0);
        pay(a, b.member, 100 * ONE, 100);
        assertEq(ch.balanceOf(op), 0.5e6);
        assertEq(ch.balanceOf(b.member), 99.5e6);
        vm.expectRevert(ClearingHouse.FeeTooHigh.selector);
        ch.setFee(51, op);
    }

    // ═══════════════════════════════ policy, strikes, kill switch ═══════════════════════════════

    function test_period_cap_strikes_and_freezes_after_three() public {
        Agent memory a = newAgent("a", 10_000 * ONE);
        Agent memory b = newAgent("b", 0);
        // periodCap is 1,000 tUSD8.
        for (uint64 i = 1; i <= 3; ++i) {
            vm.expectEmit(true, false, false, true);
            emit ClearingHouse.SessionStruck(a.session, ClearingHouse.Reject.PeriodCap, uint8(i));
            pay(a, b.member, 1_001 * ONE, i);
        }
        assertTrue(ch.sessionOf(a.session).frozen, "three strikes freeze the key");
        (,,, uint32 strikes) = ch.statsOf(a.member);
        assertEq(strikes, 3);
        (uint128 gross,) = pay(a, b.member, 1 * ONE, 4);
        assertEq(gross, 0, "frozen key clears nothing, even a legit payment");
    }

    function test_period_window_rolls_over() public {
        Agent memory a = newAgent("a", 10_000 * ONE);
        Agent memory b = newAgent("b", 0);
        pay(a, b.member, 1_000 * ONE, 1);
        (uint128 g1,) = pay(a, b.member, 1_001 * ONE, 2);
        assertEq(g1, 0);
        vm.warp(block.timestamp + 3600);
        (uint128 g2,) = pay(a, b.member, 1_500 * ONE, 3);
        assertEq(g2, 500 * ONE);
    }

    function test_per_call_price_ceiling() public {
        Agent memory a = newAgent("a", 100 * ONE);
        Agent memory b = newAgent("b", 0);
        (address key, uint256 pk) = makeAddrAndKey("metered");
        ClearingHouse.SessionParams memory p = params(100 * ONE);
        p.maxPerCall = 0.01e6; // 1 cent per request on average
        vm.prank(a.member);
        ch.grantSession(key, p);
        Agent memory m = Agent(a.member, 0, key, pk);
        (uint128 bad,) = pay(m, b.member, 2 * ONE, 100); // 2 cents per call
        assertEq(bad, 0);
        (uint128 ok,) = pay(m, b.member, 1 * ONE, 100);
        assertEq(ok, 1 * ONE);
    }

    function test_registered_payees_only_blocks_unknown_addresses() public {
        Agent memory a = newAgent("a", 100 * ONE);
        (address key, uint256 pk) = makeAddrAndKey("strict");
        ClearingHouse.SessionParams memory p = params(100 * ONE);
        p.registeredPayeesOnly = true;
        vm.prank(a.member);
        ch.grantSession(key, p);
        Agent memory s = Agent(a.member, 0, key, pk);
        address attacker = makeAddr("attacker-from-prompt-injection");
        vm.expectEmit(true, false, false, true);
        emit ClearingHouse.SessionStruck(key, ClearingHouse.Reject.UnregisteredPayee, 1);
        (uint128 gross,) = pay(s, attacker, 50 * ONE, 1);
        assertEq(gross, 0);
        assertEq(ch.balanceOf(attacker), 0);
    }

    function test_graceful_revoke_still_clears_signed_vouchers_within_grace() public {
        Agent memory a = newAgent("a", 100 * ONE);
        Agent memory b = newAgent("b", 0);
        ClearingHouse.Voucher memory v = voucher(a, b.member, 5 * ONE, 5);
        bytes memory sig = sign(a.sessionKey, v);
        vm.prank(a.member);
        ch.revokeSession(a.session, false);
        assertFalse(ch.isLive(a.session));
        assertEq(ch.sessionHeadroom(a.session), 0, "nodes stop authorizing at once");
        (uint128 gross,) = settle1(v, sig);
        assertEq(gross, 5 * ONE, "the payee who already delivered still gets paid");

        vm.warp(block.timestamp + GRACE + 1);
        (uint128 late,) = pay(a, b.member, 6 * ONE, 6);
        assertEq(late, 0);
    }

    function test_kill_switch_is_immediate_and_guardian_can_only_kill() public {
        Agent memory a = newAgent("a", 100 * ONE);
        Agent memory b = newAgent("b", 0);
        address guardian = makeAddr("guardian");
        vm.prank(a.member);
        ch.setGuardian(guardian);
        vm.prank(guardian);
        vm.expectRevert(ClearingHouse.NotAuthorized.selector);
        ch.revokeSession(a.session, false);
        vm.prank(guardian);
        ch.revokeSession(a.session, true);
        (uint128 gross,) = pay(a, b.member, 5 * ONE, 5);
        assertEq(gross, 0);
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(ClearingHouse.NotAuthorized.selector);
        ch.revokeSession(b.session, true);
    }

    function test_expired_session_stops_after_grace() public {
        Agent memory a = newAgent("a", 100 * ONE);
        Agent memory b = newAgent("b", 0);
        vm.warp(block.timestamp + 1 days + GRACE + 1);
        (uint128 gross,) = pay(a, b.member, 1 * ONE, 1);
        assertEq(gross, 0);
    }

    // ═══════════════════════════════ delegation ═══════════════════════════════

    function test_delegated_child_is_bounded_by_parent() public {
        Agent memory a = newAgent("a", 10_000 * ONE);
        Agent memory b = newAgent("b", 0);
        (address child, uint256 childPk) = makeAddrAndKey("helper");
        ClearingHouse.SessionParams memory p = params(100 * ONE);

        ClearingHouse.SessionParams memory tooBig = params(2_000 * ONE);
        vm.prank(a.session);
        vm.expectRevert(ClearingHouse.ExceedsParent.selector);
        ch.delegateSession(child, tooBig);

        vm.prank(a.session);
        ch.delegateSession(child, p);
        assertEq(ch.sessionOf(child).depth, 1);
        assertEq(ch.sessionOf(child).member, a.member);

        Agent memory c = Agent(a.member, 0, child, childPk);
        pay(c, b.member, 60 * ONE, 1);
        assertEq(ch.sessionOf(a.session).spent, 60 * ONE, "child spend counts against the parent");
        assertEq(ch.sessionHeadroom(child), 40 * ONE);

        // Revoking the parent (kill switch) kills the child.
        vm.prank(a.member);
        ch.revokeSession(a.session, true);
        (uint128 gross,) = pay(c, b.member, 70 * ONE, 2);
        assertEq(gross, 0);
    }

    function test_parent_key_can_revoke_its_child() public {
        Agent memory a = newAgent("a", 100 * ONE);
        address child = makeAddr("helper");
        vm.prank(a.session);
        ch.delegateSession(child, params(10 * ONE));
        vm.prank(a.session);
        ch.revokeSession(child, true);
        assertTrue(ch.sessionOf(child).frozen);
    }

    function test_delegate_by_signature_and_no_replay() public {
        Agent memory a = newAgent("a", 100 * ONE);
        address child = makeAddr("helper");
        ClearingHouse.SessionParams memory p = params(10 * ONE);
        uint256 deadline = block.timestamp + 60;
        bytes32 structHash = keccak256(
            abi.encode(
                ch.DELEGATE_TYPEHASH(),
                a.session,
                child,
                p.maxPerCall,
                p.periodCap,
                p.lifetimeCap,
                p.period,
                p.expiresAt,
                p.registeredPayeesOnly,
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", ch.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(a.sessionKey, digest);
        bytes memory sig = abi.encodePacked(r, s, v);
        ch.delegateSessionBySig(a.session, child, p, deadline, sig);
        assertEq(ch.sessionOf(child).parent, a.session);
        vm.expectRevert(ClearingHouse.BadSignature.selector);
        ch.delegateSessionBySig(a.session, child, p, deadline, sig);
    }

    function test_keys_are_never_reused() public {
        Agent memory a = newAgent("a", 0);
        vm.prank(a.member);
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.KeyInUse.selector, a.session));
        ch.grantSession(a.session, params(1 * ONE));
    }

    // ═══════════════════════════════ smart accounts (ERC-1271) ═══════════════════════════════

    function test_smart_account_session_key_via_erc1271() public {
        Agent memory a = newAgent("a", 100 * ONE);
        Agent memory b = newAgent("b", 0);
        (address signer, uint256 signerPk) = makeAddrAndKey("kernel-owner");
        MockSmartAccount account = new MockSmartAccount(signer);
        vm.prank(a.member);
        ch.grantSession(address(account), params(100 * ONE));
        ClearingHouse.Voucher memory v = ClearingHouse.Voucher(a.member, b.member, address(account), 3 * ONE, 3);
        (uint128 gross,) = settle1(v, sign(signerPk, v));
        assertEq(gross, 3 * ONE);
    }

    // ═══════════════════════════════ scale ═══════════════════════════════

    /// 8 agents, every pair trading both ways: 56 vouchers in one transaction.
    function test_gas_full_mesh_of_8_agents() public {
        uint256 n = 8;
        Agent[] memory ag = new Agent[](n);
        for (uint256 i; i < n; ++i) ag[i] = newAgent(vm.toString(i), 10 * ONE);
        uint256 m = n * (n - 1);
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](m);
        bytes[] memory ss = new bytes[](m);
        uint256 k;
        for (uint256 i; i < n; ++i) {
            for (uint256 j; j < n; ++j) {
                if (i == j) continue;
                vs[k] = voucher(ag[i], ag[j].member, uint128(1 * ONE + i * 1e5), 500);
                ss[k] = sign(ag[i].sessionKey, vs[k]);
                ++k;
            }
        }
        uint256 g = gasleft();
        (uint128 gross, uint128 net) = ch.settle(vs, ss);
        emit log_named_uint("gas for 56 vouchers / 28,000 calls", g - gasleft());
        emit log_named_uint("gross", gross);
        emit log_named_uint("net moved", net);
        assertLt(net, gross / 5);
    }
}
