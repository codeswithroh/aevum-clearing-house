/**
 * ACH MCP server. Gives an LLM a *scoped* agent wallet on the Aevum Clearing House:
 *   - it can browse services and buy them over x402 (`ach-deferred`),
 *   - it signs with a session key that has an on-chain per-request ceiling, an hourly budget,
 *     an expiry, and may only pay ERC-8004-registered agents,
 *   - it never sees the owner key and cannot withdraw, so a prompt-injected model can at worst
 *     spend its remaining budget on registered services.
 *
 * Claude Code:   claude mcp add ach -- pnpm --dir <repo>/mcp start
 * Env: ACH_NETWORK (fork | aevum), ACH_NODE_URL (default http://127.0.0.1:8787)
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { AchClient, PaymentRefused, formatUsd } from "@ach/sdk";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const network = process.env.ACH_NETWORK ?? "fork";
const nodeUrl = (process.env.ACH_NODE_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const deployment = JSON.parse(readFileSync(resolve(ROOT, `.ach/${network}.json`), "utf8")) as {
  chainId: number;
  clearingHouse: Address;
  agents: { id: string; ownerKey: Hex; sessionKey: Hex }[];
};
const guest = deployment.agents.find((a) => a.id === "claude");
if (!guest) throw new Error("No guest agent in the deployment. Re-run setup.");
// Only the *session* key is used to pay. The owner key is read just to know the payer address.
const payer = privateKeyToAccount(guest.ownerKey).address;
const session = privateKeyToAccount(guest.sessionKey);

const client = new AchClient({
  session,
  payer,
  chainId: deployment.chainId,
  clearingHouse: deployment.clearingHouse,
  maxPricePerCall: 10_000n,
  approve: (req) => (req.extra.payeeAgentId !== "0" ? true : "payee has no ERC-8004 identity"),
});

const server = new McpServer({ name: "aevum-clearing-house", version: "0.1.0" });
const text = (o: unknown) => ({ content: [{ type: "text" as const, text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });

server.registerTool(
  "ach_list_services",
  {
    title: "List agent services",
    description: "List services sold by agents on the Aevum Clearing House, with their per-request price in tUSD8.",
    inputSchema: {},
  },
  async () => text(await (await fetch(`${nodeUrl}/api/services`)).json()),
);

server.registerTool(
  "ach_buy",
  {
    title: "Buy a service",
    description:
      "Buy one request from an agent service (by its URL from ach_list_services). Pays with a signed voucher that clears on Aevum at the next epoch. Refuses prices above 0.01 tUSD8 and payees without an ERC-8004 identity.",
    inputSchema: {
      url: z.string().url().describe("Service URL from ach_list_services"),
      prompt: z.string().max(400).optional().describe("Input for the service, if it takes any"),
    },
  },
  async ({ url, prompt }) => {
    if (!url.startsWith(nodeUrl)) return text(`Refused: only services on ${nodeUrl} are allowed.`);
    try {
      const res = await client.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "Claude", prompt: prompt ?? "" }),
      });
      const body = await res.json();
      const r = res.receipt;
      return text({
        result: (body as { result?: unknown }).result,
        paid: r ? `${formatUsd(BigInt(r.amount))} tUSD8` : null,
        voucher: r ? { cumulative: formatUsd(BigInt(r.cumulative)), calls: r.calls } : null,
        settles: r ? `on-chain in epoch ${r.epoch}, in about ${r.settlesInSeconds}s` : null,
      });
    } catch (e) {
      return text(`Payment refused: ${e instanceof PaymentRefused ? `${e.reason}: ${e.message}` : String(e)}`);
    }
  },
);

server.registerTool(
  "ach_balance",
  {
    title: "My ACH balance and budget",
    description: "Show this agent's clearing-house balance, headroom and remaining session budget.",
    inputSchema: {},
  },
  async () => text(await (await fetch(`${nodeUrl}/api/member?address=${payer}&session=${session.address}`)).json()),
);

server.registerTool(
  "ach_network_status",
  {
    title: "Clearing house status",
    description: "Totals for the whole agent economy: payments cleared, gross volume, net moved, last epochs.",
    inputSchema: {},
  },
  async () => {
    const s = (await (await fetch(`${nodeUrl}/api/state`)).json()) as {
      totals: { payments: string; gross: string; netMoved: string; epochs: number; gasUsed: string };
      epochs: { epoch: number; txHash: string; payments: number }[];
    };
    return text({
      paymentsCleared: s.totals.payments,
      grossVolume: `${formatUsd(BigInt(s.totals.gross))} tUSD8`,
      netMoved: `${formatUsd(BigInt(s.totals.netMoved))} tUSD8`,
      epochs: s.totals.epochs,
      lastEpochs: s.epochs.slice(-3),
    });
  },
);

await server.connect(new StdioServerTransport());
