import {
  decodeFunctionData,
  getAddress,
  hashTypedData,
  parseEventLogs,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { clearingHouseAbi } from "./abi";
import { formatUsd, voucherTypedData, type SignedVoucher } from "./voucher";

/**
 * Independent audit of one settled epoch.
 *
 * The clearing node says "epoch N moved these nets for these vouchers". This module re-derives all
 * of it from the chain alone (the settle transaction, its logs and the contract state one block
 * before and at the settlement block) and compares. Nothing the node says is trusted except the
 * pointer to the transaction, and that pointer is itself checked (right contract, right epoch).
 */

/** The live deployment the public node clears on. Defaults for the CLI and the dashboard. */
export const AEVUM_TESTNET = {
  chainId: 44005,
  rpc: "https://rpc-test.qday.info",
  clearingHouse: "0x3a683e4fc5e305475cbd724b5df5abcd74da7daa" as Address,
  explorer: "https://explorer-test.qday.info",
  node: "https://ach-node-production.up.railway.app",
} as const;

/** What the node claims about an epoch: the JSON of `GET /api/epochs/:n`, bigints as strings. */
export interface EpochClaim {
  epoch: number;
  txHash: Hex;
  blockNumber: string | bigint;
  accepted: number;
  rejected: number;
  gross: string | bigint;
  netMoved: string | bigint;
  vouchers: {
    payer: Address;
    payee: Address;
    session: Address;
    cumulative: string | bigint;
    calls: string | bigint;
    signature: Hex | null;
    amount: string | bigint;
    status: "cleared" | "rejected";
  }[];
  nets: { member: Address; net: string | bigint }[];
}

const REJECT = [
  "none", "bad_payee", "bad_signature", "unknown_session", "stale", "frozen", "revoked",
  "expired", "unregistered_payee", "per_call_cap", "period_cap", "lifetime_cap",
] as const;
/** Rejections that depend on session policy state, which this audit does not re-derive. */
const POLICY_REJECTS = new Set(["frozen", "revoked", "expired", "unregistered_payee", "per_call_cap", "period_cap", "lifetime_cap"]);

/** Everything read from the chain. Plain data, so the comparison below is a pure function. */
export interface ChainEvidence {
  chainId: number;
  clearingHouse: Address;
  tx: { to: Address | null; input: Hex; blockNumber: bigint; status: "success" | "reverted" };
  /** Vouchers and signatures decoded from the `settle` calldata, in order (null if not a direct call). */
  calldata: SignedVoucher[] | null;
  cleared: { payer: Address; payee: Address; session: Address; amount: bigint; calls: bigint }[];
  rejected: { payer: Address; payee: Address; session: Address; reason: string }[];
  settled: { epoch: number; accepted: number; rejected: number; members: number; gross: bigint; netMoved: bigint; fees: bigint } | null;
  /** Per calldata voucher: is the signature valid for its session (ECDSA recover or ERC-1271)? */
  signatureValid: boolean[];
  /** State one block before the settlement. */
  before: {
    pairs: Map<string, { amount: bigint; calls: bigint }>;
    sessionMember: Map<string, Address>;
    feeBps: number;
    feeTo: Address;
    balances: Map<string, bigint>;
  };
  /** Balances at the settlement block. */
  after: { balances: Map<string, bigint> };
}

export interface AuditCheck {
  id: "tx" | "epoch" | "batch" | "signatures" | "sessions" | "amounts" | "outcomes" | "nets" | "totals" | "balances";
  label: string;
  ok: boolean;
  detail: string;
}

export interface AuditVoucherRow {
  index: number;
  payer: Address;
  payee: Address;
  signature: boolean;
  session: boolean;
  /** Recomputed: cumulative minus what had cleared before. */
  amount: bigint;
  /** On-chain outcome ("cleared" or the reject reason). */
  outcome: string;
  ok: boolean;
}

export interface AuditNetRow {
  member: Address;
  recomputed: bigint;
  claimed: bigint | null;
  balanceDelta: bigint | null;
  ok: boolean;
}

export interface EpochAudit {
  epoch: number;
  txHash: Hex;
  blockNumber: bigint;
  ok: boolean;
  checks: AuditCheck[];
  vouchers: AuditVoucherRow[];
  nets: AuditNetRow[];
}

const lc = (a: string) => a.toLowerCase();
const pairKey = (payer: string, payee: string) => `${lc(payer)}|${lc(payee)}`;
const big = (x: string | bigint | number) => (typeof x === "bigint" ? x : BigInt(x));

/**
 * Compare the node's claim with the chain evidence. Pure and synchronous: same inputs, same verdict.
 * Re-implements the contract's arithmetic (`_check` stale rule, `_process` fee split, `settle` nets).
 */
export function checkEpoch(claim: EpochClaim, ev: ChainEvidence): EpochAudit {
  const checks: AuditCheck[] = [];
  const add = (id: AuditCheck["id"], label: string, ok: boolean, detail: string) => checks.push({ id, label, ok, detail });
  const blockNumber = ev.tx.blockNumber;

  // 1. The pointer: a successful direct settle() call on the ClearingHouse, in the block the node said.
  const toOk = ev.tx.to !== null && lc(ev.tx.to) === lc(ev.clearingHouse);
  const blockOk = big(claim.blockNumber) === blockNumber;
  add(
    "tx",
    "Successful settle() on the ClearingHouse",
    toOk && ev.tx.status === "success" && ev.calldata !== null && blockOk,
    !toOk
      ? `tx goes to ${ev.tx.to ?? "nothing"}, not ${ev.clearingHouse}`
      : ev.tx.status !== "success"
        ? "transaction reverted"
        : ev.calldata === null
          ? "calldata is not a settle() call"
          : !blockOk
            ? `node says block ${claim.blockNumber}, chain says ${blockNumber}`
            : `block ${blockNumber}`,
  );

  // 2. The epoch number comes from the contract's own event.
  add(
    "epoch",
    "EpochSettled event names this epoch",
    ev.settled !== null && ev.settled.epoch === claim.epoch,
    ev.settled ? `event says epoch ${ev.settled.epoch}` : "no EpochSettled event in the receipt",
  );

  const calldata = ev.calldata ?? [];

  // 3. The node's voucher list is exactly the calldata (same order, fields and signatures).
  const mismatches: number[] = [];
  if (claim.vouchers.length !== calldata.length) mismatches.push(-1);
  calldata.forEach((v, i) => {
    const c = claim.vouchers[i];
    if (
      !c ||
      lc(c.payer) !== lc(v.payer) ||
      lc(c.payee) !== lc(v.payee) ||
      lc(c.session) !== lc(v.session) ||
      big(c.cumulative) !== v.cumulative ||
      big(c.calls) !== v.calls ||
      (c.signature ?? "").toLowerCase() !== v.signature.toLowerCase()
    ) {
      mismatches.push(i);
    }
  });
  add(
    "batch",
    "Node's vouchers are exactly the calldata",
    mismatches.length === 0 && calldata.length > 0,
    mismatches.length === 0
      ? `${calldata.length} vouchers, fields and signatures identical`
      : mismatches[0] === -1
        ? `node lists ${claim.vouchers.length}, calldata has ${calldata.length}`
        : `differs at voucher ${mismatches.map((i) => i + 1).join(", ")}`,
  );

  // 4. Replay the batch the way the contract does.
  const clearedEvents = new Map(ev.cleared.map((c) => [pairKey(c.payer, c.payee), c]));
  const rejectedEvents = new Map(ev.rejected.map((r) => [pairKey(r.payer, r.payee), r]));
  const prev = new Map(ev.before.pairs);
  const nets = new Map<string, bigint>();
  const addNet = (m: string, d: bigint) => nets.set(lc(m), (nets.get(lc(m)) ?? 0n) + d);
  let gross = 0n;
  let fees = 0n;
  let accepted = 0;
  let rejected = 0;
  let sigBad = 0;
  let sessBad = 0;
  let amountBad = 0;
  let outcomeBad = 0;
  const rows: AuditVoucherRow[] = [];

  calldata.forEach((v, i) => {
    const key = pairKey(v.payer, v.payee);
    const p = prev.get(key) ?? { amount: 0n, calls: 0n };
    const sigOk = ev.signatureValid[i] === true;
    const member = ev.before.sessionMember.get(lc(v.session));
    const sessOk = member !== undefined && lc(member) === lc(v.payer);
    const stale = v.cumulative <= p.amount || v.calls < p.calls;
    const badPayee = lc(v.payee) === lc(v.payer) || /^0x0{40}$/i.test(v.payee);
    // The contract checks in this order: payee, session, signature, staleness, then policy.
    const structural = badPayee ? "bad_payee" : !sessOk ? "unknown_session" : !sigOk ? "bad_signature" : stale ? "stale" : null;
    const amount = structural ? 0n : v.cumulative - p.amount;
    const calls = structural ? 0n : v.calls - p.calls;

    const ce = clearedEvents.get(key);
    const re = rejectedEvents.get(key);
    let outcome: string;
    let ok: boolean;
    if (ce) {
      outcome = "cleared";
      const amountOk = structural === null && ce.amount === amount && ce.calls === calls && lc(ce.session) === lc(v.session);
      const claimAmt = claim.vouchers[i] ? big(claim.vouchers[i].amount) : -1n;
      if (!amountOk || claimAmt !== amount) amountBad++;
      if (structural !== null) outcomeBad++;
      if (!sigOk) sigBad++;
      if (!sessOk) sessBad++;
      ok = amountOk && claimAmt === amount && structural === null;
      accepted++;
      prev.set(key, { amount: v.cumulative, calls: v.calls });
      const fee = ev.before.feeBps === 0 || /^0x0{40}$/i.test(ev.before.feeTo) ? 0n : (amount * BigInt(ev.before.feeBps)) / 10_000n;
      addNet(v.payer, -amount);
      addNet(v.payee, amount - fee);
      if (fee !== 0n) addNet(ev.before.feeTo, fee);
      gross += amount;
      fees += fee;
    } else if (re) {
      outcome = re.reason;
      // A structural failure must match exactly; otherwise only a policy rejection is consistent.
      ok = structural !== null ? re.reason === structural : POLICY_REJECTS.has(re.reason);
      if (!ok) outcomeBad++;
      rejected++;
    } else {
      outcome = "missing";
      ok = false;
      outcomeBad++;
    }
    rows.push({ index: i + 1, payer: v.payer, payee: v.payee, signature: sigOk, session: sessOk, amount, outcome, ok });
  });

  const nCleared = rows.filter((r) => r.outcome === "cleared").length;
  add(
    "signatures",
    "Every cleared voucher is signed by its session key",
    sigBad === 0 && calldata.length > 0,
    `${rows.filter((r) => r.signature).length}/${calldata.length} signatures valid (EIP-712, chain ${ev.chainId})`,
  );
  add(
    "sessions",
    "Every session key belongs to its payer",
    sessBad === 0 && calldata.length > 0,
    sessBad === 0 ? `${nCleared} cleared vouchers, session owner checked at block ${blockNumber - 1n}` : `${sessBad} cleared with a foreign session`,
  );
  add(
    "amounts",
    "Amount = cumulative minus what had cleared",
    amountBad === 0 && calldata.length > 0,
    amountBad === 0 ? `${nCleared} amounts match the Cleared events and the node` : `${amountBad} amounts differ`,
  );
  add(
    "outcomes",
    "Cleared and rejected as the rules say",
    outcomeBad === 0 && ev.settled !== null && ev.settled.accepted === accepted && ev.settled.rejected === rejected && claim.accepted === accepted && claim.rejected === rejected,
    `${accepted} cleared, ${rejected} rejected${outcomeBad ? `, ${outcomeBad} inconsistent` : ""}`,
  );

  // 5. Nets: recomputed vs the node's claim vs the actual balance change on-chain.
  const claimed = new Map(claim.nets.map((x) => [lc(x.member), big(x.net)]));
  const members = new Set([...nets.keys(), ...claimed.keys()]);
  const netRows: AuditNetRow[] = [];
  let netBad = 0;
  let balBad = 0;
  let sum = 0n;
  for (const m of members) {
    const r = nets.get(m) ?? 0n;
    const c = claimed.get(m) ?? null;
    const b0 = ev.before.balances.get(m);
    const b1 = ev.after.balances.get(m);
    const delta = b0 !== undefined && b1 !== undefined ? b1 - b0 : null;
    const claimOk = (c ?? 0n) === r;
    const balOk = delta === r;
    if (!claimOk) netBad++;
    if (!balOk) balBad++;
    sum += r;
    netRows.push({ member: getAddress(m), recomputed: r, claimed: c, balanceDelta: delta, ok: claimOk && balOk });
  }
  netRows.sort((a, b) => (a.recomputed < b.recomputed ? -1 : a.recomputed > b.recomputed ? 1 : 0));
  add(
    "nets",
    "Recomputed nets match the node and sum to zero",
    netBad === 0 && sum === 0n,
    `${members.size} members, Σ nets = ${sum}${netBad ? `, ${netBad} differ from the node` : ""}`,
  );

  const netMoved = [...nets.values()].reduce((s, x) => (x > 0n ? s + x : s), 0n);
  const s = ev.settled;
  add(
    "totals",
    "Gross and net moved match EpochSettled",
    s !== null && s.gross === gross && s.netMoved === netMoved && s.fees === fees && big(claim.gross) === gross && big(claim.netMoved) === netMoved,
    s ? `gross ${formatUsd(gross)} (event ${formatUsd(s.gross)}), net moved ${formatUsd(netMoved)} (event ${formatUsd(s.netMoved)}) tUSD8` : "no EpochSettled event",
  );
  add(
    "balances",
    "Balances moved by exactly the nets",
    balBad === 0 && members.size > 0,
    balBad === 0
      ? `balanceOf checked for ${members.size} members at blocks ${blockNumber - 1n} and ${blockNumber}`
      : `${balBad} members' balance change differs (another tx in the same block can cause this)`,
  );

  return {
    epoch: claim.epoch,
    txHash: claim.txHash,
    blockNumber,
    ok: checks.every((c) => c.ok),
    checks,
    vouchers: rows,
    nets: netRows,
  };
}

const erc1271Abi = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [{ name: "hash", type: "bytes32" }, { name: "signature", type: "bytes" }],
    outputs: [{ name: "", type: "bytes4" }],
  },
] as const;

/**
 * Is `v.signature` a valid signature by `v.session`? ECDSA recovery first; if that fails and the
 * session is a contract, ask it (ERC-1271) at `blockNumber`, like OpenZeppelin's SignatureChecker.
 */
export async function verifyVoucherSignature(
  client: PublicClient | null,
  chainId: number,
  clearingHouse: Address,
  v: SignedVoucher,
  blockNumber?: bigint,
): Promise<boolean> {
  const typed = voucherTypedData(chainId, clearingHouse, v);
  try {
    const signer = await recoverTypedDataAddress({ ...typed, signature: v.signature });
    if (lc(signer) === lc(v.session)) return true;
  } catch {
    // Not a 65-byte ECDSA signature: may still be valid for a smart account.
  }
  if (!client) return false;
  try {
    const code = await client.getCode({ address: v.session, blockNumber });
    if (!code || code === "0x") return false;
    const res = await client.readContract({
      address: v.session,
      abi: erc1271Abi,
      functionName: "isValidSignature",
      args: [hashTypedData(typed), v.signature],
      blockNumber,
    });
    return res === "0x1626ba7e";
  } catch {
    return false;
  }
}

/** Read everything `checkEpoch` needs from an RPC, given the node's claim. */
export async function gatherEvidence(
  client: PublicClient,
  claim: EpochClaim,
  opts: { chainId: number; clearingHouse: Address; onProgress?: (step: string) => void },
): Promise<ChainEvidence> {
  const { chainId, clearingHouse } = opts;
  const step = opts.onProgress ?? (() => {});
  step("Reading the settlement transaction");
  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: claim.txHash }),
    client.getTransactionReceipt({ hash: claim.txHash }),
  ]);
  const blockNumber = receipt.blockNumber;
  const prior = blockNumber - 1n;

  let calldata: SignedVoucher[] | null = null;
  try {
    const call = decodeFunctionData({ abi: clearingHouseAbi, data: tx.input });
    if (call.functionName === "settle") {
      const [vs, sigs] = call.args as unknown as [
        { payer: Address; payee: Address; session: Address; cumulative: bigint; calls: bigint }[],
        Hex[],
      ];
      calldata = vs.map((v, i) => ({
        payer: getAddress(v.payer),
        payee: getAddress(v.payee),
        session: getAddress(v.session),
        cumulative: v.cumulative,
        calls: v.calls,
        signature: sigs[i],
      }));
    }
  } catch {
    calldata = null;
  }

  const logs = parseEventLogs({ abi: clearingHouseAbi, logs: receipt.logs }).filter((l) => lc(l.address) === lc(clearingHouse));
  const cleared: ChainEvidence["cleared"] = [];
  const rejected: ChainEvidence["rejected"] = [];
  let settled: ChainEvidence["settled"] = null;
  for (const log of logs) {
    if (log.eventName === "Cleared") {
      const a = log.args;
      cleared.push({ payer: a.payer, payee: a.payee, session: a.session, amount: a.amount, calls: a.calls });
    } else if (log.eventName === "VoucherRejected") {
      const a = log.args;
      rejected.push({ payer: a.payer, payee: a.payee, session: a.session, reason: REJECT[a.reason] ?? String(a.reason) });
    } else if (log.eventName === "EpochSettled") {
      const a = log.args;
      settled = { epoch: Number(a.epoch), accepted: a.accepted, rejected: a.rejected, members: a.members, gross: a.gross, netMoved: a.netMoved, fees: a.fees };
    }
  }

  const tx0 = { to: tx.to ?? null, input: tx.input, blockNumber, status: receipt.status } as const;
  if (!tx.to || lc(tx.to) !== lc(clearingHouse)) {
    // Not a settlement on this contract: nothing else to read, the "tx" check fails on its own.
    return {
      chainId, clearingHouse, tx: tx0, calldata: null, cleared, rejected, settled, signatureValid: [],
      before: { pairs: new Map(), sessionMember: new Map(), feeBps: 0, feeTo: "0x0000000000000000000000000000000000000000", balances: new Map() },
      after: { balances: new Map() },
    };
  }

  const vs = calldata ?? [];
  step(`Checking ${vs.length} signatures`);
  const signatureValid = await Promise.all(vs.map((v) => verifyVoucherSignature(client, chainId, clearingHouse, v, prior)));

  step(`Reading contract state at block ${prior}`);
  const read = <T>(functionName: string, args: unknown[], at: bigint) =>
    client.readContract({ address: clearingHouse, abi: clearingHouseAbi, functionName, args, blockNumber: at } as never) as Promise<T>;

  const pairKeys = [...new Set(vs.map((v) => pairKey(v.payer, v.payee)))];
  const sessions = [...new Set(vs.map((v) => lc(v.session)))];
  const [feeBps, feeTo] = await Promise.all([read<number>("feeBps", [], prior), read<Address>("feeRecipient", [], prior)]);
  const memberSet = new Set<string>();
  for (const v of vs) {
    memberSet.add(lc(v.payer));
    memberSet.add(lc(v.payee));
  }
  for (const n of claim.nets) memberSet.add(lc(n.member));
  if (Number(feeBps) !== 0 && !/^0x0{40}$/i.test(feeTo)) memberSet.add(lc(feeTo));
  const members = [...memberSet];

  const [pairVals, sessionVals, balBefore, balAfter] = await Promise.all([
    Promise.all(pairKeys.map((k) => {
      const [payer, payee] = k.split("|");
      return read<readonly [bigint, bigint]>("cleared", [payer, payee], prior);
    })),
    Promise.all(sessions.map((s) => read<{ member: Address }>("sessionOf", [s], prior))),
    Promise.all(members.map((m) => read<bigint>("balanceOf", [m], prior))),
    Promise.all(members.map((m) => read<bigint>("balanceOf", [m], blockNumber))),
  ]);

  return {
    chainId,
    clearingHouse,
    tx: tx0,
    calldata,
    cleared,
    rejected,
    settled,
    signatureValid,
    before: {
      pairs: new Map(pairKeys.map((k, i) => [k, { amount: pairVals[i][0], calls: pairVals[i][1] }])),
      sessionMember: new Map(sessions.map((s, i) => [s, sessionVals[i].member])),
      feeBps: Number(feeBps),
      feeTo,
      balances: new Map(members.map((m, i) => [m, balBefore[i]])),
    },
    after: { balances: new Map(members.map((m, i) => [m, balAfter[i]])) },
  };
}

/**
 * Audit epoch `epoch`: fetch the node's claim, read the chain, compare.
 * Pass your own `client` (any Aevum RPC) so the verdict does not depend on the node.
 */
export async function auditEpoch(opts: {
  epoch: number;
  client: PublicClient;
  nodeUrl?: string;
  chainId?: number;
  clearingHouse?: Address;
  fetch?: typeof fetch;
  onProgress?: (step: string) => void;
}): Promise<EpochAudit> {
  const nodeUrl = (opts.nodeUrl ?? AEVUM_TESTNET.node).replace(/\/$/, "");
  const f = opts.fetch ?? fetch;
  opts.onProgress?.(`Fetching the node's record of epoch ${opts.epoch}`);
  const res = await f(`${nodeUrl}/api/epochs/${opts.epoch}`);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `node answered ${res.status} for epoch ${opts.epoch}`);
  }
  const claim = (await res.json()) as EpochClaim;
  const chainId = opts.chainId ?? (await opts.client.getChainId());
  const evidence = await gatherEvidence(opts.client, claim, {
    chainId,
    clearingHouse: opts.clearingHouse ?? AEVUM_TESTNET.clearingHouse,
    onProgress: opts.onProgress,
  });
  return checkEpoch(claim, evidence);
}
