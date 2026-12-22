# AGENTS.md

UTXO-native sharded Bitcoin-settled options (`OptionShard` and `FundingCoin`) on **Bitcoin L1**
via `arkd` v0.9.29's `SubmitOnchainTx`. This code moves money: when it looks wrong, ask a human.

- Before you commit, run `pnpm compile --check`, `pnpm lint`, `pnpm test`, and `pnpm build`.
- Keep the diff to the task. Match the file you edit. Don't touch dependencies in passing.

## Trust & Protocol Reality

- **Bitcoin L1 only.** Do not claim or promise offchain VTXO compatibility. Deposits and two-shard
  spends enforce BIP-68 2-confirmation sequences (`CONFIRMATIONS = 2`), and settlements require
  TRUC `tx.version == 3` with a 240-sat P2A anchor (`51024e73`).
- **Custody boundary:** the operator (`arkd`) co-signs every normal spend, and the two backup
  guardians can move funds together after `emergencyDelaySeconds` (`>= boardingExitDelay`). Owners
  have no unilateral L1 exit of their own.
- **Pinning & expiry lock:** shards are not immune to pinning before expiry — an owner can stack
  low-fee moves and delay the other side (though not change the settlement payout). At or after
  `expiry`, `transfer` (`fillSale`), `split`, `merge`, `netBurn`, and `refresh` are refused so a
  losing owner cannot starve version-3 settlement or reset the guardian clock (`burn`, `settle`,
  and `settleFallback` remain open). Every spend carries a 240-sat P2A anchor by default so either
  owner can CPFP without the operator.
- **Deadlines:** `fillSale`, `burn`, and `netBurn` deadlines limit when the operator signs
  (`OP_CHECKTIME`), not when Bitcoin confirms.
- **Signed tx persistence:** `arkd` returns only a txid and never signs an outpoint twice. Apps
  must store every signed raw transaction in case it drops from mempools.
- **Deposits (`FundingCoin`):** withdraw unused deposits with `FundingCoin.withdraw()`. One L1
  transaction holds deposits of one owner only (packet `33` is transaction-scoped).

## Code

- One module in `src/` per `.ark` file (`shard.ts`, `funding.ts`, `payoff.ts`, `fixing.ts`), plus
  `src/onchain.ts` for multi-input `SubmitOnchainTx` PSBT composition and `src/timelock.ts` for
  BIP-68 encoding and `boardingExitDelay` checks.
- `src/index.ts` exports the public API.
- Always prefer `await OptionShard.create(client, terms)` and `await FundingCoin.create(client, terms)`
  over direct constructors so `emergencyDelaySeconds` is checked against the operator's
  `boardingExitDelay`. Constructors and encoders must refuse invalid BIP-340 x-only public keys
  and unencodable BIP-68 delays.

## Contracts

- Any edit but a comment or a rename changes the `codeHash` and every address. Ask a human first.
- After an edit run `pnpm compile` and `node scripts/check-guards.mjs`.
- Never hand-edit `src/artifacts/`.
- Regular spends stay at `tx.version >= 2` (SDK emits version 2). Settlements (`settle` and
  `settleFallback`) require `tx.version == 3` (approved exception for TRUC + P2A anchor).
- Every function that constrains outputs by index pins `activeInputIndex` and, for 2-shard spends
  (`merge`, `netBurn`), binds `tx.inputs[0].arkadeScriptHash == tx.inputs[1].arkadeScriptHash`.

## Tests

- Execute the real compiled script in `@arkade-os/vm` via `test/helpers.ts`.
- Group tests by exported class/method under `valid` and `invalid` cases.
- An `invalid` case must fail for the reason it names, and the same spend without the tamper must pass.
