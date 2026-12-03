import type { Address, Hex, LocalAccount } from "viem";

/** A cumulative payment promise: "payer owes payee `cumulative` in total for `calls` requests". */
export interface Voucher {
  payer: Address;
  payee: Address;
  /** The session key that signs. An EOA, or a smart account (ERC-1271). */
  session: Address;
  /** Running total in tUSD8 base units (6 decimals). Only the increase over what already cleared moves. */
  cumulative: bigint;
  /** Running count of requests paid for. Lets the contract enforce an average price ceiling. */
  calls: bigint;
}

export interface SignedVoucher extends Voucher {
  signature: Hex;
}

export interface SessionParams {
  maxPerCall: bigint;
  periodCap: bigint;
  lifetimeCap: bigint;
  period: number;
  expiresAt: bigint;
  registeredPayeesOnly: boolean;
}

export function achDomain(chainId: number, clearingHouse: Address) {
  return { name: "Aevum Clearing House", version: "1", chainId, verifyingContract: clearingHouse } as const;
}

export const voucherTypes = {
  Voucher: [
    { name: "payer", type: "address" },
    { name: "payee", type: "address" },
    { name: "session", type: "address" },
    { name: "cumulative", type: "uint128" },
    { name: "calls", type: "uint64" },
  ],
} as const;

export const delegateTypes = {
  Delegate: [
    { name: "parent", type: "address" },
    { name: "child", type: "address" },
    { name: "maxPerCall", type: "uint128" },
    { name: "periodCap", type: "uint128" },
    { name: "lifetimeCap", type: "uint128" },
    { name: "period", type: "uint32" },
    { name: "expiresAt", type: "uint64" },
    { name: "registeredPayeesOnly", type: "bool" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export function voucherTypedData(chainId: number, clearingHouse: Address, v: Voucher) {
  return {
    domain: achDomain(chainId, clearingHouse),
    types: voucherTypes,
    primaryType: "Voucher" as const,
    message: { payer: v.payer, payee: v.payee, session: v.session, cumulative: v.cumulative, calls: v.calls },
  };
}

/** Sign a voucher with a session key. About a millisecond, no gas, no transaction. */
export async function signVoucher(
  account: LocalAccount,
  chainId: number,
  clearingHouse: Address,
  v: Voucher,
): Promise<SignedVoucher> {
  const signature = await account.signTypedData(voucherTypedData(chainId, clearingHouse, v));
  return { ...v, signature };
}

export async function signDelegation(
  parent: LocalAccount,
  chainId: number,
  clearingHouse: Address,
  child: Address,
  p: SessionParams,
  deadline: bigint,
): Promise<Hex> {
  return parent.signTypedData({
    domain: achDomain(chainId, clearingHouse),
    types: delegateTypes,
    primaryType: "Delegate",
    message: { parent: parent.address, child, ...p, deadline },
  });
}

/** Tuple form the contract's `settle` expects. */
export function toContractVoucher(v: Voucher) {
  return { payer: v.payer, payee: v.payee, session: v.session, cumulative: v.cumulative, calls: v.calls };
}

// ───────────────────────── JSON / header encoding (bigints as decimal strings) ─────────────────────────

export function jsonStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

export function encodeVoucher(v: SignedVoucher): Record<string, string> {
  return {
    payer: v.payer,
    payee: v.payee,
    session: v.session,
    cumulative: v.cumulative.toString(),
    calls: v.calls.toString(),
    signature: v.signature,
  };
}

export function decodeVoucher(o: Record<string, unknown>): SignedVoucher {
  const addr = (x: unknown) => {
    if (typeof x !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(x)) throw new Error("bad address");
    return x as Address;
  };
  const int = (x: unknown) => {
    if (typeof x !== "string" || !/^\d{1,40}$/.test(x)) throw new Error("bad integer");
    return BigInt(x);
  };
  if (typeof o.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(o.signature)) throw new Error("bad signature");
  return {
    payer: addr(o.payer),
    payee: addr(o.payee),
    session: addr(o.session),
    cumulative: int(o.cumulative),
    calls: int(o.calls),
    signature: o.signature as Hex,
  };
}

/** Base64 of the UTF-8 JSON. Uses only web APIs, so it runs in browsers, Node 18+, Deno and Bun. */
export function b64encode(obj: unknown): string {
  const bytes = new TextEncoder().encode(jsonStringify(obj));
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function b64decode<T = Record<string, unknown>>(s: string): T {
  const bin = atob(s.trim());
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/** tUSD8 has 6 decimals. */
export function formatUsd(units: bigint, digits = 4): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").slice(0, digits);
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

export function parseUsd(s: string): bigint {
  const [w, f = ""] = s.split(".");
  return BigInt(w || "0") * 1_000_000n + BigInt((f + "000000").slice(0, 6));
}
