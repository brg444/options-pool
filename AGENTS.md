# AGENTS.md

Two Arkade Script contracts for Bitcoin-settled options and a thin TypeScript layer over
`@arkade-os/sdk` that binds and spends them. This code moves money: when it looks wrong, ask a
human. `README.md` has the layout, the commands and what the tests do not cover.

- Before you commit, run `pnpm compile`, `pnpm lint` and `pnpm test`.
- Keep the diff to the task. Match the file you edit. Don't touch dependencies in passing.

## Code

- One module in src per `.ark` file.
- src/index.ts exports the public API. 
- Let `@arkade-os/sdk` do the work: no transaction assembly, witness encoding, sighash or address
  derivation here. When the SDK lacks something, report it.
- One class per contract. Its constructor binds the contract and refuses any terms the script
  would refuse later. Each spend is a method that returns the SDK's builder.

## Contracts

- Any edit but a comment or a rename changes the `codeHash` and every address. Ask a human first.
- After an edit run `pnpm compile`. 
- Never hand-edit `src/artifacts/`.
- A function that constrains outputs by index must bound `tx.numInputs` or the active input.

## Comments

Write none by default, tests and `.ark` files included: reshape the code instead. A comment stays
only as a short doc on a public export or a contract, as behavior an external dependency or
protocol forces, or as a link to a specification. When in doubt, delete it.

## Tests

- Each `describe` tests one exported class, method or function and has its name (`OptionVault`,
  `OptionVault.settle`), with cases under `valid` and `invalid` and fixtures in `it.each` tables.
- Execute the real script with `run` from `test/helpers.ts`. Don't restate the implementation.
- An `invalid` case must fail for the reason it names. A contract guard `src` can reach, or a
  bug fix, needs a test that fails without it.
- `pnpm test` runs offline. `test/e2e` walks whole flows on the regtest stack of `README.md`.
- Only report results you actually ran.
