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
for (const payment of recorded.payments) {
  total += payment.stroops;
  console.log(`  ${payment.from} -> ${payment.to}  ${payment.amount} XLM`);
}
console.log(`Total paid out: ${formatXlm(total)} XLM (${total} stroops)`);

if (recorded.memo?.startsWith("SplitOrbit:")) {
  const allocations = recorded.payments.map((p) => ({
    address: p.to,
    stroops: p.stroops,
  }));
  const recomputed = receiptMemo(total, allocations);
  console.log(
    `\nReceipt memo recomputed from Horizon data: ${recomputed} ` +
      `(matches on-chain memo: ${recomputed === recorded.memo})`,
  );
}
