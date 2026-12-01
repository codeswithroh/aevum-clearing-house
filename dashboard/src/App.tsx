import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  NODE_URL,
  REASON_TEXT,
  action,
  adminToken,
  compact,
  getJSON,
  setAdminToken,
  short,
  txLink,
  addrLink,
  usd,
  useEvents,
  usePoll,
  type Config,
  type FeedEvent,
  type State,
} from "./api";
import { Graph } from "./Graph";
import { Evidence } from "./Evidence";
import { HowItWorks } from "./HowItWorks";

type Tab = "live" | "evidence" | "how";

export function App() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const state = usePoll<State>("/api/state", 1000);
  const [tab, setTab] = useState<Tab>(() => (location.hash.slice(1) as Tab) || "live");
  const [log, setLog] = useState<FeedEvent[]>([]);
  const [ticker, setTicker] = useState<Extract<FeedEvent, { type: "payment" }>[]>([]);
  const subs = useRef(new Set<(e: FeedEvent) => void>());
  const subscribe = useCallback((fn: (e: FeedEvent) => void) => {
    subs.current.add(fn);
    return () => void subs.current.delete(fn);
  }, []);

  const [offline, setOffline] = useState(false);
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
  useEffect(() => {
    location.hash = tab;
  }, [tab]);

  const connected = useEvents((e) => {
    for (const fn of subs.current) fn(e);
    if (e.type === "payment") setTicker((t) => [e, ...t].slice(0, 14));
    else setLog((l) => [e, ...l].slice(0, 80));
  });

  if (!cfg)
    return (
      <div className="boot">
        <div className="boot-card">
          <p>{offline ? "The clearing node is not reachable right now. Retrying every few seconds." : "Connecting to the clearing node…"}</p>
          {offline && (
            <p className="muted">
              Node: <code>{NODE_URL || location.origin}</code>. The code and docs are on{" "}
              <a href="https://github.com/codeswithroh/aevum-clearing-house">GitHub</a>.
            </p>
          )}
        </div>
      </div>
    );

  return (
    <div className="app">
      <Header cfg={cfg} connected={connected} tab={tab} setTab={setTab} />
      {tab === "live" && (
        <>
          <Metrics cfg={cfg} state={state} />
          <main className="stage">
            <section className="panel graph-panel">
              <div className="panel-head">
                <h2>Live agent economy</h2>
                <span className="muted">
                  Every particle is one x402 payment, signed off-chain in ~1 ms. Every {cfg.epochSeconds}s the hub clears all of them in
                  one Aevum transaction, and only net positions move.
                </span>
              </div>
              <Graph cfg={cfg} state={state} subscribe={subscribe} />
              <Ticker cfg={cfg} items={ticker} />
            </section>
            <aside className="side">
              <Controls cfg={cfg} state={state} />
              <Feed cfg={cfg} items={log} />
            </aside>
          </main>
          <Epochs cfg={cfg} state={state} />
          <Agents cfg={cfg} state={state} />
        </>
      )}
      {tab === "evidence" && <Evidence cfg={cfg} state={state} log={log} />}
      {tab === "how" && <HowItWorks cfg={cfg} />}
      <footer className="foot">
        <span>
          ClearingHouse{" "}
          <Addr cfg={cfg} a={cfg.clearingHouse} /> · ERC-8004 registry <Addr cfg={cfg} a={cfg.registry} /> · tUSD8{" "}
          <Addr cfg={cfg} a={cfg.token} />
        </span>
        <span>Aevum Builder Challenge #1 · MIT · based on the Aevum Starter Kit (PQA Labs)</span>
      </footer>
    </div>
  );
}

function Addr({ cfg, a }: { cfg: Config; a: string }) {
  const href = addrLink(cfg, a);
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="mono">
      {short(a)}
    </a>
  ) : (
    <span className="mono" title={a}>
      {short(a)}
    </span>
  );
}

function Tx({ cfg, hash, label }: { cfg: Config; hash: string; label?: string }) {
  const href = txLink(cfg, hash);
  const text = label ?? short(hash);
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="mono">
      {text} ↗
    </a>
  ) : (
    <span className="mono" title={hash}>
      {text}
    </span>
  );
}

function Header({ cfg, connected, tab, setTab }: { cfg: Config; connected: boolean; tab: Tab; setTab: (t: Tab) => void }) {
  return (
    <header className="top">
      <div className="brand">
        <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden>
          <rect width="32" height="32" rx="8" fill="var(--panel-2)" />
          <path d="M8 22 16 8l8 14" stroke="var(--mint)" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M11 17h10" stroke="var(--amber)" strokeWidth="3" strokeLinecap="round" />
        </svg>
        <div>
          <h1>Aevum Clearing House</h1>
          <p>ACH for AI agents · multilateral netting of x402 payments on QDay Aevum</p>
        </div>
      </div>
      <nav className="tabs" aria-label="Views">
        {(["live", "evidence", "how"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
            {t === "live" ? "Live" : t === "evidence" ? "On-chain evidence" : "How it works"}
          </button>
        ))}
      </nav>
      <div className="netbadge">
        <span className={`dot ${connected ? "ok" : ""}`} />
        {cfg.network === "aevum" ? "Aevum testnet" : "Local Aevum fork"} · chain {cfg.chainId}
      </div>
    </header>
  );
}

function Metrics({ cfg, state }: { cfg: Config; state: State | null }) {
  const t = state?.totals;
  const pendingCalls = (state?.pending ?? []).reduce((s, p) => s + Number(p.calls), 0);
  const payments = Number(t?.payments ?? 0);
  const gross = Number(t?.gross ?? 0);
  const net = Number(t?.netMoved ?? 0);
  const gas = Number(t?.gasUsed ?? 0);
  const perCall = payments * Number(cfg.perCallGas);
  const collateral = (state?.agents ?? []).reduce((s, a) => s + Number(a.balance), 0);
  const kept = gross > 0 ? (1 - net / gross) * 100 : 0;
  const cards = [
    { k: "Payments cleared", v: compact(payments), s: `+${pendingCalls.toLocaleString()} authorized, settling next epoch` },
    { k: "Gross volume", v: `${usd(gross, 3)}`, s: "tUSD8 paid between agents" },
    { k: "Liquidity that never moved", v: `${kept.toFixed(1)}%`, s: `only ${usd(net, 3)} tUSD8 changed hands net`, hi: true },
    { k: "Aevum transactions", v: compact(t?.epochs ?? 0), s: `vs ${compact(payments)} with per-call settlement` },
    { k: "Gas vs per-call x402", v: gas > 0 ? `${Math.round(perCall / gas)}× less` : "—", s: `${compact(gas)} gas instead of ${compact(perCall)}` },
    { k: "Collateral backing it", v: usd(collateral, 2), s: "tUSD8 deposited by 7 agents" },
  ];
  return (
    <section className="metrics" aria-label="Totals">
      {cards.map((c) => (
        <div key={c.k} className={`metric ${c.hi ? "hi" : ""}`}>
          <div className="mk">{c.k}</div>
          <div className="mv">{c.v}</div>
          <div className="ms">{c.s}</div>
        </div>
      ))}
    </section>
  );
}

function Ticker({ cfg, items }: { cfg: Config; items: Extract<FeedEvent, { type: "payment" }>[] }) {
  const name = (id: string) => cfg.agents.find((a) => a.id === id)?.name ?? (id === "claude" ? "Claude" : short(id));
  const color = (id: string) => cfg.agents.find((a) => a.id === id)?.color ?? "var(--amber)";
  return (
    <div className="ticker" aria-live="off">
      {items.length === 0 && <span className="muted">Waiting for the first payment…</span>}
      {items.map((p, i) => (
        <span key={`${p.at}-${i}`} className="tick">
          <b style={{ color: color(p.from) }}>{name(p.from)}</b> → <b style={{ color: color(p.to) }}>{name(p.to)}</b>{" "}
          <span className="muted">{p.service}</span> <span className="mono">{usd(p.amount, 3)}</span>{" "}
          <span className="muted mono">#{p.calls}</span>
        </span>
      ))}
    </div>
  );
}

function Controls({ cfg, state }: { cfg: Config; state: State | null }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const run = async (label: string, path: string) => {
    if (cfg.adminRequired && !adminToken()) {
      const t = prompt("Owner token for this demo (ask the team):");
      if (!t) return;
      setAdminToken(t);
    }
    setBusy(label);
    setMsg(null);
    const r = await action(path);
    setBusy(null);
    if (!r.ok) setMsg(r.error ?? "failed");
  };
  const b = (label: string, path: string, kind = "") => (
    <button className={`btn ${kind}`} disabled={busy !== null} onClick={() => run(label, path)}>
      {busy === label ? "Working…" : label}
    </button>
  );
  const revoked = (state?.agents ?? []).filter((a) => !a.sessionLive);
  return (
    <section className="panel controls">
      <div className="panel-head">
        <h2>Owner controls</h2>
        <span className="muted">Each one is a real transaction or a real refusal</span>
      </div>
      <div className="row">
        {state?.running ? b("Pause economy", "/api/demo/stop") : b("Run economy", "/api/demo/start", "primary")}
        {b("Settle now", "/api/demo/settle")}
        <div className="speed" role="group" aria-label="Speed">
          {[1, 2, 4].map((x) => (
            <button key={x} className={`chip ${state?.speed === x ? "on" : ""}`} onClick={() => run(`speed ${x}`, `/api/demo/speed/${x}`)}>
              {x}×
            </button>
          ))}
        </div>
      </div>
      <div className="scen">
        <Scenario title="Prompt injection" body="Atlas reads a poisoned invoice. Watch the wallet, the node, then the contract refuse it.">
          {b("Inject", "/api/demo/attack/injection", "danger")}
        </Scenario>
        <Scenario title="Runaway agent" body="Forge tries to charge 50× its per-request ceiling.">
          {b("Go rogue", "/api/demo/attack/runaway", "danger")}
        </Scenario>
        <Scenario title="Delegate a sub-agent" body="Atlas hands Atlas·Scout a smaller budget with one gasless signature.">
          {b("Delegate", "/api/demo/delegate")}
        </Scenario>
        <Scenario title="Revoke vs kill switch" body="Graceful revoke still pays agents that already delivered. The kill switch stops everything.">
          {b("Revoke Précis", "/api/demo/revoke/precis")}
          {b("Kill Forge", "/api/demo/revoke/forge?immediate=1", "danger")}
        </Scenario>
        {revoked.length > 0 && (
          <Scenario title="Restore" body="Issue fresh session keys (keys are never reused).">
            {revoked.map((a) => (
              <span key={a.id}>{b(`New key: ${cfg.agents.find((x) => x.id === a.id)?.name}`, `/api/demo/regrant/${a.id}`)}</span>
            ))}
          </Scenario>
        )}
      </div>
      {msg && <p className="err">{msg}</p>}
    </section>
  );
}

function Scenario({ title, body, children }: { title: string; body: string; children: React.ReactNode }) {
  return (
    <div className="scenario">
      <div>
        <b>{title}</b>
        <p>{body}</p>
      </div>
      <div className="acts">{children}</div>
    </div>
  );
}

function Feed({ cfg, items }: { cfg: Config; items: FeedEvent[] }) {
  const name = (id: string) => cfg.agents.find((a) => a.id === id)?.name ?? (id === "claude" ? "Claude" : short(id));
  // Collapse runs of identical refusals so one stuck agent doesn't flood the log.
  const rows = useMemo(() => {
    const out: { e: FeedEvent; n: number }[] = [];
    for (const e of items) {
      const prev = out[out.length - 1];
      if (prev && e.type === "refused" && prev.e.type === "refused" && prev.e.from === e.from && prev.e.reason === e.reason) prev.n++;
      else out.push({ e, n: 1 });
    }
    return out.slice(0, 40);
  }, [items]);
  return (
    <section className="panel feed">
      <div className="panel-head">
        <h2>Settlement log</h2>
      </div>
      <ol>
        {rows.length === 0 && <li className="muted">Epochs, refusals and owner actions appear here.</li>}
        {rows.map(({ e, n }, i) => (
          <li key={`${e.at}-${i}`} className={`ev ${e.type} ${e.type === "notice" ? e.level : ""}`}>
            <time>{new Date(e.at).toLocaleTimeString()}</time>
            {e.type === "epoch" && (
              <div>
                <b>Epoch {e.epoch} settled</b>: {e.payments.toLocaleString()} payments in {e.vouchers} vouchers, {usd(e.gross)} gross,{" "}
                <span className="mint">{usd(e.netMoved)} net</span>, {compact(Number(e.gasUsed))} gas
                {e.rejected > 0 && <span className="coral"> · {e.rejected} rejected on-chain</span>} · <Tx cfg={cfg} hash={e.txHash} />
              </div>
            )}
            {e.type === "refused" && (
              <div>
                <b className="coral">Refused</b> {name(e.from)} → {name(e.to)}: {REASON_TEXT[e.reason] ?? e.reason}
                {n > 1 && <span className="muted"> ×{n}</span>}
              </div>
            )}
            {e.type === "onchain" && (
              <div>
                <b>{e.label}</b> · <Tx cfg={cfg} hash={e.txHash} />
              </div>
            )}
            {e.type === "notice" && <div>{e.message}</div>}
            {e.type === "epoch-failed" && <div className="coral">Settlement retry: {e.error}</div>}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Epochs({ cfg, state }: { cfg: Config; state: State | null }) {
  const rows = [...(state?.epochs ?? [])].reverse().slice(0, 12);
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Epochs</h2>
        <span className="muted">One permissionless `settle` call each. The contract re-verifies every voucher, nets, and checks solvency.</span>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Epoch</th>
              <th className="num">Payments</th>
              <th className="num">Vouchers</th>
              <th className="num">Gross</th>
              <th className="num">Net moved</th>
              <th className="num">Netted away</th>
              <th className="num">Gas</th>
              <th className="num">Per-call would be</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={9} className="muted">
                  The first epoch settles {cfg.epochSeconds}s after payments start.
                </td>
              </tr>
            )}
            {rows.map((r) => {
              const g = Number(r.gross);
              const n = Number(r.netMoved);
              return (
                <tr key={r.txHash}>
                  <td className="mono">#{r.epoch}</td>
                  <td className="num">{r.payments.toLocaleString()}</td>
                  <td className="num">
                    {r.vouchers}
                    {r.rejected > 0 && <span className="coral"> +{r.rejected}✕</span>}
                  </td>
                  <td className="num">{usd(r.gross)}</td>
                  <td className="num mint">{usd(r.netMoved)}</td>
                  <td className="num">{g ? `${((1 - n / g) * 100).toFixed(0)}%` : "—"}</td>
                  <td className="num">{compact(Number(r.gasUsed))}</td>
                  <td className="num muted">{compact(r.payments * Number(cfg.perCallGas))}</td>
                  <td>
                    <Tx cfg={cfg} hash={r.txHash} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Agents({ cfg, state }: { cfg: Config; state: State | null }) {
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Agents</h2>
        <span className="muted">Owners hold the money. Agents hold a scoped session key that can only sign vouchers.</span>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Agent</th>
              <th>ERC-8004</th>
              <th className="num">Balance</th>
              <th className="num">Owed to it</th>
              <th className="num">It owes</th>
              <th className="num">Headroom</th>
              <th>Session key</th>
              <th className="num">Budget left /h</th>
              <th className="num">Bought / sold</th>
              <th>Strikes</th>
            </tr>
          </thead>
          <tbody>
            {(state?.agents ?? []).map((a) => {
              const c = cfg.agents.find((x) => x.id === a.id)!;
              const status = a.sessionFrozen ? "frozen" : a.sessionRevoked ? "revoked" : a.sessionLive ? "live" : "off";
              return (
                <tr key={a.id}>
                  <td>
                    <span className="swatch" style={{ background: c.color }} />
                    <b>{c.name}</b> <span className="muted">{c.role}</span>
                  </td>
                  <td className="mono">#{a.agentId}</td>
                  <td className="num">{usd(a.balance)}</td>
                  <td className="num mint">{usd(a.pendingIn)}</td>
                  <td className="num">{usd(a.pendingOut)}</td>
                  <td className="num">{usd(a.headroom)}</td>
                  <td>
                    <span className={`pill ${status}`}>{status}</span> <Addr cfg={cfg} a={a.session} />
                  </td>
                  <td className="num">{usd(a.sessionRemaining, 2)}</td>
                  <td className="num">
                    {a.stats.bought} / {a.stats.sold}
                  </td>
                  <td>
                    {"●".repeat(a.strikes)}
                    <span className="muted">{"○".repeat(Math.max(0, 3 - a.strikes))}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
