# arkade-options-sdk

Bitcoin-settled options on Arkade. This TypeScript package uses
[`@arkade-os/sdk`](https://www.npmjs.com/package/@arkade-os/sdk) to work with two contracts.

- `OptionIntent` holds the writer's collateral or the holder's premium until someone fills or
  cancels the order.
- `OptionVault` holds the collateral until settlement or refund.

[How an option works](docs/contract.md) covers payouts, deadlines and exits.

## Usage

This covered call uses the holder's `arkade.Arkade` client. Supply the keys, addresses and
coins from your application. Each spend returns an SDK builder you can `build()` or `send()`.

```ts
import { ArkAddress } from "@arkade-os/sdk";
import { OptionIntent, OptionKind, type OptionTerms, OptionVault } from "arkade-options-sdk";

const terms: OptionTerms = {
    kind: OptionKind.CoveredCall,
    strikeCents: 10_000_000n,
    limitCents: 0n,
    collateralSats: 1_000_000n,
    premiumSats: 20_000n,
    expiry: 1_800_000_000n,
    writerPk,
    holderPk,
    writerScript: ArkAddress.decode(writerAddress).pkScript,
    holderScript: ArkAddress.decode(holderAddress).pkScript,
    oraclePk,
    backupOraclePks: [backupOracleB, backupOracleC],
    backupPk,
    voidAfterSeconds: 604_800n,
    finalExitDelaySeconds: 108_032n,
    fallbackDelaySeconds: 2_591_744n,
};

const vault = new OptionVault(client, terms);
const intent = new OptionIntent(vault, { user: "writer", deadline: terms.expiry - 3_600n });

// Once the writer funds intent.contract.address, the holder fills the intent.
await intent.fill(intentCoin).fund(holderCoins).change(terms.holderScript).send();

// At least 60 seconds after expiry, anyone can settle with the signed price.
await vault.settle(vaultCoin, print, oracleSignature).send();
```

`intentCoin` and `vaultCoin` are VTXOs at the respective contract addresses. The primary oracle
signs `fixingDigest(terms.expiry, print)`. See the [regtest example](test/e2e/option.test.ts)
for funding, price lookup and signing.

## Trust and limits

- **Prices.** Settlement requires an oracle signature and a DIA print timestamped from
  `expiry` through `expiry + 60`. Oracles must accept only the two DIA keys pinned by
  [brg444/arkade-derivatives](https://github.com/brg444/arkade-derivatives). Key 0 was checked
  against live prints and key 1 against a recording. Neither was verified against a published
  DIA key list.
- **Refunds.** Once refunds open, settlement stays available. The first successful spend wins.
- **Funding.** A holder intent with 1–330 sats above the premium cannot be filled. A vault
  needs at least the collateral to settle and at least the premium to refund.
- **Recovery.** After `fallbackDelaySeconds`, either party with `backupPk` can spend the
  entire vault onchain.
- **Availability.** The writer, holder or `backupPk` can abandon batch registrations and
  trigger a temporary arkd ban that blocks all offchain spends, including settlement.
- **Addresses.** These contracts use Arkade Language 0.3.0 and arkd's single operator key.
  Addresses differ from upstream's 0.2.0 contracts and from other operator modes.

## Layout

| Arkade Script in `contracts/` | TypeScript in `src/` | API |
| --- | --- | --- |
| `option_intent.ark` | `intent.ts` | `OptionIntent` (`fill`, `cancel`) |
| `option_vault.ark` | `vault.ts` | `OptionVault` (`settle`, `settleWithBackup`, `refund`) |
| `lib/payoffs.ark` | `payoff.ts` | `holderPayoff`, `OptionKind` |
| `lib/dia_csfs.ark` | `fixing.ts` | `centsOf`, `fixingDigest` |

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

CI runs `pnpm compile --check`, `pnpm lint` and `pnpm test`, and in a second job `pnpm test:e2e`.

## What the tests cover

The offline tests run all five SDK spends in the Arkade Script VM. They check valid and
invalid transactions and compare `holderPayoff` with the script across 160 randomized cases
covering all eight option kinds.

The regtest covers `fill` and `settle` on a local arkd with a live DIA print and a test oracle.
It needs [arkade-regtest](https://github.com/ArklabsHQ/arkade-regtest) in a sibling directory,
access to DIA's public RPC and 2–7 minutes to reach settlement.

```sh
node ../arkade-regtest/regtest.mjs start --env "$PWD/.env.regtest"
pnpm test:e2e
node ../arkade-regtest/regtest.mjs stop --env "$PWD/.env.regtest"
```

The tests check onchain exit keys and delays without spending the coins. They skip `close`,
`reboard`, the intent's optional payout and collateral-funded modes, and script guards
unreachable through the constructors or signed DIA fixtures.
