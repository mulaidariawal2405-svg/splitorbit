// Stellar testnet plumbing for SplitOrbit: Friendbot funding, building the
// atomic multi-operation split transaction, and reading results back from
// Horizon for independent verification.

import {
  Asset,
  BASE_FEE,
  Horizon,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { parseXlm, receiptMemo } from "./split.js";

export const HORIZON_TESTNET_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const NETWORK_PASSPHRASE = Networks.TESTNET;

export function testnetServer() {
  return new Horizon.Server(HORIZON_TESTNET_URL);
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
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`${label} timed out after ${ms}ms`);
    }),
  ]);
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
  const account = await loadAccount(server, address);
  const native = account.balances.find((b) => b.asset_type === "native");
  if (!native) throw new Error(`account ${address} has no native balance`);
  return parseXlm(native.balance);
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
  timeoutSeconds = 180,
}) {
  const source = await waitForAccount(server, sourceKeypair.publicKey());
  const memo = receiptMemo(totalStroops, allocations);

  const builder = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  for (const allocation of allocations) {
    builder.addOperation(
      Operation.payment({
        destination: allocation.address,
        asset: Asset.native(),
        amount: allocation.xlm,
      }),
    );
  }
  const transaction = builder
    .addMemo(Memo.text(memo))
    .setTimeout(timeoutSeconds)
    .build();
  transaction.sign(sourceKeypair);
  return { transaction, memo, hash: transaction.hash().toString("hex") };
}

export async function submitSplit({ server, sourceKeypair, totalStroops, allocations }) {
  const { transaction, memo, hash } = await buildSplitTransaction({
    server,
    sourceKeypair,
    totalStroops,
    allocations,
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
          return { hash, ledger: recorded.ledger_attr, memo };
        }
        throw error;
      }
      if (attempt < 4) await sleep(2000 * attempt);
    }
  }
  const recorded = await findTransaction(server, hash);
  if (recorded?.successful) {
    return { hash, ledger: recorded.ledger_attr, memo };
  }
  throw new Error(`submitTransaction failed after retries: ${lastError.message}`);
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
      amount: op.amount,
      stroops: parseXlm(op.amount),
    }));
  return {
    hash: transaction.hash,
    successful: transaction.successful,
    ledger: transaction.ledger_attr,
    memo: transaction.memo ?? null,
    operationCount: transaction.operation_count,
    feeChargedStroops: BigInt(transaction.fee_charged),
    payments,
  };
}
