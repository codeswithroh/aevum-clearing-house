/**
 * Bootstraps a whole ACH economy on a network:
 *   deploy ERC-8004 registry + ClearingHouse → create agent wallets → gas → register each agent
 *   (ERC-8004) → join → gasless tUSD8 deposit (EIP-3009, relayed by the keeper) → scoped session key.
 *
 *   ACH_NETWORK=fork  pnpm setup   # local copy of Aevum (make fork), free test balances
 *   ACH_NETWORK=aevum pnpm setup   # real testnet; needs FUNDER_PRIVATE_KEY (a fresh test wallet)
 *
 * Idempotent: re-running skips what is already done. Writes .ach/<network>.json (test keys, gitignored).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEther,
  parseEventLogs,
  toHex,
  type Account,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentIdentityRegistryAbi, clearingHouseAbi, formatUsd, parseUsd } from "@codeswithroh/ach-sdk";
import { TUSD8_ADDRESS, erc20Abi, receiveWithAuthorizationTypes, tusd8Domain } from "@aevum-kit/aevum";
import { AGENTS, GUEST_AGENT_ID } from "./agents";
import { ROOT, chainFor, defaultRpc, envNetwork, loadDeployment, saveDeployment, type Deployment } from "./config";
import { defaultSessionParams } from "./demo";

const network = envNetwork();
const rpc = process.env.RPC_URL ?? defaultRpc(network);
const chain = chainFor(network, rpc);
const transport = http(rpc, { retryCount: 5, retryDelay: 500, timeout: 60_000 });
const pub = createPublicClient({ chain, transport });
const DEPOSIT = parseUsd(process.env.AGENT_DEPOSIT ?? (network === "fork" ? "1" : "0.4"));
const GAS_PER_AGENT = parseEther(process.env.AGENT_GAS ?? "0.005");
const TUSD8_MASTER_MINTER: Address = "0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1";

const log = (...a: unknown[]) => console.log("·", ...a);

function artifact(name: string): { abi: unknown[]; bytecode: Hex } {
  const j = JSON.parse(readFileSync(resolve(ROOT, `contracts/out/${name}.sol/${name}.json`), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object };
}

async function rpcCall(method: string, params: unknown[]) {
  return pub.request({ method: method as never, params: params as never });
}

async function tx(account: Account, label: string, d: Deployment | null, req: Record<string, unknown>) {
  const wallet = createWalletClient({ chain, transport, account });
  const gasPrice = await pub.getGasPrice();
  const hash = await wallet.writeContract({ ...(req as object), type: "legacy", gasPrice, account } as never);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  d?.setupTxs.push({ label, hash });
  log(label, hash);
  return receipt;
}

async function main() {
  const actual = await pub.getChainId();
  if (actual !== chain.id) throw new Error(`RPC ${rpc} is chain ${actual}, expected ${chain.id}`);

  // ── who pays for setup ──
  let funder: Account;
  if (network === "fork") {
    funder = privateKeyToAccount(generatePrivateKey());
    await rpcCall("anvil_setBalance", [funder.address, toHex(parseEther("100"))]);
  } else {
    const k = process.env.FUNDER_PRIVATE_KEY as Hex | undefined;
    if (!k) throw new Error("Set FUNDER_PRIVATE_KEY to a fresh TEST wallet holding tQDAY (gas) and tUSD8 (agent collateral).");
    funder = privateKeyToAccount(k);
    const [gas, usd] = await Promise.all([
      pub.getBalance({ address: funder.address }),
      pub.readContract({ address: TUSD8_ADDRESS, abi: erc20Abi, functionName: "balanceOf", args: [funder.address] }),
    ]);
    log(`funder ${funder.address}: ${Number(gas) / 1e18} tQDAY, ${formatUsd(usd)} tUSD8`);
  }

  // ── deploy (once) ──
  let d = loadDeployment(network);
  if (!d || process.env.REDEPLOY === "1") {
    const wallet = createWalletClient({ chain, transport, account: funder });
    const gasPrice = await pub.getGasPrice();
    const reg = artifact("AgentIdentityRegistry");
    const regHash = await wallet.deployContract({ abi: reg.abi, bytecode: reg.bytecode, type: "legacy", gasPrice } as never);
    const regR = await pub.waitForTransactionReceipt({ hash: regHash });
    const c = artifact("ClearingHouse");
    const withdrawalDelay = BigInt(process.env.WITHDRAW_DELAY ?? 60);
    const revokeGrace = BigInt(process.env.REVOKE_GRACE ?? 120);
    const chHash = await wallet.deployContract({
      abi: c.abi,
      bytecode: c.bytecode,
      args: [TUSD8_ADDRESS, regR.contractAddress, withdrawalDelay, revokeGrace, funder.address],
      type: "legacy",
      gasPrice,
    } as never);
    const chR = await pub.waitForTransactionReceipt({ hash: chHash });
    d = {
      network,
      chainId: chain.id,
      rpc,
      token: TUSD8_ADDRESS,
      registry: regR.contractAddress!,
      clearingHouse: chR.contractAddress!,
      deployBlock: chR.blockNumber.toString(),
      keeperKey: d?.keeperKey ?? generatePrivateKey(),
      agents: [],
      setupTxs: [
        { label: "Deploy ERC-8004 AgentIdentityRegistry", hash: regHash },
        { label: "Deploy ClearingHouse", hash: chHash },
      ],
    };
    saveDeployment(d);
    log("registry", d.registry);
    log("clearing house", d.clearingHouse, "at block", d.deployBlock);
  }

  const keeper = privateKeyToAccount(d.keeperKey);
  await topUpGas(funder, keeper.address, GAS_PER_AGENT * 4n);

  // ── agents ──
  const ids = [...AGENTS.map((a) => a.id), GUEST_AGENT_ID];
  for (const id of ids) {
    let k = d.agents.find((a) => a.id === id);
    if (!k) {
      k = { id, ownerKey: generatePrivateKey(), sessionKey: generatePrivateKey() };
      d.agents.push(k);
      saveDeployment(d);
    }
    const owner = privateKeyToAccount(k.ownerKey);
    const session = privateKeyToAccount(k.sessionKey);
    const def = AGENTS.find((a) => a.id === id);
    const name = def?.name ?? "Claude (guest via MCP)";
    await topUpGas(funder, owner.address, GAS_PER_AGENT);

    // ERC-8004 identity: an agent card as a data: URI.
    const joined = await pub.readContract({ address: d.clearingHouse, abi: clearingHouseAbi, functionName: "agentIdOf", args: [owner.address] });
    if (joined === 0n) {
      const card = {
        type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
        name,
        description: def?.role ?? "Guest agent that buys services through MCP",
        endpoints: (def?.sells ?? []).map((s) => ({ name: s.id, endpoint: `/agents/${id}/${s.id}`, protocol: "x402:ach-deferred" })),
      };
      const uri = `data:application/json;base64,${Buffer.from(JSON.stringify(card)).toString("base64")}`;
      const r = await tx(owner, `${name}: register ERC-8004 identity`, d, {
        address: d.registry,
        abi: agentIdentityRegistryAbi,
        functionName: "register",
        args: [uri],
      });
      const ev = parseEventLogs({ abi: agentIdentityRegistryAbi, logs: r.logs, eventName: "Registered" })[0];
      k.agentId = ev.args.agentId.toString();
      await tx(owner, `${name}: join the clearing house as agent #${k.agentId}`, d, {
        address: d.clearingHouse,
        abi: clearingHouseAbi,
        functionName: "join",
        args: [ev.args.agentId],
      });
      saveDeployment(d);
    }

    // Collateral: a gasless EIP-3009 deposit the keeper relays.
    const bal = await pub.readContract({ address: d.clearingHouse, abi: clearingHouseAbi, functionName: "balanceOf", args: [owner.address] });
    if (bal === 0n) {
      await fundUsd(funder, owner.address, DEPOSIT, d);
      const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
      const validBefore = BigInt(Math.floor(Date.now() / 1000) + 3600);
      const sig = await owner.signTypedData({
        domain: tusd8Domain(chain.id, TUSD8_ADDRESS),
        types: receiveWithAuthorizationTypes,
        primaryType: "ReceiveWithAuthorization",
        message: { from: owner.address, to: d.clearingHouse, value: DEPOSIT, validAfter: 0n, validBefore, nonce },
      });
      const r = BigInt(`0x${sig.slice(2, 66)}`);
      const s = BigInt(`0x${sig.slice(66, 130)}`);
      const v = Number.parseInt(sig.slice(130, 132), 16);
      await tx(keeper, `${name}: gasless deposit of ${formatUsd(DEPOSIT, 2)} tUSD8 (EIP-3009, relayed)`, d, {
        address: d.clearingHouse,
        abi: clearingHouseAbi,
        functionName: "depositWithAuthorization",
        args: [owner.address, DEPOSIT, 0n, validBefore, nonce, v, toHex(r, { size: 32 }), toHex(s, { size: 32 })],
      });
    }

    // Scoped session key for the agent.
    const s = await pub.readContract({ address: d.clearingHouse, abi: clearingHouseAbi, functionName: "sessionOf", args: [session.address] });
    if (s.member === "0x0000000000000000000000000000000000000000") {
      await tx(owner, `${name}: grant session key (≤0.01/request, 25 tUSD8/h, registered payees only)`, d, {
        address: d.clearingHouse,
        abi: clearingHouseAbi,
        functionName: "grantSession",
        args: [session.address, defaultSessionParams()],
      });
    }
    saveDeployment(d);
  }
  saveDeployment(d);
  console.log(`\nReady. ${d.agents.length} agents on ${network}. ClearingHouse ${d.clearingHouse}`);
  console.log(`Start the node:  ACH_NETWORK=${network} pnpm node:start`);
}

async function topUpGas(funder: Account, to: Address, amount: bigint) {
  const have = await pub.getBalance({ address: to });
  if (have >= amount / 2n) return;
  if (network === "fork") {
    await rpcCall("anvil_setBalance", [to, toHex(amount)]);
    return;
  }
  const wallet = createWalletClient({ chain, transport, account: funder });
  const hash = await wallet.sendTransaction({ to, value: amount - have, type: "legacy", gasPrice: await pub.getGasPrice() } as never);
  await pub.waitForTransactionReceipt({ hash });
  log(`gas → ${to}`, hash);
}

async function fundUsd(funder: Account, to: Address, amount: bigint, d: Deployment) {
  if (network === "fork") {
    await rpcCall("anvil_impersonateAccount", [TUSD8_MASTER_MINTER]);
    await rpcCall("anvil_setBalance", [TUSD8_MASTER_MINTER, toHex(parseEther("10"))]);
    const mm = createWalletClient({ chain, transport, account: TUSD8_MASTER_MINTER });
    const abi = [
      { type: "function", name: "configureMinter", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" },
      { type: "function", name: "mint", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" },
    ] as const;
    for (const [fn, args] of [["configureMinter", [TUSD8_MASTER_MINTER, amount]], ["mint", [to, amount]]] as const) {
      const hash = await mm.writeContract({ address: TUSD8_ADDRESS, abi, functionName: fn, args: args as never, chain, account: TUSD8_MASTER_MINTER } as never);
      await pub.waitForTransactionReceipt({ hash });
    }
    return;
  }
  await tx(funder, `fund ${formatUsd(amount, 2)} tUSD8 → agent owner`, d, {
    address: TUSD8_ADDRESS,
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, amount],
  });
}

main().catch((e) => {
  console.error(e?.shortMessage ?? e);
  process.exit(1);
});
