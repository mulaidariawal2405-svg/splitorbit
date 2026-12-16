// SplitOrbit allocation calculator and unsigned-transaction builder.
//
// Preview an exact split offline, or build the unsigned transaction
// envelope (plus a SEP-7 link) for the payer to review and sign in their
// own wallet. This command never touches a secret key.
//
// Usage:
//   npm run split -- --amount 7.7777777 \
//     --to G...:5000:Creator,G...:3000:Editor,G...:2000:Producer
//   npm run split -- --plan plan.json --json
//   npm run split -- --plan plan.json --source G... --xdr
//
// A plan file is JSON:
//   { "amount": "100", "asset": "USDC:G...",
//     "recipients": [{ "address": "G...", "bps": 5000, "label": "Creator" }] }
// Omit "asset" for native XLM.

import { readFileSync } from "node:fs";
import { allocate, parseAssetSpec, parseXlm, receiptMemo } from "./split.js";
import {
  accountSequence,
  buildUnsignedSplit,
  preflightSplit,
  sep7TxUri,
  testnetServer,
} from "./stellar.js";

function usageError(message) {
  console.error(`Error: ${message}\n`);
  console.error(
    "Usage: npm run split -- (--amount <amount> --to <address>:<bps>[:<label>][,...] | --plan <file.json>) [--asset native|CODE:ISSUER] [--json] [--source <address> --xdr]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const opts = { json: false, xdr: false };
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--amount") opts.amount = args[++i];
  else if (arg === "--to") opts.to = args[++i];
  else if (arg === "--asset") opts.asset = args[++i];
  else if (arg === "--plan") opts.plan = args[++i];
  else if (arg === "--source") opts.source = args[++i];
  else if (arg === "--json") opts.json = true;
  else if (arg === "--xdr") opts.xdr = true;
  else usageError(`unknown argument: ${arg}`);
}

let amount = opts.amount;
let assetSpec = opts.asset;
let recipients;
if (opts.plan) {
  let plan;
  try {
    plan = JSON.parse(readFileSync(opts.plan, "utf8"));
  } catch (error) {
    usageError(`cannot read plan file ${opts.plan}: ${error.message}`);
  }
  amount = amount ?? plan.amount;
  assetSpec = assetSpec ?? plan.asset;
  recipients = plan.recipients;
  if (!Array.isArray(recipients)) usageError("plan file needs a recipients array");
} else {
  if (!opts.to) usageError("--to is required without --plan");
  recipients = opts.to.split(",").map((entry) => {
    const [address, bpsText, label] = entry.split(":");
    const bps = Number(bpsText);
    if (!address || !Number.isInteger(bps)) {
      usageError(`invalid recipient entry "${entry}", expected <address>:<bps>[:<label>]`);
    }
    return { address, bps, label: label ?? null };
  });
}
if (!amount) usageError("--amount is required");
if (opts.xdr && !opts.source) usageError("--xdr needs --source <payer address>");

try {
  const asset = parseAssetSpec(assetSpec);
  const totalStroops = parseXlm(String(amount));
  const allocations = allocate(totalStroops, recipients);
  const memo = receiptMemo(totalStroops, allocations, asset.id);
  const sum = allocations.reduce((s, a) => s + a.stroops, 0n);

  let envelope = null;
  let problems = null;
  if (opts.xdr) {
    const server = testnetServer();
    problems = await preflightSplit({
      server,
      sourceAddress: opts.source,
      totalStroops,
      allocations,
      asset,
    });
    const sequence = await accountSequence(server, opts.source);
    envelope = buildUnsignedSplit({
      sourceAddress: opts.source,
      sequence,
      totalStroops,
      allocations,
      asset,
    });
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          asset: asset.id,
          total: String(amount),
          totalStroops: totalStroops.toString(),
          allocatedStroops: sum.toString(),
          exact: sum === totalStroops,
          receiptMemo: memo,
          allocations: allocations.map((a) => ({
            address: a.address,
            label: a.label,
            bps: a.bps,
            amount: a.xlm,
            stroops: a.stroops.toString(),
          })),
          ...(envelope
            ? {
                unsignedXdr: envelope.xdr,
                transactionHash: envelope.hash,
                feeStroops: envelope.feeStroops.toString(),
                sep7Uri: sep7TxUri(envelope.xdr, { message: "SplitOrbit split" }),
                preflightProblems: problems,
              }
            : {}),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`Split of ${amount} ${asset.code} (${totalStroops} minor units):`);
    for (const a of allocations) {
      const name = a.label ? `${a.label} ` : "";
      console.log(`  ${name}${a.address}  ${a.bps} bps  ${a.xlm} ${asset.code}  (${a.stroops} minor units)`);
    }
    console.log(`Total allocated: ${sum} minor units (exact: ${sum === totalStroops})`);
    console.log(`Receipt memo: ${memo}`);
    if (envelope) {
      if (problems.length > 0) {
        console.log("\nPreflight problems, fix these before signing:");
        for (const problem of problems) console.log(`  - ${problem}`);
      } else {
        console.log("\nPreflight: source, recipients, and trustlines all check out.");
      }
      console.log(`\nUnsigned transaction XDR (sign in the payer wallet):\n${envelope.xdr}`);
      console.log(`\nSEP-7 link:\n${sep7TxUri(envelope.xdr, { message: "SplitOrbit split" })}`);
    }
  }
  if (problems && problems.length > 0) process.exit(1);
} catch (error) {
  usageError(error.message);
}
