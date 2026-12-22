# UTXO-Native Pooled Options Design (`OptionShard`)

This specification defines a UTXO-native pooled options contract for Bitcoin L1 via `arkd`'s
`SubmitOnchainTx` (`EmulateOnchainTx`) — with no VTXOs, no offchain Arkade Asset ledger, no
VTXO batch renewals, no operator batch liquidity lockup, and no singleton L1 mempool pinning.

## 1. Team Design Spec Sheet

| Dimension | Decision | Rationale |
| --- | --- | --- |
| **Settlement layer** | Bitcoin L1 UTXOs (`SubmitOnchainTx`), dual-layer compatible with VTXOs | Avoids locking Arkade operator batch liquidity across multi-week tenors and eliminates VTXO epoch renewals (`reboard`) |
| **Payoff scope** | 2 kinds (`SeriesKind.Call = 0`, `SeriesKind.Put = 1`) covering Covered Call / Capped Call and Limited Put / Put Spread | Covers the 3 core products (*Earn Upside*, *Earn Downside*, *Protect*) without unused exotic payoffs |
| **Pooling model** | Sharded self-collateralized UTXOs (`OptionShard`) with cross-shard `netBurn` | Gives independent transferability + cross-counterparty collateral release without waiting for unreleased onchain Arkade Assets and without singleton L1 mempool pinning |
| **Oracle model** | Stateless `checkSigFromStack` DIA EIP-712 print + 2-of-3 oracle quorum (upgradeable to `@arkade-os/spellbook/lib/dia.ark` keyring) | Zero onchain beacon tx fees and zero shared beacon contention |
| **Unilateral exit** | Deferred to v2; v1 uses 2-of-2 guardian `emergencySweep` (`older(emergencyDelay)`) | Keeps Taproot tree static across transfers while preserving L1 escape if the signer halts |
| **L1 miner fees** | Paid by foreign L1 funding inputs on interactive ops, or bounded by `maxSettleFeeSats` on permissionless `settle()` | Prevents keeper fee-skimming while allowing 1-input permissionless L1 settlement |

### Architecture Comparison

| Property | Fixed Bilateral UTXO | **Sharded Pool (`OptionShard`)** | VTXO Tokenized Series | Singleton Merkle L1 |
| --- | --- | --- | --- | --- |
| Ships on released `arkd` today | Yes | **Yes** | Yes (offchain) | Yes (custom PSBT) |
| Zero operator batch liquidity lockup | Yes | **Yes** | No | Yes |
| Zero VTXO renewals (`reboard`) | Yes | **Yes** | No | Yes |
| Independent Long/Short transfer & sale | No | **Yes** | Yes | Yes |
| Cross-MM collateral netting (`netBurn`) | No | **Yes** | Yes | Yes |
| Immune to L1 mempool pinning | Yes | **Yes** | N/A | No (25-tx chain limit) |
| Zero full-history replay | Yes | **Yes** | Needs genesis audit | No |

## 2. State Model

Every series derives one P2TR address from immutable constructor parameters:

```
OptionShard(
  kind,               // 0 = Call / Capped Call, 1 = Inverse Put / Put Spread
  strikeCents,        // primary strike K1 in USD cents
  limitCents,         // optional cap/floor K2 in USD cents (0 = uncapped/unlimited)
  expiry,             // Unix seconds aligned to 5-minute DIA grid
  oraclePk,           // Oracle 0
  oracleB,            // Oracle 1
  oracleC,            // Oracle 2 (2-of-3 quorum)
  backupPkA,          // Guardian A
  backupPkB,          // Guardian B
  maxSettleFeeSats,   // Max sats deductible for miner fee on permissionless settle()
  emergencyDelay      // BIP68 CSV sequence (>= BoardingExitDelay)
)
```

Each live shard UTXO carries `Q` sats (`MIN_MINT <= Q <= Q_MAX`) and commits to its two
owners in **Extension Packet `32`** (`STATE_PACKET = 32`, **128 bytes**):

| Offset | Size | Field | Purpose |
| --- | --- | --- | --- |
| 0 | 32 | `longPk` | x-only pubkey authorizing Long transfer, sell, split, burn, `netBurn` |
| 32 | 32 | `longProgram` | 32-byte P2TR output key receiving Long settlement payout |
| 64 | 32 | `shortPk` | x-only pubkey authorizing Short transfer, sell, split, burn, `netBurn` |
| 96 | 32 | `shortProgram` | 32-byte P2TR output key receiving Short settlement payout |

### Minting (Zero Genesis Ceremony)

Because every shard holds its own real `Q` Bitcoin satoshis on L1, **minting requires no
genesis transaction and no covenant spend**: any Bitcoin L1 transaction that sends `Q` sats
(`>= 10,000`) to `OptionShard`'s P2TR address with a valid 128-byte packet `32` creates a
solvent, fungible shard.

## 3. Spend Paths & Security Invariants

All owner signatures use BIP-340 `checkSigFromStack` bound to `(domainTag, shardScript, outpoint, ...)`
where `outpoint = txid (32B LE) || vout (4B LE)` from `OP_INSPECTINPUTOUTPOINT`. Binding the
input outpoint prevents replay across shards and after splits/transfers while avoiding custom
`ArkadeTapSighash` computation.

| Function | Inputs | Outputs | Invariants |
| --- | --- | --- | --- |
| `transfer` | `vin 0`: shard (+ optional buyer L1 inputs if selling) | `vout 0`: continuing shard (`>= Q`), `vout 1`: seller BTC payout (if `minSats > 0`) | Updates only the signing side's `(pk, program)` in packet `32`. `minSats == 0` binds `newPk/newProgram`; `minSats > 0` binds open sell offer `(minSats, sellerScript, deadline)` |
| `split` | `vin 0`: shard (+ optional fee input) | `vout 0`: shard (`splitSats`), `vout 1`: shard (`Q - splitSats`) | Both outputs `>= MIN_MINT` (`10,000` sats), sum exact `== Q`, packet `32` preserved unchanged so both child shards inherit identical owners |
| `merge` | `vin 0`, `vin 1`: two identical-owner shards (+ optional fee input) | `vout 0`: merged shard (`>= Q0 + Q1`) | Enforces `inputs[0].script == inputs[1].script`, `inputs[0].arkadeScriptHash == inputs[1].arkadeScriptHash`, `state0 == state1`, `Q0 + Q1 <= Q_MAX` |
| `burn` | `vin 0`: shard | `vout 0` (+ `vout 1`): Long/Short payouts (`longOut + shortOut <= Q`) | Oracle-free anytime exit signed by both `longPk` and `shortPk`; `Q - (longOut + shortOut)` may cover L1 miner fee |
| `netBurn` | `vin 0`: Shard 0 `(Long0, Short0, Q)`, `vin 1`: Shard 1 `(Long1, Short1, Q)` | `vout 0`: surviving shard `(Long1, Short0, Q)`, `vout 1` (+ `vout 2`): released `Q` sats | Enforces `inputs[0].script == inputs[1].script`, `inputs[0].arkadeScriptHash == inputs[1].arkadeScriptHash`, `Q0 == Q1`, `longSig` from `Long0` and `shortSig` from `Short1`. Surviving owners `(Long1, Short0)` remain 100% backed without coming online |
| `settle` | `vin 0`: shard (+ optional fee input) | `vout 0` (+ `vout 1`): `longPayoff` / `shortPayoff` to `longProgram` / `shortProgram` | Permissionless at `expiry + 60` with DIA print + 2-of-3 oracle quorum. Deducts at most `maxSettleFeeSats` proportionally; sub-dust payouts (`<= 330` sats) fold into the surviving side |
| `refresh` | `vin 0`: shard (+ fee input) | `vout 0`: identical shard (`>= Q`, identical packet `32`) | Permissionless CSV clock reset before `emergencyDelay` matures |
| `emergencySweep` | Tapscript L1 | Arbitrary | `older(emergencyDelay)` + 2-of-2 `backupPkA + backupPkB` |

### Cross-Input Anti-Aliasing Proof

- Single-shard functions (`transfer`, `split`, `burn`, `settle`, `refresh`) require
  `this.activeInputIndex == 0`.
- Two-shard functions (`merge`, `netBurn`) allow `activeInputIndex` in `{0, 1}` AND require
  `tx.inputs[0].arkadeScriptHash == tx.inputs[1].arkadeScriptHash`.
- Therefore, no two different shard functions can ever execute in the same transaction, and
  no third shard can ever sneak in at `vin >= 2`, even when foreign L1 funding/fee inputs are
  attached at `vin >= 1` (or `vin >= 2`).

## 4. `arkd` `SubmitOnchainTx` & `@arkade-os/sdk` Notes

- **Works on stock `@arkade-os/sdk@0.5.24` `sendOnchain()` today:** `settle()` and `burn()`
  (1 input, 0 extra packets, fee paid from `maxSettleFeeSats` or `Q - longOut - shortOut`).
- **Needs multi-input / packet `SubmitOnchainTx` PSBT helper (`src/onchain.ts`) today:**
  `transfer`, `split`, `merge`, `netBurn`, and `refresh` (because `ArkadeTransactionBuilder.buildOnchain()`
  currently rejects `inputs.length > 1`, `.fund()`, and `.withPacket()`, even though `arkd`'s
  `CosignOnchainTx` natively supports up to 64 mixed inputs, foreign L1 inputs, and Extension
  packets). Lifting those checks in `@arkade-os/sdk` lets `src/onchain.ts` collapse directly
  into `ArkadeTransactionBuilder`.
- **CSV exit delay rule:** `arkd` refuses to cosign an onchain input once `confirmedAt + emergencyDelay - margin <= now`. Set `emergencyDelay >= BoardingExitDelay` comfortably beyond `expiry - now` (or call `refresh()` before maturity).
