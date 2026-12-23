# options-pool

Sharded Bitcoin-settled options on **Bitcoin L1 UTXOs** (`OptionShard` + `FundingCoin`, via
`arkd` v0.9.29's `SubmitOnchainTx`) and **offchain Arkade VTXOs** (`OptionShardVtxo`, via
`SubmitTx` / `ArkadeTransactionBuilder` and `RegisterIntent` batch renewals), with no Arkade
Asset dependency.

See [docs/design.md](docs/design.md) for the L1 protocol specification, trust model, operational
requirements, and security invariants.

## Choosing a Contract

| Property | `OptionShard` (+ `FundingCoin`) | `OptionShardVtxo` |
| --- | --- | --- |
| **Settlement rail** | Bitcoin L1 UTXOs (`SubmitOnchainTx`) | Offchain Arkade VTXOs (`SubmitTx` + `RegisterIntent`) |
| **Confirmations** | 2-block BIP-68 wait on deposits, `merge`, `netBurn`, `settle`, and deposit-funded moves | 0 confirmations (instant offchain finality) |
| **Minimum shard size** | `100,000` sats (`MIN_MINT_SATS`) | `10,000` sats (`MIN_VTXO_MINT_SATS`) |
| **Outside funding (`fillSale`)** | Requires a `FundingCoin` deposit | Ordinary wallet VTXOs (`.fund(vtxos)`) |
| **Settlement fees & anchor** | TRUC v3 + 240-sat P2A anchor; self-paid fee capped at `maxSettleFeeSats <= 5,000` (5% max) or sponsored | Zero L1 fees, no P2A anchor; 100% of collateral paid to owners |
| **Batch renewals** | None (lives on L1; optional `refresh()` resets CSV clock) | Signed `reboard()` renews into fresh Arkade batches preserving packet `32` |
| **Shared invariants** | Same `SeriesPayoffs`, `DiaCsfs`, 128-byte packet `32`, post-expiry move lock, 2-of-2 guardian `emergencySweep` | Same `SeriesPayoffs`, `DiaCsfs`, 128-byte packet `32`, post-expiry move lock, 2-of-2 guardian `emergencySweep` |

## Trust Model and Limitations (Read First)

- **No unilateral owner exit (both contracts).** Every normal spend is co-signed by the Arkade
  operator (`arkd`). The two backup guardians can move funds together via `emergencySweep` once
  `emergencyDelaySeconds` (at least the operator's `boardingExitDelay` on L1, or
  `unilateralExitDelay` on VTXOs) elapses. Owners have no unilateral exit path of their own.
- **Post-expiry move lock (both contracts).** At or after `expiry`, all owner moves (`transfer`,
  `fillSale`, `split`, `merge`, `netBurn`, L1 `refresh`, and VTXO `reboard` registration) are
  refused by the contract so a losing side cannot loop moves to stall settlement or reset the
  guardians' clock; only agreed `burn`, `settle`, `settleFallback`, VTXO `reboard` deletion, and
  guardian `emergencySweep` remain open.
- **Dual-signed `split` & `merge` (both contracts).** Because each shard settles independently with
  a minimum payout threshold (`350` sats on L1; `331` sats / `> 330` offchain) and per-shard L1
  fees/anchors, changing shard size can change each holder's settlement payout. Both `split()` and
  `merge()` therefore require signatures from **both** Long and Short over a single digest with a
  `deadline`. Unilateral `transfer`, `fillSale`, and cross-counterparty `netBurn` remain
  single-owner / offline-counterparty operations (mint standardized lot sizes upfront for fungible
  partial liquidity).
- **Economic viability at mint.** Both SDKs refuse to mint or split any shard whose
  `maxLongPayoff(terms, sats)` cannot clear the settlement cutoff (`< 350` sats L1, `<= 330` sats
  VTXO), preventing unpayable tight spreads. Use `settlePayouts()` (L1) and `settleVtxoPayouts()`
  (offchain) for exact settlement previews.
- **Deadlines limit signing, not confirmation.** Deadlines on `fillSale`, `split`, `merge`, `burn`,
  and `netBurn` are checked by the emulator when `arkd` signs (`OP_CHECKTIME`), not by Bitcoin
  `nLockTime`. On L1, a transaction signed before its deadline can still confirm on Bitcoin
  afterward.
- **L1 deposits (`FundingCoin`) and 2-confirmation wait.** Because `arkd` signs an outpoint once
  and never signs a conflicting spend, L1 `OptionShard` spends accept only shards and `FundingCoin`
  deposits as outside money. Deposits wait 2 confirmations (BIP-68) before spending, as do both
  shards of `merge` and `netBurn`, and settlements (v3 cannot spend an unconfirmed v2 parent). Any
  deposit-funded spend also waits 2 confirmations on the shard by default so a cancelled mint cannot
  trap the deposit. Withdraw an unused deposit with
  `funding.withdraw(coin, sign).change(toScript).fee(feeSats)` after 2 confirmations. Because owner
  packet `33` is transaction-scoped, one L1 transaction may hold deposits of **one owner only**.
- **L1 pinning and transaction persistence.** Before expiry on L1, an owner can stack low-fee
  moves on a shard and delay the other side (up to Bitcoin Core's mempool limits), though this
  cannot change the settlement payout. Every L1 spend includes a 240-sat P2A anchor (`51024e73`)
  by default so either owner can CPFP-bump a stuck transaction without the operator; settlements
  run at version 3 (TRUC) with the anchor enforced by the contract. Apps must persist every signed
  L1 raw transaction hex: `arkd` returns only a txid from `SubmitOnchainTx` and never re-signs the
  same outpoint.
- **Offchain VTXO batch renewals (`OptionShardVtxo`).** Offchain VTXOs must be renewed before
  their Arkade batch expires by calling `reboard()` (signed by Long, Short, or either guardian;
  preserves exact script, collateral, and 128-byte packet `32` state on the new batch leaf).
  Because `arkd` controls the offchain tx graph, VTXO spends require no `FundingCoin`, no 2-block
  wait, and no L1 miner fees. Every offchain `arkTx` guard is covered by `scripts/check-guards.mjs`
  (`reboard()` intent proofs are verified live against `arkd` in `test/e2e/vtxo-option.test.ts`).

## How `OptionShard` (L1 UTXO) Works

Every series `(kind, strikeCents, limitCents, expiry, oraclePks, backupPks, maxSettleFeeSats, emergencyDelaySeconds)` derives one Taproot P2TR address (and one companion `FundingCoin` deposit address). Always construct via `await OptionShard.create(client, terms)` and `await FundingCoin.create(client, terms)` so `emergencyDelaySeconds` is checked against the operator's `boardingExitDelay`.

- **Minting:** Lock `Q >= 100,000` sats (`MIN_MINT_SATS`) into `OptionShard` using
  `shard.mintOutputs(Q, state)`, committing `(longPk, longProgram, shortPk, shortProgram)` in
  128-byte Extension packet `32`.
- **Transfer / Atomic Sell:** Either owner calls `transfer()` or signs an offchain `sellDigest`
  filled via `fillSale()` without the counterparty online.
- **Split / Merge:** Both owners co-sign one digest (with a `deadline`) to split a shard into two
  `>= 100,000`-sat viable shards (`split()`) or merge two identically owned shards (`merge()`).
- **Direct `burn` & Cross-Counterparty `netBurn`:**
  - `burn`: Both owners sign one joint digest (`burnDigest`, including a `deadline`) to close a
    shard without an oracle.
  - `netBurn`: A holder who is Long on Shard 0 `(MM, Bob, Q)` and Short on Shard 1
    `(Alice, MM, Q)` burns both offsetting legs in one tx (with a `deadline`) — producing a
    continuing shard `(Alice, Bob, Q)` and releasing `Q` sats immediately without Alice or Bob
    online.
- **Settlement (`settle` & `settleFallback`):**
  - At or after `expiry + 60`, anyone can call `settle()` with a DIA print and 2-of-3 oracle
    signatures.
  - At or after `expiry + 86400` (24 hours), anyone can call `settleFallback()` with all 3 oracle
    signatures on `fallbackFixingDigest(expiry, priceCents)`. The contract cannot know whether a
    DIA print exists: the 24 hours give the normal path time, and the oracles must sign a fallback
    fixing only when no DIA print exists.
  - Both paths require tx version `3` (TRUC) and one 240-sat P2A anchor (`51024e73`) directly after
    the payouts. In 1-input self-paid mode, total withheld sats (miner fee + 240-sat anchor) are
    capped at `maxSettleFeeSats` (`<= 5,000` sats) and `5%` of the shard, split proportionally
    between payouts. In 2-input sponsored mode (`.fund(deposit)`), both sides receive their full
    payoff (payouts `< 350` sats sweep to the other side in both modes).

## How `OptionShardVtxo` (Offchain VTXO) Works

`OptionShardVtxo` mirrors `OptionShard`'s payoff math, oracle quorum, and 128-byte packet `32`
owner state on native offchain Arkade VTXOs:

- **Minting:** Build an offchain mint transaction (`arkTx` + `checkpoints`) from ordinary wallet
  VTXOs with `shard.buildMintTx(coins, Q, state, changeScript)` for any viable `Q >= 10,000` sats
  (`MIN_VTXO_MINT_SATS`).
- **Moves (`transfer`, `fillSale`, `split`, `merge`, `burn`, `netBurn`):** Return an upstream
  `ArkadeTransactionBuilder` (`build()` / `send()`). `transfer`, `fillSale`, and `netBurn` work
  without offline counterparties; `split`, `merge`, and `burn` require both owners' signatures and
  a `deadline`. `fillSale()` chains `.fund(buyerVtxos).change(...)` using ordinary `DefaultVtxo`
  coins (no `FundingCoin` needed). All digests bind to the deterministic checkpoint outpoint
  (`checkpointTx.id:0`) seen by `OP_INSPECTINPUTOUTPOINT` inside `arkd`'s offchain emulator.
- **Batch Renewal (`reboard`):** `await shard.reboard(coin, state, partyIdx, sign)` builds a
  signed BIP-322 intent proof (`0 = Long`, `1 = Short`, `2 = backupPkA`, `3 = backupPkB`),
  registers it via `RegisterIntent`, and joins the Arkade batch so `arkd` carries packet `32`
  verbatim onto the fresh batch leaf VTXO.
- **Settlement (`settle` & `settleFallback`):** Permissionless after `expiry + 60` (DIA + 2-of-3
  oracles) or `expiry + 86400` (3-of-3 fallback), paying 100% of locked collateral to
  `longProgram` / `shortProgram` with zero fee deduction (payouts `<= 330` sats — `SeriesPayoffs.DUST`
  — sweep to the other side; preview exact outputs with `settleVtxoPayouts()`).

## Layout

| Arkade Script in `contracts/` | TypeScript in `src/` | Public API (`src/index.ts`) |
| --- | --- | --- |
| `option_shard.ark` | `shard.ts` | `OptionShard` (`create`, `mintOutputs`, `mintLotsOutputs`, `compareRegrouping`, `transfer`, `fillSale`, `split`, `merge`, `burn`, `netBurn`, `settle`, `settleFallback`, `refresh`, digests) |
| `funding_coin.ark` | `funding.ts` | `FundingCoin` (`create`, `depositOutputs`, `input`, `withdraw`), `FundingInput`, `OWNER_PACKET_TYPE` |
| `option_shard_vtxo.ark` | `vtxo-shard.ts` | `OptionShardVtxo` (`create`, `mintOutputs`, `mintLotsOutputs`, `buildMintTx`, `buildMintLotsTx`, `compareRegrouping`, `transfer`, `fillSale`, `split`, `merge`, `burn`, `netBurn`, `settle`, `settleFallback`, `buildReboardProof`, `reboard`, digests), `MIN_VTXO_MINT_SATS`, `VtxoShardTerms`, `ReboardParty` |
| *(fixed-lot listed markets)* | `listed.ts` | `ListedVtxoSeries`, `ListedOnchainSeries`, `validateListedPolicy`, `resolveListedContracts`, `quoteListedSeries`, `assertListedLot` |
| `lib/shard_common.ark` | `state.ts`, `bytes.ts` | `encodeShardState`, `decodeShardState`, `p2trScript`, `scriptProgram`, `SHARD_STATE_SIZE`, `ShardState`, `Side` |
| `lib/series_payoffs.ark` | `payoff.ts` | `SeriesKind`, `longPayoff`, `shortPayoff`, `maxLongPayoff`, `minViableCollateralSats`, `planStandardLots`, `compareShardRegrouping`, `defaultSettleFeeSats`, `settlePayouts`, `settleVtxoPayouts`, `STANDARD_LOTS_SATS`, `MIN_MINT_SATS`, `MIN_VTXO_MINT_SATS`, `MAX_SETTLE_FEE_SATS`, `MIN_PAYOUT_SATS`, `MIN_VTXO_PAYOUT_SATS`, `DUST_SATS` |
| `lib/dia_csfs.ark` | `fixing.ts` | `centsOf`, `fixingDigest`, `fallbackFixingDigest`, `FALLBACK_DELAY_SECONDS`, `DiaPrint`, `QuorumSignature` |
| *(L1 PSBT composer & SDK boundary)* | `onchain.ts`, `sdk-internals.ts` | `OnchainSpend`, `encodeShardMintOutputs`, `ANCHOR_SATS`, `ANCHOR_SCRIPT`, `STATE_PACKET_TYPE`, `ShardCoin`, `TxOutput` |
| *(BIP-68 timelocks)* | `timelock.ts` | `CONFIRMATIONS` |

## Commands

Use Node.js 22.13+ and pnpm 10.26.2.

```sh
pnpm install
pnpm compile               # Compile contracts/ into src/artifacts/
pnpm compile --check       # Verify src/artifacts/ matches contracts/
pnpm lint                  # Check formatting and TypeScript types
pnpm test                  # Run offline @arkade-os/vm tests (L1 + VTXO)
node scripts/check-guards.mjs  # Verify every L1 + VTXO contract guard is tested
pnpm test:e2e              # Run regtest end-to-end tests against arkd v0.9.29 (L1 + VTXO)
pnpm build                 # Build dist/
```
