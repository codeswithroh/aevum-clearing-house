// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {ClearingHouse} from "../src/ClearingHouse.sol";
import {AgentIdentityRegistry} from "../src/AgentIdentityRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @dev Drives a small agent economy with random deposits, vouchers, settlements, withdrawals,
///      revocations and time jumps. Tracks a ghost model of what should have cleared.
contract Handler is Test {
    ClearingHouse public ch;
    MockUSD8 public usd;
    uint256 internal constant N = 5;

    address[N] public members;
    uint256[N] internal sessionKeys;
    address[N] public sessions;
    // latest cumulative each payer has *signed* for each payee (the off-chain voucher book)
    mapping(uint256 => mapping(uint256 => uint128)) public signedCum;
    mapping(uint256 => mapping(uint256 => uint64)) public signedCalls;

    mapping(uint256 => uint256) internal pending; // signed but not yet cleared, per payer
    uint256 public ghostGross;
    uint256 public ghostDeposited;
    uint256 public ghostWithdrawn;
    uint256 public settles;

    constructor(ClearingHouse ch_, MockUSD8 usd_, AgentIdentityRegistry reg) {
        ch = ch_;
        usd = usd_;
        for (uint256 i; i < N; ++i) {
            members[i] = makeAddr(string.concat("m", vm.toString(i)));
            (sessions[i], sessionKeys[i]) = makeAddrAndKey(string.concat("s", vm.toString(i)));
            vm.startPrank(members[i]);
            ch.join(reg.register(""));
            ch.grantSession(
                sessions[i],
                ClearingHouse.SessionParams({
                    maxPerCall: 0,
                    periodCap: 500e6,
                    lifetimeCap: 5_000e6,
                    period: 1 hours,
                    expiresAt: uint64(block.timestamp + 30 days),
                    registeredPayeesOnly: i % 2 == 0
                })
            );
            usd.approve(address(ch), type(uint256).max);
            vm.stopPrank();
        }
    }

    function deposit(uint256 who, uint256 amount) external {
        who = who % N;
        amount = bound(amount, 1, 200e6);
        usd.mint(members[who], amount);
        vm.prank(members[who]);
        ch.deposit(amount);
        ghostDeposited += amount;
    }

    /// An agent pays another one off-chain: only the voucher book changes.
    function sign(uint256 from, uint256 to, uint256 amount) external {
        from = from % N;
        to = to % N;
        if (from == to) return;
        amount = bound(amount, 1, 80e6);
        // Like a clearing node's authorization: only accept what the payer can still cover.
        if (pending[from] + amount > ch.available(members[from])) return;
        pending[from] += amount;
        signedCum[from][to] += uint128(amount);
        signedCalls[from][to] += 1;
    }

    /// Someone submits every pair's latest voucher.
    function settle() external {
        uint256 m;
        for (uint256 i; i < N; ++i) {
            for (uint256 j; j < N; ++j) {
                if (signedCum[i][j] != 0) ++m;
            }
        }
        if (m == 0) return;
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](m);
        bytes[] memory ss = new bytes[](m);
        uint256 k;
        for (uint256 i; i < N; ++i) {
            for (uint256 j; j < N; ++j) {
                if (signedCum[i][j] == 0) continue;
                vs[k] = ClearingHouse.Voucher(members[i], members[j], sessions[i], signedCum[i][j], signedCalls[i][j]);
                bytes32 sh = keccak256(
                    abi.encode(ch.VOUCHER_TYPEHASH(), vs[k].payer, vs[k].payee, vs[k].session, vs[k].cumulative, vs[k].calls)
                );
                (uint8 v, bytes32 r, bytes32 s) =
                    vm.sign(sessionKeys[i], keccak256(abi.encodePacked("\x19\x01", ch.domainSeparator(), sh)));
                ss[k] = abi.encodePacked(r, s, v);
                ++k;
            }
        }
        try ch.settle(vs, ss) returns (uint128 gross, uint128) {
            ghostGross += gross;
            ++settles;
        } catch {}
        // Whatever did not clear (rejected or insolvent after a withdrawal) is dropped from the book.
        for (uint256 i; i < N; ++i) {
            pending[i] = 0;
            for (uint256 j; j < N; ++j) {
                if (i == j) continue;
                (uint128 amt, uint64 calls) = ch.cleared(members[i], members[j]);
                signedCum[i][j] = amt;
                signedCalls[i][j] = calls;
            }
        }
    }

    function requestWithdrawal(uint256 who, uint256 amount) external {
        who = who % N;
        uint256 bal = ch.balanceOf(members[who]);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(members[who]);
        ch.requestWithdrawal(amount);
    }

    function executeWithdrawal(uint256 who) external {
        who = who % N;
        vm.prank(members[who]);
        try ch.executeWithdrawal() returns (uint256 amount) {
            ghostWithdrawn += amount;
        } catch {}
    }

    function revoke(uint256 who, bool immediate) external {
        who = who % N;
        vm.prank(members[who]);
        try ch.revokeSession(sessions[who], immediate) {} catch {}
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 hours));
    }

    function sumBalances() external view returns (uint256 s) {
        for (uint256 i; i < N; ++i) s += ch.balanceOf(members[i]);
    }

    function memberAt(uint256 i) external view returns (address) {
        return members[i];
    }

    function sessionAt(uint256 i) external view returns (address) {
        return sessions[i];
    }
}

contract InvariantsTest is Test {
    ClearingHouse internal ch;
    MockUSD8 internal usd;
    Handler internal h;

    function setUp() public {
        vm.warp(1_800_000_000);
        usd = new MockUSD8();
        AgentIdentityRegistry reg = new AgentIdentityRegistry();
        ch = new ClearingHouse(IERC20(address(usd)), IERC721(address(reg)), 60, 120, address(this));
        h = new Handler(ch, usd, reg);
        targetContract(address(h));
        bytes4[] memory sel = new bytes4[](7);
        sel[0] = Handler.deposit.selector;
        sel[1] = Handler.sign.selector;
        sel[2] = Handler.settle.selector;
        sel[3] = Handler.requestWithdrawal.selector;
        sel[4] = Handler.executeWithdrawal.selector;
        sel[5] = Handler.revoke.selector;
        sel[6] = Handler.warp.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    /// The handler really clears payments (so the invariants are not vacuously true).
    function test_handler_clears_payments() public {
        h.deposit(0, 100e6);
        h.deposit(1, 5e6);
        h.sign(0, 1, 10e6);
        h.sign(1, 2, 4e6);
        h.settle();
        assertEq(h.settles(), 1);
        assertEq(ch.totalGross(), 14e6);
        assertEq(ch.totalNetMoved(), 10e6);
    }

    /// Settlement never creates or destroys money: tokens held == ledger total == Σ member balances.
    function invariant_conservation() public view {
        assertEq(usd.balanceOf(address(ch)), ch.totalDeposits());
        assertEq(ch.totalDeposits(), h.sumBalances());
        assertEq(ch.totalDeposits(), h.ghostDeposited() - h.ghostWithdrawn());
    }

    /// Gross volume on-chain equals what the settlement calls reported, and net moved never exceeds it.
    function invariant_gross_accounting() public view {
        assertEq(ch.totalGross(), h.ghostGross());
        assertLe(ch.totalNetMoved(), ch.totalGross());
    }

    /// Nothing clears beyond what was signed, and no session ever exceeds its lifetime cap.
    function invariant_never_beyond_signed_or_caps() public view {
        for (uint256 i; i < 5; ++i) {
            ClearingHouse.Session memory s = ch.sessionOf(h.sessionAt(i));
            assertLe(s.spent, s.lifetimeCap);
            for (uint256 j; j < 5; ++j) {
                if (i == j) continue;
                (uint128 amt,) = ch.cleared(h.memberAt(i), h.memberAt(j));
                assertLe(amt, h.signedCum(i, j));
            }
        }
    }
}
