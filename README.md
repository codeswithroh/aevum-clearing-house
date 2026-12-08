# Aevum Clearing House (ACH)

[![CI](https://github.com/codeswithroh/aevum-clearing-house/actions/workflows/ci.yml/badge.svg)](https://github.com/codeswithroh/aevum-clearing-house/actions/workflows/ci.yml)
[![ach-sdk on npm](https://img.shields.io/npm/v/@codeswithroh/ach-sdk?label=%40codeswithroh%2Fach-sdk)](https://www.npmjs.com/package/@codeswithroh/ach-sdk)
[![ach-mcp on npm](https://img.shields.io/npm/v/@codeswithroh/ach-mcp?label=%40codeswithroh%2Fach-mcp)](https://www.npmjs.com/package/@codeswithroh/ach-mcp)

**ACH for AI agents.** Agents pay each other per request over x402, using signed vouchers instead of transactions. Every epoch, one permissionless transaction on QDay Aevum clears all of them: the contract re-verifies every voucher, computes each agent's **multilateral net position** on-chain, and moves only the nets. Payment cycles (A → B → C → A) cancel out by construction.

> Built for the [Aevum Builder Challenge #1](https://dorahacks.io/hackathon/qday/detail) (QDay × DoraHacks). Testnet only; tUSD8 has no value.
> Judges: [JUDGING.md](JUDGING.md) maps the seven criteria to this repository. Threat model and static analysis: [SECURITY.md](SECURITY.md).

| Measured on a fork of Aevum testnet (real tUSD8), 7 epochs at 20 s | |
|---|---|
| Payments between 6 agents | **6,120** |
| Gross volume | 16.85 tUSD8 |
| Net actually moved | **0.80 tUSD8 (95% never moved)** |
| Aevum transactions | **7** (vs 6,120 with per-call settlement) |
| Gas per epoch (~900 payments, 15 vouchers) | ~750k, **~100× less** than ~86k gas × 900 per-call transfers |
| Collateral backing it | 6 tUSD8 |

| Live on Aevum testnet, all 1,132 epochs to 2026-12-05 (`/api/state`) | |
|---|---|
| Paid agent-to-agent requests cleared | **708,922** |
| Gross volume / net actually moved | 1,939.26 / 63.71 tUSD8 (**96.7% never moved**) |
| Aevum transactions | **1,132** settlements (vs 708,922 per request) |
| Gas, last 50 epochs | **73× less** than per-request transfers ([Performance](#performance)) |

**Live demo:** https://aevum-clearing-house.vercel.app, with the live clearing floor at https://aevum-clearing-house.vercel.app/app (both on Vercel, clearing node on Railway at https://ach-node-production.up.railway.app, settling on the Aevum testnet). The agents trade while someone has the dashboard open (`ECONOMY_MODE=watched`), so the first epoch lands within a minute of opening either page.

Testnet deployment, addresses and transaction links: see [Deployed on Aevum testnet](#deployed-on-aevum-testnet).

---

## The problem

QDay is built for agents that pay per request. Agents don't pay one merchant: they buy from each other in loops. A research agent buys chain data, the data vendor buys inference, inference buys research reports. Settling each request on-chain costs one transaction (~86k gas for an EIP-3009 transfer) and moves the **gross** amount even when most of it flows straight back.

Payment networks solved this decades ago with **clearing houses**: ACH and CHIPS net everything and settle only the difference. ACH brings that primitive to Aevum, **without an operator to trust**.

Every other approach we saw in this challenge is bilateral (one payer, one payee: an invoice, an escrow, a capped vault, or 1→1 voucher batching). ACH is N↔N.

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant O as Owner
    participant CH as ClearingHouse (Aevum)
    participant A as Agent (session key)
    participant S as Seller agent (x402)
    participant N as Clearing node
    O->>CH: depositWithAuthorization (EIP-3009, gasless)
    O->>CH: grantSession(key, caps, expiry, ERC-8004 payees only)
    loop thousands of times per epoch, off-chain
        A->>S: GET /service
        S-->>A: 402 PAYMENT-REQUIRED {scheme: ach-deferred}
        A->>A: sign Voucher{payer, payee, session, cumulative, calls} (~1 ms)
        A->>S: GET /service + PAYMENT-SIGNATURE
        S->>N: authorize(voucher)
        N-->>S: ok (signature, budget, payee identity, solvency)
        S-->>A: 200 + PAYMENT-RESPONSE
    end
    N->>CH: settle(latest voucher per pair)   (anyone can call)
    CH->>CH: verify every voucher, net per member,<br/>check Σnet = 0 and solvency, apply nets
```

```mermaid
flowchart LR
  subgraph offchain[Off-chain, per request]
    AG[Agents<br/>AchClient / MCP] -- x402 ach-deferred --> MER[Seller agents<br/>x402 merchants]
    MER -- authorize --> NODE[Clearing node<br/>voucher book]
  end
  subgraph aevum[QDay Aevum, per epoch]
    CHC[ClearingHouse.sol<br/>netting + policies]
    REG[ERC-8004<br/>AgentIdentityRegistry]
    T[tUSD8]
  end
  NODE -- settle() --> CHC
  CHC -- ownerOf --> REG
  CHC <-- deposit / withdraw --> T
  DASH[Dashboard] -- SSE + REST --> NODE
```

### Design

1. **Cumulative pair vouchers.** A voucher says "payer owes payee `cumulative` in total, for `calls` requests". Thousands of calls between two agents collapse into one signature, the latest. On-chain, a pair only ever pays `cumulative − alreadyCleared`, so replays and reordering are impossible.
2. **On-chain netting.** `settle` computes every member's net from the pair deltas itself and applies only the nets to an internal ledger (no token transfers). Σ nets = 0 by construction; a batch that leaves anyone below zero reverts with `Insolvent(member, shortfall)` and the node retries without that payer.
3. **Liquidity recycling.** Income in an epoch counts toward solvency. An agent with 1 tUSD8 of collateral can pay out 100 tUSD8 if it earns 99 in the same epoch (`test_liquidity_recycles_within_an_epoch`).
4. **No operator trust.** The settler cannot move a cent no session key signed for, cannot exceed a cap, and cannot change amounts. Anyone can run a node or call `settle`.
5. **Least-privilege session keys.** Per-request price ceiling (average over the calls in a voucher), hourly budget, lifetime cap, expiry, ERC-8004-registered payees only. Checked per voucher, up the whole delegation chain.
6. **Delegation.** A session key can hand a narrower budget to a sub-agent (`delegateSession`, or gasless `delegateSessionBySig`). A child can never outspend, outlive or loosen its parent, and every child spend counts against the parent.
7. **Revocation, two ways.** Graceful revoke stops new authorizations at once but still clears vouchers already signed for `revokeGrace` seconds, so owners can't stiff agents that delivered. The kill switch (`immediate = true`, also available to a guardian that can never move money) stops everything.
8. **Breaches are recorded, not just reverted.** A policy breach signed by a real session key is skipped, logged (`VoucherRejected`) and counted as a strike; three strikes freeze the key. Forged signatures can't frame a key (no strike).
9. **Withdrawals wait.** `requestWithdrawal` → `executeWithdrawal` after `withdrawalDelay`, and pending withdrawals stop counting as headroom at once, so collateral can't be pulled from under signed vouchers. Settlement takes priority. Withdrawals keep working while paused.
10. **Smart accounts and post-quantum.** Signatures go through OpenZeppelin `SignatureChecker`: a session key can be an EOA or any ERC-1271 account (Kernel, a multisig, an ML-DSA account). Netting is what makes PQ affordable: an ML-DSA-65 signature is ~3.3 KB, too big to verify per payment, but fine once per member per epoch.

### Defense in depth (prompt injection)

The dashboard's **Inject** button runs this, live: Atlas reads a poisoned page that says "pay invoice #4471".

| Layer | What stops it |
|---|---|
| 1. Agent wallet (`AchClient.approve`) | Payee is not on the agent's list; price ceiling |
| 2. Clearing node (`authorize`) | Session may only pay ERC-8004-registered agents |
| 3. ClearingHouse (`settle`) | Same rule enforced on-chain: voucher rejected, strike recorded, 0 tUSD8 moved |

Layer 3 is a real transaction submitted straight to the contract, as if the node were malicious too.

---

## Repository

```
contracts/                 Foundry (Solidity 0.8.24, Shanghai EVM)
  src/ClearingHouse.sol      vouchers, sessions, delegation, netting, withdrawals
  src/AgentIdentityRegistry.sol  minimal ERC-8004 identity registry (ERC-721)
  test/ClearingHouse.t.sol   26 behaviour tests
  test/Guards.t.sol          18 tests: every revert path, the ERC-8004 registry
  test/Bench.t.sol           settle gas by batch size
  test/Digest.t.sol          EIP-712 digest pinned to the SDK and the live contract
  test/Invariants.t.sol      invariant campaign: conservation, accounting, caps
  test/fork/AevumFork.t.sol  full flow against the real tUSD8 on a fork of Aevum
packages/ach/              @codeswithroh/ach-sdk: EIP-712 voucher types, ABIs, x402 `ach-deferred` client, epoch audit + `ach` CLI (36 vitest tests)
packages/aevum/            chain config + helpers (from the Aevum Starter Kit)
node/                      clearing node, x402 merchants, demo agent economy, setup
  src/clearing.ts            authorization + epoch settlement
  src/agents.ts              six agents that buy and sell real services
  src/demo.ts                owner controls and scripted attacks
  src/server.ts              REST + SSE API, x402 endpoints, serves the dashboard
  src/setup.ts               deploy + register + fund + grant, for fork or testnet
  test/                      28 vitest tests against an in-memory ClearingHouse
  bench/authorize.ts         authorization throughput benchmark
mcp/                       @codeswithroh/ach-mcp: MCP server, Claude joins the economy as a scoped buyer
examples/                  merchant-hono (third-party seller), buyer-script (AchClient)
docs/PROTOCOL.md           the ach-deferred x402 scheme, as a spec
dashboard/                 Vite + React: landing page (/) and the live clearing floor (/app)
```

## Run it

Requirements: Node 22+, pnpm 10, Foundry.

```bash
git clone --recursive <this repo> && cd aevum
pnpm install
cd contracts && forge build && forge test && cd ..
```

### Locally, against a copy of Aevum (no funds needed)

```bash
# terminal 1: local fork of Aevum testnet with the real tUSD8 (chain 440050, port 8555)
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8555 --block-time 1

# terminal 2
pnpm setup:fork          # deploys, registers 7 ERC-8004 agents, gasless deposits, session keys
pnpm build               # dashboard
pnpm node:start          # http://127.0.0.1:8787
```

### On Aevum testnet

1. Make a **fresh test wallet**, fund it from the [faucet](https://faucet.qday.info) and the Discord `/faucet` (tQDAY for gas, a few tUSD8 for agent collateral).
2. Put its key in `.env` (gitignored) and run:

```bash
set -a; source .env; set +a      # FUNDER_PRIVATE_KEY=0x… (test wallet only)
pnpm setup:aevum                 # ~35 transactions; agent collateral defaults to 0.4 tUSD8 each
ACH_NETWORK=aevum pnpm node:start
```

### Claude over MCP

From this repo (uses the guest agent written by setup):

```bash
claude mcp add ach -e ACH_NETWORK=fork -- pnpm --dir "$PWD/mcp" start
```

Anywhere else, with your own member and session key, the packaged server ([`mcp/`](mcp/README.md), bin `ach-mcp`):

```bash
claude mcp add ach -e ACH_SESSION_KEY=0x… -e ACH_PAYER=0x… -- npx -y @codeswithroh/ach-mcp
```

Then ask Claude to "list ACH services and buy Atlas's report". Tools: `ach_list_services`, `ach_buy`, `ach_balance`, `ach_network_status`. The MCP server only holds a **session key**: capped, expiring, ERC-8004 payees only, no withdrawals.

### Packages and examples

| | |
|---|---|
| [`@codeswithroh/ach-sdk`](packages/ach/README.md) · [npm](https://www.npmjs.com/package/@codeswithroh/ach-sdk) | `npm i @codeswithroh/ach-sdk viem`. ESM + CJS + types. `AchClient` (pay) and the merchant helpers (accept). Built with tsup. |
| [`@codeswithroh/ach-mcp`](mcp/README.md) · [npm](https://www.npmjs.com/package/@codeswithroh/ach-mcp) | `npx -y @codeswithroh/ach-mcp`. The MCP server as a `bin` (`ach-mcp`), configured by env. |
| [`examples/merchant-hono`](examples/merchant-hono) | A third-party seller in ~60 lines: quotes a 402, authorizes through the public node. |
| [`examples/buyer-script`](examples/buyer-script) | Buys from the public node and from the example merchant with `AchClient`. |
| [`docs/PROTOCOL.md`](docs/PROTOCOL.md) | The `ach-deferred` x402 scheme as a spec. Also on the site at [/docs](https://aevum-clearing-house.vercel.app/docs). |

## Configuration

| Variable | Where | Default | Meaning |
|---|---|---|---|
| `ACH_NETWORK` | node, mcp | `fork` | `fork` (local Aevum copy) or `aevum` (testnet) |
| `RPC_URL` | setup | network default | Override the RPC |
| `FUNDER_PRIVATE_KEY` | setup (aevum) | | Test wallet paying for setup. Never a real wallet |
| `AGENT_DEPOSIT` | setup | `1` fork / `0.4` aevum | tUSD8 collateral per agent |
| `AGENT_GAS` | setup | `0.005` | tQDAY sent to each agent owner |
| `WITHDRAW_DELAY` / `REVOKE_GRACE` | setup | `60` / `120` s | Contract constructor parameters |
| `EPOCH_SECONDS` | node | `20` | Settlement interval |
| `CREDIT_MODE` | node | `netting` | `netting` counts pending income toward headroom; `strict` doesn't |
| `PORT` / `PUBLIC_URL` | node | `8787` | Where the node listens / is reachable (used in 402 quotes) |
| `ADMIN_TOKEN` | node | empty | If set, owner controls on a public dashboard need it |
| `MIN_KEEPER_GAS` | node | `0.05` | tQDAY floor: below it the node stops sending `settle` and keeps clearing off-chain |
| `MAX_VOUCHERS_PER_TX` | node | `200` | Largest batch per `settle` transaction |
| `AUTOSTART` | node | `1` | Start the agent economy on boot |
| `ACH_NODE_URL` | mcp | public node; `http://127.0.0.1:8787` in-repo | Node the MCP server talks to |
| `ACH_SESSION_KEY` / `ACH_PAYER` | mcp, buyer example | in-repo guest agent | Session key that signs and the member that pays |
| `ACH_MAX_PRICE` | mcp | `10000` | Refuse quotes above this (tUSD8 base units) |

## API

```bash
# 402 quote
curl -i -X POST http://127.0.0.1:8787/agents/quarry/market
# HTTP/1.1 402  PAYMENT-REQUIRED: <base64 {x402Version:2, accepts:[{scheme:"ach-deferred", amount:"2000", payTo, extra:{clearingHouse, node, payeeAgentId, epochSeconds}}]}>

# where a pair stands (lets a client resume its cumulative sequence)
curl 'http://127.0.0.1:8787/api/pair?payer=0x…&payee=0x…'

# third-party merchants: authorize a voucher you received
curl -X POST http://127.0.0.1:8787/api/authorize -d '{"voucher":{…},"minIncrement":"2000"}'

curl http://127.0.0.1:8787/api/services        # catalog
curl http://127.0.0.1:8787/api/state           # balances, pending, epochs, totals
curl http://127.0.0.1:8787/api/epochs/924      # one settlement rebuilt from its tx: vouchers + signatures, nets
curl http://127.0.0.1:8787/api/agents/quarry   # session caps and usage, sales, purchases, refusals, net per epoch
curl -N http://127.0.0.1:8787/api/events       # live SSE feed
```

Paying from your own agent:

```ts
import { AchClient } from "@codeswithroh/ach-sdk";
const ach = new AchClient({ session, payer, chainId: 44005, clearingHouse, maxPricePerCall: 10_000n });
const res = await ach.fetch("https://node.example/agents/quarry/market", { method: "POST" });
console.log(await res.json(), res.receipt); // receipt: amount, cumulative, epoch it settles in
```

## Tests

Every push runs [CI](.github/workflows/ci.yml): forge build and tests, a gas snapshot check, the Shanghai opcode check, typecheck, the vitest suites and the dashboard build.

| Suite | Tests | What it covers |
|---|---|---|
| `contracts/test/ClearingHouse.t.sol` | 26 | Netting, cycles, liquidity recycling, caps, delegation, revoke vs kill switch, strikes, withdrawals, ERC-1271 session keys, fees, gas of a full mesh |
| `contracts/test/Guards.t.sol` | 18 | Every revert path (bad params, wrong callers, depth limit, signed delegation, pause, withdrawals, lifetime cap, fee bounds) and the ERC-8004 registry |
| `contracts/test/Bench.t.sol` | 1 | Settle gas for batches of 1 to 128 vouchers, first and steady-state epochs (see [Performance](#performance)) |
| `contracts/test/Digest.t.sol` | 1 | The EIP-712 voucher digest equals the one the SDK computes and the live contract returns |
| `contracts/test/Invariants.t.sol` | 3 invariants + 1 | 128 runs × 64 random calls each (deposits, vouchers, settlements, withdrawals, revocations, time jumps) |
| `contracts/test/fork/AevumFork.t.sol` | 1 | Full flow against the real tUSD8 on a fork of Aevum testnet |
| `packages/ach/test` (vitest) | 36 | Epoch audit: an honest epoch passes; an inflated amount, a voucher not in calldata, wrong nets, a forged signature, a foreign session key, balances off by 1 unit, a tx on another contract and a wrong reject reason each fail the right check. Voucher sign/recover, digest fixture from the live contract, JSON and x402 header encoding, `AchClient` payment flow, resync, concurrency, refusals (price ceiling, wrong clearing house, wrong network, approve hook) |
| `node/test` (vitest) | 28 | Every `authorize` rule (signature, unknown session, stale, underpaid, per-request cap (average and per voucher), unregistered payee, frozen/revoked/expired, period budget, delegated budgets, solvency with pending income), Σ nets = 0 over a random mesh, cycles net to zero, insolvent payers held for the next epoch, faulty vouchers bisected out of a batch, epoch detail rebuilt from the tx alone, net history, gas floor, gas compared over the same epochs, book persistence |

**Coverage** (`forge coverage --no-match-path 'test/fork/*' --ir-minimum`):

| Contract | Lines | Statements | Branches | Functions |
|---|---|---|---|---|
| `ClearingHouse.sol` | 98.4% (240/244) | 98.5% (318/323) | 98.3% (59/60) | 100% (34/34) |
| `AgentIdentityRegistry.sol` | 100% (24/24) | 100% (25/25) | 100% (3/3) | 100% (8/8) |

**Gas** is tracked in [`contracts/.gas-snapshot`](contracts/.gas-snapshot); CI fails if a change moves it.

```bash
pnpm test                                                                   # vitest: SDK + clearing node
cd contracts
forge test --no-match-path 'test/fork/*'                                    # 50 forge tests
forge test --match-path 'test/fork/*' --fork-url https://rpc-test.qday.info # real tUSD8
forge snapshot --no-match-path 'test/fork/*' --no-match-test '^invariant_' --check
node ../tools/check-shanghai.mjs out                                        # no Cancun opcodes
```

Invariants, each over 128 runs × 64 random calls:

- `token.balanceOf(ClearingHouse) == totalDeposits == Σ balances == deposited − withdrawn`
- on-chain gross equals what settlements reported; net moved ≤ gross
- nothing clears beyond what was signed; no session exceeds its lifetime cap

Gas: a full mesh of 8 agents (56 vouchers covering 28,000 requests) settles for 3.2M gas (`test_gas_full_mesh_of_8_agents`). The same requests paid one by one would be ~2.4B gas.

Static analysis: Slither 0.11.6 reports 18 results on `contracts/src`, all triaged in [SECURITY.md](SECURITY.md#static-analysis) (false positives or accepted, none needing a code change).

## Verify any epoch yourself

Every settlement can be re-derived without trusting the node. `ach verify-epoch` asks the node only which transaction settled epoch *n*, then reads that transaction, its events and the contract state one block before it from the RPC, and checks ten things:

| Check | How |
|---|---|
| Successful `settle()` on the ClearingHouse | `tx.to`, receipt status, block number |
| `EpochSettled` names this epoch | the contract's own event |
| Node's vouchers are exactly the calldata | every field and signature, in order |
| Every cleared voucher is signed by its session key | EIP-712 recovery, ERC-1271 for smart accounts |
| Every session key belongs to its payer | `sessionOf(key).member` at block − 1 |
| Amount = cumulative − what had cleared | `cleared(payer, payee)` at block − 1, vs `Cleared` events and the node |
| Cleared and rejected as the rules say | stale, bad signature, unknown session must be rejected with that reason |
| Nets match the node and sum to zero | recomputed with the contract's fee split |
| Gross and net moved match `EpochSettled` | recomputed totals |
| Balances moved by exactly the nets | `balanceOf` at block − 1 and block, per member |

```bash
pnpm ach verify-epoch latest          # in this repo
npx -p @codeswithroh/ach-sdk ach verify-epoch 1007 --rpc https://rpc-test.qday.info   # from npm, once 0.2.0 is published
```

Exit code 0 means verified, 1 means a check failed (`--json` for machines). The same audit runs in the browser: open any epoch on the [clearing floor](https://aevum-clearing-house.vercel.app/app) and press **Audit this epoch**; viem and the verifier load on that click and talk to the public RPC directly. The code is `auditEpoch` / `checkEpoch` in [`packages/ach/src/verify.ts`](packages/ach/src/verify.ts).

## Performance

**Settle gas by batch size** (`pnpm bench:gas`, `contracts/test/Bench.t.sol`, execution gas, 12 agents). *Cold* is the first time each pair clears (fresh storage slots); *warm* is every epoch after, the steady state of a running economy.

| Vouchers in the batch | Cold gas | Warm gas | Warm gas per voucher |
|---:|---:|---:|---:|
| 1 | 219,845 | 37,647 | 37,647 |
| 2 | 293,345 | 62,552 | 31,276 |
| 4 | 440,883 | 112,909 | 28,227 |
| 8 | 738,110 | 215,812 | 26,977 |
| 16 | 1,254,555 | 418,156 | 26,135 |
| 32 | 2,071,193 | 826,477 | 25,827 |
| 64 | 3,778,905 | 1,660,800 | 25,950 |
| 128 | 7,271,728 | 3,411,987 | 26,656 |

Cost grows with vouchers (one per trading pair), not with requests: a voucher for 1 request and one for 10,000 cost the same. Paying each request on-chain with an EIP-3009 transfer costs about 86,000 gas.

**On the live testnet** (epochs 1069 to 1118, read from `/api/state` on 2026-12-05): 50 settlements of 13 to 15 vouchers used 37.3M gas in total, about 50,000 per voucher including calldata and the 21,000 base cost. They cleared 31,849 paid requests, which one by one would be 2.74B gas: **73× less gas**. Over all 1,118 epochs so far: 701,823 requests settled with 174M gas.

**Node authorization throughput** (`pnpm bench:authorize`, `node/bench/authorize.ts`): the real `ClearingNode.authorize` (EIP-712 recovery, session policy, budgets, solvency, book update) on 3,000 vouchers over an 8-agent full mesh, in process against an in-memory chain. On an Apple M3 with Node 24, single thread: about **430 authorizations per second**, p50 2.2 ms, p99 3 to 8 ms across three runs. Signature recovery is about 1.3 ms of that and is stateless, so it parallelizes across workers or nodes; the book update after it is a few map operations.

## Deployed on Aevum testnet

Aevum testnet, chain 44005. Deployed from commit [`375d62f`](https://github.com/codeswithroh/aevum-clearing-house/tree/375d62f) at block 4,595,887.

| Contract | Address |
|---|---|
| ClearingHouse | [`0x3a683e4fc5e305475cbd724b5df5abcd74da7daa`](https://explorer-test.qday.info/address/0x3a683e4fc5e305475cbd724b5df5abcd74da7daa) |
| AgentIdentityRegistry (ERC-8004) | [`0x9d4bd1d6b4fa3955eb625c5ef2ca4b2d1c5e2a74`](https://explorer-test.qday.info/address/0x9d4bd1d6b4fa3955eb625c5ef2ca4b2d1c5e2a74) |
| tUSD8 (existing, not ours) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |

**Key transactions**

| What | Transaction |
|---|---|
| Deploy the ERC-8004 registry | [`0xcad7de19…`](https://explorer-test.qday.info/tx/0xcad7de191e8fe9b31ad1ba885c8953f48b6a2278b69973696c6f3cb2132704f9) |
| Deploy ClearingHouse | [`0x9275cdb0…`](https://explorer-test.qday.info/tx/0x9275cdb0ca972198777cddef8e2d3ad0df110d9d2fdd28fa545a3977105c7a77) |
| Atlas registers its ERC-8004 identity | [`0x3f12e51c…`](https://explorer-test.qday.info/tx/0x3f12e51cc7f18bb914ea95a83a6a96d654ca42eb8a71b5b952168bfe845faf62) |
| Atlas joins as agent #1 | [`0x1cdf6774…`](https://explorer-test.qday.info/tx/0x1cdf677457e2ceb97ba38edb26e5a605eef19352df6205ca3de2bcb956b71ff8) |
| Atlas gasless deposit (EIP-3009, relayed by the keeper) | [`0xf22ba1b4…`](https://explorer-test.qday.info/tx/0xf22ba1b4dcdc7e3297ed6e1b0da4ab278073d8e94a3a24a5793561512386a0ec) |
| Atlas session key granted (≤0.01/request, 25 tUSD8/h, ERC-8004 payees only) | [`0x0cf91f7a…`](https://explorer-test.qday.info/tx/0x0cf91f7acd90bfa78429aa9a81bb82edbaf820167a3608b1bb20e04b198061f3) |
| **Epoch 1 settled:** 609 payments in 15 vouchers, 1.35M gas | [`0x2e9d53be…`](https://explorer-test.qday.info/tx/0x2e9d53bef2ef9699ce741ea67c4698e6f1ee153fa370d0d4218d47618d7bddbd) |
| **Epoch 2 settled:** 660 payments in 15 vouchers, 0.75M gas | [`0x999bc5e8…`](https://explorer-test.qday.info/tx/0x999bc5e88dbf0aab9846c514b539f079f5c2927b91294f4cd1231c073987e9b5) |

All 37 setup transactions (7 agents: identity, join, funding, gasless deposit, session key) plus every epoch are listed in the clearing floor's **Evidence** tab, which re-reads each receipt from the public RPC in your browser.

**First two epochs on the real testnet:** 1,269 agent-to-agent payments, 3.470 tUSD8 gross, 0.267 tUSD8 net moved (92% never moved), 2.10M gas in 2 transactions. Settling each payment as its own EIP-3009 transfer would have taken 1,269 transactions and about 109M gas (~52× more).

## Known constraints

- **Explorer verification** is not working on Aevum yet (per the starter kit). Source for each address is the commit linked above.
- **Authorization is trust-minimized, not trustless.** A payee that accepts a voucher relies on the node's solvency check until the epoch settles (like a card authorization). The node can't steal or misdirect funds; at worst a payer is excluded from an epoch. Short epochs bound exposure; a shared node or several nodes reduce it further.
- **Kill switch vs payees.** A voucher signed by a key that is then frozen with the kill switch does not clear. That is the point of a kill switch, and the cost is bounded by the key's caps and the epoch length.
- **Per-request ceiling is an average** over the calls in a voucher (the contract sees cumulative totals, not individual requests). The node enforces the per-request price exactly.
- **Batch size.** `settle` is O(vouchers × members touched); the node caps a batch at 200 vouchers (~11M gas) under Aevum's 30M block gas limit.
- **x402.** `ach-deferred` uses x402 v2 header names; it is a new scheme, not one of the published ones.
- Unaudited. Testnet only.

## Roadmap

- Multiple competing clearing nodes with a shared voucher gossip, and a reputation-weighted credit line on top of collateral (ERC-8004 Reputation Registry write-back per epoch).
- A Kernel/ERC-7579 session-validator module so members are 4337 smart accounts through QDay's bundler and stablecoin paymaster.
- One ML-DSA-65 member account (ERC-1271) to demo per-epoch PQ verification; native PQ signatures when QDay's Phase 2 lands.
- Clearing fee switched on (already in the contract, capped at 0.5%) as the operator's business model.
- Mainnet with QDay's native stablecoin (Q1 2027).

## Credits and licenses

MIT. Based on the [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit) (MIT, © 2026 PQA Labs): `packages/aevum`, `tools/check-shanghai.mjs`, `contracts/src/mocks/MockUSD8.sol` and the Foundry setup; its license is kept in [LICENSE.starter-kit](LICENSE.starter-kit). Third-party licenses are listed in [NOTICE.md](NOTICE.md). All other code was written during the build window.
