# merchant-hono

A third-party seller that accepts x402 `ach-deferred` in 52 lines ([src/server.ts](src/server.ts)).
It quotes a `402` with `PAYMENT-REQUIRED`, hands the voucher it receives to the public clearing
node's `POST /api/authorize`, and serves the request once the node says `ok`. The payment then
clears, netted with everyone else's, at the next epoch on Aevum.

```bash
pnpm install
pnpm example:merchant          # http://localhost:8788/fortune, 0.001 tUSD8 per request
curl -i localhost:8788/fortune # 402 + PAYMENT-REQUIRED (base64 JSON)
```

Then pay it with [../buyer-script](../buyer-script).

| Env | Default | |
|---|---|---|
| `ACH_NODE_URL` | public node | Clearing node that authorizes vouchers |
| `MERCHANT_ADDRESS` | testnet agent Quarry | Who gets paid. Must be a clearing-house member with an ERC-8004 identity (sessions that only pay registered payees refuse anyone else) |
| `PRICE` | `1000` | Per-request price in tUSD8 base units (6 decimals) |
| `PORT` | `8788` | |

Without `MERCHANT_ADDRESS` the example sells on behalf of Quarry, a registered testnet agent, so it
runs with zero setup. To be paid yourself: register in the ERC-8004 registry and `join` the
ClearingHouse (see the main README, "Deployed on Aevum testnet").

What the node checks for you: EIP-712 signature by a live session of the payer, revocation and
kill switch, expiry, per-request ceiling, hourly and lifetime budgets, ERC-8004 payee rule,
cumulative sequence, and the payer's solvency. Full rules in [docs/PROTOCOL.md](../../docs/PROTOCOL.md).
