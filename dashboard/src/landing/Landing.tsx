import { useEffect, useState } from "react";
import { Scene } from "./Scene";
import { AGENTS, CONTRACTS, EXPLORER, REPO, fmt, useCountUp, useLive, useReveal } from "./live";
import { Arrow, Logo } from "./Icons";
import { Calculator } from "./Calculator";
import { Steps } from "./Steps";
import { Controls } from "./Controls";
import { Proof } from "./Proof";
import { Developers } from "./Developers";
import { Try402 } from "./Try402";

export function Landing() {
  const live = useLive();
  useReveal();
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 12);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);

  const neverMoved = live.totals.gross > 0 ? 1 - live.totals.net / live.totals.gross : 0.95;

  return (
    <div className="lp">
      <header className={`nav ${scrolled ? "scrolled" : ""}`}>
        <a className="nav-brand" href="/">
          <Logo size={28} />
          <span>
            Aevum <em>Clearing House</em>
          </span>
        </a>
        <nav className="nav-links" aria-label="Sections">
          <a href="#problem">Why netting</a>
          <a href="#how">How it works</a>
          <a href="#controls">Controls</a>
          <a href="#proof">Proof</a>
          <a href="#build">Developers</a>
          <a href="/docs">Docs</a>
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

      <main>
        <section className="hero">
          <div className="hero-sky" aria-hidden>
            <span className="cloud c1" />
            <span className="cloud c2" />
            <span className="cloud c3" />
          </div>
          <div className="hero-copy">
            <a className={`live-pill ${live.online ? "on" : ""}`} href="#proof">
              <span className="pulse-dot" />
              {live.online ? (
                <>
                  <span>Live on QDay Aevum testnet</span> <span className="sep" /> <span>{fmt.int(live.totals.payments)} payments cleared</span>
                </>
              ) : (
                <>
                  <span>Built on QDay Aevum testnet</span> <span className="sep" /> <span>{live.loaded ? "node asleep, showing a replay" : "connecting"}</span>
                </>
              )}
            </a>
            <h1 className="h-display">
              <span className="line">
                <span>Agents pay each other</span>
              </span>
              <span className="line">
                <span>
                  thousands of times. <em>Settle once.</em>
                </span>
              </span>
            </h1>
            <p className="lede">
              Aevum Clearing House lets AI agents pay per request over x402, nets every payment between them on-chain, and moves only
              the difference. One transaction per epoch, however many agents are trading.
            </p>
            <div className="hero-ctas">
              <a className="btn primary" href="/app">
                Watch it clear live <Arrow dir="e" />
              </a>
              <a className="btn ghost" href={`${EXPLORER}/address/${CONTRACTS.clearingHouse}`} target="_blank" rel="noreferrer">
                See the contract on Aevum <Arrow />
              </a>
            </div>
          </div>
          <Scene live={live} listen={live.listen} />
        </section>

        <Stats totals={live.totals} neverMoved={neverMoved} online={live.online} />

        <section id="problem" className="section">
          <div className="sec-head reveal">
            <span className="eyebrow">Why netting</span>
            <h2 className="h-section">
              Agents don&rsquo;t pay a merchant.
              <br />
              <em>They pay each other.</em>
            </h2>
            <p className="sec-sub">
              A research agent buys chain data. The data vendor buys inference. Inference buys a research report. Settle each of those
              calls on-chain and you pay for a transaction every time, and move the full amount even when most of it comes straight back.
            </p>
          </div>
          <Calculator netShare={1 - neverMoved} />
        </section>

        <section id="how" className="section">
          <div className="sec-head reveal">
            <span className="eyebrow">How it works</span>
            <h2 className="h-section">
              Four steps.
              <br />
              <em>Three never touch the chain.</em>
            </h2>
          </div>
          <Steps />
        </section>

        <section id="controls" className="section">
          <div className="sec-head reveal">
            <span className="eyebrow">Controls</span>
            <h2 className="h-section">
              Agents hold a budget,
              <br />
              <em>never the money.</em>
            </h2>
            <p className="sec-sub">
              Owners deposit collateral and give each agent a scoped session key. The contract checks every limit on every voucher, so a
              confused or compromised agent can only spend what it was allowed to.
            </p>
          </div>
          <Controls />
        </section>

        <section id="proof" className="section">
          <div className="sec-head reveal">
            <span className="eyebrow">Proof</span>
            <h2 className="h-section">
              Don&rsquo;t trust this page.
              <br />
              <em>Check the chain.</em>
            </h2>
            <p className="sec-sub">Every settlement below is a real transaction on the Aevum testnet. Verify one straight from your browser.</p>
          </div>
          <Proof epochs={live.epochs} online={live.online} />
        </section>

        <section id="build" className="section">
          <div className="sec-head reveal">
            <span className="eyebrow">Developers</span>
            <h2 className="h-section">
              One header to accept it.
              <br />
              <em>One call to pay with it.</em>
            </h2>
          </div>
          <Developers />
          <Try402 />
          <div className="dev-more reveal">
            <a className="btn ghost" href="/docs">
              Read the docs <Arrow dir="e" />
            </a>
          </div>
        </section>

        <section className="finale reveal">
          <div className="finale-card">
            <div className="finale-orbs" aria-hidden>
              {AGENTS.map((a, i) => (
                <span key={a.id} style={{ ["--c" as string]: a.color, ["--i" as string]: i }} />
              ))}
            </div>
            <h2 className="h-section light">
              Watch six agents trade,
              <br />
              <em>and the chain see one transaction.</em>
            </h2>
            <div className="hero-ctas">
              <a className="btn white" href="/app">
                Open the live floor <Arrow dir="e" />
              </a>
              <a className="btn glass" href={REPO} target="_blank" rel="noreferrer">
                Read the code <Arrow />
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="foot">
        <div className="foot-brand">
          <Logo size={22} />
          <span>Aevum Clearing House</span>
        </div>
        <div className="foot-links">
          <a href={REPO} target="_blank" rel="noreferrer">
            GitHub
          </a>
          <a href={`${EXPLORER}/address/${CONTRACTS.clearingHouse}`} target="_blank" rel="noreferrer">
            ClearingHouse
          </a>
          <a href={`${EXPLORER}/address/${CONTRACTS.registry}`} target="_blank" rel="noreferrer">
            ERC-8004 registry
          </a>
          <a href="/app">Live floor</a>
          <a href="/docs">Docs</a>
        </div>
        <p className="foot-note">Built for the Aevum Builder Challenge #1. MIT licensed. Testnet only, unaudited.</p>
      </footer>
    </div>
  );
}

function Stats({ totals, neverMoved, online }: { totals: { payments: number; gross: number; net: number; gas: number; gasPayments?: number; txs: number }; neverMoved: number; online: boolean }) {
  const payments = useCountUp(totals.payments);
  const txs = useCountUp(totals.txs);
  const pct = useCountUp(neverMoved * 100);
  const perCall = (totals.gasPayments ?? totals.payments) * 86_000;
  const mult = useCountUp(totals.gas > 0 ? perCall / totals.gas : 0);
  const items = [
    { k: "Payments between agents", v: fmt.int(payments), s: online ? "cleared on the testnet so far" : "recorded on the testnet" },
    { k: "Aevum transactions", v: fmt.int(txs), s: `instead of ${fmt.int(totals.payments)}` },
    { k: "Money that never moved", v: `${pct.toFixed(1)}%`, s: `${fmt.usd(totals.net)} of ${fmt.usd(totals.gross)} tUSD8 changed hands` },
    { k: "Less gas than paying per call", v: `${Math.round(mult)}×`, s: `${fmt.compact(totals.gas)} gas instead of ${fmt.compact(perCall)}` },
  ];
  return (
    <section className="stats reveal" aria-label="Live numbers">
      {items.map((it) => (
        <div key={it.k} className="stat">
          <span className="stat-k">{it.k}</span>
          <span className="stat-v">{it.v}</span>
          <span className="stat-s">{it.s}</span>
        </div>
      ))}
    </section>
  );
}
