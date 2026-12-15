// SplitOrbit end-to-end demo on Stellar testnet.
//
// One command:  npm run demo
//
// What it does, with brand-new throwaway testnet accounts each run:
//   1. Creates a source account and three recipient accounts in memory.
//      Secret keys are never printed and never written to disk.
//   2. Funds all four accounts through Friendbot (testnet only, no real
//      money anywhere in this flow).
//   3. Splits 7.7777777 XLM by basis points (50% / 30% / 20%). The odd
//      total is deliberate: it does not divide evenly, so the
//      largest-remainder rounding has to place the final stroop.
//   4. Submits the split as a single atomic multi-operation transaction.
//   5. Verifies the result two independent ways: recipient balance deltas,
//      and the payment operations Horizon recorded for the transaction.
//   6. Writes DEMO_EVIDENCE.md with the transaction hash and links.

import { writeFile } from "node:fs/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { allocate, formatXlm, parseXlm } from "./split.js";
import {
  explorerTxUrl,
  fetchSplitFromHorizon,
  fundWithFriendbot,
  horizonTxUrl,
  nativeBalanceStroops,
  submitSplit,
  testnetServer,
  waitForAccount,
} from "./stellar.js";

const TOTAL_XLM = "7.7777777";
const RECIPIENT_PLAN = [
  { label: "Creator", bps: 5000 },
  { label: "Editor", bps: 3000 },
  { label: "Producer", bps: 2000 },
];

function fail(message) {
  console.error(`\nDEMO FAILED: ${message}`);
  process.exit(1);
}

async function main() {
  const server = testnetServer();
  const source = Keypair.random();
  const recipients = RECIPIENT_PLAN.map((plan) => ({ ...plan, keypair: Keypair.random() }));

  console.log("SplitOrbit demo on Stellar testnet");
  console.log(`Source account:    ${source.publicKey()}`);
  for (const r of recipients) {
    console.log(`Recipient ${r.label.padEnd(9)} ${r.keypair.publicKey()}  (${r.bps} bps)`);
  }

  console.log("\nFunding accounts via Friendbot...");
  for (const keypair of [source, ...recipients.map((r) => r.keypair)]) {
    await fundWithFriendbot(keypair.publicKey());
    await waitForAccount(server, keypair.publicKey());
  }
  console.log("All accounts funded and visible on Horizon.");

  const totalStroops = parseXlm(TOTAL_XLM);
  const allocations = allocate(
    totalStroops,
    recipients.map((r) => ({
      address: r.keypair.publicKey(),
      bps: r.bps,
      label: r.label,
    })),
  );

  console.log(`\nSplitting ${TOTAL_XLM} XLM (${totalStroops} stroops):`);
  for (const a of allocations) {
    console.log(
      `  ${a.label.padEnd(9)} ${String(a.bps).padStart(5)} bps  ${a.xlm} XLM  (${a.stroops} stroops)`,
    );
  }
  const allocatedTotal = allocations.reduce((sum, a) => sum + a.stroops, 0n);
  console.log(`  Allocated total: ${formatXlm(allocatedTotal)} XLM (exact match: ${allocatedTotal === totalStroops})`);
  if (allocatedTotal !== totalStroops) fail("allocations do not sum to the total");

  const balancesBefore = new Map();
  for (const r of recipients) {
    balancesBefore.set(r.keypair.publicKey(), await nativeBalanceStroops(server, r.keypair.publicKey()));
  }

  console.log("\nSubmitting one atomic transaction with 3 payment operations...");
  const { hash, ledger, memo } = await submitSplit({
    server,
    sourceKeypair: source,
    totalStroops,
    allocations,
  });
  console.log(`Transaction hash: ${hash}`);
  console.log(`Ledger:           ${ledger}`);
  console.log(`Memo (receipt):   ${memo}`);
  console.log(`Explorer:         ${explorerTxUrl(hash)}`);
  console.log(`Horizon:          ${horizonTxUrl(hash)}`);

  console.log("\nVerifying recipient balance deltas...");
  const deltaRows = [];
  for (const allocation of allocations) {
    const after = await nativeBalanceStroops(server, allocation.address);
    const delta = after - balancesBefore.get(allocation.address);
    const ok = delta === allocation.stroops;
    deltaRows.push({ ...allocation, delta, ok });
    console.log(
      `  ${allocation.label.padEnd(9)} expected +${allocation.xlm} XLM, observed +${formatXlm(delta)} XLM  ${ok ? "OK" : "MISMATCH"}`,
    );
    if (!ok) fail(`balance delta mismatch for ${allocation.label}`);
  }

  console.log("\nVerifying operations recorded by Horizon...");
  const recorded = await fetchSplitFromHorizon(server, hash);
  if (!recorded.successful) fail("Horizon reports the transaction as unsuccessful");
  if (recorded.operationCount !== allocations.length) {
    fail(`expected ${allocations.length} operations, Horizon recorded ${recorded.operationCount}`);
  }
  if (recorded.memo !== memo) fail(`memo mismatch: ${recorded.memo} !== ${memo}`);
  for (const allocation of allocations) {
    const payment = recorded.payments.find((p) => p.to === allocation.address);
    if (!payment) fail(`no Horizon payment found for ${allocation.address}`);
    if (payment.stroops !== allocation.stroops) {
      fail(`Horizon amount mismatch for ${allocation.label}: ${payment.amount} !== ${allocation.xlm}`);
    }
    if (payment.from !== source.publicKey()) fail("Horizon payment source mismatch");
  }
  console.log(
    `  ${recorded.payments.length} payments, fee charged ${recorded.feeChargedStroops} stroops ` +
      `(paid by source, on top of the split), memo matches. OK`,
  );

  const evidence = buildEvidence({ source, allocations, totalStroops, hash, ledger, memo, recorded });
  const evidencePath = new URL("../DEMO_EVIDENCE.md", import.meta.url);
  await writeFile(evidencePath, evidence);
  console.log("\nAll checks passed. Evidence written to DEMO_EVIDENCE.md");
}

function buildEvidence({ source, allocations, totalStroops, hash, ledger, memo, recorded }) {
  const rows = allocations
    .map(
      (a) =>
        `| ${a.label} | \`${a.address}\` | ${a.bps} | ${a.xlm} | ${a.stroops} |`,
    )
    .join("\n");
  return `# SplitOrbit demo evidence

Generated by \`npm run demo\` on ${new Date().toISOString()} against Stellar
testnet. Accounts are throwaway testnet accounts created fresh for this run;
their secret keys existed only in process memory and were never stored.
Anyone can re-check this split from the links below, or with
\`npm run verify -- ${hash}\`.

- Network: Stellar testnet (Horizon: https://horizon-testnet.stellar.org)
- Source account: \`${source.publicKey()}\`
- Total split: ${formatXlm(totalStroops)} XLM (${totalStroops} stroops)
- Transaction hash: \`${hash}\`
- Ledger: ${ledger}
- Operations in the single transaction: ${recorded.operationCount}
- Fee charged: ${recorded.feeChargedStroops} stroops (paid by the source, on top of the split total)
- Memo receipt: \`${memo}\`
- Explorer: ${explorerTxUrl(hash)}
- Horizon: ${horizonTxUrl(hash)}

| Recipient | Address | Basis points | XLM received | Stroops received |
| --- | --- | ---: | ---: | ---: |
${rows}

Verification performed by the demo run:

1. Allocations sum exactly to the split total, stroop for stroop.
2. Each recipient balance increased by exactly its allocated amount.
3. Horizon recorded one successful transaction with ${recorded.operationCount} payment
   operations matching the allocations, from the source account, carrying
   the receipt memo.
`;
}

main().catch((error) => {
  console.error("\nDEMO FAILED:", error?.response?.data ?? error);
  process.exit(1);
});
