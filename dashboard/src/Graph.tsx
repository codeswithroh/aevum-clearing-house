import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentConfig, AgentState, Config, FeedEvent, State } from "./api";
import { usd } from "./api";

const W = 820;
const H = 600;
const CX = W / 2;
const CY = H / 2 + 6;
const R = 222;
const GUEST = { id: "claude", name: "Claude", role: "guest via MCP", color: "#E8C38A" };

interface Particle {
  id: number;
  from: string;
  to: string;
  t0: number;
  color: string;
  dur: number;
}

interface Settle {
  at: number;
  epoch: number;
  payments: number;
  nets: Map<string, bigint>;
}

/** Quadratic curve between two nodes, bent sideways so A→B and B→A don't overlap. */
function curve(a: { x: number; y: number }, b: { x: number; y: number }) {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const bend = 0.16 * len;
  return { cx: mx - (dy / len) * bend, cy: my + (dx / len) * bend };
}

function at(a: { x: number; y: number }, c: { cx: number; cy: number }, b: { x: number; y: number }, t: number) {
  const u = 1 - t;
  return { x: u * u * a.x + 2 * u * t * c.cx + t * t * b.x, y: u * u * a.y + 2 * u * t * c.cy + t * t * b.y };
}

export function Graph({
  cfg,
  state,
  subscribe,
}: {
  cfg: Config;
  state: State | null;
  subscribe: (fn: (e: FeedEvent) => void) => () => void;
}) {
  const [particles, setParticles] = useState<Particle[]>([]);
  const [settle, setSettle] = useState<Settle | null>(null);
  const [now, setNow] = useState(() => performance.now());
  const [wall, setWall] = useState(() => Date.now());
  const seq = useRef(0);

  const ownerToId = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of state?.agents ?? []) m.set(a.owner.toLowerCase(), a.id);
    return m;
  }, [state?.agents]);

  const nodes = useMemo(() => {
    const out = new Map<string, { x: number; y: number; cfg: Pick<AgentConfig, "id" | "name" | "role" | "color"> }>();
    cfg.agents.forEach((a, i) => {
      const ang = -Math.PI / 2 + (i / cfg.agents.length) * Math.PI * 2;
      out.set(a.id, { x: CX + R * Math.cos(ang), y: CY + R * Math.sin(ang), cfg: a });
    });
    out.set(GUEST.id, { x: W - 64, y: H - 58, cfg: GUEST });
    return out;
  }, [cfg.agents]);

  const edges = useMemo(() => {
    const set = new Set<string>();
    for (const a of cfg.agents) for (const b of a.buys) set.add(`${a.id}>${b.agent}`);
    return [...set].map((e) => e.split(">") as [string, string]);
  }, [cfg.agents]);

  const pendingByEdge = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of state?.pending ?? []) {
      const a = ownerToId.get(p.payer.toLowerCase());
      const b = ownerToId.get(p.payee.toLowerCase());
      if (a && b) m.set(`${a}>${b}`, Number(p.amount) / 1e6);
    }
    return m;
  }, [state?.pending, ownerToId]);

  // React to the live feed: payments become particles, epochs become the netting animation.
  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === "payment" && nodes.has(e.from) && nodes.has(e.to)) {
          const color = nodes.get(e.from)!.cfg.color;
          setParticles((ps) => [...ps.slice(-90), { id: seq.current++, from: e.from, to: e.to, t0: performance.now(), color, dur: 900 }]);
        } else if (e.type === "epoch") {
          const nets = new Map<string, bigint>();
          for (const n of e.nets) {
            const id = ownerToId.get(n.member.toLowerCase());
            if (id) nets.set(id, BigInt(n.net));
          }
          setSettle({ at: performance.now(), epoch: e.epoch, payments: e.payments, nets });
        }
      }),
    [subscribe, nodes, ownerToId],
  );

  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const t = performance.now();
      setNow(t);
      setWall(Date.now());
      setParticles((ps) => (ps.length && ps.some((p) => t - p.t0 > p.dur) ? ps.filter((p) => t - p.t0 <= p.dur) : ps));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  const agentState = (id: string): AgentState | undefined => state?.agents.find((a) => a.id === id);
  const settling = settle && now - settle.at < 3200 ? settle : null;
  const sp = settling ? (now - settling.at) / 3200 : 0;
  const epochMs = cfg.epochSeconds * 1000;
  const remaining = state ? Math.max(0, state.nextEpochAt - wall) : epochMs;
  const progress = 1 - Math.min(1, remaining / epochMs);
  const hubR = 54;
  const ringLen = 2 * Math.PI * (hubR + 9);
  const guestActive = (state?.pending ?? []).some((p) => ownerToId.get(p.payer.toLowerCase()) === "claude") ||
    particles.some((p) => p.from === "claude");

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="graph" role="img" aria-label="Live agent payment network">
      <defs>
        <radialGradient id="hubGlow">
          <stop offset="0%" stopColor="var(--mint)" stopOpacity="0.35" />
          <stop offset="100%" stopColor="var(--mint)" stopOpacity="0" />
        </radialGradient>
        <filter id="soft" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.4" />
        </filter>
      </defs>

      {/* orbit */}
      <circle cx={CX} cy={CY} r={R} fill="none" stroke="var(--line)" strokeDasharray="2 7" />

      {/* gross edges: thickness = pending (unsettled) volume on that pair */}
      {edges.map(([a, b]) => {
        const A = nodes.get(a)!;
        const B = nodes.get(b)!;
        const c = curve(A, B);
        const pend = pendingByEdge.get(`${a}>${b}`) ?? 0;
        const w = 1 + Math.min(7, pend * 60);
        const fade = settling ? Math.max(0, 1 - sp * 2.2) : 1;
        return (
          <path
            key={`${a}>${b}`}
            d={`M${A.x},${A.y} Q${c.cx},${c.cy} ${B.x},${B.y}`}
            fill="none"
            stroke={A.cfg.color}
            strokeOpacity={(pend > 0 ? 0.42 : 0.1) * fade}
            strokeWidth={w}
            strokeLinecap="round"
          />
        );
      })}

      {/* payment particles */}
      {particles.map((p) => {
        const A = nodes.get(p.from);
        const B = nodes.get(p.to);
        if (!A || !B) return null;
        const t = Math.min(1, (now - p.t0) / p.dur);
        const pos = at(A, curve(A, B), B, 1 - (1 - t) * (1 - t));
        return (
          <g key={p.id}>
            <circle cx={pos.x} cy={pos.y} r={5} fill={p.color} opacity={0.35} filter="url(#soft)" />
            <circle cx={pos.x} cy={pos.y} r={2.4} fill={p.color} />
          </g>
        );
      })}

      {/* netting: everything collapses into the hub, only nets come back out */}
      {settling &&
        [...nodes.entries()].map(([id, n]) => {
          const net = settling.nets.get(id);
          if (net === undefined) return null;
          const t = Math.min(1, sp * 1.6);
          const inbound = net < 0n;
          const p0 = inbound ? n : { x: CX, y: CY };
          const p1 = inbound ? { x: CX, y: CY } : n;
          const x = p0.x + (p1.x - p0.x) * t;
          const y = p0.y + (p1.y - p0.y) * t;
          return (
            <g key={`net-${id}`} opacity={1 - Math.max(0, sp - 0.75) * 4}>
              <line x1={p0.x} y1={p0.y} x2={x} y2={y} stroke={inbound ? "var(--coral)" : "var(--mint)"} strokeWidth={2.5} strokeOpacity={0.8} />
              <circle cx={x} cy={y} r={4} fill={inbound ? "var(--coral)" : "var(--mint)"} />
            </g>
          );
        })}

      {/* hub */}
      <circle cx={CX} cy={CY} r={hubR + 40} fill="url(#hubGlow)" opacity={settling ? 1 - sp : 0.35} />
      <circle cx={CX} cy={CY} r={hubR + 9} fill="none" stroke="var(--line)" strokeWidth={3} />
      <circle
        cx={CX}
        cy={CY}
        r={hubR + 9}
        fill="none"
        stroke="var(--mint)"
        strokeWidth={3}
        strokeDasharray={`${ringLen * progress} ${ringLen}`}
        transform={`rotate(-90 ${CX} ${CY})`}
        strokeLinecap="round"
      />
      <circle cx={CX} cy={CY} r={hubR} fill="var(--panel-2)" stroke="var(--line-strong)" />
      {settling ? (
        <>
          <text x={CX} y={CY - 12} className="hub-k">epoch {settling.epoch}</text>
          <text x={CX} y={CY + 10} className="hub-v">{settling.payments.toLocaleString()}</text>
          <text x={CX} y={CY + 28} className="hub-k">payments → 1 tx</text>
        </>
      ) : (
        <>
          <text x={CX} y={CY - 10} className="hub-title">ACH</text>
          <text x={CX} y={CY + 12} className="hub-k">settles in</text>
          <text x={CX} y={CY + 30} className="hub-v small">{Math.ceil(remaining / 1000)}s</text>
        </>
      )}

      {/* agents */}
      {[...nodes.entries()].map(([id, n]) => {
        if (id === GUEST.id && !guestActive) return null;
        const s = agentState(id);
        const bal = s ? Number(s.balance) / 1e6 : 0;
        const head = s ? Math.max(0, Number(s.headroom)) / 1e6 : 0;
        const r = id === GUEST.id ? 22 : 34;
        const frac = Math.max(0.04, Math.min(1, head / 2));
        const circ = 2 * Math.PI * (r + 5);
        const net = settling?.nets.get(id);
        const status = !s ? "" : s.sessionFrozen ? "FROZEN" : s.sessionRevoked ? "REVOKED" : s.sessionLive ? "" : "OFF";
        const labelBelow = n.y > CY + 10;
        return (
          <g key={id} className="agent-node">
            <circle cx={n.x} cy={n.y} r={r + 5} fill="none" stroke="var(--line)" strokeWidth={3} />
            <circle
              cx={n.x}
              cy={n.y}
              r={r + 5}
              fill="none"
              stroke={n.cfg.color}
              strokeWidth={3}
              strokeDasharray={`${circ * frac} ${circ}`}
              transform={`rotate(-90 ${n.x} ${n.y})`}
              strokeLinecap="round"
              opacity={0.9}
            />
            <circle cx={n.x} cy={n.y} r={r} fill="var(--panel-2)" stroke={status ? "var(--coral)" : n.cfg.color} strokeOpacity={status ? 0.9 : 0.5} />
            <text x={n.x} y={n.y - 2} className="node-name" fill={n.cfg.color}>
              {n.cfg.name}
            </text>
            <text x={n.x} y={n.y + 13} className="node-bal">
              {usd(Math.round(bal * 1e6), 3)}
            </text>
            <text x={n.x} y={labelBelow ? n.y + r + 22 : n.y - r - 14} className="node-role">
              {n.cfg.role}
            </text>
            {status && (
              <g>
                <rect x={n.x - 30} y={n.y + r - 4} width={60} height={16} rx={8} fill="var(--coral)" />
                <text x={n.x} y={n.y + r + 8} className="node-status">{status}</text>
              </g>
            )}
            {s && s.strikes > 0 && (
              <g>
                {Array.from({ length: 3 }).map((_, i) => (
                  <circle key={i} cx={n.x - 10 + i * 10} cy={n.y - r - (labelBelow ? 8 : 30)} r={3} fill={i < s.strikes ? "var(--coral)" : "var(--line-strong)"} />
                ))}
              </g>
            )}
            {net !== undefined && (
              <text
                x={n.x + (n.x >= CX ? r + 14 : -r - 14)}
                y={n.y + 4}
                className="node-net"
                textAnchor={n.x >= CX ? "start" : "end"}
                fill={net < 0n ? "var(--coral)" : "var(--mint)"}
                opacity={1 - Math.max(0, sp - 0.7) * 3.3}
              >
                {net >= 0n ? "+" : "−"}
                {usd((net < 0n ? -net : net).toString(), 4)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
