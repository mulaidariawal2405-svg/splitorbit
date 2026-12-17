# SplitOrbit

Atomic revenue-split payments on Stellar. One payment is divided among many
recipients inside a **single Stellar transaction**, so the split either
lands completely or not at all. Allocations are basis points, rounded with
the largest-remainder method in integer stroops, so the parts always sum to
the whole exactly, down to the last stroop (0.0000001 XLM).

Built for Stellar Hacks: Full Orbit. Live on Stellar testnet, with the
transaction proof below and a one-command demo anyone can rerun. Splits
work in native XLM or any issued asset (the USDC-shaped path, with
trustline prechecks), and the payer can sign in their own wallet from an
unsigned XDR envelope or SEP-7 link, so SplitOrbit never needs a secret
key for a real payment.

Demo video: https://youtu.be/Flmmu8cd1Jo

DoraHacks BUIDL: https://dorahacks.io/build/55054

![SplitOrbit architecture](docs/architecture.svg)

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
   from the total and each recipient address and amount, plus the asset
   for issued-asset splits. Anyone can recompute it from Horizon data
   alone and confirm the recorded payments match the receipt, so a
   lookalike token with the same amounts cannot pass as the agreed split.
5. The source account pays the network fee on top of the split total, so
   recipients collectively receive exactly the agreed amount.
6. Before anything is signed, preflight checks live Horizon state: the
   source balance covers the total plus fee, every recipient account
   exists, and every recipient holds an authorized trustline for an
   issued asset. Problems name the exact recipient to fix, instead of
   burning a fee on a transaction the network would reject as a whole.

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
| `src/split.js` | Dependency-free core: StrKey validation, amount parsing and formatting, asset spec parsing, basis-point allocation with largest-remainder rounding, receipt memo derivation. |
| `src/stellar.js` | Stellar plumbing: a fetch-based Horizon client (works behind proxies, with real timeouts), Friendbot funding, preflight checks, building signed and unsigned split transactions, SEP-7 URIs, trustlines, and reading results back from Horizon. Includes retry logic and safe resubmission of the identical signed envelope if a submit response is lost. |
| `src/demo.js` | End-to-end testnet demo with fresh throwaway accounts: a native XLM split, then an issued-asset split with trustlines, both verified by balance deltas and Horizon records, with evidence generation. |
| `src/cli.js` | Allocation calculator and unsigned-transaction builder. Preview an exact split offline, from flags or a JSON plan file, with text or JSON output. With `--source --xdr` it preflights against Horizon and prints the unsigned envelope plus a SEP-7 link for wallet signing. No keys involved. |
| `src/verify.js` | Independent verifier. Recomputes the receipt from Horizon data for any SplitOrbit transaction hash, native or issued asset. |
| `test/split.test.js` | Unit tests for rounding, validation, parsing, and receipt derivation. |
| `test/asset.test.js` | Unit tests for asset specs, asset-committed receipts, unsigned envelopes, SEP-7 URIs, and preflight behavior. |
| `examples/plan.json` | A ready-to-run split plan for the CLI. |

## How to run

Requirements: Node.js 18 or newer. No account, no API key, no real money.
The demo runs entirely on Stellar testnet with Friendbot-funded throwaway
accounts whose secret keys exist only in process memory.

```bash
npm install
npm test        # 27 unit tests
npm run demo    # live testnet splits, native and issued asset, writes DEMO_EVIDENCE.md
```

Preview a split offline, from flags or a JSON plan file:

```bash
npm run split -- --amount 7.7777777 \
  --to G...:5000:Creator,G...:3000:Editor,G...:2000:Producer

npm run split -- --plan examples/plan.json --json
```

An issued asset is named `CODE:ISSUER`, for example
`--asset USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`.
Amounts keep 7 decimal places, so allocation stays exact in minor units.

Build the unsigned transaction for the payer to sign in their own wallet.
This preflights against Horizon first, then prints the XDR envelope and a
SEP-7 link. No secret key is involved:

```bash
npm run split -- --plan examples/plan.json --source G... --xdr
```

Verify any SplitOrbit transaction from Horizon data alone:

```bash
npm run verify -- <transaction-hash>
```

## Testnet proof

Two real splits ran on Stellar testnet on 16 December 2026, in one demo
run with fresh throwaway accounts.

Native XLM: one atomic transaction paying three recipients 7.7777777 XLM
in total at 50/30/20 basis-point shares (3.8888889, 2.3333333, and
1.5555555 XLM), memo `SplitOrbit:672c7d2d44862101`, ledger 6273180.

- Transaction: `35bf54a58962ea6b08c1ec39dd38e42692a916e556fa645e181628f034c84423`
- Explorer: https://stellar.expert/explorer/testnet/tx/35bf54a58962ea6b08c1ec39dd38e42692a916e556fa645e181628f034c84423
- Recheck it yourself: `npm run verify -- 35bf54a58962ea6b08c1ec39dd38e42692a916e556fa645e181628f034c84423`

Issued asset: the same run issued a SPLIT test asset, opened trustlines,
and split 99.9999999 SPLIT at 50/30/20 (49.9999999, 30.0000000, and
20.0000000 SPLIT) in one atomic transaction, memo
`SplitOrbit:f68bd7d0f3ead078`, ledger 6273187. This is the path an issued
asset such as USDC takes, with trustline preflight before signing.

- Transaction: `f626d3fd9a158cbad5c901594bd3dd93ffca45986380c4bcd8052f820c14eb26`
- Explorer: https://stellar.expert/explorer/testnet/tx/f626d3fd9a158cbad5c901594bd3dd93ffca45986380c4bcd8052f820c14eb26
- Recheck it yourself: `npm run verify -- f626d3fd9a158cbad5c901594bd3dd93ffca45986380c4bcd8052f820c14eb26`
- Full record: [DEMO_EVIDENCE.md](DEMO_EVIDENCE.md)

The first proof from 15 December 2026 still verifies too:
`npm run verify -- d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985`
(ledger 6257367, memo `SplitOrbit:9384dd3273d5d92e`).

`npm run demo` reruns the whole flow with fresh Friendbot-funded accounts,
preflight checks, then two independent checks per split (recipient
balance deltas and the payment operations Horizon recorded), and writes a
fresh `DEMO_EVIDENCE.md`.

The proof is reproducible rather than a one-off screenshot: every demo run
creates fresh accounts and fresh transactions and regenerates the
evidence file, and `npm run verify -- <hash>` rechecks any recorded split
from Horizon data alone, including recomputing the receipt memo.

## Honest limitations

- **Testnet only so far.** Native XLM and issued assets both work on
  testnet, proven above. Mainnet needs a network switch, a fee-market
  check under congestion, and review before real funds move. The demo
  issues its own SPLIT test asset; a mainnet USDC split uses the same code
  path with the real issuer, but that exact asset has not been run.
- **Recipients must already have accounts, and trustlines for issued
  assets.** A payment operation cannot create an account. Preflight names
  exactly who is missing what before signing. Supporting brand-new
  recipients means mixing create-account operations (minimum 1 XLM each)
  into the transaction, which changes the split semantics for small
  amounts and needs a product decision, not just code.
- **100 recipients maximum** per split, set by the Stellar operation
  limit. Larger splits would need several transactions and would lose
  single-transaction atomicity.
- **Push payments only.** The payer initiates and signs. Recurring splits,
  pull payments, and splits triggered by incoming funds need a Soroban
  contract or a standing service.
- **No user interface yet.** The deliverable is the verified core, CLI,
  demo, and verifier. A web front end is the obvious next layer.

## Roadmap

1. Recipient onboarding: optional create-account operations for new
   recipients, with the minimum-balance cost shown in the preview, and
   guided trustline setup for issued assets.
2. QR rendering of the SEP-7 link, so a split can be shared as a code the
   payer scans with their wallet.
3. A Soroban split contract for recurring and pull-based splits, where a
   contract genuinely adds capability over native operations.
4. Web UI on top of the same core, then a mainnet release after review.

## License

MIT. See [LICENSE](LICENSE).
