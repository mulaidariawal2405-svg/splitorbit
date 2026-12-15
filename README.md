# SplitOrbit

Atomic revenue-split payments on Stellar. One payment is divided among many
recipients inside a **single Stellar transaction**, so the split either
lands completely or not at all. Allocations are basis points, rounded with
the largest-remainder method in integer stroops, so the parts always sum to
the whole exactly, down to the last stroop (0.0000001 XLM).

Built for Stellar Hacks: Full Orbit. Live on Stellar testnet, with the
transaction proof below and a one-command demo anyone can rerun.

## The problem

Creators, freelancers, and small teams split revenue constantly: a video's
income between creator, editor, and producer; a client payment between the
people who did the work; tips between band members. Doing that with
ordinary transfers is fragile:

- Each transfer is separate, so a failure halfway leaves some people paid
  and others not, with no clean way to retry without double-paying.
- Percentage math in floating point loses or invents dust, and the
  arguments start over amounts nobody can reconcile.
- There is no single receipt that proves the whole split happened as
  agreed. Everyone has to trust screenshots.

## The solution

Stellar transactions can carry up to 100 operations and apply them
atomically. SplitOrbit uses that native property instead of deploying a
smart contract:

1. You describe the split in basis points (5000 = 50%, 3000 = 30%, and so
   on, summing to exactly 10000).
2. SplitOrbit converts the total to stroops and allocates with
   largest-remainder rounding in `BigInt` arithmetic. No floating point
   ever touches money. Leftover stroops go to the shares with the largest
   fractional remainders, with deterministic tie-breaking, so the same
   inputs produce the same split on any machine.
3. All recipient payments go into one transaction, signed once. The
   network applies every operation or none of them. A partial split is
   impossible by construction.
4. The transaction memo carries a receipt id, `SplitOrbit:<hash>`, derived
   from the total and each recipient address and amount. Anyone can
   recompute it from Horizon data alone and confirm the recorded payments
   match the receipt.
5. The source account pays the network fee on top of the split total, so
   recipients collectively receive exactly the agreed amount.

Why no Soroban contract? Because the hard part, atomicity, is already a
protocol guarantee. A contract would add deployment cost, audit surface,
and failure modes to reimplement what multi-operation transactions do
natively, at a fee of 100 stroops per recipient. SplitOrbit is deliberately
the smallest thing that is actually correct. The roadmap below covers where
a contract does earn its place.

## How it works

```
split plan (bps)          allocation (stroops)        one transaction
-----------------         --------------------        -------------------------
Creator   5000 bps   ->   38,888,889 stroops     ->   payment op 1
Editor    3000 bps   ->   23,333,333 stroops     ->   payment op 2
Producer  2000 bps   ->   15,555,555 stroops     ->   payment op 3
total 7.7777777 XLM       sum = 77,777,777 exact      memo: SplitOrbit:<hash>
```

The example total, 7.7777777 XLM, is chosen because it does not divide
evenly at 50/30/20. The fractional remainders are 0.5, 0.1, and 0.4 of a
stroop, so the Creator share receives the one leftover stroop. That is the
rounding rule working exactly as specified, and the unit tests pin it down.

Validation happens before anything is signed:

- Basis points must be integers from 1 to 10000 and sum to exactly 10000.
- Recipient addresses must be valid Stellar public keys, including the
  StrKey checksum, and duplicates are rejected.
- The total must be positive and large enough that every recipient
  receives at least one stroop. A split that would pay someone zero is
  rejected with a clear error instead of failing on-chain.
- At most 100 recipients, the Stellar per-transaction operation limit.
- Amounts with more than 7 decimal places are rejected, because Stellar
  cannot represent them.

## Architecture

| File | Role |
| --- | --- |
| `src/split.js` | Dependency-free core: StrKey validation, XLM parsing and formatting, basis-point allocation with largest-remainder rounding, receipt memo derivation. |
| `src/stellar.js` | Stellar plumbing: Friendbot funding, building and submitting the atomic multi-operation transaction, reading results back from Horizon. Includes retry logic for transient Horizon failures, and safe resubmission of the identical signed envelope if a submit response is lost. |
| `src/demo.js` | End-to-end testnet demo with fresh throwaway accounts, balance-delta verification, Horizon verification, and evidence generation. |
| `src/cli.js` | Offline allocation calculator. Preview an exact split, no keys involved. |
| `src/verify.js` | Independent verifier. Recomputes the receipt from Horizon data for any SplitOrbit transaction hash. |
| `test/split.test.js` | Unit tests for rounding, validation, parsing, and receipt derivation. |

## How to run

Requirements: Node.js 18 or newer. No account, no API key, no real money.
The demo runs entirely on Stellar testnet with Friendbot-funded throwaway
accounts whose secret keys exist only in process memory.

```bash
npm install
npm test        # unit tests
npm run demo    # live testnet split, verified two ways, writes DEMO_EVIDENCE.md
```

Preview a split offline:

```bash
npm run split -- --amount 7.7777777 \
  --to G...:5000:Creator,G...:3000:Editor,G...:2000:Producer
```

Verify any SplitOrbit transaction from Horizon data alone:

```bash
npm run verify -- <transaction-hash>
```

## Testnet proof

A real split already ran on Stellar testnet on 15 December 2026: one atomic
transaction paying three recipients 7.7777777 XLM in total at 50/30/20
basis-point shares (3.8888889, 2.3333333, and 1.5555555 XLM), memo
`SplitOrbit:9384dd3273d5d92e`, ledger 6257367.

- Transaction: `d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985`
- Explorer: https://stellar.expert/explorer/testnet/tx/d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985
- Horizon: https://horizon-testnet.stellar.org/transactions/d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985
- Recheck it yourself: `npm run verify -- d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985`
- Full record: [DEMO_EVIDENCE.md](DEMO_EVIDENCE.md)

`npm run demo` reruns the whole flow with fresh Friendbot-funded accounts,
then two independent checks (recipient balance deltas and the payment
operations Horizon recorded), and writes a fresh `DEMO_EVIDENCE.md`.

The proof is reproducible rather than a one-off screenshot: every demo run
creates fresh accounts and a fresh transaction and regenerates the evidence
file, and `npm run verify -- <hash>` rechecks any recorded split from
Horizon data alone, including recomputing the receipt memo.

## Honest limitations

- **Testnet demo, native XLM only.** The allocation core is asset-agnostic
  (it works in integer minor units), but the transaction builder currently
  sends native XLM. Issued assets such as USDC need trustline checks per
  recipient before submission, which is roadmap work, not done yet.
- **Recipients must already have accounts.** A payment operation cannot
  create an account. Supporting brand-new recipients means mixing
  create-account operations (minimum 1 XLM each) into the transaction,
  which changes the split semantics for small amounts and needs a product
  decision, not just code.
- **100 recipients maximum** per split, set by the Stellar operation
  limit. Larger splits would need several transactions and would lose
  single-transaction atomicity.
- **Push payments only.** The payer initiates and signs. Recurring splits,
  pull payments, and splits triggered by incoming funds need a Soroban
  contract or a standing service.
- **No user interface yet.** The deliverable is the verified core, CLI,
  demo, and verifier. A web front end is the obvious next layer.

## Roadmap

1. Issued-asset support (USDC first) with per-recipient trustline prechecks
   that fail before signing, with the exact recipient named.
2. Recipient onboarding: optional create-account operations for new
   recipients, with the minimum-balance cost shown in the preview.
3. SEP-7 transaction URIs, so a split can be shared as a link or QR code
   and signed in the payer's own wallet.
4. A Soroban split contract for recurring and pull-based splits, where a
   contract genuinely adds capability over native operations.
5. Web UI on top of the same core, then a mainnet release after review.

## License

MIT. See [LICENSE](LICENSE).
