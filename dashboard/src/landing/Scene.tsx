import { useEffect, useMemo, useRef, useState } from "react";
import { AGENTS, EXPLORER, fmt, type AgentId, type Listener, type Live, type SceneEpoch, type ScenePayment } from "./live";
import { AgentIcon, Arrow } from "./Icons";

/*
 * The hero: an isometric clearing floor. Each dot is one real x402 payment (from the live node),
 * travelling payer → hub → payee. When an epoch settles, the hub pulses and a receipt card with
 * the real Aevum transaction floats in on the right.
 */

const W = 1160;
const H = 600;
const OX = W / 2;
const OY = 318;
const RADIUS = 255; // plane units
const TILE = 74;
const DEPTH = 13;
const POOL = 64;
const TRAVEL_MS = 1500;

const iso = (x: number, y: number) => ({ x: OX + (x - y) * 0.866, y: OY + (x + y) * 0.5 });

// Agents sit on a circle in the plane, offset so no tile hides behind the hub.
const PLACED = AGENTS.map((a, i) => {
  const ang = (i / AGENTS.length) * Math.PI * 2 - Math.PI * 0.75 + Math.PI / 6;
  const px = Math.cos(ang) * RADIUS;
  const py = Math.sin(ang) * RADIUS;
  return { ...a, px, py, s: iso(px, py) };
});
const BY_ID = new Map(PLACED.map((a) => [a.id, a]));
const HUB = iso(0, 0);

function rhombus(px: number, py: number, half: number, dy = 0) {
  return [iso(px - half, py - half), iso(px + half, py - half), iso(px + half, py + half), iso(px - half, py + half)]
    .map((p) => `${p.x},${p.y + dy}`)
    .join(" ");
}

interface Flight {
  from: AgentId;
  to: AgentId;
  t0: number;
  color: string;
  counted: boolean;
}

interface Receipt extends SceneEpoch {
  key: number;
}

export function Scene({ live, listen, chrome = true }: { live: Pick<Live, "online" | "epochSeconds" | "nextEpochAt">; listen: (l: Listener) => () => void; chrome?: boolean }) {
  const wrap = useRef<HTMLDivElement>(null);
  const dots = useRef<(SVGCircleElement | null)[]>([]);
  const flights = useRef<Flight[]>([]);
  const visible = useRef(true);
  const [inEpoch, setInEpoch] = useState(0);
  const [pulse, setPulse] = useState(0);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [ticker, setTicker] = useState<(ScenePayment & { key: number })[]>([]);
  const [active, setActive] = useState<Record<string, number>>({});
  const [now, setNow] = useState(Date.now());
  const seq = useRef(0);
  const simCycle = useRef(Date.now());
  const reduced = useMemo(() => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches, []);

  // Stream in payments and epochs.
  useEffect(
    () =>
      listen({
        payment: (p) => {
          if (!visible.current) return;
          if (flights.current.length < POOL) {
            flights.current.push({ from: p.from, to: p.to, t0: performance.now(), color: BY_ID.get(p.from)!.color, counted: false });
          } else setInEpoch((n) => n + 1); // too many in flight: still count it
          if (Math.random() < 0.35) setTicker((t) => [{ ...p, key: seq.current++ }, ...t].slice(0, 4));
        },
        epoch: (e) => {
          setPulse((n) => n + 1);
          setInEpoch(0);
          simCycle.current = Date.now();
          setReceipts((r) => [{ ...e, key: seq.current++ }, ...r].slice(0, 3));
        },
      }),
    [listen],
  );

  // Pause the animation while the hero is off screen.
  useEffect(() => {
    const el = wrap.current;
    if (!el || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver(([e]) => (visible.current = e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Clock for the countdown.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);

  // Move the dots.
  useEffect(() => {
    let raf = 0;
    const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const frame = (t: number) => {
      const list = flights.current;
      const glow: Record<string, number> = {};
      for (let i = 0; i < POOL; i++) {
        const el = dots.current[i];
        if (!el) continue;
        const f = list[i];
        if (!f) {
          el.setAttribute("opacity", "0");
          continue;
        }
        const k = Math.min(1, (t - f.t0) / (reduced ? 1 : TRAVEL_MS));
        const a = BY_ID.get(f.from)!.s;
        const b = BY_ID.get(f.to)!.s;
        let x: number;
        let y: number;
        if (k < 0.5) {
          const e = ease(k * 2);
          x = a.x + (HUB.x - a.x) * e;
          y = a.y - DEPTH + (HUB.y - 18 - (a.y - DEPTH)) * e;
        } else {
          if (!f.counted) {
            f.counted = true;
            setInEpoch((n) => n + 1);
          }
          const e = ease((k - 0.5) * 2);
          x = HUB.x + (b.x - HUB.x) * e;
          y = HUB.y - 18 + (b.y - DEPTH - (HUB.y - 18)) * e;
          glow[f.to] = t;
        }
        glow[f.from] = glow[f.from] ?? t;
        el.setAttribute("cx", x.toFixed(1));
        el.setAttribute("cy", y.toFixed(1));
        el.setAttribute("fill", f.color);
        el.setAttribute("opacity", k > 0.94 ? String((1 - k) / 0.06) : "1");
      }
      flights.current = list.filter((f) => t - f.t0 < TRAVEL_MS);
      if (Object.keys(glow).length) setActive((g) => ({ ...g, ...glow }));
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [reduced]);

  // Pointer parallax.
  const onMove = (e: React.PointerEvent) => {
    const el = wrap.current;
    if (!el || reduced) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty("--px", ((e.clientX - r.left) / r.width - 0.5).toFixed(3));
    el.style.setProperty("--py", ((e.clientY - r.top) / r.height - 0.5).toFixed(3));
  };
  const onLeave = () => {
    wrap.current?.style.setProperty("--px", "0");
    wrap.current?.style.setProperty("--py", "0");
  };

  const period = (live.online ? live.epochSeconds : 12) * 1000;
  const left = live.online && live.nextEpochAt ? Math.max(0, live.nextEpochAt - now) : Math.max(0, period - ((now - simCycle.current) % period));
  const progress = 1 - left / period;
  const tNow = performance.now();

  return (
    <div className="scene" ref={wrap} onPointerMove={onMove} onPointerLeave={onLeave}>
      <div className="scene-inner">
        <svg viewBox={`0 0 ${W} ${H}`} className="scene-svg" role="img" aria-label="Six agents paying each other through the clearing hub">
          <defs>
            <radialGradient id="floor-fade" cx="50%" cy="54%" r="55%">
              <stop offset="0" stopColor="#fff" stopOpacity="1" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </radialGradient>
            <mask id="floor-mask">
              <rect width={W} height={H} fill="url(#floor-fade)" />
            </mask>
            <linearGradient id="hub-top" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#FFFFFF" />
              <stop offset="1" stopColor="#E3EBFF" />
            </linearGradient>
            <linearGradient id="hub-side" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="#B7C9FF" />
              <stop offset=".5" stopColor="#7C9DFF" />
              <stop offset="1" stopColor="#3E6BF5" />
            </linearGradient>
            <radialGradient id="hub-core" cx="40%" cy="35%" r="70%">
              <stop offset="0" stopColor="#8FB0FF" />
              <stop offset="1" stopColor="#2552E6" />
            </radialGradient>
            <linearGradient id="tile-top" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#FFFFFF" />
              <stop offset="1" stopColor="#EEF2FB" />
            </linearGradient>
            <filter id="soft" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="10" />
            </filter>
          </defs>

          {/* floor grid */}
          <g mask="url(#floor-mask)" className="grid">
            {Array.from({ length: 15 }, (_, i) => {
              const v = (i - 7) * 70;
              const a1 = iso(v, -490);
              const a2 = iso(v, 490);
              const b1 = iso(-490, v);
              const b2 = iso(490, v);
              return (
                <g key={i}>
                  <line x1={a1.x} y1={a1.y} x2={a2.x} y2={a2.y} />
                  <line x1={b1.x} y1={b1.y} x2={b2.x} y2={b2.y} />
                </g>
              );
            })}
          </g>

          {/* routes */}
          {PLACED.map((a) => {
            const hot = tNow - (active[a.id] ?? -1e9) < 700;
            return (
              <line
                key={a.id}
                className={`route ${hot ? "hot" : ""}`}
                x1={a.s.x}
                y1={a.s.y - DEPTH / 2}
                x2={HUB.x}
                y2={HUB.y - 6}
                style={{ ["--c" as string]: a.color }}
              />
            );
          })}

          {/* hub */}
          <g className="hub">
            <ellipse cx={HUB.x} cy={HUB.y + 26} rx={150} ry={64} fill="#2F6BFF" opacity=".14" filter="url(#soft)" />
            <path
              d={`M${HUB.x - 112} ${HUB.y - 10} v22 a112 64 0 0 0 224 0 v-22`}
              fill="url(#hub-side)"
            />
            <ellipse cx={HUB.x} cy={HUB.y - 10} rx={112} ry={64} fill="url(#hub-top)" stroke="#C9D6FF" />
            <ellipse cx={HUB.x} cy={HUB.y - 10} rx={84} ry={48} className="ring r1" />
            <ellipse cx={HUB.x} cy={HUB.y - 10} rx={58} ry={33} className="ring r2" />
            <ellipse key={pulse} cx={HUB.x} cy={HUB.y - 10} rx={112} ry={64} className={`pulse ${pulse ? "go" : ""}`} />
            <ellipse cx={HUB.x} cy={HUB.y - 12} rx={30} ry={17} fill="url(#hub-core)" />
            <ellipse cx={HUB.x - 8} cy={HUB.y - 17} rx={10} ry={4.5} fill="#fff" opacity=".55" />
            {/* countdown ring around the hub */}
            <ellipse
              cx={HUB.x}
              cy={HUB.y - 10}
              rx={100}
              ry={57}
              className="countdown"
              pathLength={1}
              strokeDasharray={`${progress.toFixed(4)} 1`}
            />
          </g>

          {/* agent tiles, back to front */}
          {[...PLACED]
            .sort((a, b) => a.s.y - b.s.y)
            .map((a) => {
              const hot = tNow - (active[a.id] ?? -1e9) < 600;
              const half = TILE / 2;
              const l = iso(a.px - half, a.py + half);
              const r = iso(a.px + half, a.py - half);
              const bot = iso(a.px + half, a.py + half);
              return (
                <g key={a.id} className={`tile ${hot ? "hot" : ""}`} style={{ ["--c" as string]: a.color }}>
                  <ellipse cx={a.s.x} cy={a.s.y + 22} rx={58} ry={22} fill="#1B2A55" opacity=".07" filter="url(#soft)" />
                  <polygon points={`${l.x},${l.y} ${bot.x},${bot.y} ${bot.x},${bot.y + DEPTH} ${l.x},${l.y + DEPTH}`} fill="#DCE3F3" />
                  <polygon points={`${bot.x},${bot.y} ${r.x},${r.y} ${r.x},${r.y + DEPTH} ${bot.x},${bot.y + DEPTH}`} fill="#C9D3EA" />
                  <polygon points={rhombus(a.px, a.py, half)} fill="url(#tile-top)" stroke="#E1E7F4" />
                  <polygon points={rhombus(a.px, a.py, half - 9)} className="tile-ring" />
                </g>
              );
            })}

          {/* payments in flight */}
          <g className="dots">
            {Array.from({ length: POOL }, (_, i) => (
              <circle key={i} ref={(el) => void (dots.current[i] = el)} r={4.2} opacity={0} />
            ))}
          </g>
        </svg>

        {/* upright agent badges, positioned over the SVG */}
        {PLACED.map((a) => {
          const hot = tNow - (active[a.id] ?? -1e9) < 600;
          return (
            <div
              key={a.id}
              className={`badge ${hot ? "hot" : ""}`}
              style={{ left: `${(a.s.x / W) * 100}%`, top: `${((a.s.y + 4) / H) * 100}%`, ["--c" as string]: a.color }}
            >
              <span className="badge-icon">
                <AgentIcon id={a.id} size={20} />
              </span>
              <span className="badge-name">{a.name}</span>
            </div>
          );
        })}

        {/* hub readout */}
        <div className="hub-card" style={{ left: `${(HUB.x / W) * 100}%`, top: `${((HUB.y - 132) / H) * 100}%` }}>
          <span className="hc-k">This epoch</span>
          <span className="hc-v">{fmt.int(inEpoch)}</span>
          <span className="hc-s">payments · settles in {Math.ceil(left / 1000)}s</span>
        </div>
      </div>

      {/* left: what just happened */}
      {chrome && <ol className="ticker-stack" aria-label="Latest payments">
        {ticker.map((p, i) => {
          const a = BY_ID.get(p.from)!;
          const b = BY_ID.get(p.to)!;
          return (
            <li key={p.key} className="tk" style={{ ["--i" as string]: i }}>
              <span className="tk-dot" style={{ background: a.color }} />
              <span>
                <b>{a.name}</b> paid <b>{b.name}</b>
              </span>
              <span className="tk-amt">{p.amount.toFixed(3)}</span>
            </li>
          );
        })}
      </ol>}

      {/* right: settlement receipts */}
      {chrome && <ol className="receipts" aria-label="Settlements">
        {receipts.map((r, i) => (
          <li key={r.key} className="receipt" style={{ ["--i" as string]: i }}>
            <div className="rc-top">
              <span className="rc-tag">Epoch {r.epoch}</span>
              <span className="rc-ok">settled</span>
            </div>
            <div className="rc-main">
              <b>{fmt.int(r.payments)}</b> payments <Arrow dir="e" size={12} /> <b>1</b> tx
            </div>
            <div className="rc-bar">
              <span style={{ width: `${Math.max(2, (r.net / Math.max(r.gross, 1e-9)) * 100)}%` }} />
            </div>
            <div className="rc-foot">
              <span>{r.gross > 0 ? `${Math.round((1 - r.net / r.gross) * 100)}% netted` : "netted"}</span>
              {r.txHash ? (
                <a href={`${EXPLORER}/tx/${r.txHash}`} target="_blank" rel="noreferrer">
                  {fmt.short(r.txHash)} <Arrow size={11} />
                </a>
              ) : (
                <span className="muted">simulation</span>
              )}
            </div>
          </li>
        ))}
      </ol>}
    </div>
  );
}
