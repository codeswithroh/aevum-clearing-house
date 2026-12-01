// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ClearingHouse} from "../src/ClearingHouse.sol";
import {AgentIdentityRegistry} from "../src/AgentIdentityRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @dev A smart account whose owner key signs for it (ERC-1271), like a Kernel or PQ account would.
contract MockSmartAccount is IERC1271 {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes memory sig) external view returns (bytes4) {
        (address rec,,) = ECDSA.tryRecover(hash, sig);
        return rec == owner ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

abstract contract Base is Test {
    MockUSD8 internal usd;
    AgentIdentityRegistry internal registry;
    ClearingHouse internal ch;

    uint64 internal constant WITHDRAW_DELAY = 60;
    uint64 internal constant GRACE = 120;
    uint128 internal constant ONE = 1e6;

    struct Agent {
        address member;
        uint256 memberKey;
        address session;
        uint256 sessionKey;
    }

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        usd = new MockUSD8();
        registry = new AgentIdentityRegistry();
        ch = new ClearingHouse(
            IERC20(address(usd)), IERC721(address(registry)), WITHDRAW_DELAY, GRACE, address(this)
        );
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function params(uint128 periodCap) internal view returns (ClearingHouse.SessionParams memory) {
        return ClearingHouse.SessionParams({
            maxPerCall: 0,
            periodCap: periodCap,
            lifetimeCap: periodCap * 10,
            period: 3600,
            expiresAt: uint64(block.timestamp + 1 days),
            registeredPayeesOnly: false
        });
    }

    /// @dev Member with `deposit` collateral, an ERC-8004 identity and one live session key.
    function newAgent(string memory name, uint128 deposit) internal returns (Agent memory a) {
        (a.member, a.memberKey) = makeAddrAndKey(string.concat(name, ".member"));
        (a.session, a.sessionKey) = makeAddrAndKey(string.concat(name, ".session"));
        vm.startPrank(a.member);
        uint256 id = registry.register(string.concat("ipfs://", name));
        ch.join(id);
        if (deposit != 0) {
            usd.mint(a.member, deposit);
            usd.approve(address(ch), deposit);
            ch.deposit(deposit);
        }
        ch.grantSession(a.session, params(1_000 * ONE));
        vm.stopPrank();
    }

    function voucher(Agent memory from, address to, uint128 cumulative, uint64 calls)
        internal
        pure
        returns (ClearingHouse.Voucher memory)
    {
        return ClearingHouse.Voucher(from.member, to, from.session, cumulative, calls);
    }

    function sign(uint256 key, ClearingHouse.Voucher memory v) internal view returns (bytes memory) {
        bytes32 structHash =
            keccak256(abi.encode(ch.VOUCHER_TYPEHASH(), v.payer, v.payee, v.session, v.cumulative, v.calls));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", ch.domainSeparator(), structHash));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, vv);
    }

    function settle1(ClearingHouse.Voucher memory v, bytes memory sig) internal returns (uint128, uint128) {
        ClearingHouse.Voucher[] memory vs = new ClearingHouse.Voucher[](1);
        bytes[] memory ss = new bytes[](1);
        vs[0] = v;
        ss[0] = sig;
        return ch.settle(vs, ss);
    }

    function pay(Agent memory from, address to, uint128 cumulative, uint64 calls) internal returns (uint128, uint128) {
        ClearingHouse.Voucher memory v = voucher(from, to, cumulative, calls);
        return settle1(v, sign(from.sessionKey, v));
    }
}
