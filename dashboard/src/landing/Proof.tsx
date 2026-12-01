import { useState } from "react";
import { CONTRACTS, EXPLORER, RPC, fmt, type EpochLite } from "./live";
import { Arrow, Check } from "./Icons";

type Verify = { state: "idle" | "busy" | "ok" | "fail"; block?: number; gas?: number; to?: string };

export function Proof({ epochs, online }: { epochs: EpochLite[]; online: boolean }) {
  const [v, setV] = useState<Record<string, Verify>>({});
  const [copied, setCopied] = useState<string | null>(null);

  const verify = async (hash: string) => {
    setV((x) => ({ ...x, [hash]: { state: "busy" } }));
    try {
      const r = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] }),
      });
      const j = (await r.json()) as { result?: { status: string; blockNumber: string; gasUsed: string; to: string } };
      if (!j.result) throw new Error("not found");
      setV((x) => ({
        ...x,
        [hash]: { state: j.result!.status === "0x1" ? "ok" : "fail", block: Number(j.result!.blockNumber), gas: Number(j.result!.gasUsed), to: j.result!.to },
      }));
    } catch {
      setV((x) => ({ ...x, [hash]: { state: "fail" } }));
    }
  };

  const copy = async (a: string) => {
    try {
      await navigator.clipboard.writeText(a);
      setCopied(a);
      setTimeout(() => setCopied(null), 1400);
    } catch {
      /* clipboard blocked: the address is still selectable */
    }
  };

  const max = Math.max(...epochs.map((e) => e.payments), 1);

  return (
    <div className="proof reveal">
      <div className="proof-table">
        <div className="pt-head">
          <span>Epoch</span>
          <span>Payments</span>
          <span className="hide-sm">Netted</span>
          <span className="hide-sm">Gas</span>
          <span>Transaction</span>
          <span />
        </div>
        {epochs.slice(0, 5).map((e) => {
          const s = v[e.txHash] ?? { state: "idle" };
          const netted = e.gross > 0 ? 1 - e.net / e.gross : 0;
          return (
            <div key={e.txHash} className="pt-row">
              <span className="mono pt-ep">#{e.epoch}</span>
              <span className="pt-pay">
                <span className="pt-spark" style={{ width: `${(e.payments / max) * 100}%` }} />
                <span className="mono">{fmt.int(e.payments)}</span>
              </span>
              <span className="mono hide-sm">{Math.round(netted * 100)}%</span>
              <span className="mono hide-sm">{fmt.compact(e.gas)}</span>
              <a className="mono pt-tx" href={`${EXPLORER}/tx/${e.txHash}`} target="_blank" rel="noreferrer">
                {fmt.short(e.txHash)} <Arrow size={11} />
              </a>
              <span className="pt-verify">
                {s.state === "idle" && (
                  <button className="chip-btn" onClick={() => verify(e.txHash)}>
                    Verify
                  </button>
                )}
                {s.state === "busy" && <span className="spin" />}
                {s.state === "ok" && (
                  <span className="verified" title={`block ${s.block}, ${s.gas} gas`}>
                    <Check size={12} /> block {fmt.int(s.block ?? 0)}
                  </span>
                )}
                {s.state === "fail" && <span className="unverified">not found</span>}
              </span>
            </div>
          );
        })}
        <div className="pt-foot">
          {online ? "Updates as each epoch lands." : "Recorded settlements. The live node is asleep right now."} Receipts are read from{" "}
          <span className="mono">rpc-test.qday.info</span> by your browser, not by us.
        </div>
      </div>

      <div className="addr-cards">
        {[
          { k: "ClearingHouse", a: CONTRACTS.clearingHouse, d: "Nets vouchers, holds collateral, enforces every session limit." },
          { k: "ERC-8004 registry", a: CONTRACTS.registry, d: "Agent identities. Payees must be registered here." },
          { k: "tUSD8", a: CONTRACTS.token, d: "The testnet stablecoin agents deposit, gaslessly via EIP-3009." },
        ].map((c) => (
          <div key={c.k} className="addr">
            <div className="addr-top">
              <span className="addr-k">{c.k}</span>
              <a href={`${EXPLORER}/address/${c.a}`} target="_blank" rel="noreferrer" aria-label={`${c.k} on the explorer`}>
                <Arrow size={13} />
              </a>
            </div>
            <button className="addr-v mono" onClick={() => copy(c.a)} title="Copy address">
              {fmt.short(c.a)}
              <span className={`copied ${copied === c.a ? "show" : ""}`}>copied</span>
            </button>
            <p>{c.d}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
