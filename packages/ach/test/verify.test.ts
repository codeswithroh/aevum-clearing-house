import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkEpoch, signVoucher, verifyVoucherSignature, type ChainEvidence, type EpochClaim, type SignedVoucher } from "../src";

const CHAIN_ID = 44005;
const CH = "0x3a683e4fc5e305475cbd724b5df5abcd74da7daa" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const lc = (a: string) => a.toLowerCase();
const pk = (a: string, b: string) => `${lc(a)}|${lc(b)}`;

/** Three members trading in a ring with one-sided extras, signed by real session keys. */
async function fixture(feeBps = 0, feeTo: Address = ZERO) {
  const members = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()).address);
  const sessions = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()));
  const prev = new Map<string, { amount: bigint; calls: bigint }>();
  const specs: [number, number, bigint, bigint, bigint][] = [
    // payer, payee, previously cleared, new cumulative, calls
    [0, 1, 10_000n, 40_000n, 20n],
    [1, 2, 0n, 25_000n, 10n],
    [2, 0, 5_000n, 15_000n, 7n],
    [0, 2, 0n, 9_000n, 3n],
  ];
  const vouchers: SignedVoucher[] = [];
  for (const [a, b, before, cum, calls] of specs) {
    if (before > 0n) prev.set(pk(members[a], members[b]), { amount: before, calls: 1n });
    vouchers.push(
      await signVoucher(sessions[a], CHAIN_ID, CH, { payer: members[a], payee: members[b], session: sessions[a].address, cumulative: cum, calls }),
    );
  }
  const cleared = vouchers.map((v) => {
    const p = prev.get(pk(v.payer, v.payee)) ?? { amount: 0n, calls: 0n };
    return { payer: v.payer, payee: v.payee, session: v.session, amount: v.cumulative - p.amount, calls: v.calls - p.calls };
  });
  const nets = new Map<string, bigint>();
  const add = (m: string, d: bigint) => nets.set(lc(m), (nets.get(lc(m)) ?? 0n) + d);
  let fees = 0n;
  for (const c of cleared) {
    const fee = feeBps && feeTo !== ZERO ? (c.amount * BigInt(feeBps)) / 10_000n : 0n;
    add(c.payer, -c.amount);
    add(c.payee, c.amount - fee);
    if (fee) add(feeTo, fee);
    fees += fee;
  }
  const gross = cleared.reduce((s, c) => s + c.amount, 0n);
  const netMoved = [...nets.values()].reduce((s, x) => (x > 0n ? s + x : s), 0n);
  const before = new Map([...nets.keys()].map((m) => [m, 1_000_000n]));
  const after = new Map([...nets].map(([m, n]) => [m, 1_000_000n + n]));

  const ev: ChainEvidence = {
    chainId: CHAIN_ID,
    clearingHouse: CH,
    tx: { to: CH, input: "0x" as Hex, blockNumber: 500n, status: "success" },
    calldata: vouchers,
    cleared,
    rejected: [],
    settled: { epoch: 42, accepted: 4, rejected: 0, members: nets.size, gross, netMoved, fees },
    signatureValid: await Promise.all(vouchers.map((v) => verifyVoucherSignature(null, CHAIN_ID, CH, v))),
    before: {
      pairs: prev,
      sessionMember: new Map(sessions.map((s, i) => [lc(s.address), members[i]])),
      feeBps,
      feeTo,
      balances: before,
    },
    after: { balances: after },
  };
  const claim: EpochClaim = {
    epoch: 42,
    txHash: "0xabc" as Hex,
    blockNumber: "500",
    accepted: 4,
    rejected: 0,
    gross: gross.toString(),
    netMoved: netMoved.toString(),
    vouchers: vouchers.map((v, i) => ({
      ...v,
      cumulative: v.cumulative.toString(),
      calls: v.calls.toString(),
      amount: cleared[i].amount.toString(),
      status: "cleared" as const,
    })),
    nets: [...nets].map(([member, net]) => ({ member: member as Address, net: net.toString() })),
  };
  return { ev, claim, members, sessions, vouchers };
}

const failed = (a: ReturnType<typeof checkEpoch>) => a.checks.filter((c) => !c.ok).map((c) => c.id);

describe("checkEpoch", () => {
  it("passes every check on an honest epoch", async () => {
    const { ev, claim } = await fixture();
    const a = checkEpoch(claim, ev);
    expect(failed(a)).toEqual([]);
    expect(a.ok).toBe(true);
    expect(a.vouchers.map((v) => v.amount)).toEqual([30_000n, 25_000n, 10_000n, 9_000n]);
    expect(a.nets.reduce((s, n) => s + n.recomputed, 0n)).toBe(0n);
  });

  it("handles a protocol fee", async () => {
    const feeTo = privateKeyToAccount(generatePrivateKey()).address;
    const { ev, claim } = await fixture(25, feeTo);
    expect(failed(checkEpoch(claim, ev))).toEqual([]);
  });

  it("catches a node that inflates an amount", async () => {
    const { ev, claim } = await fixture();
    claim.vouchers[0].amount = "31000";
    expect(failed(checkEpoch(claim, ev))).toEqual(["amounts"]);
  });

  it("catches a node that lists a voucher the chain never saw", async () => {
    const { ev, claim } = await fixture();
    claim.vouchers[1].cumulative = "26000";
    expect(failed(checkEpoch(claim, ev))).toContain("batch");
  });

  it("catches wrong nets claimed by the node", async () => {
    const { ev, claim } = await fixture();
    claim.nets[0].net = (BigInt(claim.nets[0].net) + 1n).toString();
    expect(failed(checkEpoch(claim, ev))).toEqual(["nets"]);
  });

  it("catches a forged signature that was cleared anyway", async () => {
    const { ev, claim, sessions, vouchers } = await fixture();
    const stranger = privateKeyToAccount(generatePrivateKey());
    const forged = await signVoucher(stranger, CHAIN_ID, CH, { ...vouchers[0], session: sessions[0].address });
    ev.calldata![0] = forged;
    claim.vouchers[0].signature = forged.signature;
    ev.signatureValid[0] = await verifyVoucherSignature(null, CHAIN_ID, CH, forged);
    expect(ev.signatureValid[0]).toBe(false);
    expect(failed(checkEpoch(claim, ev))).toEqual(expect.arrayContaining(["signatures", "amounts", "outcomes"]));
  });

  it("catches a session key used for someone else's balance", async () => {
    const { ev, claim, sessions, members } = await fixture();
    ev.before.sessionMember.set(lc(sessions[0].address), members[1]);
    expect(failed(checkEpoch(claim, ev))).toEqual(expect.arrayContaining(["sessions", "outcomes"]));
  });

  it("catches balances that did not move by the nets", async () => {
    const { ev, claim, members } = await fixture();
    ev.after.balances.set(lc(members[0]), (ev.after.balances.get(lc(members[0])) ?? 0n) + 5n);
    expect(failed(checkEpoch(claim, ev))).toEqual(["balances"]);
  });

  it("catches a tx pointer to another contract or epoch", async () => {
    const { ev, claim } = await fixture();
    ev.tx.to = "0x0000000000000000000000000000000000000001";
    ev.settled!.epoch = 41;
    expect(failed(checkEpoch(claim, ev))).toEqual(expect.arrayContaining(["tx", "epoch"]));
  });

  it("accepts a stale voucher only when the chain rejected it as stale", async () => {
    const { ev, claim, vouchers } = await fixture();
    const v = vouchers[3];
    ev.before.pairs.set(pk(v.payer, v.payee), { amount: v.cumulative, calls: v.calls });
    ev.cleared.pop();
    ev.rejected.push({ payer: v.payer, payee: v.payee, session: v.session, reason: "stale" });
    // Re-derive the honest settlement without voucher 4.
    const nets = new Map<string, bigint>();
    for (const c of ev.cleared) {
      nets.set(lc(c.payer), (nets.get(lc(c.payer)) ?? 0n) - c.amount);
      nets.set(lc(c.payee), (nets.get(lc(c.payee)) ?? 0n) + c.amount);
    }
    for (const [m, n] of nets) ev.after.balances.set(m, 1_000_000n + n);
    const gross = ev.cleared.reduce((s, c) => s + c.amount, 0n);
    const netMoved = [...nets.values()].reduce((s, x) => (x > 0n ? s + x : s), 0n);
    ev.settled = { ...ev.settled!, accepted: 3, rejected: 1, gross, netMoved };
    claim.accepted = 3;
    claim.rejected = 1;
    claim.gross = gross.toString();
    claim.netMoved = netMoved.toString();
    claim.vouchers[3] = { ...claim.vouchers[3], amount: "0", status: "rejected" };
    claim.nets = [...nets].map(([member, net]) => ({ member: member as Address, net: net.toString() }));
    expect(failed(checkEpoch(claim, ev))).toEqual([]);

    ev.rejected[0].reason = "period_cap";
    expect(failed(checkEpoch(claim, ev))).toEqual(["outcomes"]);
  });
});
