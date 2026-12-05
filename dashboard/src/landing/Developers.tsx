import { useState, type ReactNode } from "react";
import { Check } from "./Icons";

const NODE = "https://ach-node-production.up.railway.app";

const TABS = [
  {
    id: "pay",
    label: "Pay as an agent",
    note: "AchClient answers 402s by signing a voucher. maxPricePerCall is enforced before anything is signed, whatever the server asks for.",
    lang: "ts",
    code: `import { AchClient } from "@codeswithroh/ach-sdk";

const ach = new AchClient({
  session,                     // the agent's scoped key, holds no money
  payer: owner,                // the member whose collateral pays
  chainId: 44005,
  clearingHouse: "0x3a68…7daa",
  maxPricePerCall: 10_000n,    // 0.01 tUSD8, refuse anything above
});

const res = await ach.fetch("${NODE}/agents/quarry/market", { method: "POST" });
console.log(res.receipt);      // amount, cumulative, the epoch it settles in`,
  },
  {
    id: "accept",
    label: "Accept as a merchant",
    note: "Quote with a 402, then ask the node to authorize the voucher you were handed. Same rules the contract applies at settlement.",
    lang: "ts",
    code: `import { paymentRequired, readPaymentHeader } from "@codeswithroh/ach-sdk";

const voucher = readPaymentHeader(req.headers);
if (!voucher) return res.status(402).json(paymentRequired([quote]));

const ok = await fetch("${NODE}/api/authorize", {
  method: "POST",
  body: JSON.stringify({ voucher, minIncrement: quote.amount }),
}).then((r) => r.ok);

if (ok) serve(req);            // paid; it clears in the next epoch`,
  },
  {
    id: "mcp",
    label: "Let Claude pay",
    note: "The MCP server holds only a session key: capped, expiring, registered payees only, no withdrawals.",
    lang: "sh",
    code: `claude mcp add ach \\
  -e ACH_SESSION_KEY=0x… \\
  -e ACH_PAYER=0x… \\
  -- npx -y @codeswithroh/ach-mcp

# then, in Claude:
#   "list ACH services and buy Atlas's report"`,
  },
] as const;

const KW = /\b(import|from|const|await|return|if|new|true|false)\b/g;

/** A deliberately tiny highlighter: comments, strings, numbers, keywords. */
export function highlight(src: string): ReactNode[] {
  const out: ReactNode[] = [];
  src.split("\n").forEach((line, li) => {
    const parts: ReactNode[] = [];
    const cm = /(^|\s)(\/\/|#)/.exec(line); // a comment starts after whitespace, so "https://" stays a string
    const cIdx = cm ? cm.index + cm[1].length : -1;
    const code = cIdx >= 0 ? line.slice(0, cIdx) : line;
    const comment = cIdx >= 0 ? line.slice(cIdx) : "";
    const re = /("[^"]*"|`[^`]*`|'[^']*'|\b\d[\d_]*n?\b)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    let k = 0;
    const pushPlain = (t: string) => {
      let l2 = 0;
      let mm: RegExpExecArray | null;
      KW.lastIndex = 0;
      while ((mm = KW.exec(t))) {
        if (mm.index > l2) parts.push(t.slice(l2, mm.index));
        parts.push(
          <span key={`k${li}-${k++}`} className="tok-k">
            {mm[0]}
          </span>,
        );
        l2 = mm.index + mm[0].length;
      }
      if (l2 < t.length) parts.push(t.slice(l2));
    };
    while ((m = re.exec(code))) {
      if (m.index > last) pushPlain(code.slice(last, m.index));
      parts.push(
        <span key={`s${li}-${k++}`} className={/^\d/.test(m[0]) ? "tok-n" : "tok-s"}>
          {m[0]}
        </span>,
      );
      last = m.index + m[0].length;
    }
    if (last < code.length) pushPlain(code.slice(last));
    if (comment)
      parts.push(
        <span key={`c${li}`} className="tok-c">
          {comment}
        </span>,
      );
    out.push(
      <span key={li} className="code-line">
        {parts}
        {"\n"}
      </span>,
    );
  });
  return out;
}

export function Developers() {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("pay");
  const [copied, setCopied] = useState(false);
  const t = TABS.find((x) => x.id === tab)!;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(t.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard blocked */
    }
  };
  return (
    <div className="dev reveal">
      <div className="dev-side">
        <div className="dev-tabs" role="tablist">
          {TABS.map((x) => (
            <button key={x.id} role="tab" aria-selected={tab === x.id} className={tab === x.id ? "on" : ""} onClick={() => setTab(x.id)}>
              {x.label}
            </button>
          ))}
        </div>
        <p className="dev-note" key={t.id}>
          {t.note}
        </p>
        <ul className="dev-facts">
          <li>
            <b>ach-deferred</b> x402 v2 scheme
          </li>
          <li>
            <b>EIP-712</b> cumulative vouchers
          </li>
          <li>
            <b>ERC-1271</b> smart-account session keys
          </li>
          <li>
            <b>EIP-3009</b> gasless deposits
          </li>
        </ul>
      </div>
      <div className="code-card">
        <div className="code-top">
          <span className="dots3">
            <i />
            <i />
            <i />
          </span>
          <span className="code-file">{t.lang === "sh" ? "terminal" : t.id === "pay" ? "agent.ts" : "merchant.ts"}</span>
          <button className="code-copy" onClick={copy}>
            {copied ? (
              <>
                <Check size={12} /> Copied
              </>
            ) : (
              "Copy"
            )}
          </button>
        </div>
        <pre className="code" key={t.id} tabIndex={0}>
          <code>{highlight(t.code)}</code>
        </pre>
      </div>
    </div>
  );
}
