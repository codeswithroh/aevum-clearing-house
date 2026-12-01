import type { Config } from "./api";

export function HowItWorks({ cfg }: { cfg: Config }) {
  return (
    <section className="how">
      <div className="panel">
        <h2>Why agents need a clearing house</h2>
        <p>
          Agents pay each other per request: a research agent buys data, the data vendor buys compute, compute buys reports. Settling
          every request on-chain costs one transaction each (~86k gas for an EIP-3009 transfer), and it moves the full gross amount
          even when most of it flows straight back. Banks solved this decades ago: ACH and CHIPS net everything and move only the
          difference. ACH brings that to Aevum, with no operator to trust.
        </p>
      </div>

      <div className="panel">
        <h2>The flow</h2>
        <svg viewBox="0 0 900 250" className="flow" role="img" aria-label="ACH flow diagram">
          {[
            { x: 20, t: "1 · Owner", s: ["deposits tUSD8 (gasless,", "EIP-3009) and grants a", "scoped session key"] },
            { x: 200, t: "2 · Agent", s: ["calls a service, gets", "HTTP 402 ach-deferred,", "signs a cumulative voucher"] },
            { x: 380, t: "3 · Clearing node", s: ["authorizes in real time:", "signature, budget, payee", "identity, solvency"] },
            { x: 560, t: "4 · Epoch", s: ["anyone submits the latest", "voucher per pair in one", "settle() transaction"] },
            { x: 740, t: "5 · ClearingHouse", s: ["re-verifies everything,", "nets on-chain, checks", "solvency, moves only nets"] },
          ].map((b, i) => (
            <g key={b.t}>
              <rect x={b.x} y={40} width={150} height={150} rx={14} fill="var(--panel-2)" stroke={i === 4 ? "var(--mint)" : "var(--line-strong)"} />
              <text x={b.x + 14} y={72} className="flow-t">
                {b.t}
              </text>
              {b.s.map((line, j) => (
                <text key={j} x={b.x + 14} y={104 + j * 22} className="flow-s">
                  {line}
                </text>
              ))}
              {i < 4 && <path d={`M${b.x + 155} 115 h20`} stroke="var(--mint)" strokeWidth={2} markerEnd="url(#arr)" />}
            </g>
          ))}
          <defs>
            <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0 0 10 5 0 10z" fill="var(--mint)" />
            </marker>
          </defs>
          <text x={20} y={228} className="flow-s muted-fill">
            Steps 2–3 happen thousands of times per epoch, off-chain, in about a millisecond each. Steps 4–5 happen once every {cfg.epochSeconds}s.
          </text>
        </svg>
      </div>

      <div className="grid2">
        <div className="panel">
          <h3>What the contract guarantees</h3>
          <ul>
            <li>Nothing moves without a session-key signature (EOA or ERC-1271 smart account).</li>
            <li>A pair only ever pays <code>cumulative − alreadyCleared</code>: replays and reordering are impossible.</li>
            <li>Σ nets = 0 every epoch; a batch that leaves anyone below zero reverts.</li>
            <li>Per-request price ceiling, hourly budget, lifetime cap, expiry, ERC-8004-only payees: enforced per voucher, up the whole delegation chain.</li>
            <li>Policy breaches are recorded, not just reverted: three strikes freeze the key.</li>
            <li>Withdrawals wait {">"} one epoch, so collateral can't be pulled out from under signed vouchers.</li>
            <li>Paused or not, members can always withdraw.</li>
          </ul>
        </div>
        <div className="panel">
          <h3>Why it matters for QDay</h3>
          <ul>
            <li>
              <b>Agentic payments at scale.</b> Thousands of x402 payments, one Aevum transaction, and the money moved is only the net.
            </li>
            <li>
              <b>Post-quantum ready.</b> ML-DSA-65 signatures are ~3.3 KB. Verifying one per payment can't scale; verifying one per
              member per epoch can. Session keys can be ERC-1271 accounts today, and PQ accounts on QDay's native PQ phase.
            </li>
            <li>
              <b>A network primitive.</b> Any x402 merchant can accept <code>ach-deferred</code> by calling{" "}
              <code>/api/authorize</code>; any agent wallet can pay with the SDK or the MCP server.
            </li>
            <li>
              <b>Business model.</b> An optional clearing fee (capped at 0.5%, 0 in this demo) paid on gross volume to the operator.
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
