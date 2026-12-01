import { useState } from "react";
import { compact, short, txLink, type Config, type FeedEvent, type State } from "./api";

interface Row {
  label: string;
  hash: string;
  kind: "setup" | "epoch" | "action";
}

interface Check {
  ok: boolean;
  block?: number;
  gas?: number;
  fromCH?: boolean;
  error?: string;
}

/** Re-reads every transaction from the chain in the browser, so nobody has to trust this page. */
export function Evidence({ cfg, state, log }: { cfg: Config; state: State | null; log: FeedEvent[] }) {
  const [checks, setChecks] = useState<Record<string, Check | "…">>({});
  const rows: Row[] = [
    ...cfg.setupTxs.map((t) => ({ label: t.label, hash: t.hash, kind: "setup" as const })),
    ...[...(state?.epochs ?? [])].reverse().map((e) => ({
      label: `Epoch ${e.epoch}: ${e.payments.toLocaleString()} payments cleared, ${e.vouchers} vouchers`,
      hash: e.txHash,
      kind: "epoch" as const,
    })),
    ...log.flatMap((e) => (e.type === "onchain" ? [{ label: e.label, hash: e.txHash, kind: "action" as const }] : [])),
  ];
  const seen = new Set<string>();
  const unique = rows.filter((r) => (seen.has(r.hash) ? false : (seen.add(r.hash), true)));

  const verify = async (hash: string) => {
    setChecks((c) => ({ ...c, [hash]: "…" }));
    try {
      const r = await fetch(cfg.rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] }),
      });
      const j = (await r.json()) as { result?: { status: string; blockNumber: string; gasUsed: string; logs: { address: string }[]; to: string | null; contractAddress: string | null } };
      const res = j.result;
      if (!res) throw new Error("not found");
      const ch = cfg.clearingHouse.toLowerCase();
      setChecks((c) => ({
        ...c,
        [hash]: {
          ok: res.status === "0x1",
          block: Number(res.blockNumber),
          gas: Number(res.gasUsed),
          fromCH: res.logs.some((l) => l.address.toLowerCase() === ch) || res.to?.toLowerCase() === ch || res.contractAddress?.toLowerCase() === ch,
        },
      }));
    } catch (e) {
      setChecks((c) => ({ ...c, [hash]: { ok: false, error: (e as Error).message } }));
    }
  };

  const verifyAll = async () => {
    for (const r of unique) await verify(r.hash);
  };

  return (
    <section className="panel evidence">
      <div className="panel-head">
        <h2>On-chain evidence</h2>
        <span className="muted">
          Every transaction behind this demo. "Verify" asks {cfg.network === "aevum" ? "the public Aevum RPC" : "the RPC"} directly from your browser
          for the receipt.
        </span>
        <button className="btn primary" onClick={verifyAll}>
          Verify all {unique.length}
        </button>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>What</th>
              <th>Transaction</th>
              <th>Receipt (re-read live)</th>
            </tr>
          </thead>
          <tbody>
            {unique.map((r) => {
              const c = checks[r.hash];
              const href = txLink(cfg, r.hash);
              return (
                <tr key={r.hash}>
                  <td>
                    <span className={`pill ${r.kind}`}>{r.kind}</span> {r.label}
                  </td>
                  <td>
                    {href ? (
                      <a className="mono" href={href} target="_blank" rel="noreferrer">
                        {short(r.hash)} ↗
                      </a>
                    ) : (
                      <span className="mono">{short(r.hash)}</span>
                    )}
                  </td>
                  <td>
                    {!c && (
                      <button className="chip" onClick={() => verify(r.hash)}>
                        Verify
                      </button>
                    )}
                    {c === "…" && <span className="muted">checking…</span>}
                    {c && c !== "…" &&
                      (c.ok ? (
                        <span className="mint">
                          ✓ success · block {c.block?.toLocaleString()} · {compact(c.gas ?? 0)} gas{c.fromCH ? " · ClearingHouse" : ""}
                        </span>
                      ) : (
                        <span className="coral">✕ {c.error ?? "reverted"}</span>
                      ))}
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
