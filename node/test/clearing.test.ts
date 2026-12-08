import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { signVoucher, type SignedVoucher } from "@codeswithroh/ach-sdk";
import { bus, type FeedEvent } from "../src/bus";
import { ClearingNode } from "../src/clearing";
import { CHAIN_ID, CLEARING_HOUSE, FakeChain, type Agent } from "./fakeChain";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address } from "viem";

let chain: FakeChain;
let node: ClearingNode;

beforeEach(() => {
  chain = new FakeChain();
  node = new ClearingNode(chain.ctx());
});

/** Sign the voucher `from` would send `to` after paying `cumulative` over `calls` requests in total. */
function voucher(from: Agent, to: Agent | Address, cumulative: bigint, calls = 1n, signer = from.session) {
  const payee = typeof to === "string" ? to : to.member;
  return signVoucher(signer, CHAIN_ID, CLEARING_HOUSE, {
    payer: from.member,
    payee,
    session: from.session.address,
    cumulative,
    calls,
  });
}

function listen(fn: (e: FeedEvent) => unknown) {
  bus.on("event", fn);
  return () => void bus.off("event", fn);
}

async function accept(v: Promise<SignedVoucher> | SignedVoucher) {
  const d = await node.authorize(await v);
  if (!d.ok) throw new Error(`expected accept, got ${d.reason}`);
  return d;
}

async function reason(v: Promise<SignedVoucher> | SignedVoucher, minIncrement = 0n) {
  const d = await node.authorize(await v, minIncrement);
  return d.ok ? "accepted" : d.reason;
}

describe("authorize", () => {
  it("accepts a valid voucher and reports the increment and the epoch it settles in", async () => {
    const a = chain.agent(1_000_000n);
    const b = chain.agent(0n);
    chain.epoch = 4n;
    await node.refreshAll();
    const d = await accept(voucher(a, b, 2_000n));
    expect(d).toMatchObject({ ok: true, increment: 2_000n, epoch: 5 });
    const d2 = await accept(voucher(a, b, 5_000n, 2n));
    expect(d2.increment).toBe(3_000n);
    expect(node.pendingOut(a.member)).toBe(5_000n);
    expect(node.pendingIn(b.member)).toBe(5_000n);
  });

  it("refuses a voucher signed by a key other than the session", async () => {
    const a = chain.agent(1_000_000n);
    const b = chain.agent(0n);
    const intruder = privateKeyToAccount(generatePrivateKey());
    expect(await reason(voucher(a, b, 2_000n, 1n, intruder))).toBe("bad_signature");
    expect(node.pendingOut(a.member)).toBe(0n);
  });

  it("refuses a session the chain does not know, or one that spends for another member", async () => {
    const a = chain.agent(1_000_000n);
    const b = chain.agent(1_000_000n);
    const stranger = { member: a.member, session: privateKeyToAccount(generatePrivateKey()) };
    expect(await reason(voucher(stranger, b, 1n))).toBe("unknown_session");
    // b's session key signing as if it were a's member
    const forged = { member: a.member, session: b.session };
    expect(await reason(voucher(forged, chain.agent(0n), 1n))).toBe("unknown_session");
  });

  it("refuses paying yourself", async () => {
    const a = chain.agent(1_000_000n);
    expect(await reason(voucher(a, a, 1_000n))).toBe("bad_payee");
  });

  it("refuses replays and vouchers that go backwards", async () => {
    const a = chain.agent(1_000_000n);
    const b = chain.agent(0n);
    const v = await voucher(a, b, 4_000n, 2n);
    await accept(v);
    expect(await reason(v)).toBe("stale");
    expect(await reason(voucher(a, b, 3_000n, 3n))).toBe("stale");
    expect(await reason(voucher(a, b, 6_000n, 2n))).toBe("stale"); // more money, same call count
  });

  it("refuses an increment below the seller's price", async () => {
    const a = chain.agent(1_000_000n);
    const b = chain.agent(0n);
    expect(await reason(voucher(a, b, 1_999n), 2_000n)).toBe("underpaid");
    expect(await reason(voucher(a, b, 2_000n), 2_000n)).toBe("accepted");
  });

  it("enforces the per-request price ceiling as an average over the calls", async () => {
    const a = chain.agent(1_000_000n, { maxPerCall: 1_000n });
    const b = chain.agent(0n);
    expect(await reason(voucher(a, b, 2_001n, 2n))).toBe("per_call_cap");
    expect(await reason(voucher(a, b, 2_000n, 2n))).toBe("accepted");
  });

  it("does not let cheap calls bank headroom for one oversized request", async () => {
    const a = chain.agent(1_000_000n, { maxPerCall: 1_000n });
    const b = chain.agent(0n);
    await accept(voucher(a, b, 10_000n, 100n)); // 100 calls at 100 each, far under the 1,000 ceiling
    // one more call worth 50,000: the pair's average (60,000 / 101) is still under 1,000, the request is not
    expect(await reason(voucher(a, b, 60_000n, 101n))).toBe("per_call_cap");
    expect(await reason(voucher(a, b, 11_000n, 101n))).toBe("accepted");
  });

  it("refuses payees without an ERC-8004 identity when the session requires one", async () => {
    const a = chain.agent(1_000_000n, { registeredPayeesOnly: true });
    const anon = chain.agent(0n, {}, 0n);
    const known = chain.agent(0n, {}, 9n);
    expect(await reason(voucher(a, anon, 1_000n))).toBe("unregistered_payee");
    expect(await reason(voucher(a, known, 1_000n))).toBe("accepted");
  });

  it("refuses frozen, revoked and expired sessions", async () => {
    const b = chain.agent(0n);
    const frozen = chain.agent(1_000_000n, { frozen: true });
    const revoked = chain.agent(1_000_000n, { revokedAt: chain.now - 1n });
    const expired = chain.agent(1_000_000n, { expiresAt: chain.now - 10n });
    expect(await reason(voucher(frozen, b, 1n))).toBe("frozen");
    expect(await reason(voucher(revoked, b, 1n))).toBe("revoked");
    expect(await reason(voucher(expired, b, 1n))).toBe("expired");
  });

  it("refuses once the period budget is used up, counting what is already pending", async () => {
    const a = chain.agent(1_000_000n, { periodCap: 10_000n });
    const b = chain.agent(0n);
    const c = chain.agent(0n);
    await accept(voucher(a, b, 6_000n));
    expect(await reason(voucher(a, c, 4_001n))).toBe("budget");
    expect(await reason(voucher(a, c, 4_000n))).toBe("accepted");
  });

  it("charges a delegated child's spend against its parent's cap", async () => {
    const owner = chain.addMember(1_000_000n);
    const parent = chain.grant(owner, { periodCap: 5_000n });
    const child = chain.grant(owner, { periodCap: 100_000n }, parent);
    const b = chain.agent(0n);
    const viaParent = { member: owner, session: parent };
    const viaChild = { member: owner, session: child };
    await accept(voucher(viaParent, b, 3_000n));
    const c = chain.agent(0n);
    expect(await reason(voucher(viaChild, c, 2_001n))).toBe("budget");
    expect(await reason(voucher(viaChild, c, 2_000n))).toBe("accepted");
  });

  it("refuses a child whose parent was revoked", async () => {
    const owner = chain.addMember(1_000_000n);
    const parent = chain.grant(owner, { revokedAt: chain.now - 1n });
    const child = chain.grant(owner, {}, parent);
    const b = chain.agent(0n);
    expect(await reason(voucher({ member: owner, session: child }, b, 1n))).toBe("revoked");
  });

  it("refuses spend beyond collateral, but counts pending income toward it (liquidity recycling)", async () => {
    const a = chain.agent(1_000n);
    const b = chain.agent(1_000_000n);
    const c = chain.agent(0n);
    expect(await reason(voucher(a, c, 1_500n))).toBe("insufficient_funds");
    await accept(voucher(b, a, 600n)); // a earns 600 this epoch
    expect(await reason(voucher(a, c, 1_601n))).toBe("insufficient_funds");
    expect(await reason(voucher(a, c, 1_600n))).toBe("accepted");
    expect(node.headroom(a.member)).toBe(0n);
  });
});

describe("netting", () => {
  it("pending nets across a random mesh always sum to zero", async () => {
    const agents = Array.from({ length: 6 }, () => chain.agent(10_000_000n));
    await node.refreshAll(agents.map((a) => a.member));
    const totals = new Map<string, { cumulative: bigint; calls: bigint }>();
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let i = 0; i < 120; i++) {
      const from = agents[rand(6)];
      const to = agents[rand(6)];
      if (from === to) continue;
      const key = `${from.member}|${to.member}`;
      const prev = totals.get(key) ?? { cumulative: 0n, calls: 0n };
      const next = { cumulative: prev.cumulative + BigInt(1 + rand(5_000)), calls: prev.calls + 1n };
      await accept(voucher(from, to, next.cumulative, next.calls));
      totals.set(key, next);
    }
    const nets = agents.map((a) => node.pendingIn(a.member) - node.pendingOut(a.member));
    expect(nets.reduce((s, n) => s + n, 0n)).toBe(0n);
    const gross = [...totals.values()].reduce((s, t) => s + t.cumulative, 0n);
    expect(agents.reduce((s, a) => s + node.pendingOut(a.member), 0n)).toBe(gross);
  });

  it("a payment cycle settles with zero net movement", async () => {
    const [a, b, c] = [chain.agent(5_000n), chain.agent(5_000n), chain.agent(5_000n)];
    await accept(voucher(a, b, 3_000n));
    await accept(voucher(b, c, 3_000n));
    await accept(voucher(c, a, 3_000n));
    const events: { nets: { net: string }[]; gross: string; netMoved: string }[] = [];
    const off = listen((e) => e.type === "epoch" && events.push(e as never));
    const rec = await node.settleEpoch();
    off();
    expect(rec).toMatchObject({ vouchers: 3, gross: 9_000n, netMoved: 0n, payments: 3 });
    expect(events[0].nets.every((n) => n.net === "0")).toBe(true);
    // Cleared vouchers leave the book.
    expect(node.latest.size).toBe(0);
  });

  it("settles only the increment over what already cleared", async () => {
    const a = chain.agent(1_000_000n);
    const b = chain.agent(0n);
    await accept(voucher(a, b, 2_000n));
    await node.settleEpoch();
    await accept(voucher(a, b, 5_000n, 2n));
    const rec = await node.settleEpoch();
    expect(rec?.gross).toBe(3_000n);
    expect(chain.members.get(b.member.toLowerCase())!.balance).toBe(5_000n);
  });

  it("counts gas against the payments of the same epochs", async () => {
    const a = chain.agent(1_000_000n);
    const b = chain.agent(0n);
    await accept(voucher(a, b, 2_000n));
    const rec = await node.settleEpoch();
    expect(node.totals.gasUsed).toBe(rec!.gasUsed);
    expect(node.totals.gasPayments).toBe(BigInt(rec!.payments));
  });

  it("does nothing when the book has nothing pending", async () => {
    expect(await node.settleEpoch()).toBeNull();
    expect(chain.submitted).toHaveLength(0);
  });
});

describe("insolvent payers", () => {
  it("are dropped from the batch, the rest settles, and their vouchers wait for the next epoch", async () => {
    const [a, b, c] = [chain.agent(1_000_000n), chain.agent(1_000_000n), chain.agent(1_000_000n)];
    await accept(voucher(a, c, 2_000n));
    await accept(voucher(b, c, 3_000n));
    chain.insolvent.add(a.member.toLowerCase());

    const notices: string[] = [];
    const off = listen((e) => e.type === "notice" && notices.push(e.message));
    const rec = await node.settleEpoch();
    off();

    expect(chain.simulated[0]).toHaveLength(2);
    expect(chain.submitted).toHaveLength(1);
    expect(chain.submitted[0].map((v) => v.payer)).toEqual([b.member]);
    expect(rec).toMatchObject({ vouchers: 1, gross: 3_000n });
    expect(notices.some((m) => m.includes("insolvent"))).toBe(true);
    // a's voucher is still owed and goes out once a is solvent again.
    expect(node.pendingOut(a.member)).toBe(2_000n);
    chain.insolvent.clear();
    const next = await node.settleEpoch();
    expect(next).toMatchObject({ vouchers: 1, gross: 2_000n });
    expect(node.latest.size).toBe(0);
  });

  it("submits nothing when every payer is insolvent", async () => {
    const [a, b] = [chain.agent(1_000_000n), chain.agent(1_000_000n)];
    await accept(voucher(a, b, 2_000n));
    chain.insolvent.add(a.member.toLowerCase());
    expect(await node.settleEpoch()).toBeNull();
    expect(chain.submitted).toHaveLength(0);
    expect(node.pendingOut(a.member)).toBe(2_000n);
  });
});

describe("faulty vouchers (non-Insolvent simulation failures)", () => {
  it("bisects the batch, holds only the faulty session, and settles everyone else", async () => {
    const payee = chain.agent(0n);
    const payers = Array.from({ length: 9 }, () => chain.agent(1_000_000n));
    for (const [i, p] of payers.entries()) await accept(voucher(p, payee, BigInt(1_000 * (i + 1))));
    const evil = payers[6];
    chain.faulty.add(evil.session.address.toLowerCase());

    const notices: string[] = [];
    const off = listen((e) => e.type === "notice" && notices.push(e.message));
    const rec = await node.settleEpoch();
    off();

    expect(chain.submitted).toHaveLength(1);
    expect(chain.submitted[0]).toHaveLength(8);
    expect(chain.submitted[0].some((v) => v.payer === evil.member)).toBe(false);
    expect(rec).toMatchObject({ vouchers: 8 });
    // Bisection stays logarithmic: well under one simulation per voucher.
    expect(chain.simulated.length).toBeLessThanOrEqual(2 + 2 * Math.ceil(Math.log2(9)) + 1);
    expect(notices.some((m) => m.includes("breaks settlement"))).toBe(true);
    // The payee is still owed: the voucher stays in the book, held, not dropped.
    expect(node.pendingOut(evil.member)).toBe(7_000n);
    expect(node.held.has(evil.session.address.toLowerCase())).toBe(true);

    // Next epochs skip it without simulating it again...
    await accept(voucher(payers[0], payee, 2_000n, 2n));
    const before = chain.simulated.length;
    await node.settleEpoch();
    // One check plus the one `send` runs before submitting; neither includes the held voucher.
    const fresh = chain.simulated.slice(before);
    expect(fresh).toHaveLength(2);
    expect(fresh.flat().some((v) => v.payer === evil.member)).toBe(false);

    // ...until the hold ends; then it is retried, and clears if the account behaves.
    chain.faulty.clear();
    chain.epoch += BigInt(ClearingNode.HOLD_EPOCHS);
    await node.refreshAll();
    const retried = await node.settleEpoch();
    expect(retried).toMatchObject({ vouchers: 1, gross: 7_000n });
    expect(node.held.size).toBe(0);
  });

  it("handles a faulty session and an insolvent payer in the same batch", async () => {
    const [a, b, c, d] = [chain.agent(1_000_000n), chain.agent(1_000_000n), chain.agent(1_000_000n), chain.agent(0n)];
    await accept(voucher(a, d, 1_000n));
    await accept(voucher(b, d, 2_000n));
    await accept(voucher(c, d, 3_000n));
    chain.faulty.add(a.session.address.toLowerCase());
    chain.insolvent.add(b.member.toLowerCase());
    const rec = await node.settleEpoch();
    expect(chain.submitted[0].map((v) => v.payer)).toEqual([c.member]);
    expect(rec).toMatchObject({ vouchers: 1, gross: 3_000n });
    expect(node.pendingOut(a.member)).toBe(1_000n);
    expect(node.pendingOut(b.member)).toBe(2_000n);
  });

  it("holds no one when no single voucher is to blame, and reports the failure", async () => {
    const payee = chain.agent(0n);
    for (let i = 0; i < 4; i++) await accept(voucher(chain.agent(1_000_000n), payee, 1_000n));
    chain.failAbove = 2;
    const events: string[] = [];
    const off = listen((e) => void events.push(e.type));
    expect(await node.settleEpoch()).toBeNull();
    off();
    expect(chain.submitted).toHaveLength(0);
    expect(node.held.size).toBe(0);
    expect(events).toContain("epoch-failed");
    expect(node.latest.size).toBe(4);
  });
});

describe("epoch detail", () => {
  it("rebuilds vouchers, signatures and nets of a settled epoch from its tx alone", async () => {
    const [a, b, c] = [chain.agent(1_000_000n), chain.agent(1_000_000n), chain.agent(1_000_000n)];
    const ab = await voucher(a, b, 5_000n, 2n);
    await accept(ab);
    await accept(voucher(b, c, 3_000n));
    await accept(voucher(c, a, 4_000n));
    const rec = await node.settleEpoch();
    expect(rec).not.toBeNull();

    const fresh = new ClearingNode(chain.ctx());
    fresh.epochIndex.set(rec!.epoch, { txHash: rec!.txHash, blockNumber: rec!.blockNumber });
    const d = await fresh.epochDetail(rec!.epoch);
    expect(d).not.toBeNull();
    expect(d!.vouchers).toHaveLength(3);
    expect(d!.vouchers.every((v) => v.status === "cleared" && v.signature)).toBe(true);
    const first = d!.vouchers.find((v) => v.payer === a.member)!;
    expect(first).toMatchObject({ payee: b.member, cumulative: 5_000n, calls: 2n, amount: 5_000n, newCalls: 2n, signature: ab.signature });
    // Nets come from the logs and sum to zero: a −1000, b +2000, c −1000.
    expect(d!.nets.reduce((s, x) => s + x.net, 0n)).toBe(0n);
    expect(Object.fromEntries(d!.nets.map((x) => [x.member, x.net]))).toEqual({ [a.member]: -1_000n, [b.member]: 2_000n, [c.member]: -1_000n });
    expect(d!.gross).toBe(12_000n);
    expect(await fresh.epochDetail(999)).toBeNull();
  });

  it("tracks each member's net per epoch", async () => {
    const [a, b] = [chain.agent(1_000_000n), chain.agent(0n)];
    await accept(voucher(a, b, 2_000n));
    const r1 = await node.settleEpoch();
    await accept(voucher(a, b, 5_000n, 2n));
    const r2 = await node.settleEpoch();
    expect(node.netHistory.get(b.member.toLowerCase())).toEqual([
      { epoch: r1!.epoch, net: 2_000n },
      { epoch: r2!.epoch, net: 3_000n },
    ]);
    expect(node.netHistory.get(a.member.toLowerCase())!.map((r) => r.net)).toEqual([-2_000n, -3_000n]);
  });
});

describe("keeper gas floor", () => {
  it("holds settlement below the floor, keeps the vouchers, and resumes after a top-up", async () => {
    const [a, b] = [chain.agent(1_000_000n), chain.agent(0n)];
    await accept(voucher(a, b, 2_000n));
    chain.keeperGas = 10n ** 16n; // 0.01, under the 0.05 default floor

    const notices: string[] = [];
    const off = listen((e) => e.type === "notice" && notices.push(e.message));
    expect(await node.settleEpoch()).toBeNull();
    expect(await node.settleEpoch()).toBeNull();
    expect(chain.submitted).toHaveLength(0);
    expect(node.gasHeld).toBe(true);
    // Payments keep clearing off-chain while held.
    await accept(voucher(a, b, 5_000n, 2n));
    expect(node.pendingOut(a.member)).toBe(5_000n);

    chain.keeperGas = 10n ** 17n;
    const rec = await node.settleEpoch();
    off();
    expect(rec).toMatchObject({ vouchers: 1, gross: 5_000n });
    expect(node.gasHeld).toBe(false);
    // One notice when it pauses, one when it resumes.
    expect(notices.filter((m) => m.includes("paused"))).toHaveLength(1);
    expect(notices.filter((m) => m.includes("resumed"))).toHaveLength(1);
  });
});

describe("voucher book persistence", () => {
  it("restores accepted vouchers after a restart", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "ach-book-")), "book.json");
    const first = new ClearingNode(chain.ctx(), path);
    const a = chain.agent(1_000_000n);
    const b = chain.agent(0n);
    const d = await first.authorize(await voucher(a, b, 7_000n, 3n));
    expect(d.ok).toBe(true);
    first.persist();
    const second = new ClearingNode(chain.ctx(), path);
    expect(second.pendingOut(a.member)).toBe(7_000n);
    expect(second.pair(a.member, b.member).latest).toEqual({ cumulative: 7_000n, calls: 3n });
  });
});
