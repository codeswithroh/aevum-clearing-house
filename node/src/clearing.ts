import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  getAddress,
  parseEventLogs,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";
import {
  clearingHouseAbi,
  decodeVoucher,
  encodeVoucher,
  formatUsd,
  toContractVoucher,
  voucherTypedData,
  type SignedVoucher,
} from "@codeswithroh/ach-sdk";
import { getLogsChunked } from "@aevum-kit/aevum";
import { bus } from "./bus";
import { ch, REJECT_REASONS, send, type Ctx } from "./chain";
import { settings } from "./config";

/** Gas of one EIP-3009 `transferWithAuthorization`, i.e. paying one request on-chain (x402 `exact`). */
export const PER_CALL_GAS = 86_000n;

export interface SessionInfo {
  key: Address;
  member: Address;
  parent: Address;
  expiresAt: bigint;
  revokedAt: bigint;
  frozen: boolean;
  registeredPayeesOnly: boolean;
  depth: number;
  strikes: number;
  period: number;
  periodStart: bigint;
  maxPerCall: bigint;
  periodCap: bigint;
  lifetimeCap: bigint;
  spent: bigint;
  periodSpent: bigint;
  isContract: boolean;
}

export interface MemberInfo {
  address: Address;
  balance: bigint;
  available: bigint;
  agentId: bigint;
  strikes: number;
  grossPaid: bigint;
  grossReceived: bigint;
}

export interface EpochRecord {
  epoch: number;
  txHash: Hex;
  blockNumber: bigint;
  at: number;
  vouchers: number;
  rejected: number;
  payments: number;
  gross: bigint;
  netMoved: bigint;
  gasUsed: bigint;
}

export interface EpochVoucher {
  payer: Address;
  payee: Address;
  session: Address;
  cumulative: bigint;
  calls: bigint;
  signature: Hex | null;
  /** What this voucher moved in this epoch (the increase over what had cleared), if it cleared. */
  amount: bigint;
  newCalls: bigint;
  status: "cleared" | "rejected";
  reason?: string;
}

/** Everything about one settlement, rebuilt from its transaction: calldata, receipt and block. */
export interface EpochDetail {
  epoch: number;
  txHash: Hex;
  blockNumber: bigint;
  timestamp: number;
  settler: Address;
  gasUsed: bigint;
  accepted: number;
  rejected: number;
  members: number;
  gross: bigint;
  netMoved: bigint;
  fees: bigint;
  vouchers: EpochVoucher[];
  nets: { member: Address; net: bigint }[];
}

type Decision =
  | { ok: true; increment: bigint; epoch: number; settlesInSeconds: number }
  | { ok: false; reason: string; detail?: string };

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const k = (payer: string, payee: string) => `${payer.toLowerCase()}|${payee.toLowerCase()}`;

/**
 * The off-chain half of ACH. It is a card network, not a bank:
 *  - authorizes vouchers in real time against on-chain balances, session budgets and policies,
 *  - keeps the latest cumulative voucher per (payer, payee) pair,
 *  - every epoch, submits them to `ClearingHouse.settle`, which re-checks everything on-chain.
 * It never holds funds and cannot move money nobody signed for. Anyone can run one.
 */
export class ClearingNode {
  readonly latest = new Map<string, SignedVoucher>();
  readonly cleared = new Map<string, { cumulative: bigint; calls: bigint }>();
  readonly members = new Map<string, MemberInfo>();
  readonly sessions = new Map<string, SessionInfo>();
  readonly epochs: EpochRecord[] = [];
  /** Every settled epoch this node knows of (from history and its own settlements): where its tx is. */
  readonly epochIndex = new Map<number, { txHash: Hex; blockNumber: bigint }>();
  private readonly detailCache = new Map<number, EpochDetail>();
  /** Net change per member per settled epoch (from `Cleared` events), newest last, 60 kept. */
  readonly netHistory = new Map<string, { epoch: number; net: bigint }[]>();

  private recordNet(member: string, epoch: number, delta: bigint) {
    const key = member.toLowerCase();
    const rows = this.netHistory.get(key) ?? [];
    const last = rows.at(-1);
    if (last && last.epoch === epoch) last.net += delta;
    else rows.push({ epoch, net: delta });
    if (rows.length > 60) rows.shift();
    this.netHistory.set(key, rows);
  }
  /** gasUsed only covers the epochs whose receipts this node has read; gasPayments counts the payments in
   *  exactly those epochs, so gas-per-payment comparisons stay like for like. */
  readonly totals = { payments: 0n, gross: 0n, netMoved: 0n, gasUsed: 0n, gasPayments: 0n, vouchers: 0n, epochs: 0 };
  private settling = false;
  private timer: NodeJS.Timeout | null = null;
  nextEpochAt = Date.now() + settings.epochSeconds * 1000;
  onchainEpoch = 0;
  /** Keeper balance at the last settlement attempt, and whether settlement is held for low gas. */
  keeperBalance: bigint | null = null;
  gasHeld = false;

  private dirty = false;

  constructor(
    readonly ctx: Ctx,
    private readonly bookPath?: string,
  ) {
    if (bookPath && existsSync(bookPath)) {
      const saved = JSON.parse(readFileSync(bookPath, "utf8")) as Record<string, string>[];
      for (const o of saved) {
        const v = decodeVoucher(o);
        this.latest.set(k(v.payer, v.payee), v);
      }
    }
    if (bookPath) {
      // Accepted vouchers are money owed to payees: never lose them across restarts.
      setInterval(() => this.persist(), 1_000).unref();
    }
  }

  persist() {
    if (!this.bookPath || !this.dirty) return;
    this.dirty = false;
    const tmp = `${this.bookPath}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.latest.values()].map(encodeVoucher)), { mode: 0o600 });
    renameSync(tmp, this.bookPath);
  }

  // ───────────────────────────── chain state cache ─────────────────────────────

  async refreshMember(addr: Address): Promise<MemberInfo> {
    const c = ch(this.ctx);
    const [balance, available, agentId, stats] = await Promise.all([
      this.ctx.pub.readContract({ ...c, functionName: "balanceOf", args: [addr] }),
      this.ctx.pub.readContract({ ...c, functionName: "available", args: [addr] }),
      this.ctx.pub.readContract({ ...c, functionName: "agentIdOf", args: [addr] }),
      this.ctx.pub.readContract({ ...c, functionName: "statsOf", args: [addr] }),
    ]);
    const m: MemberInfo = {
      address: getAddress(addr),
      balance,
      available,
      agentId,
      grossPaid: stats[0],
      grossReceived: stats[1],
      strikes: Number(stats[3]),
    };
    this.members.set(addr.toLowerCase(), m);
    return m;
  }

  async refreshSession(key: Address): Promise<SessionInfo | null> {
    const s = await this.ctx.pub.readContract({ ...ch(this.ctx), functionName: "sessionOf", args: [key] });
    if (s.member === ZERO) return null;
    const prev = this.sessions.get(key.toLowerCase());
    const isContract = prev?.isContract ?? ((await this.ctx.pub.getCode({ address: key })) ?? "0x") !== "0x";
    const info: SessionInfo = {
      key: getAddress(key),
      member: s.member,
      parent: s.parent,
      expiresAt: s.expiresAt,
      revokedAt: s.revokedAt,
      frozen: s.frozen,
      registeredPayeesOnly: s.registeredPayeesOnly,
      depth: s.depth,
      strikes: s.strikes,
      period: s.period,
      periodStart: s.periodStart,
      maxPerCall: s.maxPerCall,
      periodCap: s.periodCap,
      lifetimeCap: s.lifetimeCap,
      spent: s.spent,
      periodSpent: s.periodSpent,
      isContract,
    };
    this.sessions.set(key.toLowerCase(), info);
    if (info.parent !== ZERO && !this.sessions.has(info.parent.toLowerCase())) await this.refreshSession(info.parent);
    return info;
  }

  async refreshPair(payer: Address, payee: Address) {
    const [cumulative, calls] = await this.ctx.pub.readContract({
      ...ch(this.ctx),
      functionName: "cleared",
      args: [payer, payee],
    });
    this.cleared.set(k(payer, payee), { cumulative, calls });
  }

  async refreshAll(extraMembers: Address[] = []) {
    const addrs = new Set<string>([...this.members.keys(), ...extraMembers.map((a) => a.toLowerCase())]);
    await Promise.all([...addrs].map((a) => this.refreshMember(a as Address)));
    await Promise.all([...this.sessions.keys()].map((s) => this.refreshSession(s as Address)));
    this.onchainEpoch = Number(await this.ctx.pub.readContract({ ...ch(this.ctx), functionName: "epoch" }));
  }

  private async member(addr: Address) {
    return this.members.get(addr.toLowerCase()) ?? (await this.refreshMember(addr));
  }

  /** Rebuild totals and the epoch list from chain events, so a restarted node shows full history. */
  async loadHistory() {
    const c = ch(this.ctx);
    const [gross, net, vouchers] = await Promise.all([
      this.ctx.pub.readContract({ ...c, functionName: "totalGross" }),
      this.ctx.pub.readContract({ ...c, functionName: "totalNetMoved" }),
      this.ctx.pub.readContract({ ...c, functionName: "totalVouchers" }),
    ]);
    this.totals.gross = gross;
    this.totals.netMoved = net;
    this.totals.vouchers = vouchers;
    this.totals.payments = [...this.cleared.values()].reduce((s, p) => s + p.calls, 0n);
    const from = BigInt(this.ctx.d.deployBlock);
    const settledEvent = clearingHouseAbi.find((x) => x.type === "event" && x.name === "EpochSettled")!;
    const clearedEvent = clearingHouseAbi.find((x) => x.type === "event" && x.name === "Cleared")!;
    const [settled, cleared] = await Promise.all([
      getLogsChunked(this.ctx.pub, { address: c.address, event: settledEvent as never, fromBlock: from }),
      getLogsChunked(this.ctx.pub, { address: c.address, event: clearedEvent as never, fromBlock: from }),
    ]);
    const callsByEpoch = new Map<number, bigint>();
    this.netHistory.clear();
    for (const l of cleared as unknown as { args: { epoch: bigint; calls: bigint; payer: Address; payee: Address; amount: bigint } }[]) {
      const e = Number(l.args.epoch);
      callsByEpoch.set(e, (callsByEpoch.get(e) ?? 0n) + l.args.calls);
      this.recordNet(l.args.payer, e, -l.args.amount);
      this.recordNet(l.args.payee, e, l.args.amount);
    }
    for (const l of settled as unknown as { args: { epoch: bigint }; transactionHash: Hex; blockNumber: bigint }[]) {
      this.epochIndex.set(Number(l.args.epoch), { txHash: l.transactionHash, blockNumber: l.blockNumber });
    }
    const recent = (settled as unknown as { args: { epoch: bigint; accepted: number; rejected: number; gross: bigint; netMoved: bigint }; transactionHash: Hex; blockNumber: bigint }[]).slice(-50);
    const receipts = await Promise.all(recent.map((l) => this.ctx.pub.getTransactionReceipt({ hash: l.transactionHash })));
    this.epochs.length = 0;
    recent.forEach((l, i) => {
      this.epochs.push({
        epoch: Number(l.args.epoch),
        txHash: l.transactionHash,
        blockNumber: l.blockNumber,
        at: Date.now(),
        vouchers: l.args.accepted,
        rejected: l.args.rejected,
        payments: Number(callsByEpoch.get(Number(l.args.epoch)) ?? 0n),
        gross: l.args.gross,
        netMoved: l.args.netMoved,
        gasUsed: receipts[i].gasUsed,
      });
    });
    this.totals.epochs = (settled as unknown[]).length;
    this.totals.gasUsed = this.epochs.reduce((s, e) => s + e.gasUsed, 0n);
    this.totals.gasPayments = this.epochs.reduce((s, e) => s + BigInt(e.payments), 0n);
  }

  // ───────────────────────────── book arithmetic ─────────────────────────────

  pair(payer: Address, payee: Address) {
    const key = k(payer, payee);
    const c = this.cleared.get(key) ?? { cumulative: 0n, calls: 0n };
    const l = this.latest.get(key);
    return { cleared: c, latest: l ? { cumulative: l.cumulative, calls: l.calls } : c };
  }

  private pendingOf(v: SignedVoucher) {
    return v.cumulative - (this.cleared.get(k(v.payer, v.payee))?.cumulative ?? 0n);
  }

  pendingOut(member: string, book = this.latest): bigint {
    let s = 0n;
    for (const v of book.values()) if (v.payer.toLowerCase() === member.toLowerCase()) s += this.pendingOf(v);
    return s;
  }

  pendingIn(member: string, book = this.latest): bigint {
    let s = 0n;
    for (const v of book.values()) if (v.payee.toLowerCase() === member.toLowerCase()) s += this.pendingOf(v);
    return s;
  }

  private chainOf(key: Address): SessionInfo[] {
    const out: SessionInfo[] = [];
    let cur: string = key.toLowerCase();
    while (cur && cur !== ZERO.toLowerCase()) {
      const s = this.sessions.get(cur);
      if (!s) break;
      out.push(s);
      cur = s.parent.toLowerCase();
    }
    return out;
  }

  /** Pending spend charged (on-chain) to `ancestor` or any of its descendants. */
  private pendingUnder(ancestor: string, book: Map<string, SignedVoucher>): bigint {
    let s = 0n;
    for (const v of book.values()) {
      if (this.chainOf(v.session).some((a) => a.key.toLowerCase() === ancestor)) s += this.pendingOf(v);
    }
    return s;
  }

  private remaining(s: SessionInfo, now: bigint): bigint {
    const life = s.lifetimeCap - s.spent;
    const periodOver = now >= s.periodStart + BigInt(s.period);
    const per = s.periodCap - (periodOver ? 0n : s.periodSpent);
    return life < per ? life : per;
  }

  sessionLive(s: SessionInfo, now = BigInt(Math.floor(Date.now() / 1000))): boolean {
    return this.chainOf(s.key).every((a) => !a.frozen && a.revokedAt === 0n && now <= a.expiresAt);
  }

  sessionRemaining(key: Address): bigint {
    const now = BigInt(Math.floor(Date.now() / 1000));
    let min: bigint | null = null;
    for (const a of this.chainOf(key)) {
      const r = this.remaining(a, now) - this.pendingUnder(a.key.toLowerCase(), this.latest);
      if (min === null || r < min) min = r;
    }
    return min ?? 0n;
  }

  /** What `member` can still promise right now. */
  headroom(member: Address): bigint {
    const m = this.members.get(member.toLowerCase());
    if (!m) return 0n;
    const credit = settings.creditMode === "netting" ? this.pendingIn(member) : 0n;
    return m.available + credit - this.pendingOut(member);
  }

  // ───────────────────────────── authorization ─────────────────────────────

  /**
   * Accept or refuse one voucher. Mirrors every rule `settle` enforces, plus solvency, so a voucher
   * the node accepts will clear at the next epoch unless the payer is revoked with the kill switch.
   */
  async authorize(v: SignedVoucher, minIncrement = 0n): Promise<Decision> {
    if (v.payer.toLowerCase() === v.payee.toLowerCase()) return { ok: false, reason: "bad_payee" };

    // Every await happens before the decision, so check-and-commit below is atomic.
    const session = this.sessions.get(v.session.toLowerCase()) ?? (await this.refreshSession(v.session));
    if (!session) return { ok: false, reason: "unknown_session" };
    if (session.member.toLowerCase() !== v.payer.toLowerCase()) return { ok: false, reason: "unknown_session" };
    await this.member(v.payer);
    const payee = await this.member(v.payee);

    const typed = voucherTypedData(this.ctx.chain.id, this.ctx.d.clearingHouse, v);
    const sigOk = session.isContract
      ? await this.ctx.pub.verifyTypedData({ address: v.session, ...typed, signature: v.signature })
      : (await recoverTypedDataAddress({ ...typed, signature: v.signature })).toLowerCase() ===
        v.session.toLowerCase();
    if (!sigOk) return { ok: false, reason: "bad_signature" };

    // ── synchronous from here ──
    const now = BigInt(Math.floor(Date.now() / 1000));
    const chainOfSession = this.chainOf(v.session);
    for (const a of chainOfSession) {
      if (a.frozen) return { ok: false, reason: "frozen", detail: "kill switch" };
      if (a.revokedAt !== 0n) return { ok: false, reason: "revoked", detail: "owner revoked this agent's key" };
      if (now > a.expiresAt) return { ok: false, reason: "expired" };
    }
    if (chainOfSession.some((a) => a.registeredPayeesOnly) && payee.agentId === 0n) {
      return { ok: false, reason: "unregistered_payee", detail: "payee has no ERC-8004 identity" };
    }

    const key = k(v.payer, v.payee);
    const { cleared, latest } = this.pair(v.payer, v.payee);
    if (v.cumulative <= latest.cumulative || v.calls <= latest.calls) return { ok: false, reason: "stale" };
    const increment = v.cumulative - latest.cumulative;
    if (increment < minIncrement) return { ok: false, reason: "underpaid", detail: `needs ${formatUsd(minIncrement)}` };
    const pairDelta = v.cumulative - cleared.cumulative;
    const pairCalls = v.calls - cleared.calls;
    const newCalls = v.calls - latest.calls;
    for (const a of chainOfSession) {
      // The contract caps the average price over everything pending in the pair. The node also caps the calls
      // this voucher adds, so earlier cheap calls cannot be banked as headroom for one oversized request.
      if (a.maxPerCall !== 0n && (pairDelta > a.maxPerCall * pairCalls || increment > a.maxPerCall * newCalls)) {
        return { ok: false, reason: "per_call_cap", detail: `above ${formatUsd(a.maxPerCall)} per request` };
      }
    }

    const book = new Map(this.latest);
    book.set(key, v);
    for (const a of chainOfSession) {
      if (this.pendingUnder(a.key.toLowerCase(), book) > this.remaining(a, now)) {
        return { ok: false, reason: "budget", detail: `session budget exhausted (${a.depth ? "delegated" : "owner"} cap)` };
      }
    }
    const payer = this.members.get(v.payer.toLowerCase())!;
    const credit = settings.creditMode === "netting" ? this.pendingIn(v.payer, book) : 0n;
    if (payer.available + credit - this.pendingOut(v.payer, book) < 0n) {
      return { ok: false, reason: "insufficient_funds", detail: "collateral + incoming does not cover it" };
    }

    this.latest.set(key, v);
    this.dirty = true;
    const settlesInSeconds = Math.max(0, Math.ceil((this.nextEpochAt - Date.now()) / 1000));
    return { ok: true, increment, epoch: this.onchainEpoch + 1, settlesInSeconds };
  }

  // ───────────────────────────── epoch detail ─────────────────────────────

  /**
   * One settled epoch in full, from the chain only: the vouchers and signatures come from the
   * `settle` calldata, amounts and rejections from the receipt's logs. Nothing here trusts the
   * node's memory, so anyone can recompute it from the tx hash. Returns null for unknown epochs.
   */
  async epochDetail(n: number): Promise<EpochDetail | null> {
    const hit = this.detailCache.get(n);
    if (hit) return hit;
    const where = this.epochIndex.get(n);
    if (!where) return null;
    const [tx, receipt] = await Promise.all([
      this.ctx.pub.getTransaction({ hash: where.txHash }),
      this.ctx.pub.getTransactionReceipt({ hash: where.txHash }),
    ]);
    const block = await this.ctx.pub.getBlock({ blockNumber: receipt.blockNumber });

    let signed: { v: { payer: Address; payee: Address; session: Address; cumulative: bigint; calls: bigint }; sig: Hex }[] = [];
    try {
      const call = decodeFunctionData({ abi: clearingHouseAbi, data: tx.input });
      if (call.functionName === "settle") {
        const [vs, sigs] = call.args as unknown as [
          { payer: Address; payee: Address; session: Address; cumulative: bigint; calls: bigint }[],
          Hex[],
        ];
        signed = vs.map((v, i) => ({ v, sig: sigs[i] }));
      }
    } catch {
      // Settled through another contract (a multicall, a smart account): fall back to the logs.
    }

    const logs = parseEventLogs({ abi: clearingHouseAbi, logs: receipt.logs }).filter(
      (l) => l.address.toLowerCase() === this.ctx.d.clearingHouse.toLowerCase(),
    );
    const clearedBy = new Map<string, { amount: bigint; calls: bigint; session: Address }>();
    const rejectedBy = new Map<string, { reason: string; session: Address }>();
    let summary: EpochDetail | null = null;
    const nets = new Map<string, bigint>();
    for (const log of logs) {
      if (log.eventName === "Cleared" && Number(log.args.epoch) === n) {
        const a = log.args;
        clearedBy.set(k(a.payer, a.payee), { amount: a.amount, calls: a.calls, session: a.session });
        nets.set(getAddress(a.payer), (nets.get(getAddress(a.payer)) ?? 0n) - a.amount);
        nets.set(getAddress(a.payee), (nets.get(getAddress(a.payee)) ?? 0n) + a.amount);
      } else if (log.eventName === "VoucherRejected" && Number(log.args.epoch) === n) {
        const a = log.args;
        rejectedBy.set(k(a.payer, a.payee), { reason: REJECT_REASONS[a.reason] ?? String(a.reason), session: a.session });
      } else if (log.eventName === "EpochSettled" && Number(log.args.epoch) === n) {
        const a = log.args;
        summary = {
          epoch: n,
          txHash: where.txHash,
          blockNumber: receipt.blockNumber,
          timestamp: Number(block.timestamp),
          settler: a.settler,
          gasUsed: receipt.gasUsed,
          accepted: a.accepted,
          rejected: a.rejected,
          members: a.members,
          gross: a.gross,
          netMoved: a.netMoved,
          fees: a.fees,
          vouchers: [],
          nets: [],
        };
      }
    }
    if (!summary) return null;

    if (signed.length > 0) {
      summary.vouchers = signed.map(({ v, sig }) => {
        const c = clearedBy.get(k(v.payer, v.payee));
        const r = rejectedBy.get(k(v.payer, v.payee));
        return {
          payer: getAddress(v.payer),
          payee: getAddress(v.payee),
          session: getAddress(v.session),
          cumulative: v.cumulative,
          calls: v.calls,
          signature: sig,
          amount: c?.amount ?? 0n,
          newCalls: c?.calls ?? 0n,
          status: c ? "cleared" : "rejected",
          reason: c ? undefined : (r?.reason ?? "no_increase"),
        };
      });
    } else {
      summary.vouchers = [
        ...[...clearedBy].map(([key, c]) => {
          const [payer, payee] = key.split("|") as [Address, Address];
          return { payer: getAddress(payer), payee: getAddress(payee), session: c.session, cumulative: 0n, calls: 0n, signature: null, amount: c.amount, newCalls: c.calls, status: "cleared" as const };
        }),
        ...[...rejectedBy].map(([key, r]) => {
          const [payer, payee] = key.split("|") as [Address, Address];
          return { payer: getAddress(payer), payee: getAddress(payee), session: r.session, cumulative: 0n, calls: 0n, signature: null, amount: 0n, newCalls: 0n, status: "rejected" as const, reason: r.reason };
        }),
      ];
    }
    summary.nets = [...nets].map(([member, net]) => ({ member: member as Address, net })).sort((a, b) => (a.net < b.net ? -1 : a.net > b.net ? 1 : 0));
    this.detailCache.set(n, summary);
    if (this.detailCache.size > 300) this.detailCache.delete(this.detailCache.keys().next().value!);
    return summary;
  }

  // ───────────────────────────── faulty-voucher isolation ─────────────────────────────

  /**
   * Session keys whose vouchers broke a `settle` simulation for a reason other than `Insolvent`,
   * with the on-chain epoch until which they sit out. Their vouchers stay in the book (the payee
   * is still owed) and are retried once the hold ends.
   */
  readonly held = new Map<string, { untilEpoch: number; reason: string }>();
  static readonly HOLD_EPOCHS = 10;
  /** Upper bound on `settle` simulations spent isolating faulty vouchers in one epoch. */
  static readonly MAX_BISECT_SIMULATIONS = 48;
  private simBudget = 0;

  private isQuarantined(v: SignedVoucher, epochNow: number) {
    const h = this.held.get(v.session.toLowerCase());
    if (!h) return false;
    if (epochNow >= h.untilEpoch) {
      this.held.delete(v.session.toLowerCase());
      return false;
    }
    return true;
  }

  private quarantine(bad: SignedVoucher[]) {
    for (const v of bad) {
      const key = v.session.toLowerCase();
      if (this.held.has(key)) continue;
      this.held.set(key, { untilEpoch: this.onchainEpoch + ClearingNode.HOLD_EPOCHS, reason: "breaks settle simulation" });
      bus.publish({
        type: "notice",
        level: "attack",
        message: `Held ${short(v.payer)}'s session ${short(v.session)} for ${ClearingNode.HOLD_EPOCHS} epochs: its voucher breaks settlement`,
      });
    }
  }

  /** One `settle` simulation, classified: passes, reverts with `Insolvent(payer)`, or fails otherwise. */
  private async simulate(
    batch: SignedVoucher[],
  ): Promise<{ ok: true } | { ok: false; insolvent: string | null; error: unknown }> {
    try {
      await this.ctx.pub.simulateContract({
        ...ch(this.ctx),
        functionName: "settle",
        args: [batch.map(toContractVoucher), batch.map((v) => v.signature)],
        account: this.ctx.keeper,
      });
      return { ok: true };
    } catch (e) {
      const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const data = rev instanceof ContractFunctionRevertedError ? rev.data : undefined;
      if (data?.errorName === "Insolvent") return { ok: false, insolvent: String(data.args?.[0]).toLowerCase(), error: e };
      return { ok: false, insolvent: null, error: e };
    }
  }

  /**
   * Bisect a batch whose simulation fails for a non-`Insolvent` reason down to the vouchers that
   * cause it. `settle` checks solvency only after every voucher, so a sub-batch that reaches
   * `Insolvent` has no faulty voucher in it. Costs about 2k·log2(n) simulations for k faulty
   * vouchers in n, capped by MAX_BISECT_SIMULATIONS. Returns [] if no single voucher is to blame.
   */
  async isolateFaulty(batch: SignedVoucher[]): Promise<SignedVoucher[]> {
    this.simBudget = ClearingNode.MAX_BISECT_SIMULATIONS;
    return this.bisect(batch, true);
  }

  private async bisect(batch: SignedVoucher[], knownBad = false): Promise<SignedVoucher[]> {
    if (batch.length === 0) return [];
    if (!knownBad) {
      if (this.simBudget-- <= 0) return [];
      const r = await this.simulate(batch);
      if (r.ok || r.insolvent) return [];
    }
    if (batch.length === 1) return batch;
    const mid = Math.ceil(batch.length / 2);
    // Both halves are simulated: blaming the right half just because the left one is clean would
    // hold an innocent voucher whenever the failure comes from a combination, not a single voucher.
    const left = await this.bisect(batch.slice(0, mid));
    const right = await this.bisect(batch.slice(mid));
    return [...left, ...right];
  }

  // ───────────────────────────── settlement ─────────────────────────────

  start() {
    const tick = async () => {
      try {
        await this.settleEpoch();
      } finally {
        this.nextEpochAt = Date.now() + settings.epochSeconds * 1000;
        this.timer = setTimeout(tick, settings.epochSeconds * 1000);
      }
    };
    this.nextEpochAt = Date.now() + settings.epochSeconds * 1000;
    this.timer = setTimeout(tick, settings.epochSeconds * 1000);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  /** Reads the keeper balance and holds settlement below the gas floor. Announces each change once. */
  async belowGasFloor(): Promise<boolean> {
    if (settings.minKeeperGasWei <= 0n) return false;
    const bal = await this.ctx.pub.getBalance({ address: this.ctx.keeper.address });
    this.keeperBalance = bal;
    const held = bal < settings.minKeeperGasWei;
    if (held !== this.gasHeld) {
      this.gasHeld = held;
      bus.publish(
        held
          ? { type: "notice", level: "warn", message: "Settlement paused: keeper gas is below the floor. Payments still clear off-chain." }
          : { type: "notice", level: "info", message: "Keeper gas restored. Settlement resumed." },
      );
    }
    return held;
  }

  async settleEpoch(): Promise<EpochRecord | null> {
    if (this.settling) return null;
    this.settling = true;
    const t0 = Date.now();
    try {
      const epochNow = this.onchainEpoch;
      let batch = [...this.latest.values()].filter((v) => this.pendingOf(v) > 0n && !this.isQuarantined(v, epochNow));
      if (batch.length === 0) return null;
      batch = batch.slice(0, settings.maxVouchersPerTx);

      if (await this.belowGasFloor()) return null;

      // Simulate; drop payers the chain says are insolvent, and bisect out vouchers that break the
      // batch for any other reason (for example an ERC-1271 session that burns all the gas).
      for (let attempt = 0; attempt < 8; attempt++) {
        const sim = await this.simulate(batch);
        if (sim.ok) break;
        if (sim.insolvent) {
          const who = sim.insolvent;
          batch = batch.filter((v) => v.payer.toLowerCase() !== who);
          bus.publish({ type: "notice", level: "warn", message: `Held ${short(who)}'s vouchers for next epoch (insolvent this round)` });
        } else {
          const bad = await this.isolateFaulty(batch);
          if (bad.length === 0) throw sim.error;
          this.quarantine(bad);
          const drop = new Set(bad);
          batch = batch.filter((v) => !drop.has(v));
        }
        if (batch.length === 0) return null;
      }

      const payments = batch.reduce((s, v) => s + (v.calls - (this.cleared.get(k(v.payer, v.payee))?.calls ?? 0n)), 0n);
      const { hash, receipt } = await send(this.ctx, this.ctx.keeperWallet, {
        ...ch(this.ctx),
        functionName: "settle",
        args: [batch.map(toContractVoucher), batch.map((v) => v.signature)],
      });

      const logs = parseEventLogs({ abi: clearingHouseAbi, logs: receipt.logs });
      const nets = new Map<string, bigint>();
      const rejections: { payer: string; payee: string; reason: string }[] = [];
      let summary: { epoch: number; accepted: number; rejected: number; members: number; gross: bigint; netMoved: bigint } | null = null;
      let clearedCalls = 0n;
      for (const log of logs) {
        if (log.eventName === "Cleared") {
          const a = log.args;
          const key = k(a.payer, a.payee);
          const prev = this.cleared.get(key) ?? { cumulative: 0n, calls: 0n };
          this.cleared.set(key, { cumulative: prev.cumulative + a.amount, calls: prev.calls + a.calls });
          clearedCalls += a.calls;
          nets.set(a.payer, (nets.get(a.payer) ?? 0n) - a.amount);
          nets.set(a.payee, (nets.get(a.payee) ?? 0n) + a.amount);
          this.recordNet(a.payer, Number(a.epoch), -a.amount);
          this.recordNet(a.payee, Number(a.epoch), a.amount);
        } else if (log.eventName === "VoucherRejected") {
          const a = log.args;
          const reason = REJECT_REASONS[a.reason] ?? String(a.reason);
          rejections.push({ payer: a.payer, payee: a.payee, reason });
          // A voucher the chain refused can never clear: drop it from the book.
          const key = k(a.payer, a.payee);
          const l = this.latest.get(key);
          if (l && l.session.toLowerCase() === a.session.toLowerCase()) this.latest.delete(key);
        } else if (log.eventName === "SessionStruck") {
          bus.publish({
            type: "notice",
            level: "attack",
            message: `On-chain strike ${log.args.strikes}/3 for ${short(log.args.key)}: ${REJECT_REASONS[log.args.reason]}`,
          });
        } else if (log.eventName === "EpochSettled") {
          const a = log.args;
          summary = {
            epoch: Number(a.epoch),
            accepted: a.accepted,
            rejected: a.rejected,
            members: a.members,
            gross: a.gross,
            netMoved: a.netMoved,
          };
        }
      }
      // Drop vouchers that are now fully cleared.
      for (const [key, v] of this.latest) {
        if (v.cumulative <= (this.cleared.get(key)?.cumulative ?? 0n)) this.latest.delete(key);
      }
      this.dirty = true;
      this.persist();
      await this.refreshAll(batch.flatMap((v) => [v.payer, v.payee]));

      const rec: EpochRecord = {
        epoch: summary?.epoch ?? this.onchainEpoch,
        txHash: hash,
        blockNumber: receipt.blockNumber,
        at: Date.now(),
        vouchers: summary?.accepted ?? 0,
        rejected: summary?.rejected ?? 0,
        payments: Number(clearedCalls || payments),
        gross: summary?.gross ?? 0n,
        netMoved: summary?.netMoved ?? 0n,
        gasUsed: receipt.gasUsed,
      };
      this.epochs.push(rec);
      if (this.epochs.length > 200) this.epochs.shift();
      this.epochIndex.set(rec.epoch, { txHash: hash, blockNumber: rec.blockNumber });
      this.totals.payments += BigInt(rec.payments);
      this.totals.gross += rec.gross;
      this.totals.netMoved += rec.netMoved;
      this.totals.gasUsed += rec.gasUsed;
      this.totals.gasPayments += BigInt(rec.payments);
      this.totals.vouchers += BigInt(rec.vouchers);
      this.totals.epochs += 1;

      bus.publish({
        type: "epoch",
        epoch: rec.epoch,
        txHash: hash,
        blockNumber: rec.blockNumber.toString(),
        vouchers: rec.vouchers,
        rejected: rec.rejected,
        members: summary?.members ?? 0,
        payments: rec.payments,
        gross: rec.gross.toString(),
        netMoved: rec.netMoved.toString(),
        gasUsed: rec.gasUsed.toString(),
        perCallGasEquivalent: (BigInt(rec.payments) * PER_CALL_GAS).toString(),
        durationMs: Date.now() - t0,
        nets: [...nets].map(([member, net]) => ({ member, net: net.toString() })),
        rejections,
      });
      return rec;
    } catch (e) {
      const msg = e instanceof BaseError ? e.shortMessage : String(e);
      bus.publish({ type: "epoch-failed", error: msg });
      console.error("[settle]", msg);
      return null;
    } finally {
      this.settling = false;
    }
  }
}

export function short(a: string) {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}
