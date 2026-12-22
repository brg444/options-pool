# AGENTS.md

UTXO-native pooled Bitcoin-settled options (`OptionShard`) and a thin TypeScript layer over
`@arkade-os/sdk`. This code moves money: when it looks wrong, ask a human.

- Before you commit, run `pnpm compile`, `pnpm lint` and `pnpm test`.
- Keep the diff to the task. Match the file you edit. Don't touch dependencies in passing.

## Code

- One module in `src/` per `.ark` file, plus `src/onchain.ts` for multi-input `SubmitOnchainTx`
  PSBT composition until `@arkade-os/sdk`'s `buildOnchain()` lifts its 1-input / packet limits.
- `src/index.ts` exports the public API.
- One class per contract (`OptionShard`). Its constructor binds the contract and refuses any
  terms the script would refuse later.

## Contracts

- Any edit but a comment or a rename changes the `codeHash` and every address. Ask a human first.
- After an edit run `pnpm compile`.
- Never hand-edit `src/artifacts/`.
- Do not hardcode `tx.version == 2` or `tx.version == 3` so contracts remain dual-layer
  (Bitcoin L1 UTXOs via `SubmitOnchainTx` and offchain VTXOs).
- Every function that constrains outputs by index must pin `activeInputIndex` and, for 2-shard
  spends (`merge`, `netBurn`), bind `tx.inputs[0].arkadeScriptHash == tx.inputs[1].arkadeScriptHash`.

## Tests

- Execute the real compiled script in `@arkade-os/vm` via `test/helpers.ts`.
- Group tests by exported class/method under `valid` and `invalid` cases.
- An `invalid` case must fail for the reason it names.
