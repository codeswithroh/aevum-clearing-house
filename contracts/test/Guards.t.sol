// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {Base} from "./Base.t.sol";
import {ClearingHouse} from "../src/ClearingHouse.sol";
import {AgentIdentityRegistry} from "../src/AgentIdentityRegistry.sol";

/// @dev Every guard on the way in: bad parameters, wrong callers and malformed batches revert
///      with the documented error, and a voucher the contract refuses moves nothing.
contract GuardsTest is Base {
    Agent internal a;
    Agent internal b;

    function setUp() public override {
        super.setUp();
        a = newAgent("a", 10 * ONE);
        b = newAgent("b", 10 * ONE);
    }

    // ───────────────────────────── construction and membership ─────────────────────────────

    function test_constructor_rejects_zero_token() public {
        vm.expectRevert(ClearingHouse.ZeroAddress.selector);
        new ClearingHouse(IERC20(address(0)), IERC721(address(registry)), 60, 120, address(this));
    }

    function test_join_guards() public {
        vm.prank(a.member);
        vm.expectRevert(ClearingHouse.AlreadyJoined.selector);
        ch.join(1);

        address c = makeAddr("c");
        vm.prank(c);
        vm.expectRevert(ClearingHouse.BadParams.selector);
        ch.join(0);

        // c ends up owning the NFT a already linked: it still cannot claim that agent id.
        vm.prank(c);
        uint256 cid = registry.register("ipfs://c");
        uint256 aid = ch.agentIdOf(a.member);
        vm.prank(a.member);
        registry.transferFrom(a.member, c, aid);
        vm.prank(c);
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.AgentTaken.selector, aid));
        ch.join(aid);
        vm.prank(c);
        ch.join(cid);
        assertEq(ch.agentIdOf(c), cid);
    }

    function test_join_without_registry_is_refused() public {
        ClearingHouse bare = new ClearingHouse(IERC20(address(usd)), IERC721(address(0)), 60, 120, address(this));
        vm.expectRevert(ClearingHouse.BadParams.selector);
        bare.join(1);
    }

    // ───────────────────────────── money in / out ─────────────────────────────

    function test_deposit_guards() public {
        vm.expectRevert(ClearingHouse.ZeroAddress.selector);
        ch.depositFor(address(0), 1);
        vm.expectRevert(ClearingHouse.ZeroAmount.selector);
        ch.depositFor(a.member, 0);
    }

    function test_paused_blocks_deposits_and_sessions() public {
        ch.setPaused(true);
        vm.expectRevert(ClearingHouse.IsPaused.selector);
        ch.depositFor(a.member, 1);
        vm.prank(a.member);
        vm.expectRevert(ClearingHouse.IsPaused.selector);
        ch.grantSession(makeAddr("k"), params(ONE));
        ch.setPaused(false);
    }

    function test_withdrawal_guards() public {
        vm.startPrank(a.member);
        vm.expectRevert(ClearingHouse.ZeroAmount.selector);
        ch.requestWithdrawal(0);
        vm.expectRevert(ClearingHouse.ZeroAmount.selector);
        ch.requestWithdrawal(11 * ONE);
        vm.expectRevert(ClearingHouse.NoWithdrawal.selector);
        ch.cancelWithdrawal();
        vm.expectRevert(ClearingHouse.NoWithdrawal.selector);
        ch.executeWithdrawal();

        ch.requestWithdrawal(ONE);
        vm.expectRevert();
        ch.executeWithdrawal(); // NotReady
        ch.cancelWithdrawal();
        (uint128 amount,) = ch.pendingWithdrawal(a.member);
        assertEq(amount, 0);
        vm.stopPrank();
    }

    function test_withdrawal_of_a_balance_settled_away_reverts() public {
        Agent memory poor = newAgent("poor", ONE);
        vm.prank(poor.member);
        ch.requestWithdrawal(ONE);
        // Settlement takes priority over the pending withdrawal and spends the whole balance.
        pay(poor, b.member, ONE, 1);
        assertEq(ch.balanceOf(poor.member), 0);
        vm.warp(block.timestamp + WITHDRAW_DELAY);
        vm.prank(poor.member);
        vm.expectRevert(ClearingHouse.ZeroAmount.selector);
        ch.executeWithdrawal();
    }

    // ───────────────────────────── sessions ─────────────────────────────

    function test_session_params_are_validated() public {
        ClearingHouse.SessionParams memory p = params(ONE);
        vm.startPrank(a.member);

        p.period = 0;
        vm.expectRevert(ClearingHouse.BadParams.selector);
        ch.grantSession(makeAddr("k1"), p);

        p = params(ONE);
        p.lifetimeCap = ONE - 1;
        vm.expectRevert(ClearingHouse.BadParams.selector);
        ch.grantSession(makeAddr("k2"), p);

        p = params(ONE);
        p.expiresAt = uint64(block.timestamp);
        vm.expectRevert(ClearingHouse.BadParams.selector);
        ch.grantSession(makeAddr("k3"), p);

        p = params(ONE);
        p.maxPerCall = ONE + 1;
        vm.expectRevert(ClearingHouse.BadParams.selector);
        ch.grantSession(makeAddr("k4"), p);

        vm.expectRevert(ClearingHouse.ZeroAddress.selector);
        ch.grantSession(address(0), params(ONE));
        vm.stopPrank();
    }

    function test_delegation_depth_is_bounded() public {
        address parent = a.session;
        for (uint256 i; i < ch.MAX_DEPTH(); ++i) {
            address child = makeAddr(string.concat("child", vm.toString(i)));
            vm.prank(parent);
            ch.delegateSession(child, params(ONE));
            parent = child;
        }
        vm.prank(parent);
        vm.expectRevert(ClearingHouse.TooDeep.selector);
        ch.delegateSession(makeAddr("too-deep"), params(ONE));
    }

    function test_only_live_keys_can_delegate() public {
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.NotLive.selector, stranger));
        ch.delegateSession(makeAddr("x"), params(ONE));

        vm.prank(a.member);
        ch.revokeSession(a.session, true);
        vm.prank(a.session);
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.NotLive.selector, a.session));
        ch.delegateSession(makeAddr("y"), params(ONE));
    }

    function test_delegation_by_signature_guards() public {
        ClearingHouse.SessionParams memory p = params(ONE);
        uint256 deadline = block.timestamp + 60;
        address child = makeAddr("sig-child");

        vm.expectRevert(ClearingHouse.Expired.selector);
        ch.delegateSessionBySig(a.session, child, p, block.timestamp - 1, "");

        // signed by someone other than the parent key
        (, uint256 wrongKey) = makeAddrAndKey("wrong");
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
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(wrongKey, digest);
        vm.expectRevert(ClearingHouse.BadSignature.selector);
        ch.delegateSessionBySig(a.session, child, p, deadline, abi.encodePacked(r, s, v));
    }

    function test_revoke_guards() public {
        address nobody = makeAddr("nobody");
        vm.expectRevert(abi.encodeWithSelector(ClearingHouse.NotLive.selector, nobody));
        ch.revokeSession(nobody, false);

        vm.prank(b.member);
        vm.expectRevert(ClearingHouse.NotAuthorized.selector);
        ch.revokeSession(a.session, true);
    }

    // ───────────────────────────── settlement ─────────────────────────────

    function test_settle_rejects_length_mismatch() public {
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](1);
        bytes[] memory ss = new bytes[](0);
        vs[0] = voucher(a, b.member, 1, 1);
        vm.expectRevert(ClearingHouse.LengthMismatch.selector);
        ch.settle(vs, ss);
    }

    function test_vouchers_to_self_or_nobody_move_nothing() public {
        uint256 before = ch.balanceOf(a.member);
        (uint128 gross1,) = pay(a, a.member, ONE, 1);
        (uint128 gross2,) = pay(a, address(0), ONE, 1);
        assertEq(gross1 + gross2, 0);
        assertEq(ch.balanceOf(a.member), before);
    }

    function test_lifetime_cap_is_enforced_on_chain() public {
        ClearingHouse.SessionParams memory p = params(ONE);
        p.lifetimeCap = ONE; // lifetime == period cap
        p.period = 60;
        (address key, uint256 pk) = makeAddrAndKey("lifetime");
        vm.prank(a.member);
        ch.grantSession(key, p);
        Agent memory capped = Agent(a.member, a.memberKey, key, pk);

        pay(capped, b.member, ONE, 1);
        vm.warp(block.timestamp + 61); // new period, but the lifetime budget is gone
        (uint128 gross,) = pay(capped, b.member, ONE + 1, 2);
        assertEq(gross, 0);
        assertEq(ch.sessionOf(key).strikes, 1);
    }

    // ───────────────────────────── owner ─────────────────────────────

    function test_fee_guards() public {
        vm.expectRevert(ClearingHouse.ZeroAddress.selector);
        ch.setFee(10, address(0));
        vm.expectRevert(ClearingHouse.FeeTooHigh.selector);
        ch.setFee(51, address(this));
        vm.prank(a.member);
        vm.expectRevert();
        ch.setFee(10, a.member);
        ch.setFee(0, address(0)); // switching the fee off needs no recipient
    }
}

contract RegistryTest is Base {
    function test_register_overloads_and_metadata() public {
        address alice = makeAddr("alice");
        vm.startPrank(alice);
        uint256 bare = registry.register();
        uint256 withUri = registry.register("ipfs://card");
        AgentIdentityRegistry.MetadataEntry[] memory meta = new AgentIdentityRegistry.MetadataEntry[](2);
        meta[0] = AgentIdentityRegistry.MetadataEntry("name", bytes("Atlas"));
        meta[1] = AgentIdentityRegistry.MetadataEntry("role", bytes("research"));
        uint256 full = registry.register("ipfs://atlas", meta);
        vm.stopPrank();

        assertEq(registry.totalAgents(), 3);
        assertEq(registry.ownerOf(bare), alice);
        assertEq(registry.tokenURI(withUri), "ipfs://card");
        assertEq(registry.getMetadata(full, "name"), bytes("Atlas"));
        assertEq(registry.getMetadata(full, "role"), bytes("research"));
    }

    function test_only_the_owner_can_edit_an_agent() public {
        address alice = makeAddr("alice");
        address mallory = makeAddr("mallory");
        vm.prank(alice);
        uint256 id = registry.register("ipfs://v1");

        vm.startPrank(mallory);
        vm.expectRevert(abi.encodeWithSelector(AgentIdentityRegistry.NotAgentOwner.selector, id));
        registry.setAgentURI(id, "ipfs://evil");
        vm.expectRevert(abi.encodeWithSelector(AgentIdentityRegistry.NotAgentOwner.selector, id));
        registry.setMetadata(id, "name", bytes("Evil"));
        vm.stopPrank();

        vm.startPrank(alice);
        registry.setAgentURI(id, "ipfs://v2");
        registry.setMetadata(id, "name", bytes("Atlas"));
        vm.stopPrank();
        assertEq(registry.tokenURI(id), "ipfs://v2");
        assertEq(registry.getMetadata(id, "name"), bytes("Atlas"));
    }
}
