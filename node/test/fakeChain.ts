import {
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { clearingHouseAbi, type SignedVoucher } from "@codeswithroh/ach-sdk";
import type { Ctx } from "../src/chain";

export const CHAIN_ID = 44005;
export const CLEARING_HOUSE = getAddress("0x3a683e4fc5e305475cbd724b5df5abcd74da7daa");
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const lc = (a: string) => a.toLowerCase();

export interface FakeSession {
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
}

export interface FakeMember {
  balance: bigint;
  agentId: bigint;
}

export interface Agent {
  member: Address;
  session: PrivateKeyAccount;
}

/** Build a raw log the way the chain would emit it, so the node's `parseEventLogs` sees real topics and data. */
function eventLog(eventName: string, args: Record<string, unknown>) {
  const ev = clearingHouseAbi.find((x) => x.type === "event" && x.name === eventName) as {
    inputs: readonly { name: string; type: string; indexed?: boolean }[];
  };
  const topics = encodeEventTopics({ abi: clearingHouseAbi, eventName: eventName as never, args: args as never });
  const plain = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(plain as never, plain.map((i) => args[i.name]) as never);
  return { address: CLEARING_HOUSE, topics, data, blockNumber: 1n, transactionHash: ZERO, logIndex: 0 } as never;
}

/**
 * Just enough of the ClearingHouse, in memory, to drive `ClearingNode`: the reads it caches,
 * `settle` simulation (with an `Insolvent` revert for payers we mark), and settlement receipts
 * with real `Cleared` / `EpochSettled` logs.
 */
export class FakeChain {
  readonly members = new Map<string, FakeMember>();
  readonly sessions = new Map<string, FakeSession>();
  readonly cleared = new Map<string, { cumulative: bigint; calls: bigint }>();
  /** Payers whose presence in a batch makes `settle` revert with Insolvent(payer, 1). */
  readonly insolvent = new Set<string>();
  /** Session keys whose vouchers make `settle` fail outright (an ERC-1271 account that burns all gas). */
  readonly faulty = new Set<string>();
  /** If set, any batch larger than this fails outright (a failure no single voucher causes). */
  failAbove: number | null = null;
  /** Every batch actually submitted with `settle`. */
  readonly submitted: SignedVoucher[][] = [];
  /** Every batch passed to a `settle` simulation. */
  readonly simulated: { payer: Address; session: Address }[][] = [];
  epoch = 0n;
  now = BigInt(Math.floor(Date.now() / 1000));

  addMember(balance: bigint, agentId = 1n): Address {
    const member = privateKeyToAccount(generatePrivateKey()).address;
    this.members.set(lc(member), { balance, agentId });
    return member;
  }

  grant(member: Address, over: Partial<FakeSession> = {}, parent?: PrivateKeyAccount): PrivateKeyAccount {
    const session = privateKeyToAccount(generatePrivateKey());
    this.sessions.set(lc(session.address), {
      member,
      parent: parent?.address ?? ZERO,
      expiresAt: this.now + 86_400n,
      revokedAt: 0n,
      frozen: false,
      registeredPayeesOnly: false,
      depth: parent ? 1 : 0,
      strikes: 0,
      period: 3600,
      periodStart: this.now,
      maxPerCall: 0n,
      periodCap: 1_000_000_000n,
      lifetimeCap: 10_000_000_000n,
      spent: 0n,
      periodSpent: 0n,
      ...over,
    });
    return session;
  }

  agent(balance: bigint, session: Partial<FakeSession> = {}, agentId = 1n): Agent {
    const member = this.addMember(balance, agentId);
    return { member, session: this.grant(member, session) };
  }

  private read({ functionName, args = [] }: { functionName: string; args?: readonly unknown[] }): unknown {
    const a = args as Address[];
    switch (functionName) {
      case "balanceOf":
      case "available":
        return this.members.get(lc(a[0]))?.balance ?? 0n;
      case "agentIdOf":
        return this.members.get(lc(a[0]))?.agentId ?? 0n;
      case "statsOf":
        return [0n, 0n, 0n, 0];
      case "sessionOf":
        return this.sessions.get(lc(a[0])) ?? { member: ZERO, parent: ZERO };
      case "cleared": {
        const c = this.cleared.get(`${lc(a[0])}|${lc(a[1])}`) ?? { cumulative: 0n, calls: 0n };
        return [c.cumulative, c.calls];
      }
      case "epoch":
        return this.epoch;
      default:
        throw new Error(`FakeChain: unexpected read ${functionName}`);
    }
  }

  private simulateSettle(batch: { payer: Address; session: Address }[]) {
    this.simulated.push(batch);
    // Out of gas inside the voucher loop happens before the solvency check at the end of settle.
    if (batch.some((v) => this.faulty.has(lc(v.session))) || (this.failAbove !== null && batch.length > this.failAbove)) {
      throw new Error("execution reverted: out of gas");
    }
    const bad = batch.find((v) => this.insolvent.has(lc(v.payer)));
    if (bad) {
      throw new ContractFunctionRevertedError({
        abi: clearingHouseAbi,
        functionName: "settle",
        data: encodeErrorResult({ abi: clearingHouseAbi, errorName: "Insolvent", args: [bad.payer, 1n] }),
      });
    }
  }

  private applySettle(vouchers: SignedVoucher[]) {
    this.submitted.push(vouchers);
    this.epoch += 1n;
    const logs: unknown[] = [];
    let gross = 0n;
    const nets = new Map<string, bigint>();
    for (const v of vouchers) {
      const key = `${lc(v.payer)}|${lc(v.payee)}`;
      const prev = this.cleared.get(key) ?? { cumulative: 0n, calls: 0n };
      const amount = v.cumulative - prev.cumulative;
      const calls = v.calls - prev.calls;
      this.cleared.set(key, { cumulative: v.cumulative, calls: v.calls });
      gross += amount;
      nets.set(lc(v.payer), (nets.get(lc(v.payer)) ?? 0n) - amount);
      nets.set(lc(v.payee), (nets.get(lc(v.payee)) ?? 0n) + amount);
      logs.push(eventLog("Cleared", { epoch: this.epoch, payer: v.payer, payee: v.payee, session: v.session, amount, calls }));
    }
    let netMoved = 0n;
    for (const [m, n] of nets) {
      const mem = this.members.get(m)!;
      mem.balance += n;
      if (n > 0n) netMoved += n;
    }
    logs.push(
      eventLog("EpochSettled", {
        epoch: this.epoch,
        settler: ZERO,
        accepted: vouchers.length,
        rejected: 0,
        members: nets.size,
        gross,
        netMoved,
        fees: 0n,
      }),
    );
    return logs;
  }

  /** The keeper's native balance (wei) that the node's gas floor reads. */
  keeperGas = 10n ** 18n;

  /** Settlement transactions by hash: calldata and receipt, for `getTransaction` / `getTransactionReceipt`. */
  readonly txs = new Map<string, { input: Hex; receipt: { status: string; transactionHash: Hex; blockNumber: bigint; gasUsed: bigint; logs: unknown[] } }>();

  ctx(): Ctx {
    let pendingReceipt: unknown[] = [];
    const pub = {
      readContract: async (p: { functionName: string; args?: readonly unknown[] }) => this.read(p),
      getCode: async () => "0x" as Hex,
      verifyTypedData: async () => false,
      getGasPrice: async () => 1n,
      getBalance: async () => this.keeperGas,
      simulateContract: async (p: { functionName: string; args: readonly unknown[] }) => {
        if (p.functionName !== "settle") throw new Error(`FakeChain: unexpected simulate ${p.functionName}`);
        this.simulateSettle(p.args[0] as { payer: Address; session: Address }[]);
        return { request: p };
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => this.txs.get(hash)?.receipt ?? {
        status: "success",
        transactionHash: hash,
        blockNumber: 100n + this.epoch,
        gasUsed: 50_000n,
        logs: pendingReceipt,
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => this.txs.get(hash)!.receipt,
      getTransaction: async ({ hash }: { hash: Hex }) => ({ hash, input: this.txs.get(hash)!.input }),
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: 1_765_000_000n + blockNumber }),
    };
    const keeperWallet = {
      account: privateKeyToAccount(generatePrivateKey()),
      writeContract: async (p: { args: readonly unknown[] }) => {
        const [vs, sigs] = p.args as [Omit<SignedVoucher, "signature">[], Hex[]];
        pendingReceipt = this.applySettle(vs.map((v, i) => ({ ...v, signature: sigs[i] })));
        const hash = keccak256(toHex(`settle-${this.epoch}`));
        const logs = (pendingReceipt as { address: Address }[]).map((l) => ({ ...l, transactionHash: hash }));
        this.txs.set(hash, {
          input: encodeFunctionData({ abi: clearingHouseAbi, functionName: "settle", args: [vs as never, sigs] }),
          receipt: { status: "success", transactionHash: hash, blockNumber: 100n + this.epoch, gasUsed: 50_000n, logs },
        });
        return hash;
      },
    };
    return {
      d: { clearingHouse: CLEARING_HOUSE, deployBlock: "0" },
      chain: { id: CHAIN_ID },
      pub,
      keeper: keeperWallet.account,
      keeperWallet,
      explorer: null,
    } as unknown as Ctx;
  }
}
