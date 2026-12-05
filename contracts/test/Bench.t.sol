// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ClearingHouse} from "../src/ClearingHouse.sol";
import {Base} from "./Base.t.sol";

/// @notice Settle gas as a function of batch size. Prints one row per size; read with
///         `forge test --match-contract Bench -vv` (tools/bench/settle-gas.sh turns it into a table).
///         Execution gas only: add 21,000 intrinsic and ~16 gas per non-zero calldata byte for a real tx.
contract BenchTest is Base {
    uint256 internal constant AGENTS = 12; // 132 ordered pairs

    Agent[] internal ag;

    function setUp() public override {
        super.setUp();
        for (uint256 i; i < AGENTS; ++i) ag.push(newAgent(vm.toString(i), 1_000 * ONE));
    }

    /// The first `n` ordered pairs (i -> j), each voucher worth `cumulative`.
    function batch(uint256 n, uint128 cumulative, uint64 calls)
        internal
        view
        returns (ClearingHouse.Voucher[] memory vs, bytes[] memory ss)
    {
        vs = new ClearingHouse.Voucher[](n);
        ss = new bytes[](n);
        uint256 k;
        for (uint256 i; i < AGENTS && k < n; ++i) {
            for (uint256 j; j < AGENTS && k < n; ++j) {
                if (i == j) continue;
                vs[k] = voucher(ag[i], ag[j].member, cumulative + uint128(i * 1_000 + j), calls);
                ss[k] = sign(ag[i].sessionKey, vs[k]);
                ++k;
            }
        }
    }

    function measure(uint256 n) internal returns (uint256 cold, uint256 warm) {
        (ClearingHouse.Voucher[] memory vs, bytes[] memory ss) = batch(n, 1 * ONE, 100);
        uint256 g = gasleft();
        ch.settle(vs, ss);
        cold = g - gasleft();
        // Next epoch, same pairs, higher cumulatives: the steady state of a running economy.
        (vs, ss) = batch(n, 2 * ONE, 200);
        g = gasleft();
        ch.settle(vs, ss);
        warm = g - gasleft();
    }

    function test_bench_settle_gas_by_batch_size() public {
        uint256[8] memory sizes = [uint256(1), 2, 4, 8, 16, 32, 64, 128];
        for (uint256 s; s < sizes.length; ++s) {
            uint256 snap = vm.snapshotState();
            (uint256 cold, uint256 warm) = measure(sizes[s]);
            emit log_string(
                string.concat(
                    "BENCH vouchers=", vm.toString(sizes[s]), " cold=", vm.toString(cold), " warm=", vm.toString(warm)
                )
            );
            assertLt(warm / sizes[s], 60_000); // per-voucher cost stays flat
            vm.revertToState(snap);
        }
    }
}
