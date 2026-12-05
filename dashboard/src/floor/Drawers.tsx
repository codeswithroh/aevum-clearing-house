import { useEffect, useRef, useState } from "react";
import { REASON_TEXT, getJSON, type Config } from "../api";
import { AGENTS, EXPLORER, fmt, type AgentId } from "../landing/live";
import { AgentIcon, Arrow, Cross } from "../landing/Icons";
import { AuditEpoch } from "./Audit";

const units = (s: string | number) => Number(s) / 1e6;
const META = new Map<string, { name: string; color: string; role: string }>([
  ...AGENTS.map((a) => [a.id, { name: a.name, color: a.color, role: a.role }] as const),
  ["claude", { name: "Claude", color: "#C2763B", role: "Guest via MCP" }],
]);
const meta = (id: string) => META.get(id) ?? { name: id.startsWith("0x") ? fmt.short(id) : id, color: "#8a93a6", role: "" };
const iconId = (id: string): AgentId => (META.has(id) ? (id as AgentId) : ("claude" as AgentId));

export type DrawerTarget = { kind: "epoch"; epoch: number } | { kind: "agent"; id: string };

/* ───────────────────────── shell ───────────────────────── */

export function Drawer({ label, onClose, children }: { label: string; onClose: () => void; children: React.ReactNode }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    document.body.classList.add("fl-locked");
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.classList.remove("fl-locked");
      prev?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="fl-drawer-bg" onClick={onClose}>
      <div className="fl-drawer" role="dialog" aria-modal="true" aria-label={label} onClick={(e) => e.stopPropagation()}>
        <button ref={closeRef} className="fl-drawer-x" onClick={onClose} aria-label="Close">
          <Cross size={14} />
        </button>
        {children}
      </div>
    </div>
  );
}

function useDetail<T>(path: string, refreshMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    const load = () =>
      getJSON<T>(path)
        .then((d) => alive && (setData(d), setError(null)))
        .catch((e: Error) => alive && setError(e.message));
    load();
    const id = refreshMs ? setInterval(load, refreshMs) : undefined;
    return () => {
      alive = false;
      if (id) clearInterval(id);
    };
  }, [path, refreshMs]);
  return { data, error };
}

function Loading({ error }: { error: string | null }) {
  return error ? (
    <div className="fl-dr-state bad">Could not load this from the node ({error}).</div>
  ) : (
    <div className="fl-dr-state">
      <span className="spin" /> Reading the chain…
    </div>
  );
}

function Who({ id }: { id: string }) {
  const m = meta(id);
  return (
    <span className="fl-who" style={{ ["--c" as string]: m.color }}>
      <AgentIcon id={iconId(id)} size={13} />
      {m.name}
    </span>
  );
}

/* ───────────────────────── epoch ───────────────────────── */

interface EpochDetail {
  epoch: number;
  txHash: string;
  blockNumber: string;
  timestamp: number;
  settler: string;
  gasUsed: string;
  accepted: number;
  rejected: number;
  members: number;
  gross: string;
  netMoved: string;
  perCallGasEquivalent: string;
  vouchers: {
    from: string;
    to: string;
    payer: string;
    payee: string;
    session: string;
    cumulative: string;
    calls: string;
    signature: string | null;
    amount: string;
    newCalls: string;
    status: "cleared" | "rejected";
    reason?: string;
  }[];
  nets: { member: string; id: string; net: string }[];
}

export function EpochDrawer({ epoch, onClose }: { cfg: Config; epoch: number; onClose: () => void }) {
  const { data: d, error } = useDetail<EpochDetail>(`/api/epochs/${epoch}`);
  const payments = d ? d.vouchers.reduce((s, v) => s + Number(v.newCalls), 0) : 0;
  const mult = d && Number(d.gasUsed) > 0 ? Number(d.perCallGasEquivalent) / Number(d.gasUsed) : 0;
  const gross = d ? units(d.gross) : 0;
  const moved = d ? units(d.netMoved) : 0;
  return (
    <Drawer label={`Epoch ${epoch}`} onClose={onClose}>
      <div className="fl-dr-h">
        <span className="fl-dr-k">Settlement</span>
        <h3>
          Epoch <em>#{epoch}</em>
        </h3>
        {d && (
          <a className="fl-chip fl-dr-tx" href={`${EXPLORER}/tx/${d.txHash}`} target="_blank" rel="noreferrer">
            {fmt.short(d.txHash)} <Arrow size={10} />
          </a>
        )}
      </div>
      {!d ? (
        <Loading error={error} />
      ) : (
        <>
          <div className="fl-dr-stats">
            <Stat k="Payments" v={fmt.int(payments)} />
            <Stat k="Vouchers" v={`${d.accepted}${d.rejected ? ` +${d.rejected}✕` : ""}`} />
            <Stat k="Traded" v={fmt.usd(gross, 3)} />
            <Stat k="Moved" v={fmt.usd(moved, 3)} hi />
            <Stat k="Gas" v={fmt.compact(Number(d.gasUsed))} />
            <Stat k="vs per call" v={`${mult ? Math.round(mult) : "–"}×`} hi />
          </div>

          <AuditEpoch epoch={epoch} />

          <section className="fl-dr-sec">
            <h4>Gross graph vs net graph</h4>
            <GrossVsNet d={d} />
          </section>

          <section className="fl-dr-sec">
            <h4>Net per member</h4>
            <NetBars nets={d.nets} />
          </section>

          <section className="fl-dr-sec">
            <h4>
              Vouchers in the batch <span className="fl-dr-n">{d.vouchers.length}</span>
            </h4>
            <ol className="fl-dr-vouchers" tabIndex={0} aria-label="Vouchers in this batch">
              {d.vouchers.map((v, i) => (
                <li key={i} className={v.status}>
                  <span className="fl-dr-pair">
                    <Who id={v.from} /> <Arrow dir="e" size={10} /> <Who id={v.to} />
                  </span>
                  <span className="mono fl-dr-calls">{v.status === "cleared" ? `${v.newCalls}×` : REASON_TEXT[v.reason ?? ""] ?? v.reason}</span>
                  <span className="mono fl-dr-amt">{fmt.usd(units(v.amount), 4)}</span>
                  {v.signature && (
                    <span className="mono fl-dr-sig" title={v.signature}>
                      sig {v.signature.slice(0, 8)}…
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </section>

          <footer className="fl-dr-foot mono">
            block {fmt.int(Number(d.blockNumber))} · {new Date(d.timestamp * 1000).toLocaleString()} · keeper {fmt.short(d.settler)}
          </footer>
        </>
      )}
    </Drawer>
  );
}

function Stat({ k, v, hi }: { k: string; v: string; hi?: boolean }) {
  return (
    <div className={`fl-dr-stat ${hi ? "hi" : ""}`}>
      <span>{k}</span>
      <b className="mono">{v}</b>
    </div>
  );
}

/** All pair flows on the left; the same nets as the fewest transfers on the right. */
function GrossVsNet({ d }: { d: EpochDetail }) {
  const ids = [...new Set(d.vouchers.flatMap((v) => [v.from, v.to]).concat(d.nets.map((n) => n.id)))];
  const pos = (i: number, cx: number) => {
    const a = (i / ids.length) * Math.PI * 2 - Math.PI / 2;
    return { x: cx + Math.cos(a) * 46, y: 62 + Math.sin(a) * 46 };
  };
  const flows = d.vouchers.filter((v) => v.status === "cleared" && Number(v.amount) > 0);
  const maxFlow = Math.max(1, ...flows.map((f) => Number(f.amount)));
  // Pair debtors with creditors greedily: what the nets would be as plain transfers.
  const debt = d.nets.filter((n) => Number(n.net) < 0).map((n) => ({ id: n.id, v: -Number(n.net) }));
  const cred = d.nets.filter((n) => Number(n.net) > 0).map((n) => ({ id: n.id, v: Number(n.net) }));
  const transfers: { from: string; to: string; v: number }[] = [];
  for (let i = 0, j = 0; i < debt.length && j < cred.length; ) {
    const v = Math.min(debt[i].v, cred[j].v);
    if (v > 0) transfers.push({ from: debt[i].id, to: cred[j].id, v });
    debt[i].v -= v;
    cred[j].v -= v;
    if (debt[i].v === 0) i++;
    if (cred[j].v === 0) j++;
  }
  const maxT = Math.max(1, ...transfers.map((t) => t.v));
  const graph = (cx: number, edges: { from: string; to: string; w: number }[], cls: string) => (
    <g className={cls}>
      {edges.map((e, i) => {
        const a = pos(ids.indexOf(e.from), cx);
        const b = pos(ids.indexOf(e.to), cx);
        const mx = (a.x + b.x) / 2 + (b.y - a.y) * 0.18;
        const my = (a.y + b.y) / 2 - (b.x - a.x) * 0.18;
        return <path key={i} d={`M${a.x} ${a.y} Q${mx} ${my} ${b.x} ${b.y}`} strokeWidth={0.8 + e.w * 3.2} style={{ animationDelay: `${i * 30}ms` }} />;
      })}
      {ids.map((id, i) => {
        const p = pos(i, cx);
        return <circle key={id} cx={p.x} cy={p.y} r={5.5} fill={meta(id).color} className="node" />;
      })}
    </g>
  );
  return (
    <div className="fl-gvn">
      <svg viewBox="0 0 280 136" role="img" aria-label={`${flows.length} pair flows settle as ${transfers.length} net transfers`}>
        {graph(70, flows.map((f) => ({ from: f.from, to: f.to, w: Number(f.amount) / maxFlow })), "gross")}
        {graph(210, transfers.map((t) => ({ from: t.from, to: t.to, w: t.v / maxT })), "net")}
      </svg>
      <div className="fl-gvn-l">
        <span>
          <b className="mono">{flows.length}</b> pair flows · {fmt.usd(units(d.gross), 3)}
        </span>
        <Arrow dir="e" size={12} />
        <span className="hi">
          <b className="mono">{transfers.length}</b> net transfers · {fmt.usd(units(d.netMoved), 3)}
        </span>
      </div>
    </div>
  );
}

function NetBars({ nets }: { nets: { id: string; net: string }[] }) {
  const max = Math.max(1, ...nets.map((n) => Math.abs(Number(n.net))));
  return (
    <ul className="fl-dr-nets">
      {nets.map((n) => {
        const v = Number(n.net);
        const w = (Math.abs(v) / max) * 50;
        return (
          <li key={n.id}>
            <Who id={n.id} />
            <span className="fl-div">
              <i className={v < 0 ? "neg" : "pos"} style={{ width: `${w}%`, [v < 0 ? "right" : "left"]: "50%" }} />
            </span>
            <span className={`mono ${v < 0 ? "neg" : "pos"}`}>
              {v > 0 ? "+" : ""}
              {fmt.usd(units(v), 4)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/* ───────────────────────── agent ───────────────────────── */

interface AgentDetail {
  id: string;
  name: string;
  role: string;
  owner: string;
  session: string;
  agentId: string;
  registry: string;
  balance: string;
  grossPaid: string;
  grossReceived: string;
  headroom: string;
  sells: { id: string; price: string; description: string }[];
  caps: null | {
    live: boolean;
    frozen: boolean;
    revoked: boolean;
    expiresAt: number;
    registeredPayeesOnly: boolean;
    maxPerCall: string;
    period: number;
    periodCap: string;
    periodSpent: string;
    lifetimeCap: string;
    spent: string;
    pending: string;
    remaining: string;
    strikes: number;
    held: boolean;
  };
  bought: { party: string; service: string; count: number; amount: string }[];
  sold: { party: string; service: string; count: number; amount: string }[];
  refusals: { at: number; to: string; service: string; reason: string }[];
  netHistory: { epoch: number; net: string }[];
}

export function AgentDrawer({ id, onClose, onEpoch }: { cfg: Config; id: string; onClose: () => void; onEpoch: (n: number) => void }) {
  const { data: a, error } = useDetail<AgentDetail>(`/api/agents/${id}`, 3000);
  const m = meta(id);
  const c = a?.caps;
  const status = !c ? "off" : c.frozen ? "frozen" : c.revoked ? "revoked" : c.live ? "live" : "off";
  return (
    <Drawer label={`${m.name} details`} onClose={onClose}>
      <div className="fl-dr-h agent" style={{ ["--c" as string]: m.color }}>
        <span className="fl-dr-ai">
          <AgentIcon id={iconId(id)} size={22} />
        </span>
        <div>
          <span className="fl-dr-k">{m.role}</span>
          <h3>{m.name}</h3>
        </div>
        {a && <span className={`fl-pill ${status}`}>{status}</span>}
      </div>
      {!a ? (
        <Loading error={error} />
      ) : (
        <>
          <div className="fl-dr-stats">
            <Stat k="Balance" v={fmt.usd(units(a.balance), 3)} hi />
            <Stat k="Paid out" v={fmt.usd(units(a.grossPaid), 3)} />
            <Stat k="Received" v={fmt.usd(units(a.grossReceived), 3)} />
          </div>

          <section className="fl-dr-sec">
            <h4>Identity</h4>
            <div className="fl-dr-ids">
              <a href={`${EXPLORER}/address/${a.registry}`} target="_blank" rel="noreferrer" className="fl-chip">
                ERC-8004 #{a.agentId} <Arrow size={10} />
              </a>
              <a href={`${EXPLORER}/address/${a.owner}`} target="_blank" rel="noreferrer" className="fl-chip" title="member (holds the funds)">
                member {fmt.short(a.owner)} <Arrow size={10} />
              </a>
              <a href={`${EXPLORER}/address/${a.session}`} target="_blank" rel="noreferrer" className="fl-chip" title="session key (signs vouchers, holds nothing)">
                key {fmt.short(a.session)} <Arrow size={10} />
              </a>
            </div>
          </section>

          {c && (
            <section className="fl-dr-sec">
              <h4>Session key limits</h4>
              <Meter label="This hour" used={units(c.periodCap) - Math.max(0, units(c.remaining))} cap={units(c.periodCap)} />
              <Meter label="Lifetime" used={units(c.spent) + units(c.pending)} cap={units(c.lifetimeCap)} />
              <ul className="fl-dr-facts">
                <li>
                  <span>Per request</span>
                  <b className="mono">≤ {Number(c.maxPerCall) ? fmt.usd(units(c.maxPerCall), 4) : "any"}</b>
                </li>
                <li>
                  <span>Pays</span>
                  <b>{c.registeredPayeesOnly ? "ERC-8004 agents only" : "anyone"}</b>
                </li>
                <li>
                  <span>Expires</span>
                  <b className="mono">{new Date(c.expiresAt * 1000).toLocaleDateString()}</b>
                </li>
                <li>
                  <span>Strikes</span>
                  <b className="fl-strikes">
                    {[0, 1, 2].map((i) => (
                      <i key={i} className={i < c.strikes ? "hit" : ""} />
                    ))}
                  </b>
                </li>
                {c.held && (
                  <li className="warn">
                    <span>Settlement</span>
                    <b>held: its voucher broke a batch</b>
                  </li>
                )}
              </ul>
            </section>
          )}

          <section className="fl-dr-sec">
            <h4>Net per settlement</h4>
            <NetHistory rows={a.netHistory} color={m.color} onEpoch={onEpoch} />
          </section>

          <div className="fl-dr-two">
            <section className="fl-dr-sec">
              <h4>Sold</h4>
              <Ledger rows={a.sold} empty={a.sells.length ? "No sales since the node started" : "Sells nothing"} />
            </section>
            <section className="fl-dr-sec">
              <h4>Bought</h4>
              <Ledger rows={a.bought} empty="No purchases since the node started" />
            </section>
          </div>

          <section className="fl-dr-sec">
            <h4>
              Refusals <span className="fl-dr-n">{a.refusals.length}</span>
            </h4>
            {a.refusals.length === 0 ? (
              <p className="fl-dr-empty">Nothing refused since the node started</p>
            ) : (
              <ol className="fl-dr-ref">
                {a.refusals.slice(0, 6).map((r, i) => (
                  <li key={i}>
                    <Cross size={10} />
                    <Who id={r.to} />
                    <span>{REASON_TEXT[r.reason] ?? r.reason}</span>
                    <time className="mono">{new Date(r.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </>
      )}
    </Drawer>
  );
}

function Meter({ label, used, cap }: { label: string; used: number; cap: number }) {
  const k = cap > 0 ? Math.min(1, Math.max(0, used / cap)) : 0;
  return (
    <div className={`fl-meter ${k > 0.85 ? "hot" : ""}`}>
      <span>{label}</span>
      <span className="fl-meter-t">
        <i style={{ width: `${k * 100}%` }} />
      </span>
      <b className="mono">
        {fmt.usd(Math.max(0, used), 3)} / {fmt.usd(cap, 0)}
      </b>
    </div>
  );
}

function NetHistory({ rows, color, onEpoch }: { rows: { epoch: number; net: string }[]; color: string; onEpoch: (n: number) => void }) {
  const shown = rows.slice(-36);
  if (shown.length === 0) return <p className="fl-dr-empty">No settlements yet</p>;
  const max = Math.max(1, ...shown.map((r) => Math.abs(Number(r.net))));
  return (
    <div className="fl-nh" style={{ ["--c" as string]: color }}>
      {shown.map((r) => {
        const v = Number(r.net);
        return (
          <button key={r.epoch} className={v < 0 ? "neg" : "pos"} onClick={() => onEpoch(r.epoch)} aria-label={`Epoch ${r.epoch}: ${v < 0 ? "" : "+"}${fmt.usd(units(v), 4)}`} title={`#${r.epoch}  ${v < 0 ? "" : "+"}${fmt.usd(units(v), 4)}`}>
            <i style={{ height: `${Math.max(3, (Math.abs(v) / max) * 50)}%` }} />
          </button>
        );
      })}
    </div>
  );
}

function Ledger({ rows, empty }: { rows: { party: string; service: string; count: number; amount: string }[]; empty: string }) {
  if (rows.length === 0) return <p className="fl-dr-empty">{empty}</p>;
  return (
    <ul className="fl-ledger">
      {rows.slice(0, 6).map((r) => (
        <li key={`${r.party}/${r.service}`}>
          <Who id={r.party} />
          <span className="mono fl-ledger-s">{r.service}</span>
          <b className="mono">{r.count}×</b>
        </li>
      ))}
    </ul>
  );
}
