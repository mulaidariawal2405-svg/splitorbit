// Independently verify a SplitOrbit transaction from Horizon data alone.
//
// Usage:  npm run verify -- <transaction-hash>
//
// Prints the recorded payment operations, their total, and the receipt
// memo. When the memo is a SplitOrbit receipt, it is recomputed from the
// recorded payments and compared, so a tampered or misdescribed split is
// visible without trusting whoever submitted it.

import { formatXlm, receiptMemo } from "./split.js";
import { explorerTxUrl, fetchSplitFromHorizon, horizonTxUrl, testnetServer } from "./stellar.js";

const hash = process.argv[2];
if (!hash || !/^[0-9a-fA-F]{64}$/.test(hash)) {
  console.error("Usage: npm run verify -- <64-character transaction hash>");
  process.exit(2);
}

const recorded = await fetchSplitFromHorizon(testnetServer(), hash.toLowerCase());

console.log(`Transaction: ${recorded.hash}`);
console.log(`Successful:  ${recorded.successful}`);
console.log(`Ledger:      ${recorded.ledger}`);
console.log(`Operations:  ${recorded.operationCount}`);
console.log(`Fee charged: ${recorded.feeChargedStroops} stroops`);
console.log(`Memo:        ${recorded.memo ?? "(none)"}`);
console.log(`Explorer:    ${explorerTxUrl(recorded.hash)}`);
console.log(`Horizon:     ${horizonTxUrl(recorded.hash)}`);
console.log("\nPayments recorded by Horizon:");

let total = 0n;
const assetIds = new Set();
for (const payment of recorded.payments) {
  total += payment.stroops;
  assetIds.add(payment.assetId);
  console.log(`  ${payment.from} -> ${payment.to}  ${payment.amount} ${payment.assetCode}`);
}
const onlyAsset = assetIds.size === 1 ? [...assetIds][0] : null;
console.log(
  `Total paid out: ${formatXlm(total)} ${onlyAsset === "native" ? "XLM" : (onlyAsset ?? "mixed assets")} (${total} minor units)`,
);

if (recorded.memo?.startsWith("SplitOrbit:") && onlyAsset) {
  const allocations = recorded.payments.map((p) => ({
    address: p.to,
    stroops: p.stroops,
  }));
  const recomputed = receiptMemo(total, allocations, onlyAsset);
  console.log(
    `\nReceipt memo recomputed from Horizon data: ${recomputed} ` +
      `(matches on-chain memo: ${recomputed === recorded.memo})`,
  );
}
