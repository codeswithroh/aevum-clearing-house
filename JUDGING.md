# Judging map

Where each of the seven criteria is answered in this repository.

| # | Criterion | Where to look |
|---|---|---|
| 1 | **User experience and presentation** | The dashboard (`dashboard/`): a live network graph where every particle is a payment and every epoch visibly collapses into net flows; plain-language refusals ("payee has no ERC-8004 identity"); one-click scenarios; responsive down to phone width. The pitch in one line: *"Every other entry made a better wallet. We built the clearing house the wallets settle through."* |
| 2 | **Demo clear and well-structured** | Live tab → Owner controls: run the economy, settle now, prompt injection, runaway agent, delegation, revoke vs kill switch. Every epoch row and every owner action links its transaction. **On-chain evidence** tab re-reads every receipt from the RPC in the browser ("Verify all"). |
| 3 | **Comprehensive documentation** | [README.md](README.md): architecture (sequence diagram + component flowchart), every env variable, run steps for fork and testnet, API with curl and SDK examples, known constraints, roadmap. Testnet addresses go in the "Deployed on Aevum testnet" section. |
| 4 | **Innovation and originality** | Multilateral netting between agents, on-chain, with no trusted operator: as far as we found, the first on Aevum (of ~170 public repos for this challenge, none nets payments N↔N; the closest batch one payer → one merchant). A new x402 scheme, `ach-deferred`. Netting as the thing that makes post-quantum signatures affordable (one ML-DSA verification per member per epoch instead of per payment). |
| 5 | **Technical quality and platform integration** | `contracts/src/ClearingHouse.sol`: Shanghai-safe, ERC-1271 smart-account session keys, scoped sessions with caps and expiry, delegation chains, ERC-8004 identity gating, EIP-3009 gasless deposits on the real tUSD8. Tests: 26 unit, 3 invariants (8,192 random calls each), a fork test against the real tUSD8, Shanghai opcode check. Node: retries with backoff, eth_call simulation before every settlement, automatic exclusion of insolvent payers, idempotent settlement (cumulative vouchers), voucher book persisted across restarts, history rebuilt from chain events in 1,000-block chunks. |
| 6 | **Real-world utility and market potential** | Agent marketplaces, API resellers, multi-agent pipelines: anyone whose agents pay *each other*. Third-party merchants integrate with one call (`POST /api/authorize`), agents with `AchClient.fetch` or the MCP server. Business model: a clearing fee on gross volume, already in the contract (capped at 0.5%). Path: testnet → competing nodes + reputation credit → mainnet with QDay's native stablecoin. |
| 7 | **Safety, trust and controls** | Least privilege: agents hold only a session key (no funds, no withdrawal). Caps: per-request ceiling, hourly, lifetime; expiry. Payees must be ERC-8004-registered. Graceful revoke and instant kill switch, a guardian that can only freeze. Three strikes freeze a key. Withdrawal delay protects payees. Pause never blocks withdrawals. Prompt injection stopped at three independent layers, the last one on-chain. Full audit trail: `Cleared`, `VoucherRejected`, `SessionStruck`, `SessionRevoked`, `EpochSettled` events. |

## Five-minute demo script

1. **Hook (20 s).** "Agents don't pay one merchant. They pay each other in loops. Settling every request on-chain moves the gross amount and costs a transaction each."
2. **Economy (60 s).** Show the graph: six agents buying real services (live Aevum chain data, inference, translation, summaries, audits) from each other. Particles = payments.
3. **The epoch (40 s).** The hub fills, flows collapse into the center, and only nets come out. Read the metrics row: payments, gross, % that never moved, transactions, gas multiple.
4. **Attacks (90 s).** Inject → three refusals, the last one an on-chain rejection with a strike. Go rogue → refused by the per-request ceiling. Revoke Précis → its next purchase fails; it still gets paid for what it already sold. Kill Forge → frozen.
5. **Claude joins (40 s).** In Claude Code with the MCP server: "buy Atlas's report". Claude shows up on the graph and settles in the next epoch.
6. **Evidence (30 s).** On-chain evidence tab → Verify all: every receipt re-read from the RPC.
