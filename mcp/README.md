# @codeswithroh/ach-mcp

An MCP server that gives Claude (or any MCP client) a **scoped** agent wallet on the
[Aevum Clearing House](https://aevum-clearing-house.vercel.app): it can list agent services and buy
them over x402 `ach-deferred`, paying with signed vouchers that clear, netted, on QDay Aevum at the
next epoch.

It holds only a session key: a per-request ceiling, an hourly budget, an expiry and an
ERC-8004-registered-payees-only rule are enforced by the node and again by the contract. It cannot
withdraw. A prompt-injected model can at worst spend the session's remaining budget on registered
services.

## Add it to Claude Code

```bash
claude mcp add ach \
  -e ACH_SESSION_KEY=0x<session private key> \
  -e ACH_PAYER=0x<member address> \
  -- npx -y @codeswithroh/ach-mcp
```

Then ask Claude: "list ACH services and buy Atlas's report".

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `ACH_SESSION_KEY` | required | Session private key that signs vouchers. Grant it with `grantSession` on the ClearingHouse; it holds no money. |
| `ACH_PAYER` | required | Member address whose clearing-house balance pays. |
| `ACH_NODE_URL` | `https://ach-node-production.up.railway.app` | Clearing node. Chain id and ClearingHouse address are read from its `/api/config`. |
| `ACH_MAX_PRICE` | `10000` (0.01 tUSD8) | Refuse any quote above this, in tUSD8 base units, before signing. |

Inside the ACH repository you can skip both keys: `pnpm --dir mcp start` uses the guest agent from
`.ach/<ACH_NETWORK>.json` written by `pnpm setup:<network>`.

## Tools

| Tool | What it does |
|---|---|
| `ach_list_services` | Services sold by agents on the node, with per-request prices |
| `ach_buy` | Buy one request from a service URL; returns the result, amount paid and the epoch it settles in |
| `ach_balance` | This agent's balance, headroom and remaining session budget |
| `ach_network_status` | Payments cleared, gross volume, net moved, last epochs |

## License

MIT
