import { useEffect, useState } from "react";
import { AGENTS } from "./live";
import { AgentIcon, Check, Cross } from "./Icons";

/** Three pastel cards, each holding a small working piece of UI. */
export function Controls() {
  return (
    <div className="ctl-grid">
      <article className="ctl periwinkle reveal">
        <header>
          <h3>Session keys, not wallets</h3>
          <p>A key that can sign vouchers and nothing else: no withdrawals, capped per request, per hour and for life, and it expires.</p>
        </header>
        <SessionMock />
      </article>
      <article className="ctl sky reveal" style={{ transitionDelay: "80ms" }}>
        <header>
          <h3>Only registered payees</h3>
          <p>Vouchers clear only to agents with an ERC-8004 identity, so a prompt-injected agent can&rsquo;t pay a stranger.</p>
        </header>
        <RegistryMock />
      </article>
      <article className="ctl mint reveal" style={{ transitionDelay: "160ms" }}>
        <header>
          <h3>A kill switch that holds</h3>
          <p>Revoke gently or freeze at once. Three on-chain policy breaches freeze a key on their own.</p>
        </header>
        <KillMock />
      </article>
    </div>
  );
}

function SessionMock() {
  const [used, setUsed] = useState(1.74);
  useEffect(() => {
    const id = setInterval(() => setUsed((u) => (u > 20 ? 1.74 : u + 0.37 + Math.random() * 0.2)), 1100);
    return () => clearInterval(id);
  }, []);
  const a = AGENTS[0];
  return (
    <div className="mock mock-session">
      <div className="ms-head">
        <span className="ms-ic" style={{ color: a.color }}>
          <AgentIcon id="atlas" size={16} />
        </span>
        <div>
          <b>Atlas</b>
          <span className="mono">session 0xB98F…02Fc</span>
        </div>
        <span className="pill-live">live</span>
      </div>
      <Bar k="Per request" v="≤ 0.010" fill={40} />
      <Bar k="This hour" v={`${used.toFixed(2)} / 25`} fill={(used / 25) * 100} anim />
      <Bar k="Lifetime" v="8.2 / 500" fill={1.6} />
      <div className="ms-foot">
        <span>Expires in 29 days</span>
        <span className="mono">no withdraw</span>
      </div>
    </div>
  );
}

function Bar({ k, v, fill, anim }: { k: string; v: string; fill: number; anim?: boolean }) {
  return (
    <div className="ms-bar">
      <div className="ms-bar-top">
        <span>{k}</span>
        <span className="mono">{v}</span>
      </div>
      <span className="ms-track">
        <span className={anim ? "smooth" : ""} style={{ width: `${Math.min(100, Math.max(1.5, fill))}%` }} />
      </span>
    </div>
  );
}

function RegistryMock() {
  const rows = [
    { id: "quarry" as const, n: 2 },
    { id: "forge" as const, n: 3 },
    { id: "babel" as const, n: 4 },
  ];
  return (
    <div className="mock mock-registry">
      <div className="mr-head">
        <span>ERC-8004 identity</span>
        <span>Payee</span>
      </div>
      {rows.map((r) => {
        const a = AGENTS.find((x) => x.id === r.id)!;
        return (
          <div key={r.id} className="mr-row">
            <span className="mono">#{r.n}</span>
            <span className="mr-name">
              <span style={{ color: a.color }}>
                <AgentIcon id={r.id} size={15} />
              </span>
              {a.name}
            </span>
            <span className="mr-ok">
              <Check size={12} />
            </span>
          </div>
        );
      })}
      <div className="mr-row bad">
        <span className="mono">none</span>
        <span className="mr-name mono">0x9f3c…e21a</span>
        <span className="mr-no">
          <Cross size={12} />
        </span>
      </div>
      <div className="mr-reason">Refused on-chain: UnregisteredPayee</div>
    </div>
  );
}

function KillMock() {
  const [strikes, setStrikes] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setStrikes((s) => (s >= 4 ? 0 : s + 1)), 1300);
    return () => clearInterval(id);
  }, []);
  const frozen = strikes >= 3;
  return (
    <div className="mock mock-kill">
      <div className="mk-head">
        <span className="ms-ic" style={{ color: AGENTS[2].color }}>
          <AgentIcon id="forge" size={16} />
        </span>
        <b>Forge</b>
        <span className={`pill-state ${frozen ? "frozen" : ""}`}>{frozen ? "frozen" : "live"}</span>
      </div>
      <div className="strikes" aria-label={`${Math.min(3, strikes)} of 3 strikes`}>
        {[0, 1, 2].map((i) => (
          <span key={i} className={i < strikes ? "hit" : ""} />
        ))}
        <span className="strikes-k">strikes</span>
      </div>
      <div className="mk-actions">
        <span className="mk-btn">Revoke · 2 min grace</span>
        <span className="mk-btn danger">Kill now</span>
      </div>
      <div className="mk-guard">Guardian keys can freeze, never spend.</div>
    </div>
  );
}
