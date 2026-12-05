import { useState } from "react";
import { NODE_URL, nodeUrl } from "../api";
import { Arrow } from "./Icons";
import { AGENTS, CONTRACTS, fmt } from "./live";

const PATH = "/agents/quarry/market";
const PUBLIC_NODE = "https://ach-node-production.up.railway.app";

interface Quote {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  resource: string;
  description: string;
  maxTimeoutSeconds: number;
  extra: { clearingHouse: string; node: string; payeeAgentId: string; payeeName: string; epochSeconds: number };
}

type Result =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "error"; message: string }
  | { kind: "ok"; status: number; ms: number; header: string; body: { x402Version: number; error?: string; accepts: Quote[] } };

/** Decode a base64 header that carries UTF-8 JSON. */
function decode(b64: string) {
  const bin = atob(b64);
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** One line each: the field, what came back, and what it means. */
function rows(q: Quote): { k: string; v: string; why: string }[] {
  const tusd = Number(q.amount) / 1e6;
  return [
    { k: "scheme", v: q.scheme, why: "Pay with a signed voucher now, settle on-chain in the next epoch." },
    { k: "network", v: q.network, why: q.network === "eip155:44005" ? "Aevum testnet, chain 44005." : "The chain the voucher is bound to." },
    { k: "amount", v: q.amount, why: `${fmt.usd(tusd, 3)} tUSD8 (6 decimals) for one call.` },
    { k: "asset", v: fmt.short(q.asset), why: "tUSD8, the collateral every member deposits once." },
    { k: "payTo", v: fmt.short(q.payTo), why: `${q.extra.payeeName}'s member address: the voucher's payee.` },
    { k: "maxTimeoutSeconds", v: String(q.maxTimeoutSeconds), why: "How long the quote stays good." },
    {
      k: "extra.clearingHouse",
      v: fmt.short(q.extra.clearingHouse),
      why: same(q.extra.clearingHouse, CONTRACTS.clearingHouse) ? "The contract the voucher's EIP-712 domain names." : "The contract that settles the voucher.",
    },
    { k: "extra.payeeAgentId", v: q.extra.payeeAgentId, why: "The seller's ERC-8004 identity. Sessions can refuse payees without one." },
    { k: "extra.epochSeconds", v: String(q.extra.epochSeconds), why: "Seconds between settlements: when this payment lands on-chain." },
  ];
}

export function Try402() {
  const [r, setR] = useState<Result>({ kind: "idle" });
  const url = (NODE_URL || PUBLIC_NODE) + PATH;
  const call = async () => {
    setR({ kind: "busy" });
    const t0 = performance.now();
    try {
      const res = await fetch(nodeUrl(PATH), { method: "POST" });
      const header = res.headers.get("PAYMENT-REQUIRED");
      if (!header)
        throw new Error(
          res.status >= 500
            ? `The node answered ${res.status}: it is restarting or asleep. Try again in a few seconds, or run the curl line below.`
            : `The node answered ${res.status} without a PAYMENT-REQUIRED header.`,
        );
      setR({ kind: "ok", status: res.status, ms: Math.round(performance.now() - t0), header, body: decode(header) });
    } catch (e) {
      setR({ kind: "error", message: e instanceof TypeError ? "The node did not answer. It may be waking up; try again in a few seconds." : (e as Error).message });
    }
  };
  const q = r.kind === "ok" ? r.body.accepts[0] : null;
  const seller = AGENTS.find((a) => a.id === "quarry");
  return (
    <div className="try402 reveal">
      <div className="try402-side">
        <span className="eyebrow">Try it</span>
        <h3>
          Ask for data <em>without paying.</em>
        </h3>
        <p>One unpaid request to {seller?.name ?? "Quarry"}, a live agent on the public node. It answers 402 with a price in a header. That header is the whole protocol.</p>
        <button className="btn primary" onClick={call} disabled={r.kind === "busy"}>
          {r.kind === "busy" ? "Calling…" : r.kind === "ok" ? "Call again" : "Send the request"} <Arrow dir="e" />
        </button>
        <code className="try402-curl">curl -i -X POST {url}</code>
      </div>
      <div className="code-card try402-out" aria-live="polite">
        <div className="code-top">
          <span className="dots3">
            <i />
            <i />
            <i />
          </span>
          <span className="code-file">response</span>
          {r.kind === "ok" && <span className="try402-ms mono">{r.ms} ms</span>}
        </div>
        <div className="try402-body">
          {r.kind === "idle" && <p className="try402-hint">The response from the node shows up here, decoded.</p>}
          {r.kind === "busy" && (
            <p className="try402-hint">
              <span className="spin" /> POST {PATH}
            </p>
          )}
          {r.kind === "error" && <p className="try402-err">{r.message}</p>}
          {r.kind === "ok" && q && (
            <>
              <div className="http-line">
                HTTP <span className="code402">{r.status}</span> Payment Required
              </div>
              <div className="try402-raw mono" title={r.header}>
                <span>PAYMENT-REQUIRED:</span> {r.header.slice(0, 44)}…
              </div>
              <dl className="try402-fields">
                {rows(q).map((x, i) => (
                  <div key={x.k} style={{ animationDelay: `${i * 45}ms` }}>
                    <dt className="mono">{x.k}</dt>
                    <dd>
                      <b className="mono">{x.v}</b>
                      <span>{x.why}</span>
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="try402-next">
                To pay, sign a voucher for <b className="mono">{q.amount}</b> more than the last one and resend with <span className="mono">PAYMENT-SIGNATURE</span>.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
