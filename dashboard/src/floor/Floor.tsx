import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { REASON_TEXT, action, adminToken, getJSON, setAdminToken, useEvents, usePoll, type Config, type FeedEvent, type State } from "../api";
import { Scene } from "../landing/Scene";
import { AGENTS, EXPLORER, fmt, useCountUp, type AgentId, type Listener } from "../landing/live";
import { AgentIcon, Arrow, Check, Cross, Glyph, Logo } from "../landing/Icons";
import { AgentDrawer, EpochDrawer, type DrawerTarget } from "./Drawers";

type Tab = "live" | "evidence";
const units = (s: string | number) => Number(s) / 1e6;
const META = new Map<string, { name: string; color: string; role: string }>([
  ...AGENTS.map((a) => [a.id, { name: a.name, color: a.color, role: a.role }] as const),
  ["claude", { name: "Claude", color: "#C2763B", role: "Guest via MCP" }],
]);
const meta = (id: string) => META.get(id) ?? { name: fmt.short(id), color: "#8a93a6", role: "" };
const isAgent = (x: string): x is AgentId => AGENTS.some((a) => a.id === x);

interface Toast {
  id: number;
  tone: "ok" | "bad" | "info";
  title: string;
  tx?: string;
}

export function Floor() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [offline, setOffline] = useState(false);
  const state = usePoll<State>("/api/state", 1000);
  const [tab, setTab] = useState<Tab>(() => (location.hash.slice(1) === "evidence" ? "evidence" : "live"));
  const [log, setLog] = useState<FeedEvent[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const listeners = useRef(new Set<Listener>());
  const balances = useRef(new Map<string, number[]>());
  const tid = useRef(0);
  const [drawer, setDrawer] = useState<DrawerTarget | null>(null);
  const closeDrawer = useCallback(() => setDrawer(null), []);
  const openEpoch = useCallback((epoch: number) => setDrawer({ kind: "epoch", epoch }), []);
  const openAgent = useCallback((id: string) => setDrawer({ kind: "agent", id }), []);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = () =>
      getJSON<Config>("/api/config")
        .then((c) => alive && setCfg(c))
        .catch(() => {
          if (!alive) return;
          setOffline(true);
          timer = setTimeout(load, 3000);
        });
    load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  // A short balance history per agent, for the sparklines.
  useEffect(() => {
    for (const a of state?.agents ?? []) {
      const h = balances.current.get(a.id) ?? [];
      h.push(units(a.balance));
      if (h.length > 90) h.shift();
      balances.current.set(a.id, h);
    }
  }, [state]);

  useEffect(() => {
    if (location.hash.slice(1) !== tab) window.history.replaceState(null, "", `#${tab}`);
  }, [tab]);

  const toast = useCallback((t: Omit<Toast, "id">) => {
    const id = tid.current++;
    setToasts((x) => [...x, { ...t, id }].slice(-4));
    setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), 6500);
  }, []);

  const connected = useEvents((e) => {
    if (e.type === "payment") {
      if (isAgent(e.from) && isAgent(e.to))
        for (const l of listeners.current) l.payment?.({ from: e.from, to: e.to, service: e.service, amount: units(e.amount) });
      return;
    }
    if (e.type === "epoch")
      for (const l of listeners.current)
        l.epoch?.({ epoch: e.epoch, payments: e.payments, vouchers: e.vouchers, gross: units(e.gross), net: units(e.netMoved), gas: Number(e.gasUsed), txHash: e.txHash });
    if (Date.now() - e.at < 8000) {
      if (e.type === "onchain") toast({ tone: "ok", title: e.label, tx: e.txHash });
      if (e.type === "notice" && e.level === "attack") toast({ tone: "bad", title: e.message });
    }
    setLog((l) => [e, ...l].slice(0, 120));
  });

  const listen = useCallback((l: Listener) => {
    listeners.current.add(l);
    return () => void listeners.current.delete(l);
  }, []);

  if (!cfg)
    return (
      <div className="fl-boot">
        <Logo size={40} />
        <p role="status">{offline ? "The clearing node is asleep. Retrying…" : "Connecting to the clearing node…"}</p>
        <span className="fl-boot-bar" />
        {offline && (
          <div className="fl-boot-alt">
            <span>Meanwhile, the settlements already on Aevum stay checkable:</span>
            <a href={`https://explorer-test.qday.info/address/0x3a683e4fc5e305475cbd724b5df5abcd74da7daa`} target="_blank" rel="noreferrer">
              ClearingHouse on the explorer
            </a>
            <a href="/docs">Docs</a>
            <a href="/">Overview</a>
          </div>
        )}
      </div>
    );

  return (
    <div className="fl">
      <Header cfg={cfg} state={state} connected={connected} tab={tab} setTab={setTab} />
      {tab === "live" ? (
        <main className="fl-grid">
          <NetworkCard cfg={cfg} state={state} listen={listen} />
          <NettedCard state={state} />
          <GasCard cfg={cfg} state={state} />
          <EpochBars cfg={cfg} state={state} onOpen={openEpoch} />
          <ClockCard cfg={cfg} state={state} />
          <FlowMatrix state={state} />
          <AgentsStrip state={state} history={balances.current} onOpen={openAgent} />
          <Activity log={log} state={state} onEpoch={openEpoch} />
        </main>
      ) : (
        <EvidenceView cfg={cfg} state={state} log={log} />
      )}
      <Dock cfg={cfg} state={state} toast={toast} />
      {drawer?.kind === "epoch" && <EpochDrawer key={drawer.epoch} cfg={cfg} epoch={drawer.epoch} onClose={closeDrawer} />}
      {drawer?.kind === "agent" && <AgentDrawer key={drawer.id} cfg={cfg} id={drawer.id} onClose={closeDrawer} onEpoch={openEpoch} />}
      <div className="fl-toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`fl-toast ${t.tone}`}>
            <span className="fl-toast-i">{t.tone === "bad" ? <Cross size={12} /> : <Check size={12} />}</span>
            <span className="fl-toast-t">{t.title}</span>
            {t.tx && (
              <a href={`${EXPLORER}/tx/${t.tx}`} target="_blank" rel="noreferrer" className="mono">
                {fmt.short(t.tx)} <Arrow size={10} />
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ───────────────────────── header ───────────────────────── */

function Header({ cfg, state, connected, tab, setTab }: { cfg: Config; state: State | null; connected: boolean; tab: Tab; setTab: (t: Tab) => void }) {
  return (
    <header className="fl-top">
      <h1 className="sr-only">Aevum Clearing House: live clearing floor</h1>
      <a className="fl-brand" href="/" title="Overview">
        <Logo size={30} />
        <span>
          Clearing <em>floor</em>
        </span>
      </a>
      <nav className="fl-tabs" aria-label="Views">
        {(["live", "evidence"] as const).map((t) => (
          <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
            {t === "live" ? "Live" : "Evidence"}
          </button>
        ))}
      </nav>
      <div className="fl-top-r">
        <span className={`fl-net ${connected ? "on" : ""}`} title={`chain ${cfg.chainId}`}>
          <i />
          {cfg.network === "aevum" ? "Aevum testnet" : "Local fork"}
        </span>
        <span className={`fl-run ${state?.running ? "on" : ""}`}>{state?.running ? "Trading" : "Idle"}</span>
        <a className="fl-icon-btn" href="/" aria-label="Overview">
          <Glyph name="home" size={17} />
        </a>
      </div>
    </header>
  );
}

/* ───────────────────────── cards ───────────────────────── */

function Card({ className = "", title, aside, children }: { className?: string; title?: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className={`fl-card ${className}`}>
      {(title || aside) && (
        <div className="fl-card-h">
          {title && <h2>{title}</h2>}
          {aside}
        </div>
      )}
      {children}
    </section>
  );
}

function NetworkCard({ cfg, state, listen }: { cfg: Config; state: State | null; listen: (l: Listener) => () => void }) {
  const live = { online: true, epochSeconds: cfg.epochSeconds, nextEpochAt: state?.running ? state.nextEpochAt : null };
  return (
    <Card className="fl-network" title="Network" aside={<span className="fl-chip">{state?.agents.length ?? 6} agents · 1 hub</span>}>
      <div className="fl-scene">
        <Scene live={live} listen={listen} chrome={false} />
      </div>
    </Card>
  );
}

function NettedCard({ state }: { state: State | null }) {
  const gross = units(state?.totals.gross ?? 0);
  const net = units(state?.totals.netMoved ?? 0);
  const kept = gross > 0 ? 1 - net / gross : 0;
  const pct = useCountUp(kept * 100);
  const R = 74;
  const C = Math.PI * R; // half circle
  return (
    <Card className="fl-netted">
      <div className="fl-netted-glow" aria-hidden />
      <span className="fl-k light">Never moved</span>
      <svg viewBox="0 0 180 104" className="fl-gauge" aria-hidden>
        <path d={`M16 94 A${R} ${R} 0 0 1 164 94`} className="g-track" pathLength={C} />
        <path d={`M16 94 A${R} ${R} 0 0 1 164 94`} className="g-fill" strokeDasharray={`${kept * C} ${C}`} />
      </svg>
      <div className="fl-netted-v">
        {pct.toFixed(1)}
        <small>%</small>
      </div>
      <div className="fl-split">
        <div>
          <span>Traded</span>
          <b className="mono">{fmt.usd(gross, 2)}</b>
        </div>
        <div>
          <span>Moved</span>
          <b className="mono">{fmt.usd(net, 2)}</b>
        </div>
      </div>
    </Card>
  );
}

function GasCard({ cfg, state }: { cfg: Config; state: State | null }) {
  // Compare gas with the payments of the same epochs (the node knows receipts for recent epochs only).
  const payments = Number(state?.totals.gasPayments ?? state?.totals.payments ?? 0);
  const gas = Number(state?.totals.gasUsed ?? 0);
  const perCall = payments * Number(cfg.perCallGas);
  const mult = gas > 0 ? perCall / gas : 0;
  const shown = useCountUp(mult);
  const DOTS = 120;
  const blue = mult > 0 ? Math.max(1, Math.round(DOTS / mult)) : 0;
  return (
    <Card className="fl-gas" title="Gas">
      <div className="fl-dots" role="img" aria-label={`${Math.round(mult)} times less gas than paying per call`}>
        {Array.from({ length: DOTS }, (_, i) => (
          <i key={i} className={i < blue ? "on" : ""} style={{ animationDelay: `${(i % 12) * 18 + Math.floor(i / 12) * 24}ms` }} />
        ))}
      </div>
      <div className="fl-gas-v">
        <b>{Math.round(shown)}×</b>
        <span>
          less than
          <br />
          per-call
        </span>
      </div>
      <div className="fl-legend">
        <span>
          <i className="on" /> ACH {fmt.compact(gas)}
        </span>
        <span>
          <i /> per call {fmt.compact(perCall)}
        </span>
      </div>
    </Card>
  );
}

function EpochBars({ cfg, state, onOpen }: { cfg: Config; state: State | null; onOpen: (epoch: number) => void }) {
  const rows = (state?.epochs ?? []).slice(-28);
  const max = Math.max(...rows.map((r) => r.payments), 1);
  const total = useCountUp(Number(state?.totals.payments ?? 0));
  const [hover, setHover] = useState<number | null>(null);
  const h = hover !== null ? rows[hover] : rows[rows.length - 1];
  return (
    <Card className="fl-epochs" title="Payments per settlement" aside={<span className="fl-chip">{state?.totals.epochs ?? 0} tx</span>}>
      <div className="fl-big mono">{fmt.int(total)}</div>
      <div className="fl-bars" onMouseLeave={() => setHover(null)}>
        {rows.length === 0 && <div className="fl-empty">First settlement in under {cfg.epochSeconds}s</div>}
        {rows.map((r, i) => {
          const g = units(r.gross);
          const n = units(r.netMoved);
          const active = hover === i || (hover === null && i === rows.length - 1);
          return (
            <button
              key={r.txHash}
              type="button"
              className={`fl-bar ${active ? "on" : ""}`}
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onClick={() => onOpen(r.epoch)}
              style={{ ["--h" as string]: `${Math.max(4, (r.payments / max) * 100)}%`, ["--net" as string]: `${g > 0 ? (n / g) * 100 : 0}%` }}
              aria-label={`Epoch ${r.epoch}: ${r.payments} payments. Open details`}
            >
              <span />
            </button>
          );
        })}
        {h && (
          <div
            className="fl-tip"
            style={{
              left: `${(((hover ?? rows.length - 1) + 0.5) / rows.length) * 100}%`,
              transform: `translateX(-${Math.round(10 + (((hover ?? rows.length - 1) + 0.5) / rows.length) * 80)}%)`,
            }}
          >
            <b>#{h.epoch}</b> {fmt.int(h.payments)} <Arrow dir="e" size={10} /> 1 tx <span className="fl-tip-h">· open</span>
          </div>
        )}
      </div>
    </Card>
  );
}

function ClockCard({ cfg, state }: { cfg: Config; state: State | null }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(id);
  }, []);
  const period = cfg.epochSeconds * 1000;
  const held = !!state?.gasHeld;
  const ticking = !!state?.running && !held;
  const left = ticking ? Math.max(0, state!.nextEpochAt - now) : period;
  const k = 1 - left / period;
  const pending = (state?.pending ?? []).reduce((s, p) => s + Number(p.calls), 0);
  const pairs = state?.pending.length ?? 0;
  const R = 62;
  const C = 2 * Math.PI * R;
  return (
    <Card
      className={`fl-clock ${held ? "held" : ""}`}
      title="Next settlement"
      aside={
        held ? (
          <span className="fl-chip warn" title={`Keeper gas ${state?.keeperBalance ? (Number(state.keeperBalance) / 1e18).toFixed(3) : "?"} tQDAY. Payments still clear off-chain.`}>
            Paused · low gas
          </span>
        ) : undefined
      }
    >
      <div className="fl-ring">
        <svg viewBox="0 0 160 160" aria-hidden>
          <circle cx="80" cy="80" r={R} className="r-track" />
          <circle cx="80" cy="80" r={R} className="r-fill" strokeDasharray={`${k * C} ${C}`} transform="rotate(-90 80 80)" />
          {Array.from({ length: 60 }, (_, i) => {
            const a = (i / 60) * Math.PI * 2;
            return <line key={i} x1={80 + Math.sin(a) * 74} y1={80 - Math.cos(a) * 74} x2={80 + Math.sin(a) * (i % 5 ? 71 : 68)} y2={80 - Math.cos(a) * (i % 5 ? 71 : 68)} className="r-tick" />;
          })}
        </svg>
        <div className="fl-ring-c">
          <b className="mono">{ticking ? Math.ceil(left / 1000) : "–"}</b>
          <span>{held ? "held" : "sec"}</span>
        </div>
      </div>
      <div className="fl-funnel">
        <span>
          <b className="mono">{fmt.int(pending)}</b>
          <i>payments</i>
        </span>
        <Arrow dir="e" size={12} />
        <span>
          <b className="mono">{pairs}</b>
          <i>vouchers</i>
        </span>
        <Arrow dir="e" size={12} />
        <span className="hi">
          <b className="mono">1</b>
          <i>tx</i>
        </span>
      </div>
    </Card>
  );
}

function FlowMatrix({ state }: { state: State | null }) {
  const ids = AGENTS.map((a) => a.id);
  const byOwner = new Map((state?.agents ?? []).map((a) => [a.owner.toLowerCase(), a.id]));
  const cell = new Map<string, number>();
  let max = 0;
  for (const p of state?.pending ?? []) {
    const a = byOwner.get(p.payer.toLowerCase()) ?? p.payer;
    const b = byOwner.get(p.payee.toLowerCase()) ?? p.payee;
    const v = units(p.amount);
    cell.set(`${a}>${b}`, v);
    max = Math.max(max, v);
  }
  return (
    <Card className="fl-matrix" title="Who owes whom" aside={<span className="fl-chip">this epoch</span>}>
      <div className="fl-mx" style={{ gridTemplateColumns: `28px repeat(${ids.length}, minmax(0, 1fr))` }}>
        <span />
        {ids.map((id) => (
          <span key={id} className="fl-mx-h" style={{ color: meta(id).color }} title={`paid to ${meta(id).name}`}>
            <AgentIcon id={id} size={15} />
          </span>
        ))}
        {ids.map((r) => (
          <Row key={r} r={r} ids={ids} cell={cell} max={max} />
        ))}
      </div>
    </Card>
  );
}

function Row({ r, ids, cell, max }: { r: AgentId; ids: AgentId[]; cell: Map<string, number>; max: number }) {
  return (
    <>
      <span className="fl-mx-h" style={{ color: meta(r).color }} title={`paid by ${meta(r).name}`}>
        <AgentIcon id={r} size={15} />
      </span>
      {ids.map((c) => {
        const v = cell.get(`${r}>${c}`) ?? 0;
        const k = max > 0 ? v / max : 0;
        return (
          <span
            key={c}
            className={`fl-mx-c ${r === c ? "self" : ""}`}
            style={{ ["--k" as string]: k.toFixed(3) }}
            title={r === c ? "" : `${meta(r).name} → ${meta(c).name}: ${v.toFixed(3)} tUSD8`}
          />
        );
      })}
    </>
  );
}

function Spark({ data, color }: { data: number[]; color: string }) {
  if (data.length < 2) return <svg className="fl-spark" viewBox="0 0 100 28" />;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = max - min || 1;
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * 100},${26 - ((v - min) / span) * 22}`).join(" ");
  return (
    <svg className="fl-spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden>
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      <polyline points={`0,28 ${pts} 100,28`} fill={color} opacity=".08" stroke="none" />
    </svg>
  );
}

function AgentsStrip({ state, history, onOpen }: { state: State | null; history: Map<string, number[]>; onOpen: (id: string) => void }) {
  return (
    <section className="fl-agents" aria-label="Agents">
      {(state?.agents ?? []).map((a) => {
        const m = meta(a.id);
        const bal = units(a.balance);
        const net = units(a.pendingIn) - units(a.pendingOut);
        const status = a.sessionFrozen ? "frozen" : a.sessionRevoked ? "revoked" : a.sessionLive ? "live" : "off";
        const used = 25 - units(a.sessionRemaining);
        return (
          <div
            key={a.id}
            className={`fl-agent ${status}`}
            style={{ ["--c" as string]: m.color }}
            role="button"
            tabIndex={0}
            aria-label={`${m.name}: open details`}
            onClick={() => onOpen(a.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpen(a.id);
              }
            }}
          >
            <div className="fl-agent-top">
              <span className="fl-agent-i">
                <AgentIcon id={isAgent(a.id) || a.id === "claude" ? (a.id as AgentId) : "claude"} size={18} />
              </span>
              <span className="fl-agent-n">{m.name}</span>
              <span className={`fl-pill ${status}`}>{status}</span>
            </div>
            <div className="fl-agent-bal mono">{bal.toFixed(3)}</div>
            <Spark data={history.get(a.id) ?? []} color={m.color} />
            <div className="fl-agent-net">
              <span className="fl-net-track">
                <span className={net >= 0 ? "pos" : "neg"} style={{ width: `${Math.min(50, Math.abs(net) * 900)}%` }} />
              </span>
              <span className={`mono ${net >= 0 ? "pos" : "neg"}`}>
                {net >= 0 ? "+" : ""}
                {net.toFixed(3)}
              </span>
            </div>
            <div className="fl-agent-foot">
              <span className="fl-budget" title="hourly budget used">
                <span style={{ width: `${Math.min(100, Math.max(0, (used / 25) * 100))}%` }} />
              </span>
              <span className="fl-strikes" title={`${a.strikes} strikes`}>
                {[0, 1, 2].map((i) => (
                  <i key={i} className={i < a.strikes ? "hit" : ""} />
                ))}
              </span>
            </div>
          </div>
        );
      })}
    </section>
  );
}

function Activity({ log, state, onEpoch }: { log: FeedEvent[]; state: State | null; onEpoch: (epoch: number) => void }) {
  const rows = useMemo(() => {
    // Live events, plus settlements from before this page opened.
    const seen = new Set(log.flatMap((e) => (e.type === "epoch" ? [e.epoch] : [])));
    const past: FeedEvent[] = (state?.epochs ?? [])
      .filter((e) => !seen.has(e.epoch))
      .map((e) => ({ type: "epoch", at: e.at, epoch: e.epoch, txHash: e.txHash, blockNumber: e.blockNumber, vouchers: e.vouchers, rejected: e.rejected, members: 0, payments: e.payments, gross: e.gross, netMoved: e.netMoved, gasUsed: e.gasUsed }) as FeedEvent);
    const all = [...log, ...past].sort((a, b) => b.at - a.at);
    const out: { e: FeedEvent; n: number }[] = [];
    for (const e of all) {
      if (e.type === "payment") continue;
      const prev = out[out.length - 1];
      if (prev && e.type === "refused" && prev.e.type === "refused" && prev.e.from === e.from && prev.e.reason === e.reason) prev.n++;
      else out.push({ e, n: 1 });
    }
    return out.slice(0, 8);
  }, [log, state?.epochs]);
  return (
    <Card className="fl-activity" title="Activity">
      <ol className="fl-feed">
        {rows.length === 0 && <li className="fl-empty">Settlements and refusals appear here</li>}
        {rows.map(({ e, n }, i) => (
          <li key={`${e.at}-${i}`} className={`fl-ev ${e.type} ${e.type === "notice" ? e.level : ""}`}>
            <span className="fl-ev-i">{e.type === "refused" || (e.type === "notice" && e.level !== "info") || e.type === "epoch-failed" ? <Cross size={11} /> : <Check size={11} />}</span>
            <span className="fl-ev-t">
              {e.type === "epoch" && (
                <button type="button" className="fl-ev-open" onClick={() => onEpoch(e.epoch)}>
                  Epoch {e.epoch} <b className="mono">{fmt.int(e.payments)}</b> <Arrow dir="e" size={10} /> 1 tx
                </button>
              )}
              {e.type === "refused" && (
                <>
                  {meta(e.from).name} <Arrow dir="e" size={10} /> {meta(e.to).name}: {REASON_TEXT[e.reason] ?? e.reason}
                  {n > 1 && <span className="fl-x">×{n}</span>}
                </>
              )}
              {e.type === "onchain" && e.label}
              {e.type === "notice" && e.message}
              {e.type === "epoch-failed" && "Settlement retrying"}
            </span>
            {(e.type === "epoch" || e.type === "onchain") && (
              <a href={`${EXPLORER}/tx/${e.txHash}`} target="_blank" rel="noreferrer" className="fl-ev-a" aria-label="Open transaction">
                <Arrow size={11} />
              </a>
            )}
            <time>{new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
          </li>
        ))}
      </ol>
    </Card>
  );
}

/* ───────────────────────── owner dock ───────────────────────── */

function Dock({ cfg, state, toast }: { cfg: Config; state: State | null; toast: (t: Omit<Toast, "id">) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<null | { label: string; path: string }>(null);
  const [token, setToken] = useState("");

  const run = async (label: string, path: string) => {
    if (cfg.adminRequired && !adminToken()) {
      setAsking({ label, path });
      return;
    }
    setBusy(label);
    const r = await action(path);
    setBusy(null);
    if (!r.ok) {
      if (r.error?.includes("admin")) {
        setAdminToken("");
        setAsking({ label, path });
      } else toast({ tone: "bad", title: r.error ?? `${label} failed` });
    } else if (!path.includes("attack")) toast({ tone: "info", title: label });
  };

  const revoked = (state?.agents ?? []).filter((a) => !a.sessionLive && isAgent(a.id));
  const items: { key: string; label: string; icon: string; path: string; tone?: "danger" | "primary" }[] = [
    state?.running
      ? { key: "pause", label: "Pause", icon: "pause", path: "/api/demo/stop" }
      : { key: "run", label: "Run economy", icon: "play", path: "/api/demo/start", tone: "primary" },
    { key: "settle", label: "Settle now", icon: "settle", path: "/api/demo/settle" },
    { key: "inject", label: "Prompt injection", icon: "inject", path: "/api/demo/attack/injection", tone: "danger" },
    { key: "rogue", label: "Runaway agent", icon: "rogue", path: "/api/demo/attack/runaway", tone: "danger" },
    { key: "delegate", label: "Delegate budget", icon: "delegate", path: "/api/demo/delegate" },
    { key: "revoke", label: "Revoke Précis", icon: "revoke", path: "/api/demo/revoke/precis" },
    { key: "kill", label: "Kill Forge", icon: "kill", path: "/api/demo/revoke/forge?immediate=1", tone: "danger" },
    ...revoked.map((a) => ({ key: `re-${a.id}`, label: `New key for ${meta(a.id).name}`, icon: "restore", path: `/api/demo/regrant/${a.id}` })),
  ];

  return (
    <>
      <aside aria-label="Owner controls">
      <div className="fl-dock" role="toolbar" aria-label="Owner actions">
        {items.map((it, i) => (
          <span key={it.key} className="fl-dock-slot">
            {(i === 2 || i === 4) && <span className="fl-dock-sep" />}
            <button className={`fl-dock-b ${it.tone ?? ""} ${busy === it.label ? "busy" : ""}`} disabled={busy !== null} onClick={() => run(it.label, it.path)} aria-label={it.label}>
              <Glyph name={it.icon} size={18} />
              <span className="fl-dock-tip">{it.label}</span>
            </button>
          </span>
        ))}
        <span className="fl-dock-sep" />
        <div className="fl-speed" role="group" aria-label="Speed">
          {[1, 2, 4].map((x) => (
            <button key={x} className={state?.speed === x ? "on" : ""} onClick={() => run(`Speed ${x}×`, `/api/demo/speed/${x}`)}>
              {x}×
            </button>
          ))}
        </div>
      </div>
      </aside>
      {asking && (
        <div className="fl-modal" role="dialog" aria-label="Owner token" onClick={() => setAsking(null)}>
          <form
            className="fl-modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              if (!token) return;
              setAdminToken(token);
              const a = asking;
              setAsking(null);
              setToken("");
              void run(a.label, a.path);
            }}
          >
            <span className="fl-modal-i">
              <Glyph name="token" size={20} />
            </span>
            <h3>Owner controls</h3>
            <p>These send real transactions from the demo's keeper. Enter the owner token to use them.</p>
            <input autoFocus type="password" placeholder="Owner token" value={token} onChange={(e) => setToken(e.target.value)} />
            <div className="fl-modal-a">
              <button type="button" className="fl-btn" onClick={() => setAsking(null)}>
                Cancel
              </button>
              <button type="submit" className="fl-btn primary">
                Continue
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

/* ───────────────────────── evidence ───────────────────────── */

type Verify = { ok: boolean; block?: number; gas?: number; error?: string } | "busy";

function EvidenceView({ cfg, state, log }: { cfg: Config; state: State | null; log: FeedEvent[] }) {
  const [checks, setChecks] = useState<Record<string, Verify>>({});
  const rows = useMemo(() => {
    const r = [
      ...[...(state?.epochs ?? [])].reverse().map((e) => ({ kind: "epoch", label: `Epoch ${e.epoch} · ${fmt.int(e.payments)} payments`, hash: e.txHash })),
      ...log.flatMap((e) => (e.type === "onchain" ? [{ kind: "action", label: e.label, hash: e.txHash }] : [])),
      ...cfg.setupTxs.map((t) => ({ kind: "setup", label: t.label, hash: t.hash })),
    ];
    const seen = new Set<string>();
    return r.filter((x) => (seen.has(x.hash) ? false : (seen.add(x.hash), true)));
  }, [state?.epochs, log, cfg.setupTxs]);

  const verify = async (hash: string) => {
    setChecks((c) => ({ ...c, [hash]: "busy" }));
    try {
      const r = await fetch(cfg.rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] }),
      });
      const j = (await r.json()) as { result?: { status: string; blockNumber: string; gasUsed: string } };
      if (!j.result) throw new Error("not found");
      setChecks((c) => ({ ...c, [hash]: { ok: j.result!.status === "0x1", block: Number(j.result!.blockNumber), gas: Number(j.result!.gasUsed) } }));
    } catch (e) {
      setChecks((c) => ({ ...c, [hash]: { ok: false, error: (e as Error).message } }));
    }
  };
  const done = Object.values(checks).filter((c) => c !== "busy" && c.ok).length;

  return (
    <main className="fl-evidence">
      <section className="fl-card fl-ev-head">
        <div>
          <h2>Every transaction, re-read from the chain</h2>
          <p>Your browser asks {cfg.network === "aevum" ? "rpc-test.qday.info" : "the RPC"} for each receipt. Nothing here comes from our node.</p>
        </div>
        <div className="fl-ev-score">
          <svg viewBox="0 0 44 44" aria-hidden>
            <circle cx="22" cy="22" r="18" className="r-track" />
            <circle cx="22" cy="22" r="18" className="r-fill" strokeDasharray={`${(done / Math.max(rows.length, 1)) * 113} 113`} transform="rotate(-90 22 22)" />
          </svg>
          <span className="mono">
            {done}/{rows.length}
          </span>
        </div>
        <button
          className="fl-btn primary"
          onClick={async () => {
            for (const r of rows) await verify(r.hash);
          }}
        >
          Verify all
        </button>
      </section>
      <section className="fl-card fl-tx-list">
        {rows.map((r) => {
          const c = checks[r.hash];
          return (
            <div key={r.hash} className="fl-tx">
              <span className={`fl-kind ${r.kind}`}>{r.kind}</span>
              <span className="fl-tx-l">{r.label}</span>
              <a className="mono fl-tx-h" href={`${EXPLORER}/tx/${r.hash}`} target="_blank" rel="noreferrer">
                {fmt.short(r.hash)} <Arrow size={10} />
              </a>
              <span className="fl-tx-s">
                {!c && (
                  <button className="fl-chip-btn" onClick={() => verify(r.hash)}>
                    Verify
                  </button>
                )}
                {c === "busy" && <span className="spin" />}
                {c && c !== "busy" && (c.ok ? <span className="fl-ok"><Check size={11} /> #{fmt.int(c.block ?? 0)}</span> : <span className="fl-bad">{c.error ?? "reverted"}</span>)}
              </span>
            </div>
          );
        })}
      </section>
    </main>
  );
}
