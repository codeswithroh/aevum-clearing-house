import { describe, expect, it, vi } from "vitest";
import { recoverTypedDataAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  AchClient,
  b64decode,
  b64encode,
  decodeVoucher,
  encodePaymentResponse,
  HEADER_PAYMENT,
  HEADER_REQUIRED,
  HEADER_RESPONSE,
  paymentRequired,
  PaymentRefused,
  readPaymentHeader,
  signVoucher,
  voucherTypedData,
  type AchRequirement,
  type PaymentPayload,
  type PaymentResponse,
} from "../src";

const CHAIN_ID = 44005;
const CH = "0x3a683e4fc5e305475cbd724b5df5abcd74da7daa" as Address;
const PAYER = "0x1111111111111111111111111111111111111111" as Address;
const PAYEE = "0x2222222222222222222222222222222222222222" as Address;
const NODE = "https://node.test";

function requirement(over: Partial<AchRequirement> = {}): AchRequirement {
  return {
    scheme: "ach-deferred",
    network: `eip155:${CHAIN_ID}`,
    amount: "2000",
    asset: "0x456569838f1d43009A91ebA4263147Afd7233483",
    payTo: PAYEE,
    resource: `${NODE}/agents/quarry/market`,
    description: "market data",
    mimeType: "application/json",
    maxTimeoutSeconds: 30,
    extra: { clearingHouse: CH, node: NODE, payeeAgentId: "2", payeeName: "Quarry", epochSeconds: 20 },
    ...over,
  };
}

/**
 * A tiny x402 seller: quotes 402, then accepts any voucher whose cumulative is exactly
 * previous + price (what the clearing node checks), and answers 200 with a PAYMENT-RESPONSE.
 */
function seller(req: AchRequirement, startAt = { cumulative: 0n, calls: 0n }) {
  let book = { ...startAt };
  const seen: PaymentPayload[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(`${NODE}/api/pair`)) {
      return Response.json({ cumulative: book.cumulative.toString(), calls: book.calls.toString() });
    }
    const headers = new Headers(init?.headers);
    const raw = headers.get(HEADER_PAYMENT);
    if (!raw) {
      return new Response("payment required", {
        status: 402,
        headers: { [HEADER_REQUIRED]: b64encode(paymentRequired([req])) },
      });
    }
    seen.push(b64decode<PaymentPayload>(raw));
    const v = readPaymentHeader(headers)!;
    const ok = v.cumulative === book.cumulative + BigInt(req.amount) && v.calls === book.calls + 1n;
    const receipt: PaymentResponse = {
      success: ok,
      scheme: "ach-deferred",
      network: req.network,
      payer: v.payer,
      payee: v.payee,
      amount: req.amount,
      cumulative: v.cumulative.toString(),
      calls: v.calls.toString(),
      epoch: 7,
      settlesInSeconds: 12,
      errorReason: ok ? undefined : "stale",
    };
    if (ok) book = { cumulative: v.cumulative, calls: v.calls };
    return new Response(ok ? '{"price":1}' : "refused", {
      status: ok ? 200 : 402,
      headers: { [HEADER_RESPONSE]: encodePaymentResponse(receipt) },
    });
  });
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    calls: fetchImpl,
    seen,
    reset: (s: { cumulative: bigint; calls: bigint }) => (book = s),
  };
}

function client(f: typeof fetch, over: Partial<ConstructorParameters<typeof AchClient>[0]> = {}) {
  const session = privateKeyToAccount(generatePrivateKey());
  return {
    session,
    ach: new AchClient({ session, payer: PAYER, chainId: CHAIN_ID, clearingHouse: CH, maxPricePerCall: 10_000n, fetch: f, ...over }),
  };
}

describe("x402 headers", () => {
  it("encodes and decodes a PAYMENT-SIGNATURE header", async () => {
    const session = privateKeyToAccount(generatePrivateKey());
    const v = await signVoucher(session, CHAIN_ID, CH, { payer: PAYER, payee: PAYEE, session: session.address, cumulative: 5n, calls: 1n });
    const payload = { x402Version: 2, scheme: "ach-deferred", network: "eip155:44005", payload: { voucher: { ...v, cumulative: "5", calls: "1" } } };
    const h = new Headers({ [HEADER_PAYMENT]: b64encode(payload) });
    expect(readPaymentHeader(h)).toEqual(v);
  });

  it("accepts the x402 v1 X-PAYMENT header name too", async () => {
    const payload = { x402Version: 2, scheme: "ach-deferred", network: "eip155:44005", payload: { voucher: { payer: PAYER, payee: PAYEE, session: PAYER, cumulative: "1", calls: "1", signature: "0xab" } } };
    expect(readPaymentHeader(new Headers({ "X-PAYMENT": b64encode(payload) }))?.cumulative).toBe(1n);
  });

  it("returns null without a payment header and throws on another scheme", () => {
    expect(readPaymentHeader(new Headers())).toBeNull();
    const other = b64encode({ x402Version: 2, scheme: "exact", network: "eip155:44005", payload: {} });
    expect(() => readPaymentHeader(new Headers({ [HEADER_PAYMENT]: other }))).toThrow(/unsupported scheme/);
  });

  it("round-trips PAYMENT-REQUIRED with bigints as strings", () => {
    const body = paymentRequired([requirement()], "payment required");
    const back = b64decode<typeof body>(b64encode(body));
    expect(back).toEqual(body);
    expect(back.x402Version).toBe(2);
  });
});

describe("AchClient", () => {
  it("pays a 402 with a voucher signed by the session key and returns the receipt", async () => {
    const s = seller(requirement());
    const { ach, session } = client(s.fetch);
    const res = await ach.fetch(`${NODE}/agents/quarry/market`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.receipt).toMatchObject({ success: true, cumulative: "2000", calls: "1", epoch: 7 });
    const v = decodeVoucher(s.seen[0].payload.voucher);
    expect(v).toMatchObject({ payer: PAYER, payee: PAYEE, session: session.address, cumulative: 2000n, calls: 1n });
    const signer = await recoverTypedDataAddress({ ...voucherTypedData(CHAIN_ID, CH, v), signature: v.signature });
    expect(signer).toBe(session.address);
  });

  it("keeps a running cumulative total per payee", async () => {
    const s = seller(requirement());
    const { ach } = client(s.fetch);
    for (let i = 0; i < 3; i++) await ach.fetch(`${NODE}/x`);
    expect(s.seen.map((p) => p.payload.voucher.cumulative)).toEqual(["2000", "4000", "6000"]);
    // One /api/pair sync for the whole sequence.
    expect(s.calls.mock.calls.filter(([u]) => String(u).includes("/api/pair"))).toHaveLength(1);
  });

  it("resumes from the node's pair state instead of starting at zero", async () => {
    const s = seller(requirement(), { cumulative: 50_000n, calls: 25n });
    const { ach } = client(s.fetch);
    const res = await ach.fetch(`${NODE}/x`);
    expect(res.receipt?.cumulative).toBe("52000");
  });

  it("resyncs once and retries when the seller says the voucher is stale", async () => {
    const s = seller(requirement());
    const { ach } = client(s.fetch);
    await ach.fetch(`${NODE}/x`);
    s.reset({ cumulative: 10_000n, calls: 5n }); // another client paid this pair meanwhile
    const res = await ach.fetch(`${NODE}/x`);
    expect(res.receipt?.cumulative).toBe("12000");
  });

  it("serializes concurrent purchases from one payee so totals never collide", async () => {
    const s = seller(requirement());
    const { ach } = client(s.fetch);
    const out = await Promise.all([1, 2, 3, 4].map(() => ach.fetch(`${NODE}/x`)));
    expect(out.every((r) => r.status === 200)).toBe(true);
    expect(s.seen.map((p) => p.payload.voucher.cumulative)).toEqual(["2000", "4000", "6000", "8000"]);
  });

  it("refuses a price above maxPricePerCall without signing anything", async () => {
    const s = seller(requirement({ amount: "10001" }));
    const { ach } = client(s.fetch);
    await expect(ach.fetch(`${NODE}/x`)).rejects.toMatchObject({ reason: "price_above_ceiling" });
    expect(s.seen).toHaveLength(0);
  });

  it("refuses a quote for another clearing house", async () => {
    const s = seller(requirement({ extra: { ...requirement().extra, clearingHouse: PAYEE } }));
    const { ach } = client(s.fetch);
    await expect(ach.fetch(`${NODE}/x`)).rejects.toMatchObject({ reason: "wrong_clearing_house" });
    expect(s.seen).toHaveLength(0);
  });

  it("refuses a quote on another network", async () => {
    const s = seller(requirement({ network: "eip155:1" }));
    const { ach } = client(s.fetch);
    await expect(ach.fetch(`${NODE}/x`)).rejects.toMatchObject({ reason: "no_scheme" });
  });

  it("lets the approve hook veto a payee with a reason", async () => {
    const s = seller(requirement());
    const { ach } = client(s.fetch, { approve: (req) => (req.payTo === PAYEE ? "not on the shopping list" : true) });
    const err = await ach.fetch(`${NODE}/x`).catch((e) => e);
    expect(err).toBeInstanceOf(PaymentRefused);
    expect(err).toMatchObject({ reason: "not_approved", message: "not on the shopping list" });
    expect(s.seen).toHaveLength(0);
  });

  it("passes through responses that are not 402", async () => {
    const f = vi.fn(async () => new Response("free", { status: 200 })) as unknown as typeof fetch;
    const { ach } = client(f);
    const res = await ach.fetch(`${NODE}/free`);
    expect(await res.text()).toBe("free");
  });
});
