// SplitOrbit core: exact basis-point allocation of a Stellar payment.
//
// All money math is done in stroops (1 XLM = 10,000,000 stroops) with BigInt,
// so no floating point ever touches an amount. Rounding uses the
// largest-remainder method, which guarantees the allocations sum to the
// input total exactly, down to the last stroop.

import { createHash } from "node:crypto";

export const STROOPS_PER_XLM = 10_000_000n;
export const TOTAL_BPS = 10_000;
// Stellar transactions hold at most 100 operations, and each recipient is
// one payment operation, so a single atomic split caps at 100 recipients.
export const MAX_RECIPIENTS = 100;
// Stellar amounts are signed 64-bit stroop counts.
export const MAX_STROOPS = 9_223_372_036_854_775_807n;

export class SplitError extends Error {
  constructor(message) {
    super(message);
    this.name = "SplitError";
  }
}

// --- Stellar public key validation (StrKey, ed25519) -----------------------
// Implemented locally so the allocation core stays dependency-free. A StrKey
// is base32(version byte || 32-byte key || 2-byte CRC16-XMODEM checksum).
// The version byte for an ed25519 public key is 48 (6 << 3), which is why
// every account address starts with "G".

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of text) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function crc16Xmodem(buffer) {
  let crc = 0x0000;
  for (const byte of buffer) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function isValidStellarAddress(address) {
  if (typeof address !== "string" || address.length !== 56) return false;
  const decoded = base32Decode(address);
  if (!decoded || decoded.length !== 35) return false;
  if (decoded[0] !== 48) return false;
  const payload = decoded.subarray(0, 33);
  const checksum = decoded.readUInt16LE(33);
  return crc16Xmodem(payload) === checksum;
}

// --- Amount parsing and formatting -----------------------------------------

/**
 * Parse a decimal XLM string such as "7.7777777" into stroops (BigInt).
 * Rejects exponent notation, signs, and more than 7 decimal places, because
 * Stellar cannot represent anything finer than one stroop.
 */
export function parseXlm(amount) {
  if (typeof amount !== "string") {
    throw new SplitError(`amount must be a string, got ${typeof amount}`);
  }
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!match) {
    throw new SplitError(
      `invalid XLM amount "${amount}": use a plain decimal with at most 7 decimal places`,
    );
  }
  const whole = BigInt(match[1]) * STROOPS_PER_XLM;
  const fraction = BigInt((match[2] ?? "").padEnd(7, "0") || "0");
  const stroops = whole + fraction;
  if (stroops > MAX_STROOPS) {
    throw new SplitError(`amount "${amount}" exceeds the maximum Stellar amount`);
  }
  return stroops;
}

/** Format stroops (BigInt) as an exact 7-decimal XLM string. */
export function formatXlm(stroops) {
  if (typeof stroops !== "bigint" || stroops < 0n) {
    throw new SplitError("formatXlm expects a non-negative BigInt of stroops");
  }
  const whole = stroops / STROOPS_PER_XLM;
  const fraction = (stroops % STROOPS_PER_XLM).toString().padStart(7, "0");
  return `${whole}.${fraction}`;
}

// --- Assets ------------------------------------------------------------------
// A split can pay native XLM or any issued Stellar asset. Issued assets are
// named CODE:ISSUER, for example USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN.
// Amounts still use 7 decimal places, so the same stroop-exact allocation
// core applies unchanged. Recipients of an issued asset need a trustline,
// which the preflight in stellar.js checks before anything is signed.

export const NATIVE_ASSET_ID = "native";

/**
 * Parse an asset spec: "native" (or "XLM") for the native asset, or
 * "CODE:ISSUER" for an issued asset. Asset codes are 1 to 12 alphanumeric
 * characters, per Stellar rules. Returns { type, code, issuer, id } where
 * id is the canonical string used in receipts and JSON output.
 */
export function parseAssetSpec(spec) {
  if (spec && typeof spec === "object" && (spec.type === "native" || spec.type === "issued")) {
    // Already parsed; revalidate by round-tripping through the string form.
    return spec.type === "native"
      ? { type: "native", code: "XLM", issuer: null, id: NATIVE_ASSET_ID }
      : parseAssetSpec(`${spec.code}:${spec.issuer}`);
  }
  if (spec === undefined || spec === null || spec === "" || spec === "native" || spec === "XLM") {
    return { type: "native", code: "XLM", issuer: null, id: NATIVE_ASSET_ID };
  }
  if (typeof spec !== "string") {
    throw new SplitError(`asset spec must be a string, got ${typeof spec}`);
  }
  const parts = spec.split(":");
  if (parts.length !== 2) {
    throw new SplitError(
      `invalid asset "${spec}": use "native" or "CODE:ISSUER"`,
    );
  }
  const [code, issuer] = parts;
  if (!/^[A-Za-z0-9]{1,12}$/.test(code)) {
    throw new SplitError(
      `invalid asset code "${code}": 1 to 12 alphanumeric characters`,
    );
  }
  if (!isValidStellarAddress(issuer)) {
    throw new SplitError(`invalid asset issuer address: ${issuer}`);
  }
  return { type: "issued", code, issuer, id: `${code}:${issuer}` };
}

// --- Allocation --------------------------------------------------------------

/**
 * Split `totalStroops` across recipients by basis points.
 *
 * @param {bigint} totalStroops total to distribute, in stroops
 * @param {Array<{address: string, bps: number, label?: string}>} recipients
 * @param {{minTotalStroops?: bigint}} [options]
 * @returns {Array<{address: string, label: string|null, bps: number,
 *   stroops: bigint, xlm: string}>} allocations in input order, summing
 *   exactly to totalStroops.
 *
 * Rounding: each share starts at floor(total * bps / 10000). The leftover
 * stroops (always fewer than the recipient count) go one each to the shares
 * with the largest fractional remainders. Ties break toward the larger bps,
 * then toward the earlier recipient, so the result is fully deterministic:
 * the same inputs always produce the same split, on any machine.
 */
export function allocate(totalStroops, recipients, options = {}) {
  if (typeof totalStroops !== "bigint") {
    throw new SplitError("totalStroops must be a BigInt");
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new SplitError("at least one recipient is required");
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new SplitError(
      `at most ${MAX_RECIPIENTS} recipients fit in one atomic Stellar transaction, got ${recipients.length}`,
    );
  }
  const minTotal = options.minTotalStroops ?? BigInt(recipients.length);
  if (totalStroops <= 0n) {
    throw new SplitError("total amount must be greater than zero");
  }
  if (totalStroops < minTotal) {
    throw new SplitError(
      `total of ${totalStroops} stroops is below the minimum of ${minTotal} stroops for ${recipients.length} recipient(s)`,
    );
  }
  if (totalStroops > MAX_STROOPS) {
    throw new SplitError("total amount exceeds the maximum Stellar amount");
  }

  const seen = new Set();
  let bpsSum = 0;
  for (const [i, r] of recipients.entries()) {
    if (!r || typeof r !== "object") {
      throw new SplitError(`recipient ${i} must be an object with address and bps`);
    }
    if (!isValidStellarAddress(r.address)) {
      throw new SplitError(`recipient ${i} has an invalid Stellar address: ${r.address}`);
    }
    if (seen.has(r.address)) {
      throw new SplitError(`duplicate recipient address: ${r.address}`);
    }
    seen.add(r.address);
    if (!Number.isInteger(r.bps) || r.bps < 1 || r.bps > TOTAL_BPS) {
      throw new SplitError(
        `recipient ${i} bps must be an integer between 1 and ${TOTAL_BPS}, got ${r.bps}`,
      );
    }
    bpsSum += r.bps;
  }
  if (bpsSum !== TOTAL_BPS) {
    throw new SplitError(
      `basis points must sum to exactly ${TOTAL_BPS} (100%), got ${bpsSum}`,
    );
  }

  const shares = recipients.map((r, index) => {
    const numerator = totalStroops * BigInt(r.bps);
    return {
      index,
      address: r.address,
      label: r.label ?? null,
      bps: r.bps,
      stroops: numerator / BigInt(TOTAL_BPS),
      remainder: numerator % BigInt(TOTAL_BPS),
    };
  });

  let allocated = shares.reduce((sum, s) => sum + s.stroops, 0n);
  let leftover = totalStroops - allocated;

  const byRemainder = [...shares].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    if (a.bps !== b.bps) return b.bps - a.bps;
    return a.index - b.index;
  });
  for (const share of byRemainder) {
    if (leftover === 0n) break;
    share.stroops += 1n;
    leftover -= 1n;
  }

  allocated = shares.reduce((sum, s) => sum + s.stroops, 0n);
  if (allocated !== totalStroops) {
    // Unreachable by construction; kept as a hard invariant check because
    // money code should fail loudly rather than drift by a stroop.
    throw new SplitError(`internal error: allocated ${allocated} of ${totalStroops} stroops`);
  }

  for (const share of shares) {
    if (share.stroops === 0n) {
      throw new SplitError(
        `recipient ${share.address} (${share.bps} bps) would receive 0 stroops; ` +
          "increase the total amount or adjust the basis points",
      );
    }
  }

  return shares.map((s) => ({
    address: s.address,
    label: s.label,
    bps: s.bps,
    stroops: s.stroops,
    xlm: formatXlm(s.stroops),
  }));
}

/**
 * Deterministic receipt id for a split, derived only from its contents.
 * It commits to the total and to each recipient address and stroop amount,
 * all of which Horizon records, so anyone can recompute it from chain data
 * alone and compare it with the memo. Fits Stellar's 28-byte text memo
 * limit with room to spare.
 */
export function receiptMemo(totalStroops, allocations, assetId = NATIVE_ASSET_ID) {
  // Native receipts keep the original canonical form, so transactions made
  // before issued-asset support still verify. Issued-asset receipts also
  // commit to the asset, so a payment in a lookalike token with the same
  // amounts cannot pass as the agreed split.
  const canonical = [
    ...(assetId === NATIVE_ASSET_ID ? [] : [`asset:${assetId}`]),
    `total:${totalStroops}`,
    ...allocations.map((a) => `${a.address}:${a.stroops}`),
  ].join("|");
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return `SplitOrbit:${digest}`;
}
