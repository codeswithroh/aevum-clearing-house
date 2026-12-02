import { describe, expect, it } from "vitest";
import { hashTypedData, recoverTypedDataAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  decodeVoucher,
  encodeVoucher,
  formatUsd,
  parseUsd,
  signVoucher,
  toContractVoucher,
  voucherTypedData,
  type Voucher,
} from "../src";

/** The live deployment on Aevum testnet (chain 44005). */
const CHAIN_ID = 44005;
const CLEARING_HOUSE = "0x3a683e4fc5e305475cbd724b5df5abcd74da7daa" as Address;

/**
 * Fixture: `ClearingHouse.voucherDigest(FIXTURE)` read from the deployed contract with
 *   cast call 0x3a683e4f…7daa "voucherDigest((address,address,address,uint128,uint64))(bytes32)" \
 *     "(0x1111…1111,0x2222…2222,0x3333…3333,123456789,42)" --rpc-url https://rpc-test.qday.info
 * and reproduced offline by contracts/test/Digest.t.sol.
 */
const FIXTURE: Voucher = {
  payer: "0x1111111111111111111111111111111111111111",
  payee: "0x2222222222222222222222222222222222222222",
  session: "0x3333333333333333333333333333333333333333",
  cumulative: 123_456_789n,
  calls: 42n,
};
const FIXTURE_DIGEST = "0x2365071a95f1f541cbd357febf000174ed98f9b6aa910c52f26e0c0b8aa747bd";

describe("EIP-712 voucher", () => {
  it("hashes to the same digest as the deployed contract's voucherDigest", () => {
    expect(hashTypedData(voucherTypedData(CHAIN_ID, CLEARING_HOUSE, FIXTURE))).toBe(FIXTURE_DIGEST);
  });

  it("changes digest when any field, the chain or the contract changes", () => {
    const base = hashTypedData(voucherTypedData(CHAIN_ID, CLEARING_HOUSE, FIXTURE));
    const variants = [
      voucherTypedData(CHAIN_ID, CLEARING_HOUSE, { ...FIXTURE, cumulative: FIXTURE.cumulative + 1n }),
      voucherTypedData(CHAIN_ID, CLEARING_HOUSE, { ...FIXTURE, calls: FIXTURE.calls + 1n }),
      voucherTypedData(CHAIN_ID, CLEARING_HOUSE, { ...FIXTURE, payee: FIXTURE.payer }),
      voucherTypedData(CHAIN_ID + 1, CLEARING_HOUSE, FIXTURE),
      voucherTypedData(CHAIN_ID, "0x0000000000000000000000000000000000000001", FIXTURE),
    ];
    for (const v of variants) expect(hashTypedData(v)).not.toBe(base);
  });

  it("signs with a session key and recovers that key", async () => {
    const session = privateKeyToAccount(generatePrivateKey());
    const v = { ...FIXTURE, session: session.address };
    const signed = await signVoucher(session, CHAIN_ID, CLEARING_HOUSE, v);
    const recovered = await recoverTypedDataAddress({
      ...voucherTypedData(CHAIN_ID, CLEARING_HOUSE, signed),
      signature: signed.signature,
    });
    expect(recovered).toBe(session.address);
  });

  it("does not recover the signer if the amount is tampered with", async () => {
    const session = privateKeyToAccount(generatePrivateKey());
    const signed = await signVoucher(session, CHAIN_ID, CLEARING_HOUSE, { ...FIXTURE, session: session.address });
    const recovered = await recoverTypedDataAddress({
      ...voucherTypedData(CHAIN_ID, CLEARING_HOUSE, { ...signed, cumulative: signed.cumulative * 2n }),
      signature: signed.signature,
    });
    expect(recovered).not.toBe(session.address);
  });

  it("produces the tuple settle() expects, without the signature", () => {
    expect(toContractVoucher({ ...FIXTURE, signature: "0x01" } as never)).toEqual(FIXTURE);
  });
});

describe("JSON encoding", () => {
  it("round-trips a signed voucher with bigints as decimal strings", async () => {
    const session = privateKeyToAccount(generatePrivateKey());
    const signed = await signVoucher(session, CHAIN_ID, CLEARING_HOUSE, { ...FIXTURE, session: session.address });
    const wire = encodeVoucher(signed);
    expect(wire.cumulative).toBe("123456789");
    expect(decodeVoucher(JSON.parse(JSON.stringify(wire)))).toEqual(signed);
  });

  it.each([
    ["a short address", { payer: "0x1234" }],
    ["a negative amount", { cumulative: "-1" }],
    ["a float amount", { cumulative: "1.5" }],
    ["a number instead of a string", { calls: 3 }],
    ["a non-hex signature", { signature: "zz" }],
  ])("rejects %s", (_name, patch) => {
    const good = { ...encodeVoucher({ ...FIXTURE, signature: "0xabcd" }) };
    expect(() => decodeVoucher({ ...good, ...patch })).toThrow();
  });

  it("formats and parses tUSD8 amounts (6 decimals)", () => {
    expect(formatUsd(1_234_567n)).toBe("1.2345");
    expect(formatUsd(-500n, 6)).toBe("-0.000500");
    expect(parseUsd("0.01")).toBe(10_000n);
    expect(parseUsd("12")).toBe(12_000_000n);
    expect(parseUsd(formatUsd(987_654n, 6))).toBe(987_654n);
  });
});
