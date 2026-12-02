// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {ClearingHouse} from "../src/ClearingHouse.sol";

/// @dev Pins the EIP-712 voucher digest to a fixed value that the TypeScript SDK test
///      (packages/ach/test/voucher.test.ts) also checks, and that the deployed contract on
///      Aevum testnet returns from `voucherDigest`. If either side drifts, both suites fail.
contract DigestTest is Base {
    address internal constant DEPLOYED = 0x3A683E4fC5E305475CBd724b5df5AbCD74Da7daA;
    bytes32 internal constant FIXTURE_DIGEST = 0x2365071a95f1f541cbd357febf000174ed98f9b6aa910c52f26e0c0b8aa747bd;

    function test_voucher_digest_matches_sdk_and_deployment() public {
        // Same runtime code at the deployed address on chain 44005: EIP712 rebuilds the domain for it.
        vm.etch(DEPLOYED, address(ch).code);
        vm.chainId(44005);
        ClearingHouse.Voucher memory v = ClearingHouse.Voucher({
            payer: 0x1111111111111111111111111111111111111111,
            payee: 0x2222222222222222222222222222222222222222,
            session: 0x3333333333333333333333333333333333333333,
            cumulative: 123456789,
            calls: 42
        });
        assertEq(ClearingHouse(DEPLOYED).voucherDigest(v), FIXTURE_DIGEST);
    }
}
