import { createHash } from "node:crypto";
import { getAddress, type Address, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AchClient, PaymentRefused, formatUsd, type AchRequirement } from "@codeswithroh/ach-sdk";
import { bus } from "./bus";
import type { ClearingNode } from "./clearing";
import { settings, type AgentKeys } from "./config";
import { erc20Abi } from "viem";

/** One service an agent sells over x402. Prices are tUSD8 base units (6 decimals). */
export interface ServiceDef {
  id: string;
  price: bigint;
  description: string;
}

export interface AgentDef {
  id: string;
  name: string;
  role: string;
  color: string;
  sells: ServiceDef[];
  /** What it buys, from whom, and how often (relative weight). */
  buys: { agent: string; service: string; weight: number }[];
  /** Purchases per second when it has headroom. */
  rate: number;
}

/**
 * A small, real agent economy. Every agent both sells and buys, and the purchase graph is full of
 * cycles (Atlas → Quarry → Forge → Atlas, …), the case where netting shines.
 */
export const AGENTS: AgentDef[] = [
  {
    id: "atlas",
    name: "Atlas",
    role: "Research agent",
    color: "#7C9CFF",
    sells: [{ id: "report", price: 4_000n, description: "A research brief on the Aevum agent economy" }],
    buys: [
      { agent: "quarry", service: "market", weight: 3 },
      { agent: "precis", service: "summarize", weight: 2 },
      { agent: "babel", service: "translate", weight: 2 },
      { agent: "sentinel", service: "audit", weight: 1 },
    ],
    rate: 5,
  },
  {
    id: "quarry",
    name: "Quarry",
    role: "Chain data vendor",
    color: "#4FD1C5",
    sells: [{ id: "market", price: 2_000n, description: "Live Aevum block, gas and tUSD8 supply" }],
    buys: [
      { agent: "forge", service: "infer", weight: 3 },
      { agent: "sentinel", service: "audit", weight: 1 },
    ],
    rate: 4,
  },
  {
    id: "forge",
    name: "Forge",
    role: "GPU inference",
    color: "#F6AD55",
    sells: [{ id: "infer", price: 3_000n, description: "One inference call (hash-chained proof of work)" }],
    buys: [
      { agent: "quarry", service: "market", weight: 2 },
      { agent: "atlas", service: "report", weight: 2 },
    ],
    rate: 4,
  },
  {
    id: "babel",
    name: "Babel",
    role: "Translation agent",
    color: "#F687B3",
    sells: [{ id: "translate", price: 2_000n, description: "Translate a phrase (EN → ES / FR / HI)" }],
    buys: [
      { agent: "forge", service: "infer", weight: 2 },
      { agent: "quarry", service: "market", weight: 1 },
    ],
    rate: 3,
  },
  {
    id: "precis",
    name: "Précis",
    role: "Summarizer",
    color: "#B794F4",
    sells: [{ id: "summarize", price: 3_000n, description: "Summarize a document" }],
    buys: [
      { agent: "forge", service: "infer", weight: 2 },
      { agent: "babel", service: "translate", weight: 2 },
    ],
    rate: 3,
  },
  {
    id: "sentinel",
    name: "Sentinel",
    role: "Auditor",
    color: "#68D391",
    sells: [{ id: "audit", price: 3_000n, description: "Re-check ACH conservation on-chain" }],
    buys: [
      { agent: "quarry", service: "market", weight: 1 },
      { agent: "atlas", service: "report", weight: 2 },
      { agent: "precis", service: "summarize", weight: 1 },
    ],
    rate: 3,
  },
];

/** The extra member the MCP server uses, so Claude (or any MCP client) can join the economy live. */
export const GUEST_AGENT_ID = "claude";

export interface LiveAgent {
  def: AgentDef;
  keys: AgentKeys;
  owner: LocalAccount;
  session: LocalAccount;
  client: AchClient;
  stats: { bought: number; sold: number; spent: bigint; earned: bigint; refused: number; lastError?: string };
  memory: string[]; // last things it bought, used to compose its own product
  /** Per counterparty and service: what it bought and sold since the node started. */
  ledger: {
    bought: Record<string, { count: number; amount: bigint }>;
    sold: Record<string, { count: number; amount: bigint }>;
    refusals: { at: number; to: string; service: string; reason: string }[];
  };
}

function tally(book: Record<string, { count: number; amount: bigint }>, key: string, amount: bigint) {
  const row = (book[key] ??= { count: 0, amount: 0n });
  row.count += 1;
  row.amount += amount;
}

export class Economy {
  readonly agents = new Map<string, LiveAgent>();
  running = false;
  private timers: NodeJS.Timeout[] = [];
  private chainCache: { at: number; data: unknown } = { at: 0, data: null };
  speed = 1;

  constructor(
    readonly node: ClearingNode,
    keys: AgentKeys[],
  ) {
    for (const def of AGENTS) {
      const kk = keys.find((x) => x.id === def.id);
      if (!kk) continue;
      const owner = privateKeyToAccount(kk.ownerKey);
      const session = privateKeyToAccount(kk.sessionKey);
      const known = new Set(keys.map((x) => privateKeyToAccount(x.ownerKey).address.toLowerCase()));
      const client = new AchClient({
        session,
        payer: owner.address,
        chainId: node.ctx.chain.id,
        clearingHouse: node.ctx.d.clearingHouse,
        maxPricePerCall: 10_000n, // 1 cent: no quote above this is ever signed
        // Layer 1 of prompt-injection defence: only pay agents on the shopping list.
        approve: (req: AchRequirement) =>
          known.has(req.payTo.toLowerCase()) ? true : `payee ${req.payTo} is not a known agent`,
      });
      this.agents.set(def.id, {
        def,
        keys: kk,
        owner,
        session,
        client,
        stats: { bought: 0, sold: 0, spent: 0n, earned: 0n, refused: 0 },
        memory: [],
        ledger: { bought: {}, sold: {}, refusals: [] },
      });
    }
  }

  byOwner(addr: string) {
    return [...this.agents.values()].find((a) => a.owner.address.toLowerCase() === addr.toLowerCase());
  }

  serviceUrl(agentId: string, service: string) {
    return `${settings.publicUrl.replace(/\/$/, "")}/agents/${agentId}/${service}`;
  }

  // ───────────────────────────── buying ─────────────────────────────

  start() {
    if (this.running) return;
    this.running = true;
    for (const a of this.agents.values()) this.loop(a);
    bus.publish({ type: "notice", level: "info", message: "The agent economy is running" });
  }

  stop() {
    this.running = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    bus.publish({ type: "notice", level: "info", message: "The agent economy is paused" });
  }

  private loop(a: LiveAgent) {
    if (!this.running) return;
    // Agents with more headroom buy more; nearly broke ones slow down (a crude budget instinct).
    const head = Number(this.node.headroom(a.owner.address)) / 1e6;
    const appetite = Math.min(2.5, Math.max(0.25, head));
    const delay = (1000 / (a.def.rate * this.speed * appetite)) * (0.5 + Math.random());
    const t = setTimeout(async () => {
      await this.buyOnce(a).catch(() => undefined);
      this.loop(a);
    }, delay);
    this.timers.push(t);
    if (this.timers.length > 500) this.timers = this.timers.slice(-100);
  }

  /** Pick something off the shopping list and pay for it over x402. */
  async buyOnce(a: LiveAgent, pick?: { agent: string; service: string }) {
    // An economically sane agent slows down when its headroom runs low.
    if (!pick && this.node.headroom(a.owner.address) < 6_000n) return;
    if (!pick && this.node.sessionRemaining(a.session.address) < 10_000n) return;
    // Demand leans toward sellers that are short of money, the way price signals would.
    const choice =
      pick ??
      weighted(
        a.def.buys.map((b) => {
          const seller = this.agents.get(b.agent);
          const h = seller ? Number(this.node.headroom(seller.owner.address)) / 1e6 : 1;
          return { ...b, weight: b.weight * Math.min(4, Math.max(0.3, 1 / Math.max(0.25, h))) };
        }),
      );
    const seller = this.agents.get(choice.agent);
    if (!seller) return;
    try {
      const res = await a.client.fetch(this.serviceUrl(choice.agent, choice.service), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: a.def.name, prompt: a.memory.at(-1) ?? `What should ${a.def.name} know today?` }),
      });
      const body = (await res.json()) as { result?: unknown };
      const r = res.receipt;
      if (!r) return;
      a.stats.bought += 1;
      a.stats.spent += BigInt(r.amount);
      seller.stats.sold += 1;
      seller.stats.earned += BigInt(r.amount);
      tally(a.ledger.bought, `${choice.agent}/${choice.service}`, BigInt(r.amount));
      tally(seller.ledger.sold, `${a.def.id}/${choice.service}`, BigInt(r.amount));
      a.memory.push(`${seller.def.name}: ${JSON.stringify(body.result).slice(0, 120)}`);
      if (a.memory.length > 8) a.memory.shift();
    } catch (e) {
      a.stats.refused += 1;
      const reason = e instanceof PaymentRefused ? e.reason : "error";
      a.stats.lastError = e instanceof Error ? e.message : String(e);
      a.ledger.refusals.push({ at: Date.now(), to: choice.agent, service: choice.service, reason });
      if (a.ledger.refusals.length > 20) a.ledger.refusals.shift();
      bus.publish({
        type: "refused",
        from: a.def.id,
        to: choice.agent,
        service: choice.service,
        reason,
        detail: a.stats.lastError,
      });
    }
  }

  // ───────────────────────────── selling (the actual services) ─────────────────────────────

  async perform(seller: string, service: string, input: { prompt?: string; from?: string }): Promise<unknown> {
    const prompt = String(input.prompt ?? "").slice(0, 400);
    switch (`${seller}/${service}`) {
      case "quarry/market":
        return this.chainSnapshot();
      case "forge/infer": {
        // Hash-chained work stands in for GPU time; the digest proves it was done.
        let h = createHash("sha256").update(prompt).digest();
        for (let i = 0; i < 2_000; i++) h = createHash("sha256").update(h).digest();
        return { model: "forge-mini", tokens: Math.ceil(prompt.length / 4) + 32, digest: `0x${h.toString("hex").slice(0, 16)}` };
      }
      case "babel/translate":
        return translate(prompt);
      case "precis/summarize": {
        const words = prompt.split(/\s+/).filter(Boolean);
        return { summary: words.slice(0, 14).join(" ") + (words.length > 14 ? "…" : ""), words: words.length };
      }
      case "sentinel/audit":
        return this.audit();
      case "atlas/report": {
        const a = this.agents.get("atlas");
        return {
          title: "Aevum agent economy, live brief",
          sources: a?.memory.slice(-3) ?? [],
          epochsSettled: this.node.totals.epochs,
          paymentsCleared: this.node.totals.payments.toString(),
        };
      }
      default:
        throw new Error("unknown service");
    }
  }

  private async chainSnapshot() {
    if (Date.now() - this.chainCache.at < 1_500 && this.chainCache.data) return this.chainCache.data;
    const pub = this.node.ctx.pub;
    const [block, gasPrice, supply] = await Promise.all([
      pub.getBlockNumber(),
      pub.getGasPrice(),
      pub.readContract({ address: this.node.ctx.d.token, abi: erc20Abi, functionName: "totalSupply" }).catch(() => null),
    ]);
    const data = {
      chainId: this.node.ctx.chain.id,
      block: block.toString(),
      gasPriceGwei: Number(gasPrice) / 1e9,
      tusd8Supply: supply === null ? null : formatUsd(supply as bigint, 2),
    };
    this.chainCache = { at: Date.now(), data };
    return data;
  }

  private async audit() {
    const pub = this.node.ctx.pub;
    const d = this.node.ctx.d;
    const [held, ledger] = await Promise.all([
      pub.readContract({ address: d.token, abi: erc20Abi, functionName: "balanceOf", args: [d.clearingHouse] }),
      pub.readContract({
        address: d.clearingHouse,
        abi: [{ type: "function", name: "totalDeposits", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" }],
        functionName: "totalDeposits",
      }),
    ]);
    return {
      check: "token.balanceOf(ClearingHouse) >= totalDeposits",
      held: formatUsd(held as bigint),
      ledger: formatUsd(ledger as bigint),
      ok: (held as bigint) >= (ledger as bigint),
    };
  }
}

function weighted<T extends { weight: number }>(xs: T[]): T {
  const total = xs.reduce((s, x) => s + x.weight, 0);
  let r = Math.random() * total;
  for (const x of xs) {
    r -= x.weight;
    if (r <= 0) return x;
  }
  return xs[xs.length - 1];
}

const DICT: Record<string, [string, string, string]> = {
  agent: ["agente", "agent", "एजेंट"],
  payment: ["pago", "paiement", "भुगतान"],
  market: ["mercado", "marché", "बाज़ार"],
  data: ["datos", "données", "डेटा"],
  report: ["informe", "rapport", "रिपोर्ट"],
  today: ["hoy", "aujourd'hui", "आज"],
  know: ["saber", "savoir", "जानना"],
  chain: ["cadena", "chaîne", "श्रृंखला"],
};

function translate(text: string) {
  const words = text.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean).slice(0, 12);
  const pick = (i: 0 | 1 | 2) => words.map((w) => DICT[w]?.[i] ?? w).join(" ");
  return { es: pick(0), fr: pick(1), hi: pick(2) };
}

export function ownerOf(keys: AgentKeys): Address {
  return getAddress(privateKeyToAccount(keys.ownerKey as Hex).address);
}
