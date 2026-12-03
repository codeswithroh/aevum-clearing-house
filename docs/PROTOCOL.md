# `ach-deferred`: an x402 scheme for netted agent payments

Status: draft 1, implemented by [`@codeswithroh/ach-sdk`](../packages/ach) 0.1.0, the ACH clearing node and
`ClearingHouse` at `0x3a683e4fc5e305475cbd724b5df5abcd74da7daa` on Aevum testnet (chain 44005).

The key words MUST, SHOULD and MAY are used as in RFC 2119.

## 1. Summary

In x402 `exact`, every paid request carries an on-chain transfer. In `ach-deferred` it carries a
**voucher**: an EIP-712 signature over the running total a payer owes a payee. A **clearing node**
authorizes vouchers in real time. Once per **epoch** anyone submits the latest vouchers to the
`ClearingHouse` contract, which re-checks every one, computes each member's **net** position and
moves only the nets. N agents paying each other in loops settle in one transaction per epoch.

```
client ── GET /resource ──────────────────────────────────▶ merchant
client ◀── 402  PAYMENT-REQUIRED {accepts:[ach-deferred]} ── merchant
client ── GET /resource  PAYMENT-SIGNATURE {voucher} ──────▶ merchant ── POST /api/authorize ──▶ node
client ◀── 200  PAYMENT-RESPONSE {epoch, settlesInSeconds} ─ merchant ◀────────── {ok} ───────── node
                                                          every epoch: node ── settle(vouchers) ──▶ ClearingHouse
```

## 2. Roles

| Role | Holds | Does |
|---|---|---|
| **Member** | an address with collateral in the `ClearingHouse` (tUSD8) and, to be paid by most sessions, an ERC-8004 identity | `join`, `deposit`, grants session keys, withdraws after a delay |
| **Session key** | a key (EOA or ERC-1271 contract) with on-chain policy; holds no funds | signs vouchers for its member |
| **Merchant** | a member (the payee) running an HTTP service | quotes 402s, asks a node to authorize |
| **Clearing node** | a cache of on-chain state and the voucher book | authorizes vouchers, submits `settle` each epoch |
| **ClearingHouse** | collateral | the source of truth; re-validates every voucher at settlement |

The node is not trusted with funds. A node that lies can only cause a merchant to serve a request
the contract later refuses to clear (section 8).

## 3. Headers

Names follow x402 v2. Servers SHOULD also accept the v1 names `X-PAYMENT` / `X-PAYMENT-RESPONSE`.
Every value is **base64 of UTF-8 JSON**. Integers that can exceed 2^53 are **decimal strings**.

| Header | Direction | Body |
|---|---|---|
| `PAYMENT-REQUIRED` | merchant → client, with status 402 | `PaymentRequired` |
| `PAYMENT-SIGNATURE` | client → merchant | `PaymentPayload` |
| `PAYMENT-RESPONSE` | merchant → client, on success and on refusal | `PaymentResponse` |

The 402 response body SHOULD repeat the `PaymentRequired` JSON (not base64).

## 4. Messages

### 4.1 `PaymentRequired`

```jsonc
{
  "x402Version": 2,
  "error": "payment required",              // optional, human readable
  "accepts": [{
    "scheme": "ach-deferred",
    "network": "eip155:44005",                // CAIP-2
    "amount": "2000",                         // price of ONE request, token base units (tUSD8: 6 decimals)
    "asset": "0x456569838f1d43009A91ebA4263147Afd7233483",
    "payTo": "0xCE24b38754FD8C605d8FA2D03d22E0a2e66b0D28", // the payee member
    "resource": "https://node.example/agents/quarry/market",
    "description": "Live Aevum chain data",
    "mimeType": "application/json",
    "maxTimeoutSeconds": 30,
    "extra": {
      "clearingHouse": "0x3a683e4fc5e305475cbd724b5df5abcd74da7daa",
      "node": "https://ach-node-production.up.railway.app", // where vouchers are authorized and pairs resynced
      "payeeAgentId": "2",                    // ERC-8004 id of payTo, "0" if none
      "payeeName": "Quarry",
      "epochSeconds": 60
    }
  }]
}
```

### 4.2 `PaymentPayload`

```jsonc
{
  "x402Version": 2,
  "scheme": "ach-deferred",
  "network": "eip155:44005",
  "payload": {
    "voucher": {
      "payer": "0x…", "payee": "0x…", "session": "0x…",
      "cumulative": "14000",                  // running total payer → payee, base units
      "calls": "7",                           // running count of paid requests
      "signature": "0x…"                      // EIP-712, by `session`
    }
  }
}
```

### 4.3 `PaymentResponse`

```jsonc
{
  "success": true,
  "scheme": "ach-deferred",
  "network": "eip155:44005",
  "payer": "0x…", "payee": "0x…",
  "amount": "2000",                           // increment authorized by this voucher
  "cumulative": "14000", "calls": "7",
  "epoch": 636,                               // the on-chain epoch that will clear it
  "settlesInSeconds": 36,
  "errorReason": "stale"                      // only when success is false (section 7)
}
```

## 5. Vouchers

### 5.1 EIP-712

```
domain  = { name: "Aevum Clearing House", version: "1", chainId, verifyingContract: clearingHouse }
Voucher = { payer: address, payee: address, session: address, cumulative: uint128, calls: uint64 }
```

`ClearingHouse.voucherDigest(voucher)` returns the digest; the SDK's digest is pinned to the live
contract's by a test (`packages/ach/test`, `contracts/test/Digest.t.sol`). Signatures are checked
with OpenZeppelin `SignatureChecker`, so `session` MAY be an ERC-1271 smart account.

### 5.2 Cumulative semantics

A voucher is a statement "payer owes payee `cumulative` in total, for `calls` requests". It is not
a transfer of `cumulative`. Only the **increase** over what already cleared for the pair moves:

```
amount = voucher.cumulative - cleared[payer][payee].amount
calls  = voucher.calls      - cleared[payer][payee].calls
```

Consequences:

- **Idempotent.** Submitting the same voucher twice clears it once (the second is `Stale`).
- **Only the latest matters.** A node keeps one voucher per pair; older ones are superseded.
- **No nonces.** Replay is impossible because `cumulative` must strictly increase.
- **Average-price ceiling.** `maxPerCall` is enforced as `amount <= maxPerCall * calls`, so the
  contract caps the average price even when many requests clear in one voucher.

A client MUST sign `cumulative = previous + price` and `calls = previous + 1` for each request to a
payee, and MUST serialize requests per payee. A client that lost its position MUST resync from
`GET {extra.node}/api/pair?payer=&payee=` (returns `cumulative`, `calls`, `clearedCumulative`,
`clearedCalls`). On `errorReason: "stale"` a client SHOULD resync once and retry.

## 6. Client rules (before signing)

A client MUST refuse, without signing, when:

1. no `accepts` entry has `scheme = "ach-deferred"` and its own `network`;
2. `extra.clearingHouse` is not the clearing house it trusts;
3. `amount` is above its configured per-request ceiling;
4. its own policy rejects `payTo` (the SDK's `approve` hook; the reference MCP server rejects
   `payeeAgentId = "0"`).

These checks repeat, independently, what the session policy enforces on-chain (section 9).

## 7. Authorization at the node

`POST /api/authorize` with `{ "voucher": {…}, "minIncrement": "2000" }`. Response `200`
`{ ok: true, increment, epoch, settlesInSeconds }`, or `402` `{ ok: false, reason, detail? }`, or
`400` `{ ok: false, reason: "malformed" }`. A merchant MUST check that `voucher.payee` is its own
`payTo` before calling, and MUST pass its price as `minIncrement`.

The node applies every rule the contract applies, in the same order, plus solvency:

| `reason` | Meaning | On-chain equivalent |
|---|---|---|
| `bad_payee` | payer = payee, or zero payee | `BadPayee` |
| `unknown_session` | session not granted, or granted by another member | `UnknownSession` |
| `bad_signature` | signature does not recover / ERC-1271 says no | `BadSignature` |
| `frozen` | session or an ancestor hit the kill switch or 3 strikes | `Frozen` |
| `revoked` | owner revoked the key (or an ancestor) | `Revoked` |
| `expired` | past `expiresAt` | `Expired` |
| `unregistered_payee` | a session in the chain pays registered payees only and the payee has no ERC-8004 id | `UnregisteredPayee` |
| `stale` | `cumulative` or `calls` not above the latest accepted voucher | `Stale` |
| `underpaid` | increment below `minIncrement` | n/a (merchant price) |
| `per_call_cap` | above `maxPerCall` on average | `PerCallCap` |
| `budget` | over the period or lifetime cap of the session or an ancestor | `PeriodCap` / `LifetimeCap` |
| `insufficient_funds` | collateral (+ pending income in `netting` credit mode) does not cover pending debits | `Insolvent` (batch) |
| `wrong_payee` | returned by the merchant itself when the voucher names someone else | n/a |

Authorization is atomic: all async reads happen before the check-and-commit step, so two vouchers
cannot both spend the same headroom.

## 8. Epochs and settlement

1. Every `epochSeconds` the node collects its book (latest voucher per pair, above what cleared).
2. It simulates `settle(vouchers, signatures)` with `eth_call`. If a payer would end negative
   (`Insolvent(member, shortfall)`), it holds that payer's vouchers out and simulates again. Held
   vouchers stay in the book for the next epoch.
3. It sends the transaction. `settle` is permissionless: any member can submit any valid vouchers,
   so a dead node does not lock anyone's payments.
4. The contract increments `epoch`, validates each voucher (section 5, section 9), and for each
   accepted one records `cleared[payer][payee]`, charges the session budgets and adds `-amount` to
   the payer's net and `+amount - fee` to the payee's. Rejected vouchers emit `VoucherRejected` and
   are skipped; they do not revert the batch.
5. Only nets are applied to balances. `Σ nets = 0`, so total deposits never change. If any net
   debit exceeds a balance, the whole call reverts with `Insolvent`.

Events, which are the audit trail: `Cleared(epoch, payer, payee, session, amount, calls)`,
`VoucherRejected(epoch, payer, payee, session, reason)`, `SessionStruck(key, reason, strikes)`,
`SessionRevoked(key, by, immediate)`,
`EpochSettled(epoch, settler, accepted, rejected, members, gross, netMoved, fees)`.

Finality for the payee is at authorization, like a card authorization: the node only accepts a
voucher the contract will clear unless the payer is frozen with the kill switch (or the guardian
freezes it) before the epoch, or the payer withdraws collateral faster than the withdrawal delay,
which the delay is sized to prevent.

## 9. Session policy (enforced on-chain)

`grantSession(key, { maxPerCall, periodCap, lifetimeCap, period, expiresAt, registeredPayeesOnly })`.
Sessions can delegate children (`delegateSession`, or `delegateSessionBySig`), up to depth 4, each
child no looser than its parent. Every rule is checked on the whole chain of ancestors. A policy
breach by an authentic signature is a **strike**; at 3 strikes the key is frozen and revoked.
`revokeSession(key, immediate)` stops a key after a grace period (or at once); a guardian can only
freeze. Withdrawals wait `withdrawalDelay` so a payer cannot pull collateral from under authorized
vouchers.

## 10. Security considerations

- **Prompt injection.** A model can be talked into paying anything. Three independent layers refuse
  an attacker's quote: the client's ceiling and `approve` hook (section 6), the node (section 7),
  and the contract, which rejects and strikes the key (section 9). Session keys cannot withdraw.
- **Lying node.** A node can authorize a voucher the contract later rejects; the merchant then
  served one request unpaid. Merchants that need more assurance can run their own node (the state
  it needs is public) or wait for `Cleared`.
- **Withheld settlement.** Vouchers are bearer instruments for the payee: any party holding the
  latest voucher can submit it.
- **Gas griefing.** A malicious ERC-1271 session can burn gas in `isValidSignature` and make a batch
  fail; see `SECURITY.md`, known limits.
- **Strikes count submissions,** so a payee holding one over-cap voucher can submit it three times
  to freeze the key. Clients SHOULD never sign above their own caps (the SDK refuses).
- **Privacy.** Vouchers and `Cleared` events reveal who paid whom and how much, per epoch.

See [SECURITY.md](../SECURITY.md) for the threat model and the tests behind each defense.

## 11. Reference implementation

| Piece | Where |
|---|---|
| Types, client, merchant helpers | [`packages/ach/src/x402.ts`](../packages/ach/src/x402.ts), [`voucher.ts`](../packages/ach/src/voucher.ts) |
| Node authorization and settlement | [`node/src/clearing.ts`](../node/src/clearing.ts) |
| Contract | [`contracts/src/ClearingHouse.sol`](../contracts/src/ClearingHouse.sol) |
| A merchant in 52 lines | [`examples/merchant-hono`](../examples/merchant-hono) |
