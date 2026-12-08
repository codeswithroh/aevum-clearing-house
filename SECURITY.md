# Security

ACH is testnet software and has not had an external audit. This file lists what it protects, who
it protects against, what we checked, and what is still open.

Report a problem by opening a GitHub issue, or privately through the contact on the repository
owner's GitHub profile if it could put funds at risk.

## What is at stake

| Asset | Where it lives | Who can move it |
|---|---|---|
| Member collateral (tUSD8) | `ClearingHouse.balanceOf` | Only `settle` (with a voucher a session key signed) and the member's own delayed withdrawal |
| Session budgets | `ClearingHouse._sessions` | Only spent by vouchers that session (or a child) signed, within its caps |
| Accepted, unsettled vouchers | The clearing node's voucher book (`.ach/<network>-book.json`) | Nobody can change them: each is signed; the node can only submit or withhold |
| Keeper gas (tQDAY) | The keeper EOA | The node process |

## Actors and what they can do

| Actor | Can | Cannot |
|---|---|---|
| Member (owner wallet) | Deposit, request and execute withdrawals after `withdrawalDelay`, grant and revoke sessions, set a guardian | Pull collateral out from under vouchers already signed (pending withdrawals stop counting as `available` at once, and settlement takes priority) |
| Session key (the agent) | Sign vouchers and delegate a narrower budget to a child key | Withdraw, exceed per-request / period / lifetime caps, outlive its expiry, pay unregistered payees when restricted, loosen anything for a child |
| Guardian | Kill switch (`revokeSession(key, true)`) on the member's keys | Move money, grant keys, graceful revoke |
| Settler (anyone calling `settle`) | Choose which signed vouchers to submit and when | Change an amount, move value nobody signed for, replay a voucher (a pair only ever pays `cumulative − cleared`) |
| Clearing node | Authorize or refuse vouchers, decide batch contents, exclude an insolvent payer for one epoch | Forge or alter vouchers; its authorization is only a promise until the epoch settles (see Known limits) |
| Contract owner (`Ownable2Step`) | Pause deposits, new sessions and settlement; set a clearing fee up to 0.5% (`MAX_FEE_BPS = 50`) | Move member funds, block withdrawals (they work while paused), change caps or vouchers |
| Payee / merchant | Hold the latest voucher and submit it | Claim more than the payer's session signed |

## Threat model

| Threat | Defense | Tested by |
|---|---|---|
| Forged voucher | EIP-712 signature over payer, payee, session, cumulative, calls, bound to chain 44005 and the contract address; EOA or ERC-1271 via OpenZeppelin `SignatureChecker` | `test_forged_signature_is_rejected_without_a_strike`, `test_smart_account_session_key_via_erc1271`, node `bad_signature`, SDK digest fixture vs the live contract |
| Replay or reordering | Cumulative vouchers per pair; only the increase over `cleared[payer][payee]` moves | `test_replayed_or_older_voucher_is_stale`, `test_cumulative_vouchers_clear_only_the_delta`, node `stale` |
| Session key spends another member's money | `session.member == voucher.payer` | `test_session_cannot_spend_another_members_balance`, node `unknown_session` |
| Runaway or prompt-injected agent | Per-request ceiling (average over calls), period and lifetime caps, expiry, ERC-8004 payees only; checked on every ancestor of a delegated key | `test_per_call_price_ceiling`, `test_period_cap_strikes_and_freezes_after_three`, `test_lifetime_cap_is_enforced_on_chain`, `test_registered_payees_only_blocks_unknown_addresses`, `test_delegated_child_is_bounded_by_parent`, the floor's Prompt injection and Runaway agent scenarios |
| Stolen session key | Kill switch, also callable by a guardian; three policy strikes freeze a key automatically | `test_kill_switch_is_immediate_and_guardian_can_only_kill` |
| Payer stiffs a payee after delivery | Graceful revoke still clears vouchers signed before it for `revokeGrace`; withdrawals wait `withdrawalDelay` | `test_graceful_revoke_still_clears_signed_vouchers_within_grace`, `test_settlement_takes_priority_over_pending_withdrawal` |
| Batch leaves someone negative | `settle` reverts with `Insolvent(member, shortfall)`; the node simulates first and drops that payer for the epoch | `test_insolvent_batch_reverts`, node `insolvent payers` suite |
| Value created or destroyed by netting | Σ nets = 0 by construction; only nets touch `balanceOf`, no token transfers | Invariants: `token.balanceOf(ClearingHouse) == totalDeposits == Σ balances`, gross accounting, never beyond signed or caps (128 runs × 64 calls each); node netting suite |
| Delegation signature replay | `delegationUsed[digest]`, deadline | `test_delegate_by_signature_and_no_replay`, `test_delegation_by_signature_guards` |
| Reentrancy through the token or an ERC-1271 account | `nonReentrant` on every state-changing entry with an external call; ERC-1271 checks use `staticcall` | slither `reentrancy-*` (see triage) |
| Cancun opcodes on a Shanghai chain | `evm_version = "shanghai"`, `tools/check-shanghai.mjs` in CI | CI step "Shanghai opcode check" |

## Static analysis

Slither 0.11.6 on `contracts/src` (dependencies, tests and mocks excluded):

```bash
cd contracts
slither . --filter-paths "lib/|test/|mocks/" --exclude-dependencies
```

18 results. Each one triaged:

| Detector | Impact | Location | Verdict |
|---|---|---|---|
| `weak-prng` | High | `_charge`: `elapsed % a.period` | **False positive.** The modulo rolls a budget window forward in whole periods; it is not randomness. |
| `incorrect-equality` | Medium | `cancelWithdrawal`: `amount == 0` | **False positive.** Checks for "no pending withdrawal", an exact sentinel, not a balance an attacker can nudge. |
| `uninitialized-local` | Medium | `settle`: `Batch memory b` | **False positive.** A memory struct is zero-initialized by Solidity; every field the loop reads is set right after declaration or starts at zero on purpose (counters). |
| `reentrancy-benign` | Low | `depositWithAuthorization`: state written after `receiveWithAuthorization` | **Accepted.** The call goes to the configured token (tUSD8) only, the function is `nonReentrant`, and `_credit` runs after the funds arrived, which is the safe order. |
| `timestamp` (13×) | Low | expiry, revoke grace, period windows, withdrawal delay | **Accepted.** Windows are seconds to days; validator timestamp drift of a few seconds cannot move money, only shift a boundary slightly. |
| `unindexed-event-address` | Info | `FeeSet(uint16, address)` | **Accepted.** Emitted only by the owner, rarely; indexing would change the deployed ABI. |

No findings needed a code change. `ClearingHouse.sol` is deployed and its behaviour is frozen for this
submission; the items below are documented instead.

## Known limits

1. **Authorization is a promise, not settlement.** A payee that accepts a voucher relies on the node's
   solvency and budget checks until the next epoch (20 s on the demo). The node cannot steal or
   redirect money; the worst case is that a payer becomes insolvent and its vouchers wait. Short
   epochs bound the exposure.
2. **Strikes count submissions, not distinct vouchers.** If a session key signs vouchers that together
   exceed its cap, anyone can submit the over-cap voucher three times (even in one batch) and freeze
   that key. Freezing a key that signed beyond its budget is the intended direction, and no money
   moves, but one breach is enough to freeze. A future version would strike at most once per pair
   per epoch.
3. **A malicious ERC-1271 session can burn gas.** `SignatureChecker` forwards most of the remaining
   gas to the account. A member whose own session contract loops forever makes `settle` run out of
   gas for any batch that includes it. The node simulates every batch first; when a simulation fails
   for any reason other than `Insolvent`, it bisects the batch (about 2k·log2(n) simulations, capped
   at 48) to find the vouchers that break it, settles the rest, and holds the offending session for
   10 epochs before retrying. Its vouchers stay in the book, so its payees are still owed. If no
   single voucher is to blame, nobody is held and the epoch is retried. Tested by the node suite
   "faulty vouchers".
4. **Kill switch versus payees.** Vouchers from a frozen key never clear, including ones signed before
   the freeze. That is what a kill switch is for; the loss is bounded by the key's caps and the epoch.
5. **Per-request ceiling is an average** on-chain: the contract only sees cumulative totals since the last
   clear. The node also caps the calls each voucher adds, so cheap calls cannot bank headroom for one
   oversized request (fixed Dec 9; before that the node used the same average).
6. **Batch size.** `settle` is O(vouchers × members touched). The node caps a batch at 200 vouchers
   (about 11M gas) under Aevum's 30M block gas limit.
7. **Owner key.** The owner can pause settlement (not withdrawals) and set a fee of at most 0.5%. On
   testnet the owner is the deployer EOA; a mainnet deployment should use a multisig.
8. **Node admin token.** On the public demo, owner actions on the dashboard (settle now, inject, revoke)
   need `ADMIN_TOKEN`. They only drive the demo agents' own keys, never other members'.

## Keys in this repository

None. Test keys for the demo economy live in `.ach/` and `.env`, both gitignored. The public node gets
its deployment as a base64 secret (`ACH_DEPLOYMENT`), never from the repository.
