# options-pool

UTXO-native pooled Bitcoin-settled options on Arkade (`OptionShard`), designed to run directly
on Bitcoin L1 UTXOs via `arkd`'s `SubmitOnchainTx` (as well as offchain VTXOs) with zero
Arkade Asset ledger dependency, zero batch renewals, and zero L1 mempool pinning.

See [docs/design.md](docs/design.md) for the protocol specification, security invariants, and
trade-off matrix.

## How `OptionShard` works

Every series `(kind, strikeCents, limitCents, expiry, oraclePks, backupPks, maxSettleFeeSats, emergencyDelaySeconds)` derives one Taproot P2TR address.

- **Minting:** Lock `Q >= 10,000` sats into `OptionShard` with a 128-byte Extension packet `32`
  committing to `(longPk, longProgram, shortPk, shortProgram)`. Each shard is self-backing.
- **Transfer / Atomic Sell:** Either `longPk` or `shortPk` transfers or lists their side for
  sale independently without the counterparty online.
- **Split / Merge:** Resize a shard into two `>= 10,000`-sat shards, or merge two identically
  owned shards back into one.
- **Direct Burn & Cross-Counterparty `netBurn`:**
  - `burn`: Long + Short on the same shard exit early and release `Q` sats without an oracle.
  - `netBurn`: A holder who is Long on Shard 1 `(MM, Bob, Q)` and Short on Shard 2
    `(Alice, MM, Q)` burns their offsetting exposure in one tx — producing one continuing shard
    `(Alice, Bob, Q)` while releasing `Q` sats immediately, without Alice or Bob online.
- **Settlement:** At or after `expiry + 60`, anyone settles each shard with one DIA print and
  any 2-of-3 oracle quorum signatures. Up to `maxSettleFeeSats` may cover L1 miner fees
  (split proportionally between payouts).

## Layout

| Arkade Script in `contracts/` | TypeScript in `src/` | API |
| --- | --- | --- |
| `option_shard.ark` | `shard.ts` | `OptionShard`, `encodeShardState`, `decodeShardState`, signing digests |
| `lib/series_payoffs.ark` | `payoff.ts` | `SeriesKind` (`Call`, `Put`), `longPayoff`, `shortPayoff` |
| `lib/dia_csfs.ark` | `fixing.ts` | `centsOf`, `fixingDigest`, `DiaPrint`, `QuorumSignature` |
| *(L1 PSBT composer)* | `onchain.ts` | `buildOnchainSpend`, `encodeGenesisOutputs`, `submitOnchain` |

## Commands

Use Node.js 22.13+ and pnpm 10.26.2.

```sh
pnpm install
pnpm compile          # Generate src/artifacts/ from contracts/
pnpm compile --check  # Check artifacts without writing
pnpm lint             # Check formatting and types
pnpm test             # Run offline VM tests
pnpm build            # Build dist/
```
