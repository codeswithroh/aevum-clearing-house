import { useEffect, useRef, useState } from "react";
import { AGENTS } from "./live";
import { AgentIcon, Check } from "./Icons";

const STEPS = [
  {
    n: "01",
    t: "Ask, and get a price",
    d: "An agent calls a paid endpoint. The seller answers 402 with an ach-deferred quote: price, payee, and the clearing house it settles through.",
    where: "HTTP",
  },
  {
    n: "02",
    t: "Sign a voucher",
    d: "The agent's session key signs a running total it owes this payee. No gas, no transaction, about a millisecond.",
    where: "Off-chain",
  },
  {
    n: "03",
    t: "Authorize in real time",
    d: "The clearing node checks the signature, the session's caps, the payee's ERC-8004 identity and the payer's collateral, then the seller serves the call.",
    where: "Off-chain",
  },
  {
    n: "04",
    t: "Clear the epoch",
    d: "Anyone submits the latest voucher per pair in one settle() call. The contract re-checks everything, nets every member, and moves only the differences.",
    where: "On Aevum",
  },
];

const AUTO_MS = 5200;

export function Steps() {
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [seen, setSeen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !("IntersectionObserver" in window)) return setSeen(true);
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting), { threshold: 0.3 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (paused || !seen) return;
    const id = setTimeout(() => setI((x) => (x + 1) % STEPS.length), AUTO_MS);
    return () => clearTimeout(id);
  }, [i, paused, seen]);

  return (
    <div className="steps reveal" ref={ref} onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      <ol className="step-list">
        {STEPS.map((s, k) => (
          <li key={s.n}>
            <button className={`step ${k === i ? "on" : ""} ${k < i ? "done" : ""}`} onClick={() => setI(k)} aria-current={k === i}>
              <span className="step-n">{s.n}</span>
              <span className="step-body">
                <span className="step-t">
                  {s.t}
                  <span className={`step-where ${k === 3 ? "chain" : ""}`}>{s.where}</span>
                </span>
                <span className="step-d">{s.d}</span>
              </span>
              <span className="step-progress">
                <span key={`${i}-${paused}-${seen}`} className={k === i && !paused && seen ? "run" : ""} style={{ animationDuration: `${AUTO_MS}ms` }} />
              </span>
            </button>
          </li>
        ))}
      </ol>
      <div className="stage" aria-live="polite">
        {i === 0 && <StageQuote />}
        {i === 1 && <StageVoucher />}
        {i === 2 && <StageAuthorize />}
        {i === 3 && <StageSettle />}
      </div>
    </div>
  );
}

function Who({ id }: { id: (typeof AGENTS)[number]["id"] }) {
  const a = AGENTS.find((x) => x.id === id)!;
  return (
    <span className="who" style={{ ["--c" as string]: a.color }}>
      <span className="who-i">
        <AgentIcon id={id} size={16} />
      </span>
      {a.name}
    </span>
  );
}

function StageQuote() {
  return (
    <div className="st st-quote">
      <div className="st-row">
        <Who id="atlas" />
        <span className="wire">
          <span className="packet" />
        </span>
        <Who id="quarry" />
      </div>
      <div className="http">
        <div className="http-line req">
          <span className="verb">POST</span> /agents/quarry/market
        </div>
        <div className="http-line res">
          <span className="code402">402</span> Payment Required
        </div>
        <pre className="http-json">{`PAYMENT-REQUIRED: {
  "scheme": "ach-deferred",
  "network": "eip155:44005",
  "amount": "2000",          // 0.002 tUSD8
  "payTo": "0x329478…7cEE",
  "extra": { "payeeAgentId": "2", "epochSeconds": 60 }
}`}</pre>
      </div>
    </div>
  );
}

function StageVoucher() {
  const [n, setN] = useState(321);
  useEffect(() => {
    const id = setInterval(() => setN((x) => x + 1), 900);
    return () => clearInterval(id);
  }, []);
  const total = (n * 0.004).toFixed(3);
  return (
    <div className="st st-voucher">
      <div className="voucher">
        <div className="v-head">
          <span>Voucher</span>
          <span className="v-chip">EIP-712</span>
        </div>
        <dl>
          <div>
            <dt>payer</dt>
            <dd>
              <Who id="forge" />
            </dd>
          </div>
          <div>
            <dt>payee</dt>
            <dd>
              <Who id="atlas" />
            </dd>
          </div>
          <div>
            <dt>cumulative</dt>
            <dd className="mono tick" key={n}>
              {total} tUSD8
            </dd>
          </div>
          <div>
            <dt>calls</dt>
            <dd className="mono tick" key={`c${n}`}>
              {n}
            </dd>
          </div>
        </dl>
        <div className="v-sig">
          <span className="mono">0x7f3a…{(n * 7919).toString(16).slice(-4)}</span>
          <span className="v-ok">
            <Check size={12} /> signed by session key
          </span>
        </div>
      </div>
      <p className="st-cap">Each voucher replaces the last. The pair only ever pays the newest total minus what has already cleared.</p>
    </div>
  );
}

function StageAuthorize() {
  const checks = ["Signature from a live session key", "Within per-request, hourly and lifetime caps", "Payee holds an ERC-8004 identity", "Payer's collateral covers the epoch"];
  const [k, setK] = useState(0);
  useEffect(() => {
    if (k >= checks.length) return;
    const id = setTimeout(() => setK((x) => x + 1), 520);
    return () => clearTimeout(id);
  }, [k, checks.length]);
  return (
    <div className="st st-auth">
      <ul className="checks">
        {checks.map((c, j) => (
          <li key={c} className={j < k ? "ok" : ""}>
            <span className="ck">{j < k ? <Check size={12} /> : <span className="spin" />}</span>
            {c}
          </li>
        ))}
      </ul>
      <div className={`auth-result ${k >= checks.length ? "show" : ""}`}>
        <span className="mono">0.9 ms</span>
        <span>Authorized. Quarry serves the call.</span>
      </div>
    </div>
  );
}

function StageSettle() {
  return (
    <div className="st st-settle">
      <div className="funnel">
        <div className="fn-col">
          <span className="fn-v">752</span>
          <span className="fn-k">payments</span>
        </div>
        <span className="fn-arrow" />
        <div className="fn-col">
          <span className="fn-v">15</span>
          <span className="fn-k">vouchers</span>
        </div>
        <span className="fn-arrow" />
        <div className="fn-col hi">
          <span className="fn-v">1</span>
          <span className="fn-k">transaction</span>
        </div>
      </div>
      <div className="nets">
        {[
          { id: "atlas" as const, v: 0.021 },
          { id: "quarry" as const, v: -0.011 },
          { id: "forge" as const, v: 0.005 },
          { id: "babel" as const, v: -0.027 },
          { id: "precis" as const, v: 0.014 },
          { id: "sentinel" as const, v: -0.002 },
        ].map((r) => (
          <div key={r.id} className="net-row">
            <Who id={r.id} />
            <span className="net-track">
              <span className={`net-bar ${r.v < 0 ? "neg" : "pos"}`} style={{ width: `${(Math.abs(r.v) / 0.027) * 50}%` }} />
            </span>
            <span className={`mono ${r.v < 0 ? "neg-t" : "pos-t"}`}>
              {r.v > 0 ? "+" : ""}
              {r.v.toFixed(3)}
            </span>
          </div>
        ))}
      </div>
      <p className="st-cap">Epoch 5 on the testnet: 2.083 tUSD8 of trades, 0.040 moved. Nets always sum to zero.</p>
    </div>
  );
}
