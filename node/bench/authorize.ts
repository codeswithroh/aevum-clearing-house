/**
 * Authorization throughput of the clearing node, in process.
 *
 * Drives the real `ClearingNode.authorize` (EIP-712 recovery, session policy, budget and solvency
 * checks, book update) against the in-memory FakeChain from the unit tests, so the number measures
 * the node's own work: no RPC, no HTTP, no gas. Vouchers are signed up front and timed separately.
 *
 *   pnpm --filter @ach/node bench            # 5,000 vouchers across an 8-agent full mesh
 *   pnpm --filter @ach/node bench -- 20000   # custom count
 */
import { performance } from "node:perf_hooks";
import { signVoucher, type SignedVoucher } from "@codeswithroh/ach-sdk";
import { ClearingNode } from "../src/clearing";
import { CHAIN_ID, CLEARING_HOUSE, FakeChain, type Agent } from "../test/fakeChain";

const N = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 5_000);
const AGENTS = 8;
const PRICE = 2_000n; // 0.002 tUSD8 per request, like Quarry's market data

const chain = new FakeChain();
const node = new ClearingNode(chain.ctx());
const agents: Agent[] = Array.from({ length: AGENTS }, () => chain.agent(1_000_000_000n));
await node.refreshAll();

// Round-robin over the 56 ordered pairs; each voucher raises that pair's cumulative by one request.
const pairs: [Agent, Agent][] = [];
for (const a of agents) for (const b of agents) if (a !== b) pairs.push([a, b]);
const calls = new Map<number, bigint>();

const pct = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const fmt = (x: number) => Math.round(x).toLocaleString("en-US");

let t = performance.now();
const vouchers: SignedVoucher[] = [];
for (let i = 0; i < N; i++) {
  const p = i % pairs.length;
  const [a, b] = pairs[p];
  const c = (calls.get(p) ?? 0n) + 1n;
  calls.set(p, c);
  vouchers.push(
    await signVoucher(a.session, CHAIN_ID, CLEARING_HOUSE, { payer: a.member, payee: b.member, session: a.session.address, cumulative: c * PRICE, calls: c }),
  );
}
const signMs = performance.now() - t;

// Warm up the JIT on a throwaway node, then measure on a fresh one.
const warm = new ClearingNode(chain.ctx());
await warm.refreshAll();
for (const v of vouchers.slice(0, Math.min(500, N))) await warm.authorize(v);

const lat: number[] = [];
let refused = 0;
t = performance.now();
for (const v of vouchers) {
  const s = performance.now();
  const d = await node.authorize(v);
  lat.push(performance.now() - s);
  if (!d.ok) refused++;
}
const authMs = performance.now() - t;
lat.sort((a, b) => a - b);

const out = {
  vouchers: N,
  pairs: pairs.length,
  refused,
  signPerSec: Math.round((N / signMs) * 1000),
  authorizePerSec: Math.round((N / authMs) * 1000),
  p50us: Math.round(pct(lat, 50) * 1000),
  p99us: Math.round(pct(lat, 99) * 1000),
  node: process.version,
  cpu: (await import("node:os")).cpus()[0]?.model ?? "unknown",
};
if (process.argv.includes("--json")) console.log(JSON.stringify(out));
else {
  console.log(`\nACH node authorization benchmark (${out.cpu}, Node ${out.node})`);
  console.log(`  ${fmt(N)} vouchers over ${out.pairs} pairs, ${refused} refused`);
  console.log(`  sign       ${fmt(out.signPerSec)} vouchers/s  (client side, secp256k1 + EIP-712)`);
  console.log(`  authorize  ${fmt(out.authorizePerSec)} vouchers/s  p50 ${out.p50us} µs  p99 ${out.p99us} µs\n`);
}
