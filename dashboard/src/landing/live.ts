import { useCallback, useEffect, useRef, useState } from "react";
import { getJSON, nodeUrl, type Config, type FeedEvent, type State } from "../api";

/** The six trading agents, in the order the scene places them. Colours are tuned for the light theme. */
export const AGENTS = [
  { id: "atlas", name: "Atlas", role: "Research", color: "#2F6BFF" },
  { id: "quarry", name: "Quarry", role: "Chain data", color: "#0E9AA7" },
  { id: "forge", name: "Forge", role: "GPU inference", color: "#E07A2F" },
  { id: "babel", name: "Babel", role: "Translation", color: "#D9466F" },
  { id: "precis", name: "Précis", role: "Summaries", color: "#7C5CF0" },
  { id: "sentinel", name: "Sentinel", role: "Audits", color: "#1F9D68" },
] as const;
export type AgentId = (typeof AGENTS)[number]["id"];

export const EXPLORER = "https://explorer-test.qday.info";
export const CONTRACTS = {
  clearingHouse: "0x3a683e4fc5e305475cbd724b5df5abcd74da7daa",
  registry: "0x9d4bd1d6b4fa3955eb625c5ef2ca4b2d1c5e2a74",
  token: "0x456569838f1d43009A91ebA4263147Afd7233483",
};
export const REPO = "https://github.com/codeswithroh/aevum-clearing-house";
export const RPC = "https://rpc-test.qday.info";

export interface EpochLite {
  epoch: number;
  payments: number;
  vouchers: number;
  gross: number; // tUSD8
  net: number; // tUSD8
  gas: number;
  txHash: string;
  at: number;
}

export interface Totals {
  payments: number;
  gross: number;
  net: number;
  gas: number;
  /** Payments in the epochs `gas` covers. */
  gasPayments?: number;
  txs: number;
}

/** Recorded on the Aevum testnet, shown only until the node answers (or if it can't be reached). */
const SNAPSHOT: { totals: Totals; epochs: EpochLite[] } = {
  totals: { payments: 2951, gross: 8.108, net: 0.386, gas: 4_346_000, txs: 5 },
  epochs: [
    { epoch: 5, payments: 752, vouchers: 15, gross: 2.083, net: 0.04, gas: 749_203, txHash: "0x915f16cd6a7d43828cfb8049a7a2dda97d29cc3cf071a307ddd85d22e78687a6", at: 0 },
    { epoch: 2, payments: 660, vouchers: 15, gross: 1.798, net: 0.099, gas: 748_999, txHash: "0x999bc5e88dbf0aab9846c514b539f079f5c2927b91294f4cd1231c073987e9b5", at: 0 },
    { epoch: 1, payments: 609, vouchers: 15, gross: 1.672, net: 0.168, gas: 1_347_427, txHash: "0x2e9d53bef2ef9699ce741ea67c4698e6f1ee153fa370d0d4218d47618d7bddbd", at: 0 },
  ],
};

const units = (s: string | number) => Number(s) / 1e6;

export interface Live {
  online: boolean;
  loaded: boolean;
  totals: Totals;
  epochs: EpochLite[];
  nextEpochAt: number | null;
  epochSeconds: number;
  pendingPayments: number;
}

export type ScenePayment = { from: AgentId; to: AgentId; service: string; amount: number };
export type SceneEpoch = { epoch: number; payments: number; vouchers: number; gross: number; net: number; gas: number; txHash: string | null };

export type Listener = { payment?: (p: ScenePayment) => void; epoch?: (e: SceneEpoch) => void };

/**
 * Live numbers from the clearing node, a payment/epoch stream for the scene, and a simulation
 * (clearly labelled by `online: false`) when the node can't be reached.
 */
export function useLive(): Live & { listen: (l: Listener) => () => void } {
  const [live, setLive] = useState<Live>({
    online: false,
    loaded: false,
    totals: SNAPSHOT.totals,
    epochs: SNAPSHOT.epochs,
    nextEpochAt: null,
    epochSeconds: 60,
    pendingPayments: 0,
  });
  const listeners = useRef(new Set<Listener>());
  const ownerToId = useRef(new Map<string, AgentId>());
  const onlineRef = useRef(false);

  const emit = <K extends keyof Listener>(k: K, v: Parameters<NonNullable<Listener[K]>>[0]) => {
    for (const l of listeners.current) (l[k] as ((x: typeof v) => void) | undefined)?.(v);
  };

  // Config once, then state every few seconds.
  useEffect(() => {
    let alive = true;
    let epochSeconds = 60;
    getJSON<Config>("/api/config")
      .then((c) => {
        epochSeconds = c.epochSeconds;
      })
      .catch(() => undefined);
    const tick = async () => {
      try {
        const s = await getJSON<State>("/api/state");
        if (!alive) return;
        for (const a of s.agents) if (AGENTS.some((x) => x.id === a.id)) ownerToId.current.set(a.owner.toLowerCase(), a.id as AgentId);
        onlineRef.current = true;
        const epochs = [...s.epochs]
          .reverse()
          .slice(0, 6)
          .map((e) => ({
            epoch: e.epoch,
            payments: e.payments,
            vouchers: e.vouchers,
            gross: units(e.gross),
            net: units(e.netMoved),
            gas: Number(e.gasUsed),
            txHash: e.txHash,
            at: e.at,
          }));
        setLive({
          online: true,
          loaded: true,
          totals: {
            payments: Number(s.totals.payments),
            gross: units(s.totals.gross),
            net: units(s.totals.netMoved),
            gas: Number(s.totals.gasUsed),
            gasPayments: Number(s.totals.gasPayments ?? s.totals.payments),
            txs: s.totals.epochs,
          },
          epochs: epochs.length ? epochs : SNAPSHOT.epochs,
          nextEpochAt: s.running ? s.nextEpochAt : null,
          epochSeconds,
          pendingPayments: s.pending.reduce((n, p) => n + Number(p.calls), 0),
        });
      } catch {
        if (!alive) return;
        onlineRef.current = false;
        setLive((l) => ({ ...l, online: false, loaded: true }));
      }
    };
    tick();
    const id = setInterval(tick, 4000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  // Live stream. Opening it also wakes a node running in "watched" mode.
  useEffect(() => {
    let es: EventSource | null = null;
    try {
      es = new EventSource(nodeUrl("/api/events"));
    } catch {
      return;
    }
    es.onmessage = (m) => {
      let e: FeedEvent;
      try {
        e = JSON.parse(m.data) as FeedEvent;
      } catch {
        return;
      }
      if (Date.now() - e.at > 5000) return; // replayed backlog: the scene only wants what happens now
      if (e.type === "payment") {
        // The node names agents by id; fall back to owner addresses for third-party members.
        const asId = (x: string) => (AGENTS.some((a) => a.id === x) ? (x as AgentId) : ownerToId.current.get(x.toLowerCase()));
        const from = asId(e.from);
        const to = asId(e.to);
        if (from && to) emit("payment", { from, to, service: e.service, amount: units(e.amount) });
      } else if (e.type === "epoch") {
        emit("epoch", {
          epoch: e.epoch,
          payments: e.payments,
          vouchers: e.vouchers,
          gross: units(e.gross),
          net: units(e.netMoved),
          gas: Number(e.gasUsed),
          txHash: e.txHash,
        });
      }
    };
    return () => es?.close();
  }, []);

  // Simulation for when the node is unreachable, so the page still explains itself.
  useEffect(() => {
    if (!live.loaded || live.online) return;
    const services = ["report", "market", "infer", "translate", "summary", "audit"];
    let count = 0;
    let gross = 0;
    let epoch = 1;
    const pay = setInterval(() => {
      const a = AGENTS[Math.floor(Math.random() * AGENTS.length)].id;
      let b = AGENTS[Math.floor(Math.random() * AGENTS.length)].id;
      if (a === b) b = AGENTS[(AGENTS.findIndex((x) => x.id === a) + 1) % AGENTS.length].id;
      const amount = 0.002 + Math.random() * 0.003;
      count++;
      gross += amount;
      emit("payment", { from: a, to: b, service: services[Math.floor(Math.random() * services.length)], amount });
    }, 110);
    const ep = setInterval(() => {
      emit("epoch", { epoch: epoch++, payments: count, vouchers: 15, gross, net: gross * 0.05, gas: 749_000, txHash: null });
      count = 0;
      gross = 0;
    }, 12_000);
    return () => {
      clearInterval(pay);
      clearInterval(ep);
    };
  }, [live.loaded, live.online]);

  const listen = useCallback((l: Listener) => {
    listeners.current.add(l);
    return () => void listeners.current.delete(l);
  }, []);

  return { ...live, listen };
}

/** Animated number that eases from its previous value to the new one. */
export function useCountUp(target: number, ms = 1100): number {
  const [v, setV] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const start = performance.now();
    const a = from.current;
    if (a === target || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      from.current = target;
      setV(target);
      return;
    }
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / ms);
      const e = 1 - Math.pow(1 - k, 3);
      setV(a + (target - a) * e);
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      from.current = target;
    };
  }, [target, ms]);
  return v;
}

/** Adds `.in` to elements with `.reveal` as they scroll into view. */
export function useReveal() {
  useEffect(() => {
    const els = document.querySelectorAll<HTMLElement>(".reveal");
    if (!("IntersectionObserver" in window)) {
      els.forEach((el) => el.classList.add("in"));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          if (e.isIntersecting) {
            e.target.classList.add("in");
            io.unobserve(e.target);
          }
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.12 },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);
}

export const fmt = {
  int: (n: number) => Math.round(n).toLocaleString("en-US"),
  usd: (n: number, d = 3) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }),
  compact: (n: number) => n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 }),
  short: (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`,
};
