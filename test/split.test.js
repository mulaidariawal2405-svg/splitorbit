import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  allocate,
  formatXlm,
  isValidStellarAddress,
  parseXlm,
  receiptMemo,
  SplitError,
} from "../src/split.js";

const addr = () => Keypair.random().publicKey();
const plan = (bpsList) => bpsList.map((bps) => ({ address: addr(), bps }));

describe("address validation", () => {
  test("accepts real Stellar public keys", () => {
    for (let i = 0; i < 50; i++) {
      assert.equal(isValidStellarAddress(addr()), true);
    }
    assert.equal(
      isValidStellarAddress("GCFYHHPJKMUADT35CDXPJBV57MFO35M5JGKSRC44XTH7TXC7YDCGO6XF"),
      true,
    );
  });

  test("rejects corrupted, truncated, and non-address strings", () => {
    const good = addr();
    const corrupted = good.slice(0, 55) + (good[55] === "A" ? "B" : "A");
    assert.equal(isValidStellarAddress(corrupted), false);
    assert.equal(isValidStellarAddress(good.slice(0, 55)), false);
    assert.equal(isValidStellarAddress(good.toLowerCase()), false);
    assert.equal(isValidStellarAddress("not an address"), false);
    assert.equal(isValidStellarAddress(""), false);
    assert.equal(isValidStellarAddress(null), false);
    assert.equal(isValidStellarAddress(42), false);
  });
});

describe("parseXlm and formatXlm", () => {
  test("round-trips exact amounts", () => {
    for (const text of ["0.0000001", "1.0000000", "7.7777777", "10000.0000000"]) {
      assert.equal(formatXlm(parseXlm(text)), text);
    }
    assert.equal(parseXlm("1"), 10_000_000n);
    assert.equal(parseXlm("0.1"), 1_000_000n);
    assert.equal(formatXlm(1n), "0.0000001");
  });

  test("rejects amounts Stellar cannot represent", () => {
    for (const bad of ["0.00000001", "-1", "1e3", "1,5", "", "abc", "1.2.3", ".5"]) {
      assert.throws(() => parseXlm(bad), SplitError, bad);
    }
    assert.throws(() => parseXlm(1.5), SplitError);
  });
});

describe("allocate", () => {
  test("splits an even total exactly", () => {
    const allocations = allocate(parseXlm("100"), plan([5000, 3000, 2000]));
    assert.deepEqual(
      allocations.map((a) => a.xlm),
      ["50.0000000", "30.0000000", "20.0000000"],
    );
  });

  test("largest remainder places the final stroop deterministically", () => {
    // 77,777,777 stroops at 50/30/20 percent leaves fractional parts
    // .5, .1, and .4 of a stroop, so the 50 percent share gets the
    // leftover stroop.
    const allocations = allocate(parseXlm("7.7777777"), plan([5000, 3000, 2000]));
    assert.deepEqual(
      allocations.map((a) => a.stroops),
      [38_888_889n, 23_333_333n, 15_555_555n],
    );
  });

  test("ties break toward larger bps, then earlier recipient", () => {
    // 3 stroops at 50/25/25: floors 1/0/0, remainders 5000/7500/7500.
    // Two leftover stroops go to the two 25 percent shares.
    const allocations = allocate(3n, plan([5000, 2500, 2500]));
    assert.deepEqual(
      allocations.map((a) => a.stroops),
      [1n, 1n, 1n],
    );
    // 2 stroops at 50/50: equal remainders, earlier recipient wins.
    const pair = allocate(2n, plan([5000, 5000]));
    assert.deepEqual(
      pair.map((a) => a.stroops),
      [1n, 1n],
    );
    const odd = allocate(3n, plan([5000, 5000]));
    assert.deepEqual(
      odd.map((a) => a.stroops),
      [2n, 1n],
    );
  });

  test("allocations always sum to the total, stroop for stroop", () => {
    const bpsSets = [
      [10000],
      [5000, 5000],
      [3333, 3333, 3334],
      [1, 9999],
      [1234, 2345, 3456, 2965],
      [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
    ];
    const totals = [10_000n, 99_999n, 1_000_003n, 77_777_777n, 123_456_789_123n];
    for (const bps of bpsSets) {
      for (const total of totals) {
        const allocations = allocate(total, plan(bps));
        const sum = allocations.reduce((s, a) => s + a.stroops, 0n);
        assert.equal(sum, total, `bps=${bps} total=${total}`);
        for (const a of allocations) assert.ok(a.stroops >= 1n);
      }
    }
  });

  test("same inputs produce the same split every time", () => {
    const recipients = plan([3333, 3333, 3334]);
    const first = allocate(100_001n, recipients);
    const second = allocate(100_001n, recipients);
    assert.deepEqual(first, second);
  });

  test("rejects basis points that do not sum to 10000", () => {
    assert.throws(() => allocate(1_000_000n, plan([5000, 4000])), /sum to exactly 10000/);
    assert.throws(() => allocate(1_000_000n, plan([6000, 6000])), /sum to exactly 10000/);
  });

  test("rejects duplicate addresses", () => {
    const address = addr();
    assert.throws(
      () =>
        allocate(1_000_000n, [
          { address, bps: 5000 },
          { address, bps: 5000 },
        ]),
      /duplicate recipient/,
    );
  });

  test("rejects invalid addresses and invalid bps values", () => {
    assert.throws(
      () => allocate(1_000_000n, [{ address: "GINVALID", bps: 10000 }]),
      /invalid Stellar address/,
    );
    for (const bps of [0, -100, 33.33, "5000", NaN]) {
      assert.throws(
        () => allocate(1_000_000n, [{ address: addr(), bps }]),
        SplitError,
        String(bps),
      );
    }
  });

  test("rejects zero, negative, and below-minimum totals", () => {
    assert.throws(() => allocate(0n, plan([10000])), /greater than zero/);
    assert.throws(() => allocate(-5n, plan([10000])), /greater than zero/);
    assert.throws(() => allocate(2n, plan([3333, 3333, 3334])), /below the minimum/);
    assert.throws(
      () => allocate(999n, plan([10000]), { minTotalStroops: 1000n }),
      /below the minimum/,
    );
  });

  test("rejects a split where a recipient would receive zero stroops", () => {
    // 100 stroops, 1 bp share floors to 0 and loses the remainder race.
    assert.throws(() => allocate(100n, plan([9999, 1])), /0 stroops/);
  });

  test("rejects empty and oversized recipient lists", () => {
    assert.throws(() => allocate(1_000_000n, []), /at least one recipient/);
    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      address: addr(),
      bps: i === 0 ? 10000 - 100 : 1,
    }));
    assert.throws(() => allocate(1_000_000n, tooMany), /at most 100 recipients/);
  });
});

describe("receiptMemo", () => {
  test("is deterministic, content-sensitive, and fits the memo limit", () => {
    const recipients = plan([5000, 3000, 2000]);
    const total = parseXlm("7.7777777");
    const memo = receiptMemo(total, allocate(total, recipients));
    assert.equal(memo, receiptMemo(total, allocate(total, recipients)));
    assert.ok(Buffer.byteLength(memo) <= 28);
    const otherTotal = parseXlm("7.7777778");
    assert.notEqual(memo, receiptMemo(otherTotal, allocate(otherTotal, recipients)));
  });
});
