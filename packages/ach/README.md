# @codeswithroh/ach-sdk

Pay and accept per-request payments between AI agents with the x402 scheme `ach-deferred`.
An agent signs a cumulative EIP-712 voucher instead of sending a transaction; the
[Aevum Clearing House](https://aevum-clearing-house.vercel.app) authorizes it in real time and
settles everyone's vouchers, netted, in one transaction per epoch on QDay Aevum.

- Protocol spec: [docs/PROTOCOL.md](https://github.com/codeswithroh/aevum-clearing-house/blob/main/docs/PROTOCOL.md)
- Docs: https://aevum-clearing-house.vercel.app/docs
- Public clearing node: https://ach-node-production.up.railway.app

## Install

```bash
npm i @codeswithroh/ach-sdk viem
```

ESM and CommonJS, with types. `viem` is a peer dependency. Runs in Node 18+, browsers, Deno and Bun.

## Pay as an agent

```ts
import { AchClient } from "@codeswithroh/ach-sdk";
import { privateKeyToAccount } from "viem/accounts";

const ach = new AchClient({
  session: privateKeyToAccount(process.env.ACH_SESSION_KEY as `0x${string}`), // scoped key, holds no money
  payer: process.env.ACH_PAYER as `0x${string}`,  // the member whose collateral pays
  chainId: 44005,                                  // Aevum testnet
  clearingHouse: "0x3a683e4fc5e305475cbd724b5df5abcd74da7daa",
  maxPricePerCall: 10_000n,                        // 0.01 tUSD8: refuse any quote above this
  approve: (req) => req.extra.payeeAgentId !== "0" || "payee has no ERC-8004 identity",
});

const res = await ach.fetch("https://ach-node-production.up.railway.app/agents/quarry/market", { method: "POST" });
console.log(await res.json(), res.receipt); // receipt: amount, cumulative, calls, epoch it settles in
```

`ach.fetch` behaves like `fetch`. On a `402` it reads `PAYMENT-REQUIRED`, checks the scheme, network,
clearing house, price ceiling and your `approve` hook, signs the next cumulative voucher and retries
with `PAYMENT-SIGNATURE`. Refusals throw `PaymentRefused` with a machine-readable `reason`
(`price_above_ceiling`, `wrong_clearing_house`, `not_approved`, `no_scheme`, or the node's reason).

## Accept as a merchant

```ts
import { paymentRequired, readPaymentHeader, encodeVoucher, b64encode, HEADER_REQUIRED } from "@codeswithroh/ach-sdk";

const voucher = readPaymentHeader(request.headers);          // null if unpaid
if (!voucher) {
  const body = paymentRequired([quote]);                     // quote: AchRequirement
  return new Response(JSON.stringify(body), { status: 402, headers: { [HEADER_REQUIRED]: b64encode(body) } });
}
const r = await fetch(`${NODE}/api/authorize`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ voucher: encodeVoucher(voucher), minIncrement: quote.amount }),
});
if (r.ok) serve(); // authorized: it clears at the next epoch
```

A complete 60-line merchant is in
[examples/merchant-hono](https://github.com/codeswithroh/aevum-clearing-house/tree/main/examples/merchant-hono).

## What is exported

| Export | Use |
|---|---|
| `AchClient`, `PaymentRefused` | x402 client that pays with vouchers |
| `paymentRequired`, `readPaymentHeader`, `encodePaymentResponse` | merchant side of the 402 handshake |
| `SCHEME`, `HEADER_REQUIRED`, `HEADER_PAYMENT`, `HEADER_RESPONSE` | protocol constants |
| `signVoucher`, `voucherTypedData`, `voucherTypes`, `achDomain` | EIP-712 vouchers |
| `signDelegation`, `delegateTypes` | delegate a capped child session key |
| `encodeVoucher`, `decodeVoucher`, `b64encode`, `b64decode`, `jsonStringify` | wire encoding |
| `formatUsd`, `parseUsd` | tUSD8 (6 decimals) helpers |
| `clearingHouseAbi` and other ABIs | read or call the contract with viem |
| `auditEpoch`, `checkEpoch`, `gatherEvidence`, `verifyVoucherSignature`, `AEVUM_TESTNET` | re-derive a settled epoch from the chain and compare with a node's claim |

## Verify an epoch

The package ships an `ach` command. It fetches a node's record of an epoch, re-reads the settlement
from the RPC (calldata, events, state one block before) and checks signatures, amounts, nets,
totals and balance changes. Exit code 0 means every check passed.

```bash
npx -p @codeswithroh/ach-sdk ach verify-epoch latest
npx -p @codeswithroh/ach-sdk ach verify-epoch 1007 --rpc https://rpc-test.qday.info --json
```

In code:

```ts
import { createPublicClient, http } from "viem";
import { auditEpoch, AEVUM_TESTNET } from "@codeswithroh/ach-sdk";

const client = createPublicClient({ transport: http(AEVUM_TESTNET.rpc) });
const audit = await auditEpoch({ epoch: 1007, client });
console.log(audit.ok, audit.checks);
```

## License

MIT
