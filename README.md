# options-pool

UTXO-native sharded Bitcoin-settled options (`OptionShard` and `FundingCoin`) on **Bitcoin L1**
via `arkd` v0.9.29's `SubmitOnchainTx`, with no Arkade Asset dependency and no VTXO batch renewals.

See [docs/design.md](docs/design.md) for the protocol specification, trust model, operational
requirements, and security invariants.

## Trust Model and Limitations (Read First)

- **Bitcoin L1 only.** This package targets Bitcoin L1 UTXOs via `SubmitOnchainTx`. Offchain VTXOs
  are not supported (two-shard spends and `FundingCoin` deposits enforce BIP-68 2-confirmation
  sequences, and settlements require TRUC version 3 with a 240-sat P2A anchor).
- **No unilateral owner exit.** Every normal spend is co-signed by the Arkade operator (`arkd`).
  The two backup guardians can move funds together via `emergencySweep` once `emergencyDelaySeconds`
  (at least the operator's `boardingExitDelay`) elapses. Owners have no unilateral L1 exit path of
  their own.
- **Deposits (`FundingCoin`) and 2-confirmation wait.** Because `arkd` signs an outpoint once and
  never signs a conflicting spend, shard spends accept only shards and `FundingCoin` deposits as
  outside money. Deposits wait 2 confirmations (BIP-68) before spending, as do both shards of
  `merge` and `netBurn`, and settlements (v3 cannot spend an unconfirmed v2 parent). Any
  deposit-funded spend also waits 2 confirmations on the shard by default so a cancelled mint cannot
  trap the deposit.
- **Pinning is not eliminated.** Before expiry, an owner can stack low-fee moves on a shard and
  delay the other side (up to Bitcoin Core's mempool ancestor/descendant limits), though this
  cannot change the settlement fixing payout. At or after `expiry`, all owner moves (`transfer`,
  `fillSale`, `split`, `merge`, `netBurn`, `refresh`) are refused by the contract so a losing side
  cannot loop moves to stall version-3 settlement or reset the guardians' clock; only agreed
  `burn`, `settle`, `settleFallback`, and guardian `emergencySweep` remain open. Every spend
  includes a 240-sat P2A anchor (`51024e73`) by default so either owner can CPFP-bump a stuck
  transaction without the operator; settlements run at version 3 (TRUC) with the anchor enforced by
  the contract.
- **Deadlines limit signing, not confirmation.** Deadlines on `fillSale`, `burn`, and `netBurn`
  are checked by the emulator when `arkd` signs (`OP_CHECKTIME`), not by Bitcoin `nLockTime`. A
  transaction signed before its deadline can still confirm on Bitcoin afterward.
- **Apps must persist every signed transaction.** `arkd` returns only a txid from `SubmitOnchainTx`
  and will never re-sign the same outpoint. If a low-fee or stuck transaction is dropped from
  mempools and nobody saved its raw transaction hex, the shard stays locked until the guardians
  sweep it after `emergencyDelaySeconds`.
- **Deposit withdrawal & single-owner deposit transactions.** Withdraw an unused deposit with
  `funding.withdraw(coin, sign).change(toScript).fee(feeSats)` (after 2 confirmations). Because
  owner packet `33` is transaction-scoped, one L1 transaction may hold deposits of **one owner
  only** — never batch different owners' deposits into the same transaction.

## How `OptionShard` Works

Every series `(kind, strikeCents, limitCents, expiry, oraclePks, backupPks, maxSettleFeeSats, emergencyDelaySeconds)` derives one Taproot P2TR address (and one companion `FundingCoin` deposit address). Always construct via `await OptionShard.create(client, terms)` and `await FundingCoin.create(client, terms)` so `emergencyDelaySeconds` is checked against the operator's `boardingExitDelay`.

- **Minting:** Lock `Q >= 100,000` sats (`MIN_MINT_SATS`) into `OptionShard` using
  `shard.mintOutputs(Q, state)`, committing `(longPk, longProgram, shortPk, shortProgram)` in
  128-byte Extension packet `32`.
- **Transfer / Atomic Sell:** Either owner calls `transfer()` or signs an offchain `sellDigest`
  filled via `fillSale()` without the counterparty online.
- **Split / Merge:** Either owner splits a shard into two `>= 100,000`-sat shards (`split()`) or
  merges two identically owned shards (`merge()`).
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

## Layout

| Arkade Script in `contracts/` | TypeScript in `src/` | Public API (`src/index.ts`) |
| --- | --- | --- |
| `option_shard.ark` | `shard.ts` | `OptionShard` (`create`, `mintOutputs`, `transfer`, `fillSale`, `split`, `merge`, `burn`, `netBurn`, `settle`, `settleFallback`, `refresh`, digests), `encodeShardState`, `decodeShardState`, `p2trScript`, `scriptProgram` |
| `funding_coin.ark` | `funding.ts` | `FundingCoin` (`create`, `depositOutputs`, `input`, `withdraw`), `FundingInput`, `OWNER_PACKET_TYPE` |
| `lib/series_payoffs.ark` | `payoff.ts` | `SeriesKind`, `longPayoff`, `shortPayoff`, `settlePayouts`, `MIN_MINT_SATS`, `MAX_SETTLE_FEE_SATS`, `MIN_PAYOUT_SATS`, `DUST_SATS` |
| `lib/dia_csfs.ark` | `fixing.ts` | `centsOf`, `fixingDigest`, `fallbackFixingDigest`, `FALLBACK_DELAY_SECONDS`, `DiaPrint`, `QuorumSignature` |
| *(L1 PSBT composer)* | `onchain.ts` | `OnchainSpend`, `encodeShardMintOutputs`, `ANCHOR_SATS`, `ANCHOR_SCRIPT`, `STATE_PACKET_TYPE`, `ShardCoin`, `TxOutput` |
| *(BIP-68 timelocks)* | `timelock.ts` | `CONFIRMATIONS` |

## Commands

Use Node.js 22.13+ and pnpm 10.26.2.

```sh
pnpm install
pnpm compile               # Compile contracts/ into src/artifacts/
pnpm compile --check       # Verify src/artifacts/ matches contracts/
pnpm lint                  # Check formatting and TypeScript types
pnpm test                  # Run offline @arkade-os/vm tests
node scripts/check-guards.mjs  # Verify every contract guard is tested
pnpm test:e2e              # Run regtest end-to-end tests against arkd v0.9.29
pnpm build                 # Build dist/
```
