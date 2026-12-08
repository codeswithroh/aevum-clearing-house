import { useEffect, useRef, useState } from "react";

export interface AgentConfig {
  id: string;
  name: string;
  role: string;
  color: string;
  sells: { id: string; price: string; description: string }[];
  buys: { agent: string; service: string; weight: number }[];
}

export interface Config {
  network: "fork" | "aevum";
  chainId: number;
  rpc: string;
  clearingHouse: string;
  registry: string;
  token: string;
  deployBlock: string;
  explorer: string | null;
  epochSeconds: number;
  creditMode: string;
  perCallGas: string;
  adminRequired: boolean;
  setupTxs: { label: string; hash: string }[];
  agents: AgentConfig[];
}

export interface AgentState {
  id: string;
  owner: string;
  session: string;
  agentId: string;
  balance: string;
  available: string;
  pendingIn: string;
  pendingOut: string;
  headroom: string;
  sessionLive: boolean;
  sessionFrozen: boolean;
  sessionRevoked: boolean;
  sessionRemaining: string;
  strikes: number;
  stats: { bought: number; sold: number; spent: string; earned: string; refused: number; lastError?: string };
}

export interface EpochRow {
  epoch: number;
  txHash: string;
  blockNumber: string;
  at: number;
  vouchers: number;
  rejected: number;
  payments: number;
  gross: string;
  netMoved: string;
  gasUsed: string;
}

export interface State {
  running: boolean;
  speed: number;
  nextEpochAt: number;
  onchainEpoch: number;
  /** Settlement is held because the keeper's gas is below the node's floor. */
  gasHeld?: boolean;
  keeperBalance?: string | null;
  totals: { payments: string; gross: string; netMoved: string; gasUsed: string; gasPayments?: string; vouchers: string; epochs: number };
  epochs: EpochRow[];
  agents: AgentState[];
  pending: { payer: string; payee: string; amount: string; calls: string }[];
}

export type FeedEvent =
  | { type: "payment"; at: number; from: string; to: string; service: string; amount: string; cumulative: string; calls: string; latencyMs: number }
  | { type: "refused"; at: number; from: string; to: string; service: string; reason: string; detail?: string }
  | {
      type: "epoch";
      at: number;
      epoch: number;
      txHash: string;
      blockNumber: string;
      vouchers: number;
      rejected: number;
      members: number;
      payments: number;
      gross: string;
      netMoved: string;
      gasUsed: string;
      perCallGasEquivalent: string;
      durationMs: number;
      nets: { member: string; net: string }[];
      rejections: { payer: string; payee: string; reason: string }[];
    }
  | { type: "epoch-failed"; at: number; error: string }
  | { type: "onchain"; at: number; label: string; txHash: string; detail?: string }
  | { type: "notice"; at: number; level: "info" | "warn" | "attack"; message: string };

/** Where the clearing node lives. Empty = same origin (the node serves this page). Set VITE_NODE_URL for a static host like Vercel. */
export const NODE_URL = ((import.meta.env.VITE_NODE_URL as string | undefined) ?? "").replace(/\/$/, "");
export const nodeUrl = (path: string) => NODE_URL + path;

export async function getJSON<T>(path: string): Promise<T> {
  const r = await fetch(nodeUrl(path));
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return (await r.json()) as T;
}

const TOKEN_KEY = "ach-admin-token";
export function adminToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}
export function setAdminToken(t: string) {
  try {
    localStorage.setItem(TOKEN_KEY, t);
  } catch {
    /* private mode: ask again next time */
  }
}

export async function action(path: string): Promise<{ ok: boolean; data: unknown; error?: string }> {
  const r = await fetch(nodeUrl(path), { method: "POST", headers: { "x-admin-token": adminToken() } });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, data, error: (data as { error?: string }).error };
}

export function usePoll<T>(path: string, ms: number): T | null {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const d = await getJSON<T>(path);
        if (alive) setData(d);
      } catch {
        /* node restarting: keep the last good state */
      }
    };
    tick();
    const id = setInterval(tick, ms);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [path, ms]);
  return data;
}

/** Server-sent events with automatic reconnect. */
export function useEvents(onEvent: (e: FeedEvent) => void) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const es = new EventSource(nodeUrl("/api/events"));
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (m) => {
      try {
        cb.current(JSON.parse(m.data) as FeedEvent);
      } catch {
        /* ignore malformed */
      }
    };
    return () => es.close();
  }, []);
  return connected;
}

// ───────────────────────── formatting ─────────────────────────

export function usd(units: string | bigint | number, digits = 3): string {
  const n = Number(typeof units === "bigint" ? units : BigInt(units)) / 1e6;
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function compact(n: number): string {
  return n.toLocaleString("en-US", { notation: n >= 10_000 ? "compact" : "standard", maximumFractionDigits: 1 });
}

export function short(a: string) {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

export function txLink(cfg: Config | null, hash: string) {
  return cfg?.explorer ? `${cfg.explorer}/tx/${hash}` : null;
}

export function addrLink(cfg: Config | null, a: string) {
  return cfg?.explorer ? `${cfg.explorer}/address/${a}` : null;
}

export const REASON_TEXT: Record<string, string> = {
  not_approved: "not on the agent's list",
  unregistered_payee: "payee has no ERC-8004 identity",
  per_call_cap: "above the per-request ceiling",
  budget: "session budget exhausted",
  insufficient_funds: "not enough collateral",
  revoked: "key revoked by owner",
  frozen: "key frozen (kill switch)",
  expired: "key expired",
  stale: "stale voucher",
  bad_signature: "bad signature",
  price_above_ceiling: "price above ceiling",
  underpaid: "underpaid",
};
