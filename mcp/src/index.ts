#!/usr/bin/env node
/**
 * ACH MCP server. Gives an LLM a *scoped* agent wallet on the Aevum Clearing House:
 *   - it can browse services and buy them over x402 (`ach-deferred`),
 *   - it signs with a session key that has an on-chain per-request ceiling, an hourly budget,
 *     an expiry, and may only pay ERC-8004-registered agents,
 *   - it never sees the owner key and cannot withdraw, so a prompt-injected model can at worst
 *     spend its remaining budget on registered services.
 *
 *   claude mcp add ach -e ACH_SESSION_KEY=0x… -e ACH_PAYER=0x… -- npx -y @codeswithroh/ach-mcp
 *
 * Env:
 *   ACH_NODE_URL     clearing node (default: the public Aevum testnet node)
 *   ACH_SESSION_KEY  the agent's session private key (signs vouchers, holds no money)
 *   ACH_PAYER        the member address whose clearing-house balance pays
 *   ACH_MAX_PRICE    refuse quotes above this, in tUSD8 base units (default 10000 = 0.01)
 * Inside this repository, with no ACH_SESSION_KEY set, it falls back to the guest agent in
 * `.ach/<ACH_NETWORK>.json` written by `pnpm setup:<network>`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { privateKeyToAccount } from "viem/accounts";
import { isAddress, type Address, type Hex } from "viem";
import { AchClient, PaymentRefused, formatUsd } from "@codeswithroh/ach-sdk";

const VERSION = "0.1.0";
const PUBLIC_NODE = "https://ach-node-production.up.railway.app";

function fail(msg: string): never {
  // stdout belongs to the MCP protocol; errors go to stderr.
  console.error(`ach-mcp: ${msg}`);
  process.exit(1);
}

/** The session key and payer: from env, or from the repo's local deployment file. */
function loadWallet(): { sessionKey: Hex; payer: Address; local: boolean } {
  const key = process.env.ACH_SESSION_KEY;
  if (key) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail("ACH_SESSION_KEY must be a 0x-prefixed 32-byte hex private key");
    const payer = process.env.ACH_PAYER;
    if (!payer || !isAddress(payer)) fail("ACH_PAYER must be the member address that pays (0x…)");
    return { sessionKey: key as Hex, payer: payer as Address, local: false };
  }
  const network = process.env.ACH_NETWORK ?? "fork";
  const file = resolve(dirname(fileURLToPath(import.meta.url)), "../..", `.ach/${network}.json`);
  if (!existsSync(file)) fail("set ACH_SESSION_KEY and ACH_PAYER (see https://aevum-clearing-house.vercel.app/docs)");
  const d = JSON.parse(readFileSync(file, "utf8")) as { agents: { id: string; ownerKey: Hex; sessionKey: Hex }[] };
  const guest = d.agents.find((a) => a.id === "claude");
  if (!guest) fail(`no guest agent in ${file}; re-run setup`);
  // Only the *session* key is used to pay. The owner key is read just to know the payer address.
  return { sessionKey: guest.sessionKey, payer: privateKeyToAccount(guest.ownerKey).address, local: true };
}

const wallet = loadWallet();
const nodeUrl = (process.env.ACH_NODE_URL ?? (wallet.local ? "http://127.0.0.1:8787" : PUBLIC_NODE)).replace(/\/$/, "");
const maxPrice = BigInt(process.env.ACH_MAX_PRICE ?? "10000");
const cfg = (await fetch(`${nodeUrl}/api/config`)
  .then((r) => r.json())
  .catch((e) => fail(`clearing node ${nodeUrl} unreachable: ${(e as Error).message}`))) as {
  chainId: number;
  clearingHouse: Address;
};
const payer = wallet.payer;
const session = privateKeyToAccount(wallet.sessionKey);

const client = new AchClient({
  session,
  payer,
  chainId: cfg.chainId,
  clearingHouse: cfg.clearingHouse,
  maxPricePerCall: maxPrice,
  approve: (req) => (req.extra.payeeAgentId !== "0" ? true : "payee has no ERC-8004 identity"),
});

const server = new McpServer({ name: "aevum-clearing-house", version: VERSION });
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
      `Buy one request from an agent service (by its URL from ach_list_services). Pays with a signed voucher that clears on Aevum at the next epoch. Refuses prices above ${formatUsd(maxPrice)} tUSD8 and payees without an ERC-8004 identity.`,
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
