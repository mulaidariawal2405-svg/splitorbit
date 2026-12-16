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
//   6. Repeats the split in a freshly issued test asset (SPLIT), with
//      trustlines and preflight checks, proving the issued-asset path that
//      a USDC split would take.
//   7. Writes DEMO_EVIDENCE.md with both transaction hashes and links.

import { writeFile } from "node:fs/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { allocate, formatXlm, parseXlm } from "./split.js";
import {
  assetBalanceStroops,
  explorerTxUrl,
  fetchSplitFromHorizon,
  fundWithFriendbot,
  horizonTxUrl,
  nativeBalanceStroops,
  openTrustline,
  preflightSplit,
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

  const nativeProblems = await preflightSplit({
    server,
    sourceAddress: source.publicKey(),
    totalStroops,
    allocations,
    asset: "native",
  });
  if (nativeProblems.length > 0) fail(`preflight failed: ${nativeProblems.join("; ")}`);
  console.log("\nPreflight passed: source balance, recipient accounts, and fee all check out.");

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

  // Phase 2: the same split in an issued asset. A fresh issuer creates the
  // SPLIT test asset, source and recipients open trustlines, the issuer
  // funds the source, and the split lands as one atomic transaction again.
  // This is the USDC-shaped path: trustlines checked before signing, exact
  // minor-unit allocation, receipt memo committing to the asset.
  console.log("\nPhase 2: issued-asset split (SPLIT test asset)...");
  const issuer = Keypair.random();
  await fundWithFriendbot(issuer.publicKey());
  await waitForAccount(server, issuer.publicKey());
  const assetSpec = `SPLIT:${issuer.publicKey()}`;
  console.log(`Issuer account:    ${issuer.publicKey()}`);
  console.log(`Asset:             ${assetSpec}`);
  for (const keypair of [source, ...recipients.map((r) => r.keypair)]) {
    await openTrustline({ server, keypair, asset: assetSpec });
  }
  console.log("Trustlines opened for source and all recipients.");

  const issueTotal = parseXlm("1000");
  await submitSplit({
    server,
    sourceKeypair: issuer,
    totalStroops: issueTotal,
    allocations: allocate(issueTotal, [
      { address: source.publicKey(), bps: 10000, label: "Source funding" },
    ]),
    asset: assetSpec,
  });
  console.log("Issuer funded the source with 1000 SPLIT.");

  const assetTotalXlm = "99.9999999";
  const assetTotal = parseXlm(assetTotalXlm);
  const assetAllocations = allocate(
    assetTotal,
    recipients.map((r) => ({
      address: r.keypair.publicKey(),
      bps: r.bps,
      label: r.label,
    })),
  );
  const assetProblems = await preflightSplit({
    server,
    sourceAddress: source.publicKey(),
    totalStroops: assetTotal,
    allocations: assetAllocations,
    asset: assetSpec,
  });
  if (assetProblems.length > 0) fail(`asset preflight failed: ${assetProblems.join("; ")}`);
  console.log("Asset preflight passed: trustlines and balances check out.");

  const assetBalancesBefore = new Map();
  for (const r of recipients) {
    assetBalancesBefore.set(
      r.keypair.publicKey(),
      await assetBalanceStroops(server, r.keypair.publicKey(), assetSpec),
    );
  }
  const assetResult = await submitSplit({
    server,
    sourceKeypair: source,
    totalStroops: assetTotal,
    allocations: assetAllocations,
    asset: assetSpec,
  });
  console.log(`Asset split hash:  ${assetResult.hash}`);
  console.log(`Ledger:            ${assetResult.ledger}`);
  console.log(`Memo (receipt):    ${assetResult.memo}`);
  console.log(`Explorer:          ${explorerTxUrl(assetResult.hash)}`);

  for (const allocation of assetAllocations) {
    const after = await assetBalanceStroops(server, allocation.address, assetSpec);
    const delta = after - assetBalancesBefore.get(allocation.address);
    const ok = delta === allocation.stroops;
    console.log(
      `  ${allocation.label.padEnd(9)} expected +${allocation.xlm} SPLIT, observed +${formatXlm(delta)} SPLIT  ${ok ? "OK" : "MISMATCH"}`,
    );
    if (!ok) fail(`asset balance delta mismatch for ${allocation.label}`);
  }
  const assetRecorded = await fetchSplitFromHorizon(server, assetResult.hash);
  if (!assetRecorded.successful) fail("Horizon reports the asset split as unsuccessful");
  if (assetRecorded.memo !== assetResult.memo) fail("asset memo mismatch");
  for (const allocation of assetAllocations) {
    const payment = assetRecorded.payments.find((p) => p.to === allocation.address);
    if (!payment || payment.stroops !== allocation.stroops || payment.assetId !== assetSpec) {
      fail(`Horizon asset payment mismatch for ${allocation.label}`);
    }
  }
  console.log(
    `  ${assetRecorded.payments.length} SPLIT payments recorded by Horizon, memo matches. OK`,
  );

  const evidence = buildEvidence({
    source,
    allocations,
    totalStroops,
    hash,
    ledger,
    memo,
    recorded,
    assetSplit: {
      issuer: issuer.publicKey(),
      assetSpec,
      totalXlm: assetTotalXlm,
      totalStroops: assetTotal,
      allocations: assetAllocations,
      hash: assetResult.hash,
      ledger: assetResult.ledger,
      memo: assetResult.memo,
      recorded: assetRecorded,
    },
  });
  const evidencePath = new URL("../DEMO_EVIDENCE.md", import.meta.url);
  await writeFile(evidencePath, evidence);
  console.log("\nAll checks passed. Evidence written to DEMO_EVIDENCE.md");
}

function buildEvidence({ source, allocations, totalStroops, hash, ledger, memo, recorded, assetSplit }) {
  const rows = allocations
    .map(
      (a) =>
        `| ${a.label} | \`${a.address}\` | ${a.bps} | ${a.xlm} | ${a.stroops} |`,
    )
    .join("\n");
  const assetRows = assetSplit.allocations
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
4. Preflight checked source balance, recipient accounts, and fee before
   signing, and found no problems.

## Issued-asset split

The same run then issued a test asset and split it the same way. This is
the path an issued asset such as USDC takes, with trustlines checked
before signing and a receipt memo that commits to the asset.

- Asset: \`${assetSplit.assetSpec}\`
- Issuer account: \`${assetSplit.issuer}\`
- Total split: ${assetSplit.totalXlm} SPLIT (${assetSplit.totalStroops} minor units)
- Transaction hash: \`${assetSplit.hash}\`
- Ledger: ${assetSplit.ledger}
- Operations in the single transaction: ${assetSplit.recorded.operationCount}
- Fee charged: ${assetSplit.recorded.feeChargedStroops} stroops of XLM (paid by the source)
- Memo receipt: \`${assetSplit.memo}\`
- Explorer: ${explorerTxUrl(assetSplit.hash)}
- Horizon: ${horizonTxUrl(assetSplit.hash)}
- Recheck it yourself: \`npm run verify -- ${assetSplit.hash}\`

| Recipient | Address | Basis points | SPLIT received | Minor units received |
| --- | --- | ---: | ---: | ---: |
${assetRows}

Trustline balances increased by exactly the allocated amounts, and Horizon
recorded the payments in the issued asset, carrying the receipt memo.
`;
}

main().catch((error) => {
  console.error("\nDEMO FAILED:", error?.response?.data ?? error);
  process.exit(1);
});
