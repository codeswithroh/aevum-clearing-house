// An agent that pays per request with ACH vouchers: no transaction, no gas, one signature per call.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { AchClient, PaymentRefused, formatUsd } from "@codeswithroh/ach-sdk";

const NODE = (process.env.ACH_NODE_URL ?? "https://ach-node-production.up.railway.app").replace(/\/$/, "");
const MERCHANT = process.env.MERCHANT_URL ?? "http://localhost:8788/fortune";

/** Your session key + member address, or (inside this repo) the guest agent written by `pnpm setup:aevum`. */
function wallet(): { sessionKey: Hex; payer: Address } {
  if (process.env.ACH_SESSION_KEY && process.env.ACH_PAYER) {
    return { sessionKey: process.env.ACH_SESSION_KEY as Hex, payer: process.env.ACH_PAYER as Address };
  }
  const file = resolve(import.meta.dirname, "../../..", `.ach/${process.env.ACH_NETWORK ?? "aevum"}.json`);
  if (!existsSync(file)) throw new Error("Set ACH_SESSION_KEY and ACH_PAYER (a granted session key and its member).");
  const guest = (JSON.parse(readFileSync(file, "utf8")) as { agents: { id: string; ownerKey: Hex; sessionKey: Hex }[] }).agents.find((a) => a.id === "claude")!;
  return { sessionKey: guest.sessionKey, payer: privateKeyToAccount(guest.ownerKey).address };
}

const cfg = (await (await fetch(`${NODE}/api/config`)).json()) as { chainId: number; clearingHouse: Address };
const w = wallet();
const ach = new AchClient({
  session: privateKeyToAccount(w.sessionKey),
  payer: w.payer,
  chainId: cfg.chainId,
  clearingHouse: cfg.clearingHouse,
  maxPricePerCall: 10_000n, // 0.01 tUSD8: refuse anything pricier, whatever the server asks
  approve: (req) => req.extra.payeeAgentId !== "0" || "payee has no ERC-8004 identity",
});

async function buy(label: string, url: string, init?: RequestInit) {
  try {
    const t0 = performance.now();
    const res = await ach.fetch(url, init);
    const body = (await res.json()) as { result?: unknown };
    const r = res.receipt;
    console.log(`✓ ${label}: paid ${r ? formatUsd(BigInt(r.amount)) : "0"} tUSD8 in ${Math.round(performance.now() - t0)} ms, settles in epoch ${r?.epoch} (~${r?.settlesInSeconds}s)`);
    console.log("  ", JSON.stringify(body.result).slice(0, 140));
  } catch (e) {
    if (e instanceof PaymentRefused) console.log(`✗ ${label}: refused (${e.reason})`);
    else console.log(`✗ ${label}: ${(e as Error).message}`);
  }
}

console.log(`payer ${w.payer} via ${NODE}\n`);
await buy("Quarry market data (public node)", `${NODE}/agents/quarry/market`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "buyer-script" }),
});
await buy("Fortune (example merchant)", MERCHANT);
await buy("Fortune again (cumulative voucher)", MERCHANT);
