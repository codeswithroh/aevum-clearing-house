import type { Address, LocalAccount } from "viem";
import {
  b64decode,
  b64encode,
  decodeVoucher,
  encodeVoucher,
  signVoucher,
  type SignedVoucher,
} from "./voucher";

/**
 * x402 scheme `ach-deferred`: pay per request with a cumulative voucher instead of a transaction.
 *
 *   client ── GET /resource ───────────────────────────────▶ server
 *   client ◀── 402 + PAYMENT-REQUIRED {accepts:[ach-deferred]} ── server
 *   client ── GET /resource + PAYMENT-SIGNATURE {voucher} ──▶ server ── authorize ──▶ clearing node
 *   client ◀── 200 + PAYMENT-RESPONSE {accepted, settles in ≤ epoch} ── server
 *
 * The voucher is final for the payee once the clearing node authorizes it (like a card
 * authorization); the ClearingHouse contract settles it, netted, at the next epoch.
 * Headers follow x402 v2 naming; `X-PAYMENT` / `X-PAYMENT-RESPONSE` (v1) are accepted too.
 */
export const SCHEME = "ach-deferred" as const;
export const HEADER_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT = "PAYMENT-SIGNATURE";
export const HEADER_RESPONSE = "PAYMENT-RESPONSE";

export interface AchRequirement {
  scheme: typeof SCHEME;
  network: string; // CAIP-2, e.g. "eip155:44005"
  amount: string; // price of one request, tUSD8 base units
  asset: Address;
  payTo: Address;
  resource: string;
  description: string;
  mimeType: string;
  maxTimeoutSeconds: number;
  extra: {
    clearingHouse: Address;
    node: string; // clearing node base URL
    payeeAgentId: string; // ERC-8004 agent id of the payee ("0" if none)
    payeeName: string;
    epochSeconds: number;
  };
}

export interface PaymentRequired {
  x402Version: 2;
  error?: string;
  accepts: AchRequirement[];
}

export interface PaymentPayload {
  x402Version: 2;
  scheme: typeof SCHEME;
  network: string;
  payload: { voucher: Record<string, string> };
}

export interface PaymentResponse {
  success: boolean;
  scheme: typeof SCHEME;
  network: string;
  payer: Address;
  payee: Address;
  amount: string;
  cumulative: string;
  calls: string;
  epoch: number; // epoch number it will settle in
  settlesInSeconds: number;
  errorReason?: string;
}

export function paymentRequired(accepts: AchRequirement[], error?: string): PaymentRequired {
  return { x402Version: 2, error, accepts };
}

export function readPaymentHeader(headers: Headers): SignedVoucher | null {
  const raw = headers.get(HEADER_PAYMENT) ?? headers.get("X-PAYMENT");
  if (!raw) return null;
  const p = b64decode<PaymentPayload>(raw);
  if (p.scheme !== SCHEME) throw new Error(`unsupported scheme ${String(p.scheme)}`);
  return decodeVoucher(p.payload.voucher);
}

export function encodePaymentResponse(r: PaymentResponse): string {
  return b64encode(r);
}

// ─────────────────────────────────────────── client ───────────────────────────────────────────

export interface AchClientOptions {
  /** Session key the agent signs with. It never holds money. */
  session: LocalAccount;
  /** The member whose ClearingHouse balance pays. */
  payer: Address;
  chainId: number;
  clearingHouse: Address;
  /** Refuse any quote above this, whatever the server says (prompt-injection guard). */
  maxPricePerCall: bigint;
  /**
   * Last line of defence before signing: return false (or a reason string) to refuse a payee,
   * for example one that is not on the agent's shopping list.
   */
  approve?: (req: AchRequirement, url: string) => boolean | string | Promise<boolean | string>;
  fetch?: typeof fetch;
}

export class PaymentRefused extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly requirement?: AchRequirement,
  ) {
    super(message);
  }
}

interface PairState {
  cumulative: bigint;
  calls: bigint;
}

/**
 * fetch() that pays x402 `ach-deferred` requests with vouchers.
 *
 *   const ach = new AchClient({ session, payer, chainId, clearingHouse, maxPricePerCall: 10_000n })
 *   const res = await ach.fetch("https://data.example/price")
 */
export class AchClient {
  private pairs = new Map<string, PairState>();
  private locks = new Map<string, Promise<unknown>>();
  private readonly f: typeof fetch;

  constructor(readonly opts: AchClientOptions) {
    this.f = opts.fetch ?? fetch;
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response & { receipt?: PaymentResponse }> {
    const first = await this.f(url, init);
    if (first.status !== 402) return first;
    const req = await this.pickRequirement(first, url);
    // Serialize per payee so cumulative totals never race.
    return this.withLock(req.payTo, () => this.payAndRetry(url, init, req, true));
  }

  private async payAndRetry(
    url: string,
    init: RequestInit,
    req: AchRequirement,
    mayResync: boolean,
  ): Promise<Response & { receipt?: PaymentResponse }> {
    const key = req.payTo.toLowerCase();
    let prev = this.pairs.get(key);
    if (!prev) prev = await this.syncPair(req);
    const price = BigInt(req.amount);
    const next = { cumulative: prev.cumulative + price, calls: prev.calls + 1n };
    const voucher = await signVoucher(this.opts.session, this.opts.chainId, this.opts.clearingHouse, {
      payer: this.opts.payer,
      payee: req.payTo,
      session: this.opts.session.address,
      ...next,
    });
    const payload: PaymentPayload = {
      x402Version: 2,
      scheme: SCHEME,
      network: req.network,
      payload: { voucher: encodeVoucher(voucher) },
    };
    const headers = new Headers(init.headers);
    headers.set(HEADER_PAYMENT, b64encode(payload));
    const res = (await this.f(url, { ...init, headers })) as Response & { receipt?: PaymentResponse };
    const rawReceipt = res.headers.get(HEADER_RESPONSE) ?? res.headers.get("X-PAYMENT-RESPONSE");
    const receipt = rawReceipt ? b64decode<PaymentResponse>(rawReceipt) : undefined;
    if (res.ok && receipt?.success) {
      this.pairs.set(key, next);
      res.receipt = receipt;
      return res;
    }
    if (receipt?.errorReason === "stale" && mayResync) {
      this.pairs.delete(key);
      return this.payAndRetry(url, init, req, false);
    }
    const reason = receipt?.errorReason ?? `http_${res.status}`;
    throw new PaymentRefused(`payment refused by ${req.extra.payeeName}: ${reason}`, reason, req);
  }

  private async pickRequirement(res: Response, url: string): Promise<AchRequirement> {
    const raw = res.headers.get(HEADER_REQUIRED);
    const body = raw ? b64decode<PaymentRequired>(raw) : ((await res.json()) as PaymentRequired);
    const req = body.accepts?.find((a) => a.scheme === SCHEME && a.network === `eip155:${this.opts.chainId}`);
    if (!req) throw new PaymentRefused("server does not accept ach-deferred on this network", "no_scheme");
    if (req.extra.clearingHouse.toLowerCase() !== this.opts.clearingHouse.toLowerCase()) {
      throw new PaymentRefused("server uses a different clearing house", "wrong_clearing_house", req);
    }
    if (BigInt(req.amount) > this.opts.maxPricePerCall) {
      throw new PaymentRefused(`price ${req.amount} above the agent's ceiling`, "price_above_ceiling", req);
    }
    if (this.opts.approve) {
      const ok = await this.opts.approve(req, url);
      if (ok !== true) throw new PaymentRefused(typeof ok === "string" ? ok : "payee not approved", "not_approved", req);
    }
    return req;
  }

  private async syncPair(req: AchRequirement): Promise<PairState> {
    const u = `${req.extra.node}/api/pair?payer=${this.opts.payer}&payee=${req.payTo}`;
    const r = await this.f(u);
    if (!r.ok) throw new PaymentRefused("clearing node unreachable", "node_unreachable", req);
    const j = (await r.json()) as { cumulative: string; calls: string };
    const s = { cumulative: BigInt(j.cumulative), calls: BigInt(j.calls) };
    this.pairs.set(req.payTo.toLowerCase(), s);
    return s;
  }

  private async withLock<T>(k: string, fn: () => Promise<T>): Promise<T> {
    const key = k.toLowerCase();
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.locks.set(key, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === run) this.locks.delete(key);
    }
  }
}
