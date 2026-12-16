// Stellar testnet plumbing for SplitOrbit: Friendbot funding, building the
// atomic multi-operation split transaction, and reading results back from
// Horizon for independent verification.

import {
  Account,
  Asset,
  BASE_FEE,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { parseAssetSpec, parseXlm, receiptMemo } from "./split.js";

export const HORIZON_TESTNET_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const NETWORK_PASSPHRASE = Networks.TESTNET;

export function testnetServer() {
  return new FetchHorizonServer(HORIZON_TESTNET_URL);
}

/**
 * Minimal Horizon client over the global fetch API.
 *
 * The SDK's bundled Horizon transport does not honor proxy environment
 * variables, so in proxied environments (CI runners, sandboxes, corporate
 * networks) every call hangs while plain fetch works. This client covers
 * exactly the calls SplitOrbit makes, with real request timeouts, and
 * returns the same shapes the rest of the code already consumes. Errors
 * carry response.status and response.data, matching the SDK convention the
 * retry logic checks.
 */
export class FetchHorizonServer {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async #request(path, options = {}) {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      signal: AbortSignal.timeout(30_000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(`Horizon HTTP ${response.status} for ${path}`);
      error.response = { status: response.status, data };
      throw error;
    }
    return data;
  }

  async loadAccount(address) {
    const data = await this.#request(`/accounts/${encodeURIComponent(address)}`);
    return new HorizonAccount(data);
  }

  async submitTransaction(transaction) {
    const body = new URLSearchParams({ tx: transaction.toXDR() });
    return this.#request("/transactions", { method: "POST", body });
  }

  transactions() {
    const server = this;
    return {
      transaction(hash) {
        return {
          call: () => server.#request(`/transactions/${encodeURIComponent(hash)}`),
        };
      },
    };
  }

  operations() {
    const server = this;
    return {
      forTransaction(hash) {
        return {
          limit() {
            return {
              call: async () => {
                const data = await server.#request(
                  `/transactions/${encodeURIComponent(hash)}/operations?limit=100`,
                );
                return { records: data._embedded?.records ?? [] };
              },
            };
          },
        };
      },
    };
  }
}

/** Account shape TransactionBuilder expects, backed by Horizon JSON. */
class HorizonAccount {
  constructor(data) {
    this.account_id = data.account_id;
    this.balances = data.balances;
    this.sequence = data.sequence;
  }

  accountId() {
    return this.account_id;
  }

  sequenceNumber() {
    return this.sequence;
  }

  incrementSequenceNumber() {
    this.sequence = (BigInt(this.sequence) + 1n).toString();
  }
}

export function explorerTxUrl(hash) {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

export function horizonTxUrl(hash) {
  return `${HORIZON_TESTNET_URL}/transactions/${hash}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry a Horizon read on transient network failures (socket hang-ups and
 * 5xx responses happen on the public testnet endpoint). Client errors such
 * as 404 are not retried here; callers that poll for new accounts handle
 * those themselves.
 */
/**
 * Bound a promise in time. The SDK's Horizon GETs have no request timeout,
 * and a hung socket otherwise stalls the caller forever. The losing
 * promise keeps running in the background, which is safe here: reads are
 * idempotent, and transaction resubmission reuses the identical envelope.
 */
function withTimeout(label, promise, ms) {
  promise.catch(() => {});
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function withRetry(label, fn, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await withTimeout(label, fn(), 20_000);
    } catch (error) {
      const status = error?.response?.status;
      if (status && status < 500) throw error;
      lastError = error;
      if (attempt < attempts) await sleep(1500 * attempt);
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${lastError.message}`);
}

async function loadAccount(server, address) {
  return withRetry(`loadAccount ${address}`, () => server.loadAccount(address));
}

/** Fund a fresh testnet account through Friendbot, with a few retries. */
export async function fundWithFriendbot(address, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(
        `${FRIENDBOT_URL}/?addr=${encodeURIComponent(address)}`,
        { signal: AbortSignal.timeout(30_000) },
      );
      if (response.ok) return;
      const body = await response.text();
      lastError = new Error(`Friendbot HTTP ${response.status}: ${body.slice(0, 200)}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await sleep(2000 * attempt);
  }
  throw new Error(`Friendbot funding failed for ${address}: ${lastError.message}`);
}

/** Poll Horizon until the account is visible (funding can lag a ledger). */
export async function waitForAccount(server, address, attempts = 15) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await loadAccount(server, address);
    } catch (error) {
      if (error?.response?.status !== 404 || attempt === attempts) throw error;
      await sleep(2000);
    }
  }
  throw new Error(`account ${address} never appeared on Horizon`);
}

/** Native XLM balance of an account, in stroops. */
export async function nativeBalanceStroops(server, address) {
  return assetBalanceStroops(server, address, "native");
}

/** SDK Asset object for an asset spec string or parsed asset. */
export function assetFromSpec(spec) {
  const asset = typeof spec === "string" || spec == null ? parseAssetSpec(spec) : spec;
  return asset.type === "native" ? Asset.native() : new Asset(asset.code, asset.issuer);
}

/**
 * Balance of one asset on an account, in minor units (stroops for XLM).
 * Returns null when the account has no trustline for an issued asset, which
 * is exactly the state preflight needs to distinguish from a zero balance.
 */
export async function assetBalanceStroops(server, address, spec) {
  const asset = typeof spec === "string" || spec == null ? parseAssetSpec(spec) : spec;
  const account = await loadAccount(server, address);
  const balance = account.balances.find((b) =>
    asset.type === "native"
      ? b.asset_type === "native"
      : b.asset_code === asset.code && b.asset_issuer === asset.issuer,
  );
  if (!balance) return null;
  return parseXlm(balance.balance);
}

/**
 * Check a split against live Horizon state before anything is signed.
 * Catches the failures that would otherwise burn a fee on a transaction the
 * network rejects as a whole: a recipient account that does not exist yet,
 * a missing trustline for an issued asset, and a source balance that cannot
 * cover the split plus the network fee. Returns a list of human-readable
 * problems, empty when the split is safe to submit. The exact recipient is
 * named in every problem, so the payer knows who to fix.
 */
export async function preflightSplit({ server, sourceAddress, totalStroops, allocations, asset: spec }) {
  const asset = typeof spec === "string" || spec == null ? parseAssetSpec(spec) : spec;
  const problems = [];
  const feeStroops = BigInt(BASE_FEE) * BigInt(allocations.length);

  let source;
  try {
    source = await loadAccount(server, sourceAddress);
  } catch (error) {
    if (error?.response?.status === 404) {
      return [`source account ${sourceAddress} does not exist on this network`];
    }
    throw error;
  }
  const sourceBalance = source.balances.find((b) =>
    asset.type === "native"
      ? b.asset_type === "native"
      : b.asset_code === asset.code && b.asset_issuer === asset.issuer,
  );
  if (!sourceBalance) {
    problems.push(
      `source account has no trustline for ${asset.id}, so it cannot hold or send it`,
    );
  } else if (parseXlm(sourceBalance.balance) < totalStroops) {
    problems.push(
      `source balance ${sourceBalance.balance} ${asset.code} is below the split total`,
    );
  } else if (
    asset.type === "native" &&
    parseXlm(sourceBalance.balance) < totalStroops + feeStroops
  ) {
    problems.push("source balance cannot cover the split total plus the network fee");
  }
  if (asset.type !== "native") {
    const native = source.balances.find((b) => b.asset_type === "native");
    if (!native || parseXlm(native.balance) < feeStroops) {
      problems.push("source account cannot cover the network fee in XLM");
    }
  }

  for (const allocation of allocations) {
    const who = allocation.label
      ? `${allocation.label} (${allocation.address})`
      : allocation.address;
    let account;
    try {
      account = await loadAccount(server, allocation.address);
    } catch (error) {
      if (error?.response?.status === 404) {
        problems.push(
          `recipient ${who} has no account on this network yet; a payment cannot create one`,
        );
        continue;
      }
      throw error;
    }
    if (asset.type !== "native") {
      const trustline = account.balances.find(
        (b) => b.asset_code === asset.code && b.asset_issuer === asset.issuer,
      );
      if (!trustline) {
        problems.push(`recipient ${who} has no trustline for ${asset.id}`);
      } else if (trustline.is_authorized === false) {
        problems.push(`recipient ${who} trustline for ${asset.id} is not authorized`);
      }
    }
  }
  return problems;
}

/**
 * Build and sign the split as ONE Stellar transaction with one payment
 * operation per recipient. Stellar applies a transaction's
 * operations atomically: either every recipient is paid, or nobody is and
 * only the fee is charged. There is no partial-split state.
 *
 * The source account pays the network fee on top of the split total, so
 * recipients collectively receive exactly `totalStroops`.
 */
export async function buildSplitTransaction({
  server,
  sourceKeypair,
  totalStroops,
  allocations,
  asset: spec,
  timeoutSeconds = 180,
}) {
  const source = await waitForAccount(server, sourceKeypair.publicKey());
  const transaction = buildSplitFromAccount({
    sourceAccount: source,
    totalStroops,
    allocations,
    asset: spec,
    timeoutSeconds,
  });
  transaction.sign(sourceKeypair);
  return {
    transaction,
    memo: receiptMemo(totalStroops, allocations, parseAssetSpec(spec).id),
    hash: transaction.hash().toString("hex"),
  };
}

function buildSplitFromAccount({ sourceAccount, totalStroops, allocations, asset: spec, timeoutSeconds = 180 }) {
  const asset = parseAssetSpec(spec);
  const memo = receiptMemo(totalStroops, allocations, asset.id);
  const builder = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  for (const allocation of allocations) {
    builder.addOperation(
      Operation.payment({
        destination: allocation.address,
        asset: assetFromSpec(asset),
        amount: allocation.xlm,
      }),
    );
  }
  return builder.addMemo(Memo.text(memo)).setTimeout(timeoutSeconds).build();
}

/**
 * Build the split as an UNSIGNED transaction envelope. The payer reviews and
 * signs it in their own wallet, so SplitOrbit never needs a secret key for
 * a real payment. `sequence` is the source account's current sequence number
 * from Horizon; the transaction consumes sequence + 1 when submitted.
 */
export function buildUnsignedSplit({ sourceAddress, sequence, totalStroops, allocations, asset: spec, timeoutSeconds = 180 }) {
  const asset = parseAssetSpec(spec);
  const transaction = buildSplitFromAccount({
    sourceAccount: new Account(sourceAddress, String(sequence)),
    totalStroops,
    allocations,
    asset,
    timeoutSeconds,
  });
  return {
    xdr: transaction.toXDR(),
    memo: receiptMemo(totalStroops, allocations, asset.id),
    hash: transaction.hash().toString("hex"),
    feeStroops: BigInt(BASE_FEE) * BigInt(allocations.length),
  };
}

/**
 * SEP-7 transaction URI for an unsigned split envelope. A wallet that
 * handles web+stellar links opens it, shows the payer exactly what will be
 * paid, and signs only after the payer approves.
 */
export function sep7TxUri(xdr, { networkPassphrase = NETWORK_PASSPHRASE, message } = {}) {
  const params = new URLSearchParams({ xdr, network_passphrase: networkPassphrase });
  if (message) params.set("msg", message.slice(0, 300));
  return `web+stellar:tx?${params.toString()}`;
}

/** Open a trustline for an issued asset, signed by the account itself. */
export async function openTrustline({ server, keypair, asset: spec }) {
  const account = await waitForAccount(server, keypair.publicKey());
  const transaction = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.changeTrust({ asset: assetFromSpec(spec) }))
    .setTimeout(180)
    .build();
  transaction.sign(keypair);
  const result = await withTimeout(
    "submitTransaction",
    server.submitTransaction(transaction, { skipMemoRequiredCheck: true }),
    70_000,
  );
  return { hash: result.hash, ledger: result.ledger };
}

export async function submitSplit({ server, sourceKeypair, totalStroops, allocations, asset: spec }) {
  const { transaction, memo, hash } = await buildSplitTransaction({
    server,
    sourceKeypair,
    totalStroops,
    allocations,
    asset: spec,
  });

  // A network failure during submission is ambiguous: the transaction may
  // already have landed. Resubmitting the identical signed envelope is
  // safe, because it carries the same hash and sequence number, so the
  // network can never apply it twice. If a resubmit reports the sequence
  // as already used, check Horizon for the hash before giving up.
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      // skipMemoRequiredCheck: the SDK otherwise loads every destination
      // account before submitting, over the same timeout-free GET path.
      // SplitOrbit always sets a receipt memo, so the check has nothing
      // to warn about here.
      const result = await withTimeout(
        "submitTransaction",
        server.submitTransaction(transaction, { skipMemoRequiredCheck: true }),
        70_000,
      );
      return { hash: result.hash, ledger: result.ledger, memo };
    } catch (error) {
      lastError = error;
      const status = error?.response?.status;
      if (status && status < 500) {
        const recorded = await findTransaction(server, hash);
        if (recorded?.successful) {
          return { hash, ledger: (recorded.ledger_attr ?? recorded.ledger), memo };
        }
        throw error;
      }
      if (attempt < 4) await sleep(2000 * attempt);
    }
  }
  const recorded = await findTransaction(server, hash);
  if (recorded?.successful) {
    return { hash, ledger: (recorded.ledger_attr ?? recorded.ledger), memo };
  }
  throw new Error(`submitTransaction failed after retries: ${lastError.message}`);
}

/** Current sequence number of an account, for building unsigned envelopes. */
export async function accountSequence(server, address) {
  const account = await loadAccount(server, address);
  return account.sequenceNumber();
}

async function findTransaction(server, hash) {
  try {
    return await withRetry("fetch transaction", () =>
      server.transactions().transaction(hash).call(),
    );
  } catch (error) {
    if (error?.response?.status === 404) return null;
    throw error;
  }
}

/**
 * Read a transaction and its payment operations back from Horizon. This is
 * the independent check: it trusts nothing from the submitting process,
 * only what the network recorded.
 */
export async function fetchSplitFromHorizon(server, hash) {
  const transaction = await withRetry("fetch transaction", () =>
    server.transactions().transaction(hash).call(),
  );
  const operations = await withRetry("fetch operations", () =>
    server.operations().forTransaction(hash).limit(100).call(),
  );
  const payments = operations.records
    .filter((op) => op.type === "payment")
    .map((op) => ({
      from: op.from,
      to: op.to,
      assetType: op.asset_type,
      assetCode: op.asset_type === "native" ? "XLM" : op.asset_code,
      assetIssuer: op.asset_type === "native" ? null : op.asset_issuer,
      assetId:
        op.asset_type === "native" ? "native" : `${op.asset_code}:${op.asset_issuer}`,
      amount: op.amount,
      stroops: parseXlm(op.amount),
    }));
  return {
    hash: transaction.hash,
    successful: transaction.successful,
    ledger: transaction.ledger_attr ?? transaction.ledger,
    memo: transaction.memo ?? null,
    operationCount: transaction.operation_count,
    feeChargedStroops: BigInt(transaction.fee_charged),
    payments,
  };
}
