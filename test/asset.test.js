import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  allocate,
  parseAssetSpec,
  parseXlm,
  receiptMemo,
  SplitError,
} from "../src/split.js";
import {
  buildUnsignedSplit,
  NETWORK_PASSPHRASE,
  preflightSplit,
  sep7TxUri,
} from "../src/stellar.js";

const addr = () => Keypair.random().publicKey();

describe("parseAssetSpec", () => {
  test("native spellings all mean native XLM", () => {
    for (const spec of [undefined, null, "", "native", "XLM"]) {
      assert.deepEqual(parseAssetSpec(spec), {
        type: "native",
        code: "XLM",
        issuer: null,
        id: "native",
      });
    }
  });

  test("parses an issued asset", () => {
    const issuer = addr();
    assert.deepEqual(parseAssetSpec(`USDC:${issuer}`), {
      type: "issued",
      code: "USDC",
      issuer,
      id: `USDC:${issuer}`,
    });
    assert.equal(parseAssetSpec(`A1B2C3D4E5F6:${issuer}`).code, "A1B2C3D4E5F6");
  });

  test("rejects malformed specs", () => {
    const issuer = addr();
    for (const bad of [
      "USDC",
      `USDC:${issuer}:extra`,
      `: ${issuer}`,
      `TOOLONGCODE123:${issuer}`,
      `US DC:${issuer}`,
      "USDC:GINVALID",
      `:${issuer}`,
    ]) {
      assert.throws(() => parseAssetSpec(bad), SplitError, bad);
    }
    assert.throws(() => parseAssetSpec(42), SplitError);
  });
});

describe("receiptMemo with assets", () => {
  test("native receipt is unchanged from the original form", () => {
    const recipients = [5000, 3000, 2000].map((bps) => ({ address: addr(), bps }));
    const total = parseXlm("7.7777777");
    const allocations = allocate(total, recipients);
    assert.equal(
      receiptMemo(total, allocations),
      receiptMemo(total, allocations, "native"),
    );
  });

  test("issued-asset receipt commits to the asset", () => {
    const recipients = [5000, 5000].map((bps) => ({ address: addr(), bps }));
    const total = parseXlm("100");
    const allocations = allocate(total, recipients);
    const issuerA = addr();
    const issuerB = addr();
    const memoA = receiptMemo(total, allocations, `USDC:${issuerA}`);
    assert.notEqual(memoA, receiptMemo(total, allocations, `USDC:${issuerB}`));
    assert.notEqual(memoA, receiptMemo(total, allocations, "native"));
    assert.ok(Buffer.byteLength(memoA) <= 28);
  });
});

describe("unsigned split envelope and SEP-7", () => {
  test("builds an unsigned transaction with one payment per recipient", () => {
    const source = addr();
    const recipients = [
      { address: addr(), bps: 5000, label: "Creator" },
      { address: addr(), bps: 3000, label: "Editor" },
      { address: addr(), bps: 2000, label: "Producer" },
    ];
    const total = parseXlm("7.7777777");
    const allocations = allocate(total, recipients);
    const { xdr, memo, feeStroops } = buildUnsignedSplit({
      sourceAddress: source,
      sequence: "12345",
      totalStroops: total,
      allocations,
    });
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    assert.equal(tx.source, source);
    assert.equal(tx.sequence, "12346");
    assert.equal(tx.signatures.length, 0);
    assert.equal(tx.operations.length, 3);
    assert.equal(tx.memo.value.toString(), memo);
    assert.equal(feeStroops, 300n);
    assert.deepEqual(
      tx.operations.map((op) => op.amount),
      ["3.8888889", "2.3333333", "1.5555555"],
    );
    assert.ok(tx.operations.every((op) => op.asset.isNative()));
  });

  test("issued asset payments carry the asset code and issuer", () => {
    const issuer = addr();
    const recipients = [{ address: addr(), bps: 10000 }];
    const total = parseXlm("10");
    const { xdr } = buildUnsignedSplit({
      sourceAddress: addr(),
      sequence: "7",
      totalStroops: total,
      allocations: allocate(total, recipients),
      asset: `USDC:${issuer}`,
    });
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    assert.equal(tx.operations[0].asset.code, "USDC");
    assert.equal(tx.operations[0].asset.issuer, issuer);
  });

  test("SEP-7 URI carries the envelope and network passphrase", () => {
    const uri = sep7TxUri("AAAAexample", { message: "SplitOrbit split" });
    assert.ok(uri.startsWith("web+stellar:tx?"));
    const params = new URLSearchParams(uri.slice("web+stellar:tx?".length));
    assert.equal(params.get("xdr"), "AAAAexample");
    assert.equal(params.get("network_passphrase"), NETWORK_PASSPHRASE);
    assert.equal(params.get("msg"), "SplitOrbit split");
  });
});

// A fake Horizon server: loadAccount returns canned balances, or a 404
// shaped error for unknown accounts. Enough to pin preflight behavior
// without touching the network.
function fakeServer(accounts) {
  return {
    async loadAccount(address) {
      const balances = accounts[address];
      if (!balances) {
        const error = new Error("not found");
        error.response = { status: 404 };
        throw error;
      }
      return { balances };
    },
  };
}

const native = (balance) => ({ asset_type: "native", balance });
const issued = (code, issuer, balance, authorized = true) => ({
  asset_type: "credit_alphanum4",
  asset_code: code,
  asset_issuer: issuer,
  balance,
  is_authorized: authorized,
});

describe("preflightSplit", () => {
  test("passes a funded native split", async () => {
    const source = addr();
    const a = addr();
    const b = addr();
    const server = fakeServer({
      [source]: [native("100.0000000")],
      [a]: [native("1.0000000")],
      [b]: [native("1.0000000")],
    });
    const total = parseXlm("10");
    const problems = await preflightSplit({
      server,
      sourceAddress: source,
      totalStroops: total,
      allocations: allocate(total, [
        { address: a, bps: 5000 },
        { address: b, bps: 5000 },
      ]),
    });
    assert.deepEqual(problems, []);
  });

  test("names a recipient with no account and a missing trustline", async () => {
    const source = addr();
    const issuer = addr();
    const withTrustline = addr();
    const withoutTrustline = addr();
    const ghost = addr();
    const server = fakeServer({
      [source]: [native("5.0000000"), issued("USDC", issuer, "100.0000000")],
      [withTrustline]: [native("1.0000000"), issued("USDC", issuer, "0.0000000")],
      [withoutTrustline]: [native("1.0000000")],
    });
    const total = parseXlm("10");
    const problems = await preflightSplit({
      server,
      sourceAddress: source,
      totalStroops: total,
      allocations: allocate(total, [
        { address: withTrustline, bps: 4000, label: "Creator" },
        { address: withoutTrustline, bps: 3000, label: "Editor" },
        { address: ghost, bps: 3000, label: "Producer" },
      ]),
      asset: `USDC:${issuer}`,
    });
    assert.equal(problems.length, 2);
    assert.match(problems[0], /Editor/);
    assert.match(problems[0], /no trustline/);
    assert.match(problems[1], /Producer/);
    assert.match(problems[1], /no account/);
  });

  test("flags an underfunded source and a missing source account", async () => {
    const source = addr();
    const a = addr();
    const server = fakeServer({
      [source]: [native("1.0000000")],
      [a]: [native("1.0000000")],
    });
    const total = parseXlm("10");
    const allocations = allocate(total, [{ address: a, bps: 10000 }]);
    const problems = await preflightSplit({
      server,
      sourceAddress: source,
      totalStroops: total,
      allocations,
    });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /below the split total/);

    const missing = await preflightSplit({
      server,
      sourceAddress: addr(),
      totalStroops: total,
      allocations,
    });
    assert.equal(missing.length, 1);
    assert.match(missing[0], /source account/);
  });
});
