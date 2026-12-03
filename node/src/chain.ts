import {
  createPublicClient,
  createWalletClient,
  http,
  type Account,
  type Address,
  type Chain,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clearingHouseAbi } from "@codeswithroh/ach-sdk";
import { chainFor, type Deployment } from "./config";

export const REJECT_REASONS = [
  "none",
  "bad_payee",
  "bad_signature",
  "unknown_session",
  "stale",
  "frozen",
  "revoked",
  "expired",
  "unregistered_payee",
  "per_call_cap",
  "period_cap",
  "lifetime_cap",
] as const;

export interface Ctx {
  d: Deployment;
  chain: Chain;
  pub: PublicClient;
  keeper: Account;
  keeperWallet: WalletClient;
  explorer: string | null;
}

export function makeCtx(d: Deployment): Ctx {
  const chain = chainFor(d.network, d.rpc);
  const transport = http(d.rpc, { retryCount: 4, retryDelay: 400, timeout: 30_000 });
  const pub = createPublicClient({ chain, transport, pollingInterval: 500 }) as PublicClient;
  const keeper = privateKeyToAccount(d.keeperKey);
  const keeperWallet = createWalletClient({ chain, transport, account: keeper });
  return {
    d,
    chain,
    pub,
    keeper,
    keeperWallet,
    explorer: d.network === "aevum" ? "https://explorer-test.qday.info" : null,
  };
}

export function walletFor(ctx: Ctx, account: Account): WalletClient {
  return createWalletClient({ chain: ctx.chain, transport: http(ctx.d.rpc, { retryCount: 4 }), account });
}

/** Send a contract write as a legacy tx (what Aevum's own tooling uses) and wait for the receipt. */
export async function send(
  ctx: Ctx,
  wallet: WalletClient,
  args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] },
) {
  const account = wallet.account!;
  const { request } = await ctx.pub.simulateContract({ ...args, account } as never);
  const gasPrice = await ctx.pub.getGasPrice();
  const hash = await wallet.writeContract({ ...(request as object), type: "legacy", gasPrice } as never);
  const receipt = await ctx.pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (receipt.status !== "success") throw new Error(`tx ${hash} reverted`);
  return { hash, receipt };
}

export const ch = (ctx: Ctx) => ({ address: ctx.d.clearingHouse, abi: clearingHouseAbi }) as const;
