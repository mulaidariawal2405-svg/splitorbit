// SplitOrbit allocation calculator: preview an exact split before sending.
// This command is offline and read-only. It never touches a secret key.
//
// Usage:
//   npm run split -- --amount 7.7777777 \
//     --to G...:5000:Creator,G...:3000:Editor,G...:2000:Producer

import { allocate, parseXlm, receiptMemo } from "./split.js";

function usageError(message) {
  console.error(`Error: ${message}\n`);
  console.error(
    "Usage: npm run split -- --amount <XLM> --to <address>:<bps>[:<label>][,<address>:<bps>[:<label>]...]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
let amount;
let to;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--amount") amount = args[++i];
  else if (args[i] === "--to") to = args[++i];
  else usageError(`unknown argument: ${args[i]}`);
}
if (!amount) usageError("--amount is required");
if (!to) usageError("--to is required");

const recipients = to.split(",").map((entry) => {
  const [address, bpsText, label] = entry.split(":");
  const bps = Number(bpsText);
  if (!address || !Number.isInteger(bps)) {
    usageError(`invalid recipient entry "${entry}", expected <address>:<bps>[:<label>]`);
  }
  return { address, bps, label: label ?? null };
});

try {
  const totalStroops = parseXlm(amount);
  const allocations = allocate(totalStroops, recipients);
  console.log(`Split of ${amount} XLM (${totalStroops} stroops):`);
  for (const a of allocations) {
    const name = a.label ? `${a.label} ` : "";
    console.log(`  ${name}${a.address}  ${a.bps} bps  ${a.xlm} XLM  (${a.stroops} stroops)`);
  }
  const sum = allocations.reduce((s, a) => s + a.stroops, 0n);
  console.log(`Total allocated: ${sum} stroops (exact: ${sum === totalStroops})`);
  console.log(`Receipt memo: ${receiptMemo(totalStroops, allocations)}`);
} catch (error) {
  usageError(error.message);
}
