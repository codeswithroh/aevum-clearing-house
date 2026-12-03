// A third-party merchant on the Aevum Clearing House: quote a 402, authorize the voucher at the node, serve.
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { Address } from "viem";
import { HEADER_REQUIRED, HEADER_RESPONSE, SCHEME, b64encode, encodePaymentResponse, encodeVoucher, paymentRequired, readPaymentHeader, type AchRequirement, type PaymentResponse } from "@codeswithroh/ach-sdk";

const NODE = (process.env.ACH_NODE_URL ?? "https://ach-node-production.up.railway.app").replace(/\/$/, "");
const PORT = Number(process.env.PORT ?? 8788);
const PRICE = process.env.PRICE ?? "1000"; // 0.001 tUSD8 per request (6 decimals)
const cfg = (await (await fetch(`${NODE}/api/config`)).json()) as { chainId: number; clearingHouse: Address; token: Address; epochSeconds: number };
// Paid to MERCHANT_ADDRESS: an ERC-8004-registered clearing-house member. Without one, the demo sells
// on behalf of the testnet agent Quarry so the example runs with zero setup.
const state = (await (await fetch(`${NODE}/api/state`)).json()) as { agents: { id: string; owner: Address }[] };
const payTo = (process.env.MERCHANT_ADDRESS ?? state.agents.find((a) => a.id === "quarry")!.owner) as Address;
const member = (await (await fetch(`${NODE}/api/member?address=${payTo}`)).json()) as { agentId: string };

const quote = (resource: string): AchRequirement => ({
  scheme: SCHEME, network: `eip155:${cfg.chainId}`, amount: PRICE, asset: cfg.token, payTo, resource,
  description: "One fortune", mimeType: "application/json", maxTimeoutSeconds: 30,
  extra: { clearingHouse: cfg.clearingHouse, node: NODE, payeeAgentId: member.agentId, payeeName: "Fortune Teller", epochSeconds: cfg.epochSeconds },
});

const FORTUNES = ["Net first, settle once.", "A voucher signed is a promise kept at the next epoch.", "Small payments, few transfers."];
const app = new Hono();

app.get("/fortune", async (c) => {
  const req = quote(c.req.url);
  const refuse = (error: string, errorReason?: string) => {
    const body = paymentRequired([req], error);
    c.header(HEADER_REQUIRED, b64encode(body));
    if (errorReason) c.header(HEADER_RESPONSE, encodePaymentResponse({ success: false, errorReason } as PaymentResponse));
    return c.json(body, 402);
  };
  let v;
  try { v = readPaymentHeader(c.req.raw.headers); } catch (e) { return refuse(`malformed payment: ${(e as Error).message}`); }
  if (!v) return refuse("payment required");
  if (v.payee.toLowerCase() !== payTo.toLowerCase()) return refuse("wrong payee", "wrong_payee");
  // The node checks signature, session caps, expiry, ERC-8004 payee, sequence and solvency.
  const r = await fetch(`${NODE}/api/authorize`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ voucher: encodeVoucher(v), minIncrement: PRICE }),
  });
  const d = (await r.json()) as { ok: boolean; reason?: string; increment?: string; epoch?: number; settlesInSeconds?: number };
  if (!d.ok) return refuse(`refused: ${d.reason}`, d.reason);
  c.header(HEADER_RESPONSE, encodePaymentResponse({
    success: true, scheme: SCHEME, network: req.network, payer: v.payer, payee: v.payee, amount: d.increment!,
    cumulative: v.cumulative.toString(), calls: v.calls.toString(), epoch: d.epoch!, settlesInSeconds: d.settlesInSeconds!,
  }));
  return c.json({ result: FORTUNES[Number(v.calls % BigInt(FORTUNES.length))] });
});

serve({ fetch: app.fetch, port: PORT }, () => console.log(`merchant on http://localhost:${PORT}/fortune, paid to ${payTo} via ${NODE}`));
