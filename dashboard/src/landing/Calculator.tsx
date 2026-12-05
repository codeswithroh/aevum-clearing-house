import { useMemo, useState } from "react";
import { fmt } from "./live";

const GAS_PER_CALL = 86_000; // one EIP-3009 transfer
const GAS_PER_VOUCHER = 50_000; // measured on Aevum: 15 vouchers settle for ~750k (README, Performance)
const GAS_PER_BATCH = 60_000;
const MAX_VOUCHERS_PER_TX = 200;
const PARTNERS = 5; // each agent trades with up to five others
const AVG_PRICE = 0.003; // tUSD8

const EPOCHS = [
  { s: 15, label: "15 s" },
  { s: 60, label: "1 min" },
  { s: 300, label: "5 min" },
];

/** Interactive: the same traffic, paid per call vs cleared through ACH. */
export function Calculator({ netShare }: { netShare: number }) {
  const [agents, setAgents] = useState(12);
  const [rate, setRate] = useState(20);
  const [epoch, setEpoch] = useState(60);

  const m = useMemo(() => {
    const perHour = agents * rate * 60;
    const perEpoch = (perHour * epoch) / 3600;
    const vouchers = Math.min(agents * Math.min(agents - 1, PARTNERS), Math.max(1, perEpoch));
    const batches = Math.ceil(vouchers / MAX_VOUCHERS_PER_TX);
    const epochsPerHour = 3600 / epoch;
    const achTx = epochsPerHour * batches;
    const achGas = epochsPerHour * (batches * GAS_PER_BATCH + vouchers * GAS_PER_VOUCHER);
    const callGas = perHour * GAS_PER_CALL;
    const gross = perHour * AVG_PRICE;
    return { perHour, callTx: perHour, achTx, callGas, achGas, gross, net: gross * Math.min(1, Math.max(0.01, netShare)) };
  }, [agents, rate, epoch, netShare]);

  const pct = (a: number, b: number) => `${Math.max(0.6, (a / Math.max(a, b)) * 100)}%`;

  return (
    <div className="calc reveal">
      <div className="calc-inputs">
        <Slider label="Agents trading" value={agents} min={3} max={60} onChange={setAgents} unit="" />
        <Slider label="Paid calls per agent, per minute" value={rate} min={1} max={120} onChange={setRate} unit="" />
        <div className="field">
          <span className="field-k">Epoch length</span>
          <div className="seg" role="radiogroup" aria-label="Epoch length">
            {EPOCHS.map((e) => (
              <button key={e.s} role="radio" aria-checked={epoch === e.s} className={epoch === e.s ? "on" : ""} onClick={() => setEpoch(e.s)}>
                {e.label}
              </button>
            ))}
          </div>
        </div>
        <p className="calc-note">
          {fmt.int(m.perHour)} paid calls an hour. Per-call settlement is one EIP-3009 transfer each (86k gas). ACH is measured on the
          Aevum testnet: about 50k gas per trading pair per epoch, with each agent trading with up to five others.
        </p>
      </div>

      <div className="calc-out">
        <Compare
          title="Transactions per hour"
          a={{ label: "Pay per call", value: fmt.compact(m.callTx), w: pct(m.callTx, m.achTx) }}
          b={{ label: "ACH", value: fmt.compact(m.achTx), w: pct(m.achTx, m.callTx) }}
          ratio={m.callTx / m.achTx}
        />
        <Compare
          title="Gas per hour"
          a={{ label: "Pay per call", value: fmt.compact(m.callGas), w: pct(m.callGas, m.achGas) }}
          b={{ label: "ACH", value: fmt.compact(m.achGas), w: pct(m.achGas, m.callGas) }}
          ratio={m.callGas / m.achGas}
        />
        <Compare
          title="tUSD8 that actually moves"
          a={{ label: "Pay per call", value: fmt.usd(m.gross, 2), w: pct(m.gross, m.net) }}
          b={{ label: "ACH", value: fmt.usd(m.net, 2), w: pct(m.net, m.gross) }}
          ratio={m.gross / m.net}
        />
      </div>
    </div>
  );
}

function Slider({ label, value, min, max, onChange, unit }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void; unit: string }) {
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <label className="field">
      <span className="field-k">
        {label}
        <b>
          {value}
          {unit}
        </b>
      </span>
      <input type="range" min={min} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} style={{ ["--fill" as string]: `${fill}%` }} />
    </label>
  );
}

function Compare({ title, a, b, ratio }: { title: string; a: { label: string; value: string; w: string }; b: { label: string; value: string; w: string }; ratio: number }) {
  return (
    <div className="cmp">
      <div className="cmp-head">
        <span>{title}</span>
        <span className="cmp-ratio">{ratio >= 10 ? `${fmt.int(ratio)}× less` : `${ratio.toFixed(1)}× less`}</span>
      </div>
      <div className="cmp-row">
        <span className="cmp-l">{a.label}</span>
        <span className="cmp-track">
          <span className="cmp-bar old" style={{ width: a.w }} />
        </span>
        <span className="cmp-v">{a.value}</span>
      </div>
      <div className="cmp-row">
        <span className="cmp-l">{b.label}</span>
        <span className="cmp-track">
          <span className="cmp-bar new" style={{ width: b.w }} />
        </span>
        <span className="cmp-v strong">{b.value}</span>
      </div>
    </div>
  );
}
