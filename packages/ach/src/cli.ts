#!/usr/bin/env node
import { createPublicClient, http, type Address } from "viem";
import { AEVUM_TESTNET, auditEpoch, type EpochAudit } from "./verify";
import { formatUsd } from "./voucher";

const HELP = `ach: Aevum Clearing House tools

Usage
  ach verify-epoch <n|latest> [--node URL] [--rpc URL] [--clearing-house ADDR] [--json]

verify-epoch
  Fetches epoch <n> from a clearing node, then re-derives it from the chain alone: the settle
  transaction, its events and the contract state one block before. Checks every signature,
  recomputes every amount and net, and compares with Cleared / EpochSettled and balanceOf.
  Exit code 0 when every check passes, 1 when one fails, 2 on a usage or network error.

Defaults
  --node            ${AEVUM_TESTNET.node}
  --rpc             ${AEVUM_TESTNET.rpc}
  --clearing-house  ${AEVUM_TESTNET.clearingHouse}
`;

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = paint(32);
const red = paint(31);
const dim = paint(2);
const bold = paint(1);
const PASS = green("PASS");
const FAIL = red("FAIL");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.replace(/\x1b\[\d+m/g, "").length));

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

function print(a: EpochAudit, explorer: string, labels: Map<string, string>) {
  const name = (addr: string) => labels.get(addr.toLowerCase()) ?? short(addr);
  console.log(`\n${bold(`Epoch ${a.epoch}`)}  ${dim(`block ${a.blockNumber}  ${explorer}/tx/${a.txHash}`)}\n`);
  for (const c of a.checks) console.log(`  ${c.ok ? PASS : FAIL}  ${pad(c.label, 52)} ${dim(c.detail)}`);

  console.log(`\n  ${dim(pad("#", 4) + pad("payer → payee", 26) + pad("sig", 6) + pad("session", 9) + pad("amount", 12) + "outcome")}`);
  for (const v of a.vouchers) {
    console.log(
      `  ${pad(String(v.index), 4)}${pad(`${name(v.payer)} → ${name(v.payee)}`, 26)}${pad(v.signature ? green("ok") : red("bad"), 6)}${pad(v.session ? green("ok") : red("bad"), 9)}${pad(formatUsd(v.amount), 12)}${v.ok ? v.outcome : red(v.outcome)}`,
    );
  }

  console.log(`\n  ${dim(pad("member", 14) + pad("recomputed", 13) + pad("node", 13) + "balanceOf Δ")}`);
  for (const n of a.nets) {
    const cell = (x: bigint | null) => (x === null ? "-" : formatUsd(x));
    const line = pad(name(n.member), 14) + pad(cell(n.recomputed), 13) + pad(cell(n.claimed), 13) + cell(n.balanceDelta);
    console.log(`  ${n.ok ? line : red(line)}`);
  }
  const failed = a.checks.filter((c) => !c.ok).length;
  console.log(`\n  ${a.ok ? green(bold("VERIFIED")) : red(bold(`${failed} CHECK${failed > 1 ? "S" : ""} FAILED`))}  ${dim("amounts in tUSD8")}\n`);
}

async function verifyEpoch(pos: string[], flags: Record<string, string | true>) {
  const nodeUrl = String(flags.node ?? process.env.ACH_NODE_URL ?? AEVUM_TESTNET.node).replace(/\/$/, "");
  const rpc = String(flags.rpc ?? process.env.ACH_RPC_URL ?? AEVUM_TESTNET.rpc);
  const clearingHouse = String(flags["clearing-house"] ?? AEVUM_TESTNET.clearingHouse) as Address;
  const json = flags.json === true;
  const arg = pos[0];
  if (!arg) throw new UsageError("verify-epoch needs an epoch number (or 'latest')");

  let epoch: number;
  const labels = new Map<string, string>();
  const state = await fetch(`${nodeUrl}/api/state`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as
    | { onchainEpoch?: number; agents?: { id: string; owner?: string }[] }
    | null;
  for (const ag of state?.agents ?? []) if (ag.owner) labels.set(ag.owner.toLowerCase(), ag.id);
  if (arg === "latest") {
    if (!state?.onchainEpoch) throw new UsageError(`could not read the latest epoch from ${nodeUrl}/api/state`);
    epoch = state.onchainEpoch;
  } else {
    epoch = Number(arg);
    if (!Number.isInteger(epoch) || epoch < 1) throw new UsageError(`not an epoch number: ${arg}`);
  }

  const client = createPublicClient({ transport: http(rpc, { batch: { batchSize: 50 }, retryCount: 2 }) });
  const audit = await auditEpoch({
    epoch,
    client,
    nodeUrl,
    clearingHouse,
    onProgress: json ? undefined : (s) => process.stderr.write(dim(`  ${s}…\n`)),
  });
  if (json) {
    console.log(JSON.stringify(audit, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  } else {
    print(audit, AEVUM_TESTNET.explorer, labels);
  }
  return audit.ok ? 0 : 1;
}

class UsageError extends Error {}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return 0;
  }
  if (cmd === "verify-epoch") return verifyEpoch(pos, flags);
  throw new UsageError(`unknown command: ${cmd}`);
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(red(`ach: ${msg}`));
    if (err instanceof UsageError) console.error(dim("run `ach help` for usage"));
    process.exit(2);
  },
);
