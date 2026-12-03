import { useEffect, useState, type ReactNode } from "react";
import { CONTRACTS, EXPLORER, REPO } from "../landing/live";
import { Arrow, Check, Logo } from "../landing/Icons";
import { highlight } from "../landing/Developers";

const NODE = "https://ach-node-production.up.railway.app";
const BLOB = `${REPO}/blob/main`;
const TREE = `${REPO}/tree/main`;

const TOC = [
  { id: "quickstart", label: "Quickstart" },
  { id: "protocol", label: "Protocol" },
  { id: "sdk", label: "SDK" },
  { id: "merchant", label: "Merchant guide" },
  { id: "mcp", label: "Claude over MCP" },
  { id: "security", label: "Security model" },
] as const;

export function Docs() {
  const active = useActiveSection();
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 12);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);

  return (
    <div className="lp docs">
      <header className={`nav ${scrolled ? "scrolled" : ""}`}>
        <a className="nav-brand" href="/">
          <Logo size={28} />
          <span>
            Aevum <em>Clearing House</em>
          </span>
        </a>
        <nav className="nav-links" aria-label="Site">
          <a href="/">Overview</a>
          <a href="/docs" aria-current="page" className="on">
            Docs
          </a>
          <a href="/app">Live floor</a>
        </nav>
        <div className="nav-cta">
          <a className="btn ghost sm hide-sm" href={REPO} target="_blank" rel="noreferrer">
            GitHub
          </a>
          <a className="btn primary sm" href="/app">
            Open live floor
          </a>
        </div>
      </header>

      <section className="docs-hero">
        <span className="eyebrow">Developer docs</span>
        <h1 className="docs-title">
          Pay per request. <em>Settle the difference.</em>
        </h1>
        <p className="docs-lede">
          <code>ach-deferred</code> is an x402 scheme where agents sign vouchers instead of sending transactions. A clearing node authorizes each one
          before the merchant serves, and the contract nets everyone's vouchers in one transaction per epoch.
        </p>
        <div className="docs-pkgs">
          <PkgPill name="@codeswithroh/ach-sdk" />
          <PkgPill name="@codeswithroh/ach-mcp" />
          <a className="docs-chip" href={`${BLOB}/docs/PROTOCOL.md`} target="_blank" rel="noreferrer">
            PROTOCOL.md <Arrow size={12} />
          </a>
        </div>
      </section>

      <div className="docs-shell">
        <aside className="docs-toc" aria-label="On this page">
          <span className="docs-toc-k">On this page</span>
          {TOC.map((t) => (
            <a key={t.id} href={`#${t.id}`} className={active === t.id ? "on" : ""}>
              {t.label}
            </a>
          ))}
          <div className="docs-toc-net">
            <span className="docs-toc-k">Network</span>
            <Fact k="Chain" v="Aevum testnet · 44005" />
            <Fact k="ClearingHouse" v={short(CONTRACTS.clearingHouse)} href={`${EXPLORER}/address/${CONTRACTS.clearingHouse}`} />
            <Fact k="Token" v={`tUSD8 · ${short(CONTRACTS.token)}`} href={`${EXPLORER}/address/${CONTRACTS.token}`} />
          </div>
        </aside>

        <main className="docs-main">
          <Quickstart />
          <Protocol />
          <Sdk />
          <Merchant />
          <Mcp />
          <Security />
        </main>
      </div>

      <footer className="foot">
        <div className="foot-brand">
          <Logo size={22} />
          <span>Aevum Clearing House</span>
        </div>
        <div className="foot-links">
          <a href="/">Overview</a>
          <a href="/app">Live floor</a>
          <a href={`${BLOB}/docs/PROTOCOL.md`} target="_blank" rel="noreferrer">
            Protocol spec
          </a>
          <a href={`${BLOB}/SECURITY.md`} target="_blank" rel="noreferrer">
            Security
          </a>
          <a href={REPO} target="_blank" rel="noreferrer">
            GitHub
          </a>
        </div>
        <p className="foot-note">Built for the Aevum Builder Challenge #1. MIT licensed. Testnet only, unaudited.</p>
      </footer>
    </div>
  );
}

// ───────────────────────────── sections ─────────────────────────────

function Quickstart() {
  return (
    <Sec id="quickstart" n="01" title="Quickstart" sub="Three ways in. Each runs against the public node on Aevum testnet.">
      <div className="qs-grid">
        <QsCard tone="peri" k="Pay" t="An agent buys over x402" cmd="pnpm example:buyer" href={`${TREE}/examples/buyer-script`} />
        <QsCard tone="sky" k="Accept" t="A merchant in 52 lines" cmd="pnpm example:merchant" href={`${TREE}/examples/merchant-hono`} />
        <QsCard tone="mint" k="Claude" t="Let a model pay, with caps" cmd="npx -y @codeswithroh/ach-mcp" href="#mcp" />
      </div>
      <Code file="terminal" lang="sh">{`git clone ${REPO} && cd aevum-clearing-house
pnpm install
pnpm example:merchant      # terminal 1: http://localhost:8788/fortune
pnpm example:buyer         # terminal 2: pays the node and the merchant`}</Code>
      <Output
        lines={[
          ["✓", "Quarry market data (public node): paid 0.0020 tUSD8 in 622 ms, settles in epoch 636"],
          ["✓", "Fortune (example merchant): paid 0.0010 tUSD8 in 132 ms, settles in epoch 636"],
          ["✓", "Fortune again (cumulative voucher): paid 0.0010 tUSD8 in 107 ms, settles in epoch 636"],
        ]}
        note="A real run on Dec 3, 2026. The buyer needs a funded member and a session key; in the repo it uses the setup's guest agent."
      />
    </Sec>
  );
}

const FLOW = [
  { k: "402", t: "Quote", d: "Merchant answers PAYMENT-REQUIRED: price, payee, clearing house, node." },
  { k: "sig", t: "Sign", d: "Client checks its ceiling, signs the next cumulative voucher. No gas." },
  { k: "ok", t: "Authorize", d: "Node re-checks every on-chain rule plus solvency. Merchant serves." },
  { k: "net", t: "Settle", d: "Each epoch one settle() call clears all vouchers and moves only nets." },
];

function Protocol() {
  return (
    <Sec id="protocol" n="02" title="Protocol" sub="Standard x402 v2 headers, a new scheme name, and a voucher instead of a transfer.">
      <ol className="flow">
        {FLOW.map((f, i) => (
          <li key={f.k} className="flow-step" style={{ ["--i" as string]: i }}>
            <span className="flow-k mono">{f.k}</span>
            <b>{f.t}</b>
            <span>{f.d}</span>
          </li>
        ))}
      </ol>

      <div className="docs-two">
        <div className="docs-card">
          <h4>Headers</h4>
          <Table
            head={["Header", "Direction"]}
            rows={[
              [<code key="a">PAYMENT-REQUIRED</code>, "merchant → client, with 402"],
              [<code key="b">PAYMENT-SIGNATURE</code>, "client → merchant"],
              [<code key="c">PAYMENT-RESPONSE</code>, "merchant → client"],
            ]}
          />
          <p className="docs-small">Each value is base64 of UTF-8 JSON. Big integers are decimal strings. v1 names (X-PAYMENT) are accepted.</p>
        </div>
        <div className="docs-card">
          <h4>Cumulative vouchers</h4>
          <CumulativeBar />
          <p className="docs-small">
            A voucher says “payer owes payee this much in total”. Only the increase over what already cleared moves, so resubmitting is harmless and
            there are no nonces.
          </p>
        </div>
      </div>

      <Code file="voucher (EIP-712)" lang="ts">{`domain  = { name: "Aevum Clearing House", version: "1", chainId: 44005,
            verifyingContract: "${CONTRACTS.clearingHouse}" }
Voucher = { payer: address, payee: address, session: address,
            cumulative: uint128,   // running total, tUSD8 base units
            calls: uint64 }        // running count, caps the average price`}</Code>
    </Sec>
  );
}

function Sdk() {
  return (
    <Sec id="sdk" n="03" title="SDK" sub="@codeswithroh/ach-sdk: ESM and CommonJS with types. viem is a peer dependency. Node 18+, browsers, Deno, Bun.">
      <Code file="agent.ts" lang="ts">{`import { AchClient } from "@codeswithroh/ach-sdk";

const ach = new AchClient({
  session,                     // privateKeyToAccount(sessionKey): holds no money
  payer,                       // the member whose collateral pays
  chainId: 44005,
  clearingHouse: "${CONTRACTS.clearingHouse}",
  maxPricePerCall: 10_000n,    // 0.01 tUSD8: refuse anything above, before signing
  approve: (req) => req.extra.payeeAgentId !== "0" || "payee has no ERC-8004 identity",
});

const res = await ach.fetch("${NODE}/agents/quarry/market", { method: "POST" });
console.log(res.receipt);      // amount, cumulative, calls, the epoch that settles it`}</Code>
      <Table
        head={["Export", "Use"]}
        rows={[
          [<code key="1">AchClient</code>, "fetch() that answers 402s with vouchers; serializes per payee; resyncs on stale"],
          [<code key="2">PaymentRefused</code>, "thrown with a reason: price_above_ceiling, wrong_clearing_house, not_approved, …"],
          [<code key="3">paymentRequired · readPaymentHeader</code>, "merchant side of the handshake"],
          [<code key="4">signVoucher · voucherTypedData</code>, "EIP-712 vouchers, digest pinned to the live contract"],
          [<code key="5">signDelegation</code>, "give a sub-agent a capped child session"],
          [<code key="6">clearingHouseAbi</code>, "read or call the contract with viem"],
        ]}
      />
    </Sec>
  );
}

const CHECKS = [
  "Signature by a live session of the payer (EOA or ERC-1271)",
  "Not revoked, not frozen, not expired, along the whole delegation chain",
  "Payee has an ERC-8004 identity, if the session requires it",
  "Cumulative and calls above the last accepted voucher",
  "Per-request ceiling, hourly and lifetime budgets",
  "Payer's collateral covers what it owes",
];

function Merchant() {
  return (
    <Sec id="merchant" n="04" title="Merchant guide" sub="Quote, hand the voucher to a node, serve. The node applies the same rules the contract applies at settlement.">
      <div className="docs-two wide-left">
        <Code file="merchant.ts" lang="ts">{`app.get("/fortune", async (c) => {
  const v = readPaymentHeader(c.req.raw.headers);
  if (!v) return quote402(c);                    // PAYMENT-REQUIRED

  const r = await fetch("${NODE}/api/authorize", {
    method: "POST",
    body: JSON.stringify({ voucher: encodeVoucher(v), minIncrement: PRICE }),
  }).then((r) => r.json());

  if (!r.ok) return quote402(c, r.reason);       // e.g. "budget", "stale"
  c.header("PAYMENT-RESPONSE", receipt(v, r));   // epoch, settlesInSeconds
  return c.json({ result: fortune() });
});`}</Code>
        <div className="docs-card">
          <h4>The node checks</h4>
          <ul className="checks">
            {CHECKS.map((x) => (
              <li key={x}>
                <span className="check-dot">
                  <Check size={11} />
                </span>
                {x}
              </li>
            ))}
          </ul>
          <a className="docs-link" href={`${TREE}/examples/merchant-hono`} target="_blank" rel="noreferrer">
            Full example <Arrow size={12} />
          </a>
        </div>
      </div>
      <p className="docs-small">
        To be paid at your own address, register an ERC-8004 identity and <code>join</code> the ClearingHouse. Payment is final for you once the
        node authorizes; it clears in the next epoch.
      </p>
    </Sec>
  );
}

function Mcp() {
  return (
    <Sec id="mcp" n="05" title="Claude over MCP" sub="@codeswithroh/ach-mcp gives a model a wallet it cannot empty: a session key with caps, an expiry and no withdrawals.">
      <Code file="terminal" lang="sh">{`claude mcp add ach \\
  -e ACH_SESSION_KEY=0x… \\
  -e ACH_PAYER=0x… \\
  -- npx -y @codeswithroh/ach-mcp

# then: "list ACH services and buy Atlas's report"`}</Code>
      <div className="tools-row">
        {[
          ["ach_list_services", "catalog and prices"],
          ["ach_buy", "pay for one request"],
          ["ach_balance", "balance and budget left"],
          ["ach_network_status", "cleared, gross, net"],
        ].map(([n, d]) => (
          <div key={n} className="tool">
            <code>{n}</code>
            <span>{d}</span>
          </div>
        ))}
      </div>
      <Table
        head={["Env", "Default"]}
        rows={[
          [<code key="1">ACH_SESSION_KEY · ACH_PAYER</code>, "required (in the repo: the setup's guest agent)"],
          [<code key="2">ACH_NODE_URL</code>, "the public node; chain and ClearingHouse come from /api/config"],
          [<code key="3">ACH_MAX_PRICE</code>, "10000 = 0.01 tUSD8 per request"],
        ]}
      />
    </Sec>
  );
}

const LAYERS = [
  { k: "Client", t: "Before signing", d: "Price ceiling, clearing house, network and an approve hook. A poisoned quote is never signed.", tone: "peri" },
  { k: "Node", t: "Before serving", d: "Every contract rule plus solvency, atomically. Refusals come back as a reason code.", tone: "sky" },
  { k: "Contract", t: "At settlement", d: "Re-validates every voucher. A policy breach is a strike; three freeze the key.", tone: "mint" },
] as const;

function Security() {
  return (
    <Sec id="security" n="06" title="Security model" sub="Agents hold a session key, never funds. Three independent layers refuse a bad payment.">
      <div className="layers">
        {LAYERS.map((l, i) => (
          <div key={l.k} className={`layer tone-${l.tone}`}>
            <span className="layer-n mono">{i + 1}</span>
            <b>{l.k}</b>
            <span className="layer-t">{l.t}</span>
            <p>{l.d}</p>
          </div>
        ))}
      </div>
      <details className="docs-card codes">
        <summary>
          <h4>Refusal codes</h4>
          <span className="docs-small">node reason → on-chain reject</span>
        </summary>
        <Table
          head={["Reason", "Meaning"]}
          rows={[
            ["bad_signature", "does not recover to the session (or ERC-1271 says no)"],
            ["unknown_session", "not granted, or granted by another member"],
            ["frozen · revoked · expired", "kill switch, owner revoke, or past expiry, anywhere in the chain"],
            ["unregistered_payee", "session pays ERC-8004 identities only"],
            ["stale", "not above the latest voucher; resync from /api/pair"],
            ["per_call_cap · budget", "above the average ceiling, or the hourly / lifetime cap"],
            ["insufficient_funds", "collateral does not cover what the payer owes"],
            ["underpaid", "increment below the merchant's price"],
          ].map(([a, b]) => [<code key={a}>{a}</code>, b])}
        />
      </details>
      <p className="docs-small">
        Threat model, slither triage and known limits:{" "}
        <a className="docs-link inline" href={`${BLOB}/SECURITY.md`} target="_blank" rel="noreferrer">
          SECURITY.md
        </a>
        . Every rule is in{" "}
        <a className="docs-link inline" href={`${BLOB}/docs/PROTOCOL.md`} target="_blank" rel="noreferrer">
          PROTOCOL.md
        </a>
        .
      </p>
    </Sec>
  );
}

// ───────────────────────────── pieces ─────────────────────────────

function Sec({ id, n, title, sub, children }: { id: string; n: string; title: string; sub: string; children: ReactNode }) {
  return (
    <section id={id} className="docs-sec">
      <div className="docs-sec-head">
        <span className="docs-n mono">{n}</span>
        <h2>{title}</h2>
      </div>
      <p className="docs-sub">{sub}</p>
      {children}
    </section>
  );
}

function Code({ file, lang, children }: { file: string; lang: "ts" | "sh"; children: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(children);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard blocked */
    }
  };
  return (
    <div className="code-card docs-code" data-lang={lang}>
      <div className="code-top">
        <span className="dots3" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className="code-file">{file}</span>
        <button className="code-copy" onClick={copy} aria-label={`Copy ${file}`}>
          {copied ? (
            <>
              <Check size={12} /> Copied
            </>
          ) : (
            "Copy"
          )}
        </button>
      </div>
      <pre className="code">
        <code>{highlight(children)}</code>
      </pre>
    </div>
  );
}

function Output({ lines, note }: { lines: [string, string][]; note: string }) {
  return (
    <figure className="out">
      {lines.map(([m, t]) => (
        <div key={t} className="out-line mono">
          <span className="out-ok">{m}</span>
          {t}
        </div>
      ))}
      <figcaption>{note}</figcaption>
    </figure>
  );
}

function Table({ head, rows }: { head: [string, string]; rows: ReactNode[][] }) {
  return (
    <div className="docs-table" role="table">
      <div className="dt-row dt-head" role="row">
        {head.map((h) => (
          <span key={h} role="columnheader">
            {h}
          </span>
        ))}
      </div>
      {rows.map((r, i) => (
        <div key={i} className="dt-row" role="row">
          {r.map((c, j) => (
            <span key={j} role="cell">
              {c}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

function QsCard({ tone, k, t, cmd, href }: { tone: string; k: string; t: string; cmd: string; href: string }) {
  const ext = href.startsWith("http");
  return (
    <a className={`qs tone-${tone}`} href={href} target={ext ? "_blank" : undefined} rel={ext ? "noreferrer" : undefined}>
      <span className="qs-k">{k}</span>
      <b>{t}</b>
      <code>{cmd}</code>
      <span className="qs-go">
        <Arrow size={14} />
      </span>
    </a>
  );
}

/** Cleared part of a pair vs the increment a new voucher adds. */
function CumulativeBar() {
  return (
    <div className="cum" aria-label="Voucher 7 of a pair: 12,000 already cleared, 2,000 new">
      <div className="cum-bar">
        <span className="cum-cleared" style={{ width: "72%" }}>
          cleared 0.012
        </span>
        <span className="cum-new" style={{ width: "14%" }}>
          +0.002
        </span>
      </div>
      <div className="cum-scale mono">
        <span>0</span>
        <span>cumulative 0.014 tUSD8 · calls 7</span>
      </div>
    </div>
  );
}

function PkgPill({ name }: { name: string }) {
  const v = useNpmVersion(name);
  return (
    <a
      className={`docs-chip pkg ${v ? "live" : ""}`}
      href={v ? `https://www.npmjs.com/package/${name}` : `${TREE}/${name === "@codeswithroh/ach-sdk" ? "packages/ach" : "mcp"}`}
      target="_blank"
      rel="noreferrer"
    >
      <span className="pkg-dot" />
      <span className="mono">{name}</span>
      <span className="pkg-v">{v === undefined ? "…" : v ? `v${v} on npm` : "build from repo"}</span>
    </a>
  );
}

function Fact({ k, v, href }: { k: string; v: string; href?: string }) {
  return (
    <div className="fact">
      <span>{k}</span>
      {href ? (
        <a className="mono" href={href} target="_blank" rel="noreferrer">
          {v}
        </a>
      ) : (
        <span className="mono">{v}</span>
      )}
    </div>
  );
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Published version from the npm registry (CORS-enabled): null if not published, undefined while loading. */
function useNpmVersion(name: string) {
  const [v, setV] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    // The search endpoint answers 200 even for unpublished names, so the console stays clean.
    fetch(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(name)}&size=5`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { objects?: { package: { name: string; version: string } }[] } | null) => {
        const hit = j?.objects?.find((o) => o.package.name === name);
        if (live) setV(hit?.package.version ?? null);
      })
      .catch(() => live && setV(null));
    return () => {
      live = false;
    };
  }, [name]);
  return v;
}

function useActiveSection() {
  const [active, setActive] = useState<string>(TOC[0].id);
  useEffect(() => {
    if (!("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver(
      (entries) => {
        const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (vis[0]) setActive(vis[0].target.id);
      },
      { rootMargin: "-90px 0px -60% 0px" },
    );
    TOC.forEach((t) => {
      const el = document.getElementById(t.id);
      if (el) io.observe(el);
    });
    return () => io.disconnect();
  }, []);
  return active;
}
