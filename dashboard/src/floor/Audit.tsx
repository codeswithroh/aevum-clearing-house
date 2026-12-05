import { useState } from "react";
import { NODE_URL } from "../api";
import { Check, Cross } from "../landing/Icons";

type Check = { id: string; label: string; ok: boolean; detail: string };
type State =
  | { phase: "idle" }
  | { phase: "running"; step: string }
  | { phase: "done"; ok: boolean; checks: Check[]; ms: number }
  | { phase: "error"; message: string };

/**
 * Re-derives a settled epoch in the browser: the node is asked only for its claim, everything else
 * is read straight from the public Aevum RPC by @codeswithroh/ach-sdk's auditEpoch. viem and the
 * SDK load on first click, so the floor's first paint stays light.
 */
export function AuditEpoch({ epoch }: { epoch: number }) {
  const [s, setS] = useState<State>({ phase: "idle" });

  async function run() {
    const t0 = performance.now();
    setS({ phase: "running", step: "Loading the verifier" });
    try {
      const [{ createPublicClient, http }, { auditEpoch, AEVUM_TESTNET }] = await Promise.all([
        import("viem"),
        import("@codeswithroh/ach-sdk"),
      ]);
      const client = createPublicClient({ transport: http(AEVUM_TESTNET.rpc, { batch: { batchSize: 50 }, retryCount: 2 }) });
      const audit = await auditEpoch({
        epoch,
        client,
        nodeUrl: NODE_URL || window.location.origin,
        chainId: AEVUM_TESTNET.chainId,
        clearingHouse: AEVUM_TESTNET.clearingHouse,
        onProgress: (step) => setS({ phase: "running", step }),
      });
      setS({ phase: "done", ok: audit.ok, checks: audit.checks, ms: performance.now() - t0 });
    } catch (e) {
      setS({ phase: "error", message: e instanceof Error ? e.message.split("\n")[0] : String(e) });
    }
  }

  const passed = s.phase === "done" ? s.checks.filter((c) => c.ok).length : 0;
  return (
    <section className="fl-dr-sec fl-audit" aria-live="polite">
      <div className="fl-audit-h">
        <h4>Audit from the chain</h4>
        {s.phase === "done" ? (
          <span className={`fl-audit-v ${s.ok ? "ok" : "bad"}`}>
            {s.ok ? <Check size={11} /> : <Cross size={11} />}
            {s.ok ? "Verified" : "Mismatch"} · {passed}/{s.checks.length}
          </span>
        ) : (
          <button className="fl-audit-go" onClick={run} disabled={s.phase === "running"}>
            {s.phase === "running" ? <span className="spin" /> : null}
            {s.phase === "error" ? "Retry audit" : s.phase === "running" ? "Auditing" : "Audit this epoch"}
          </button>
        )}
      </div>

      {s.phase === "idle" && (
        <p className="fl-audit-note">Your browser re-checks every signature, amount, net and balance against the public RPC.</p>
      )}
      {s.phase === "running" && <p className="fl-audit-note mono">{s.step}…</p>}
      {s.phase === "error" && <p className="fl-audit-note bad">{s.message}</p>}
      {s.phase === "done" && (
        <>
          <ul className="fl-audit-list">
            {s.checks.map((c, i) => (
              <li key={c.id} className={c.ok ? "ok" : "bad"} style={{ animationDelay: `${i * 40}ms` }}>
                <i>{c.ok ? <Check size={10} /> : <Cross size={10} />}</i>
                <span>{c.label}</span>
                <small className="mono">{c.detail}</small>
              </li>
            ))}
          </ul>
          <p className="fl-audit-note mono">
            {(s.ms / 1000).toFixed(1)}s in this browser · CLI: pnpm ach verify-epoch {epoch}
          </p>
        </>
      )}
    </section>
  );
}
