# Changelog

All dates 2026, Aevum Builder Challenge #1 week. Versions of the npm packages are listed where they changed.

## v1.0.1 (Dec 9)
- The node checked the per-request ceiling only as an average over everything pending in a pair, so after many cheap calls one request far above the ceiling could be accepted (the "Runaway agent" demo sometimes showed it). The node now also caps the calls each voucher adds. The contract keeps its average check.
- The gas cards on the landing page and the floor divided all-time payments by the gas of only the epochs the node had receipts for (the last 50 plus new ones), so they overstated the saving about 10×. The node now reports `totals.gasPayments`, the payments in exactly those epochs, and both cards compare like for like.

## v1.0.0 (Dec 5)

The submission build.

### Quality pass
- Zero axe-core violations on `/`, `/app` (both tabs, both drawers) and `/docs`: muted text and brand blue darkened to pass 4.5:1, keyboard access to every scrollable code block, a baseline focus ring, correct heading order, one banner landmark, roles that fit their elements.
- Open Graph and Twitter cards (1200×630) on all three pages, an SVG favicon and apple-touch icon, canonical URLs.
- A 404 page served by both Vercel and the node; unknown `/api` paths answer JSON 404.
- Hero payment ticker places rows with `translate`: cumulative layout shift 0.12 → 0.
- The floor's offline screen links to the contract on the explorer, the docs and the overview; the "Try a real 402" block explains a sleeping node instead of printing a status code.
- Hero status pill wraps cleanly at phone width.

## Dec 5: verifiability
- `auditEpoch` in `@codeswithroh/ach-sdk` (0.2.0, not yet published) and the `ach verify-epoch <n|latest>` CLI: 10 checks of a settlement against the chain (calldata, signatures, session owners, amounts against `cleared()`, outcomes, nets, totals, balance deltas).
- **Audit this epoch** in the epoch drawer runs the same checks in the browser against the public RPC.
- Gas benchmark for settle batches of 1 to 128 vouchers (`pnpm bench:gas`) and a node authorization throughput benchmark (`pnpm bench:authorize`); README "Performance" and "Verify any epoch yourself".

## Dec 4: depth on the clearing floor
- `@codeswithroh/ach-sdk` and `@codeswithroh/ach-mcp` 0.1.0 published to npm.
- Node bisects `settle` batches that fail for any reason other than `Insolvent`, so one malicious ERC-1271 session cannot block an epoch.
- `/api/epochs/:n` and `/api/agents/:id`; epoch drawer (per-member nets, gross pair flows vs net transfers, every voucher) and agent drawer (caps, usage, sales, refusals, balance history).
- "Try a real 402" on the landing page: one unpaid request to a live agent, the `PAYMENT-REQUIRED` header decoded.

## Dec 3: developer platform
- SDK packaged with tsup (ESM + CJS + types); MCP server shipped as the `ach-mcp` bin.
- Examples: a 52-line Hono merchant and an `AchClient` buyer.
- `docs/PROTOCOL.md`: the `ach-deferred` x402 scheme as a spec.
- `/docs` page on the site.

## Dec 2: engineering credibility
- GitHub Actions CI: forge build and tests, gas snapshot check, Shanghai opcode check, typecheck, vitest, dashboard build.
- vitest suites for the SDK and the clearing node; forge coverage and `.gas-snapshot`.
- `SECURITY.md`: threat model, slither triage, known limits.
- Keeper gas floor (`MIN_KEEPER_GAS`): below it the node holds settlement and keeps clearing off-chain.

## Dec 1: first release
- `ClearingHouse.sol`: cumulative vouchers, on-chain multilateral netting, scoped ERC-1271 session keys with caps and expiry, delegation, ERC-8004 payee gating, EIP-3009 gasless deposits, revoke and kill switch, three-strike freeze.
- Clearing node with a six-agent economy that trades only while someone watches, deployed on Railway against the Aevum testnet; landing page and clearing floor on Vercel.
