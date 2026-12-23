# UTXO-Native Pooled Options Design (`OptionShard` + `FundingCoin`)

This specification documents the Bitcoin L1 sharded pooled options protocol built on unmodified
`arkd` v0.9.29 (`SubmitOnchainTx`). It does **not** use offchain VTXOs or Arkade Assets.

## 1. Trust Model, Operational Rules, and Known Limits

1. **Operator and guardian custody boundary (no unilateral owner exit):**
   - Every normal spend (`transfer`, `fillSale`, `split`, `merge`, `burn`, `netBurn`, `settle`,
     `settleFallback`, `refresh`, and `FundingCoin.spend`) requires the Arkade operator (`arkd`)
     to co-sign after verifying the Arkade Script.
   - If the operator stops signing, the **two backup guardians (`backupPkA`, `backupPkB`)** can
     sweep any shard or deposit after `emergencyDelaySeconds` via the Bitcoin Tapscript
     `emergencySweep` leaf (`older(emergencyDelay)` + 2-of-2 `checkMultisig`).
   - **Shard and deposit owners have no unilateral L1 exit of their own.**
   - `emergencyDelaySeconds` must be a valid BIP-68 time-encoded multiple of 512 seconds (at most
     `65,535 * 512 = 33,553,920` seconds) and at least the operator's advertised
     `boardingExitDelay` (checked by `OptionShard.create()` and `FundingCoin.create()`).

2. **Bitcoin L1 only & `FundingCoin` 2-confirmation lock (`CONFIRMATIONS = 2`):**
   - `arkd` signs an outpoint once and refuses to sign any conflicting spend. If a spend included
     an ordinary wallet input that could be double-spent via RBF before confirmation, the shard
     would stay locked until `emergencyDelaySeconds`.
   - Every shard spend therefore accepts **only** `OptionShard` inputs plus at most one
     `FundingCoin` deposit (`fundingProgram`), which only the operator can sign before
     `emergencyDelaySeconds`.
   - `FundingCoin` deposits, both shards of `merge` and `netBurn`, and all settlements wait **2
     confirmations** (BIP-68 `sequence == 2`, `tx.version >= 2`). Settlements always wait 2
     confirmations on the shard because Bitcoin TRUC (`tx.version == 3`) cannot spend an
     unconfirmed version-2 parent.
   - Any deposit-funded spend waits 2 confirmations on the shard by default in the SDK so a
     cancelled unconfirmed mint cannot trap the deposit; callers who have verified confirmed mint
     ancestry may call `.requireConfirmedShard(false)` to chain back-to-back moves.
   - **Reorg caveat:** a Bitcoin reorganization deeper than 2 blocks can still invalidate a
     confirmed mint or deposit ancestor, locking affected outpoints until guardian recovery.

3. **Mempool pinning, post-expiry move lock, & P2A fee bumping:**
   - **Shards are not immune to pinning before expiry.** An owner can stack low-fee
     `refresh`/`transfer` moves (up to Bitcoin Core's 25-ancestor/descendant limit) before `expiry`
     to delay the other side. At or after `expiry`, `transfer` (`fillSale`), `split`, `merge`,
     `netBurn`, and `refresh` are all refused (`!checkTime(expiry)`) so the losing side cannot keep
     moving an expired shard to starve version-3 settlement or reset the guardian CSV clock. Only
     collaborative `burn`, `settle`, `settleFallback`, and guardian `emergencySweep` remain open
     after `expiry`.
   - Every SDK spend includes a **240-sat Pay-to-Anchor (P2A) output** (`51024e73`) by default so
     either owner can CPFP-bump a stuck transaction without the operator. Settlements enforce
     `tx.version == 3` (TRUC) and the exact 240-sat P2A anchor at `outputs[payouts]` in the
     contract itself.

4. **Deadlines limit signing, not confirmation:**
   - Deadlines on `fillSale`, `burn`, and `netBurn` are enforced via `OP_CHECKTIME` when `arkd`
     runs the emulator. Once `arkd` signs before `deadline`, Bitcoin can confirm the transaction
     after `deadline`.

5. **Apps must persist every signed transaction:**
   - `arkd`'s `SubmitOnchainTx` returns only the txid and never re-signs a spent outpoint. If a
     transaction is evicted or expires from Bitcoin mempools (default 14 days) and nobody saved its
     signed raw transaction hex to rebroadcast, recovery requires the 2-of-2 guardians after
     `emergencyDelaySeconds`.

6. **Deposit withdrawal & single-owner deposit transactions:**
   - Withdraw an unused deposit (after 2 confirmations) with:
     `funding.withdraw(coin, sign).change(toScript).fee(feeSats)`
   - Owner packet `33` (`OWNER_PACKET_TYPE`) is transaction-scoped (one 32-byte x-only pubkey per
     transaction). **Never batch deposits of different owners into one transaction** — every
     `FundingCoin` output in that transaction would belong to the single key in packet `33`.

## 2. Parameters & State Model

Every series derives one P2TR address from immutable constructor parameters:

```
OptionShard(
  kind,               // 0 = Call / Capped Call, 1 = Inverse Put / Put Spread
  strikeCents,        // primary strike K1 in USD cents
  limitCents,         // optional cap/floor K2 in USD cents (0 = uncapped/unlimited)
  expiry,             // Unix seconds aligned to 5-minute DIA grid (> 1800)
  oraclePk,           // Oracle 0 (distinct valid BIP-340 x-only pubkey)
  oracleB,            // Oracle 1
  oracleC,            // Oracle 2 (2-of-3 normal quorum, 3-of-3 fallback)
  backupPkA,          // Guardian A
  backupPkB,          // Guardian B
  maxSettleFeeSats,   // <= 5,000 sats (refused above 5,000 by constructor)
  emergencyDelay,     // BIP-68 CSV sequence (>= operator boardingExitDelay)
  fundingProgram      // 32-byte P2TR program of the companion FundingCoin contract
)
```

Each live shard UTXO holds `Q` sats (`100,000 <= Q <= 1,000,000,000`, i.e., `MIN_MINT_SATS` to
`MAX_SATS`) and commits to its owners in **Extension Packet `32`** (`128` bytes):

| Offset | Size | Field | Purpose |
| --- | --- | --- | --- |
| 0 | 32 | `longPk` | x-only pubkey authorizing Long ops (`transfer`, `fillSale`, `split`, `merge`, `burn`, `netBurn`, `refresh`) |
| 32 | 32 | `longProgram` | 32-byte P2TR x-only key receiving Long settlement payout |
| 64 | 32 | `shortPk` | x-only pubkey authorizing Short ops |
| 96 | 32 | `shortProgram` | 32-byte P2TR x-only key receiving Short settlement payout |

## 3. Spend Paths & Contract Invariants

| Function | Tx Version | Inputs | Key Invariants |
| --- | --- | --- | --- |
| `transfer` (`minSats == 0`) | 2 | shard (+ optional `FundingCoin`) | `ownerSig` on `os/transfer/v1`, `newProgram` aliases neither `shardSpk` nor `fundingProgram`, continuing shard `== Q` |
| `transfer` (`minSats > 0`, `fillSale`) | 2 | shard (+ `FundingCoin`) | `sellerSig` on `os/sell/v1` with `deadline`, `minSats >= 330`, `sellerScript` aliases neither shard nor deposit, `outputs[1] >= minSats`, shard `== Q` |
| `split` | 2 | shard (+ optional `FundingCoin`) | `longSig` + `shortSig` on `os/split/v2` (`deadline` checked), both child shards `>= max(100_000, maxSettleFeeSats * 20)`, sum `== Q`, state unchanged |
| `merge` | 2 | 2 shards (both `seq == 2`) (+ optional `FundingCoin`) | `longSig` + `shortSig` on `os/merge/v2` (`deadline` checked), same series & `arkadeScriptHash`, identical state, merged shard `== Q0 + Q1 <= Q_MAX` |
| `burn` | 2 | shard (+ optional `FundingCoin`) | Both `longPk` and `shortPk` sign joint `os/burn/v2` with `deadline`; payouts alias neither shard nor deposit |
| `netBurn` | 2 | 2 shards (both `seq == 2`, `Q0 == Q1`) (+ optional `FundingCoin`) | `longPk0` and `shortPk1` sign joint `os/netburn/v2` with `deadline`; surviving shard `(Long1, Short0, Q0)` preserved without offline owners |
| `settle` | **3 (TRUC)** | shard (`seq == 2` in SDK) (+ optional `FundingCoin`) | Permissionless from `expiry + 60` with DIA print + 2-of-3 quorum; exact 240-sat P2A anchor at `outputs[payouts]`; proportional fee sharing in 1-input mode (`240 <= fee <= min(maxSettleFeeSats, Q/20)`); full payouts in sponsored mode; `< 350` sats owed sweeps to the other side |
| `settleFallback` | **3 (TRUC)** | shard (`seq == 2` in SDK) (+ optional `FundingCoin`) | Permissionless from `expiry + 86400` with all 3 oracle signatures on `fallbackFixingDigest(expiry, priceCents)`. **The contract cannot know whether a DIA print exists:** the 24 hours give the normal path time, and the oracles must sign only when no DIA print exists. Shares `enforceSettlement` with `settle` so payouts are identical |
| `refresh` | 2 | shard (+ optional `FundingCoin`) | `ownerSig` on `os/refresh/v1`, preserves exact `shardSpk`, `Q`, and packet `32` |
| `emergencySweep` | Tapscript | shard or deposit | `older(emergencyDelay)` + 2-of-2 `backupPkA + backupPkB` (no operator) |
| `FundingCoin.spend` | 2 or 3 | deposit (`seq == 2`) | `tx.version >= 2`, `sequence == 2`, 32-byte `owner` in packet `33`, `checkSig(ownerSig, owner)` over full witness-masked tx (`ArkadeTapSighash`) |

## 4. SDK Composition (`OnchainSpend`)

- Use `await OptionShard.create(client, terms)` and `await FundingCoin.create(client, terms)` in
  applications so the operator's `boardingExitDelay` is validated before deriving addresses.
- `OnchainSpend` sets `VtxoTaprootTree`, `OperatorKeyTweak` (7 unspent script hashes on
  `OptionShard`, omitted on single-leaf `FundingCoin`), `SigHash.DEFAULT`, and the 240-sat P2A
  anchor by default, and refuses extra/change outputs directed to any shard, deposit, or anchor
  address.
- `FundingInput.sign(digest, unsignedTx)` receives both the `ArkadeTapSighash` digest and the
  unsigned `Transaction` so wallets can inspect inputs, sequences, outputs, and fees before signing.
