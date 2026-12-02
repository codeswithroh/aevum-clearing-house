import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineChain, type Address, type Chain, type Hex } from "viem";
import { aevumFork, aevumTestnet } from "@aevum-kit/aevum";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const STATE_DIR = resolve(ROOT, ".ach");

export type NetworkName = "aevum" | "fork";

export interface AgentKeys {
  id: string;
  ownerKey: Hex; // the member: owns the balance and the ERC-8004 identity
  sessionKey: Hex; // the agent's scoped key: signs vouchers, holds no money
  agentId?: string;
}

/** Everything `setup` wrote for one network. Lives in .ach/<network>.json (gitignored: it holds test keys). */
export interface Deployment {
  network: NetworkName;
  chainId: number;
  rpc: string;
  token: Address;
  registry: Address;
  clearingHouse: Address;
  deployBlock: string;
  keeperKey: Hex; // submits settlements; needs a little gas
  agents: AgentKeys[];
  /** Explorer links to the setup transactions, for the evidence page. */
  setupTxs: { label: string; hash: Hex }[];
}

export function chainFor(network: NetworkName, rpc?: string): Chain {
  const base = network === "aevum" ? aevumTestnet : aevumFork;
  if (!rpc) return base;
  return defineChain({ ...base, rpcUrls: { default: { http: [rpc] } } });
}

export function defaultRpc(network: NetworkName): string {
  return network === "aevum" ? "https://rpc-test.qday.info" : "http://127.0.0.1:8555";
}

export function deploymentPath(network: NetworkName): string {
  return resolve(STATE_DIR, `${network}.json`);
}

export function loadDeployment(network: NetworkName): Deployment | null {
  // On a host without a disk (Railway, Fly…) the deployment arrives as a secret: base64 of .ach/<network>.json.
  const fromEnv = process.env.ACH_DEPLOYMENT;
  if (fromEnv) {
    const d = JSON.parse(Buffer.from(fromEnv, "base64").toString("utf8")) as Deployment;
    if (d.network !== network) throw new Error(`ACH_DEPLOYMENT is for ${d.network}, but ACH_NETWORK is ${network}`);
    return d;
  }
  const p = deploymentPath(network);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as Deployment;
}

export function saveDeployment(d: Deployment): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(deploymentPath(d.network), JSON.stringify(d, null, 2), { mode: 0o600 });
}

export function envNetwork(): NetworkName {
  const n = process.env.ACH_NETWORK ?? "fork";
  if (n !== "aevum" && n !== "fork") throw new Error(`ACH_NETWORK must be "aevum" or "fork", got ${n}`);
  return n;
}

export const settings = {
  port: Number(process.env.PORT ?? 8787),
  /** Public base URL of this node (used in 402 quotes). */
  publicUrl: process.env.PUBLIC_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8787}`,
  epochSeconds: Number(process.env.EPOCH_SECONDS ?? 20),
  /** "netting": incoming vouchers count toward a payer's headroom (liquidity recycling). "strict": they don't. */
  creditMode: (process.env.CREDIT_MODE ?? "netting") as "netting" | "strict",
  /** Shared secret for owner actions on the dashboard (revoke, attacks) on a public deployment. */
  adminToken: process.env.ADMIN_TOKEN ?? "",
  maxVouchersPerTx: Number(process.env.MAX_VOUCHERS_PER_TX ?? 200),
  /**
   * Gas floor in wei. Below this keeper balance the node stops sending `settle` transactions and keeps
   * accepting and netting vouchers (they are cumulative, so nothing is lost). Testnet gas has to last
   * through judging and there is no faucet to refill it.
   */
  minKeeperGasWei: BigInt(Math.round(Number(process.env.MIN_KEEPER_GAS ?? 0.05) * 1e6)) * 10n ** 12n,
};
