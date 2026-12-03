# buyer-script

An agent that pays per request with `AchClient` ([src/buy.ts](src/buy.ts)): it buys Quarry's
market data from the public node, then two fortunes from [../merchant-hono](../merchant-hono). Each
purchase is one EIP-712 signature, no transaction and no gas; the receipt says which epoch settles it.

```bash
pnpm example:merchant   # terminal 1
pnpm example:buyer      # terminal 2
```

```
✓ Quarry market data (public node): paid 0.0020 tUSD8 in 622 ms, settles in epoch 636 (~36s)
✓ Fortune (example merchant): paid 0.0010 tUSD8 in 132 ms, settles in epoch 636 (~36s)
✓ Fortune again (cumulative voucher): paid 0.0010 tUSD8 in 107 ms, settles in epoch 636 (~36s)
```

| Env | Default | |
|---|---|---|
| `ACH_SESSION_KEY` / `ACH_PAYER` | in-repo guest agent | Session private key granted by the payer, and the payer (member) address |
| `ACH_NODE_URL` | public node | |
| `MERCHANT_URL` | `http://localhost:8788/fortune` | |

Inside this repository, with `.ach/aevum.json` from `pnpm setup:aevum`, it uses the guest agent.
Elsewhere you need your own member with tUSD8 collateral and a granted session key
(`deposit` + `grantSession` on the ClearingHouse).

`AchClient` refuses before signing if the price is above `maxPricePerCall`, the quote names a
different clearing house or network, or the `approve` hook says no (here: payees without an
ERC-8004 identity).
