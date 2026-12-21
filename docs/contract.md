# How an option works

The writer puts up collateral. The holder pays a premium for a potential payout based on the
BTC/USD price at expiry. Two contracts handle the trade.

## OptionIntent

1. The writer locks the collateral in an `OptionIntent` and can go offline.
2. Before `deadline`, the holder calls `intent.fill` with the premium. The writer receives the
   premium and the collateral moves to the `OptionVault`.

Either side can start the trade. If the holder locks the premium first, the writer fills the
intent with the collateral. A fill returns any excess to the depositor. If the holder deposits
1–330 sats more than the premium, the change is too small and the intent cannot be filled.

The `deadline` comes before `expiry`. At or after the deadline, anyone can call `intent.cancel`
to return the full deposit to the depositor.

## OptionVault

Anyone can settle or refund the vault. The contract fixes the payouts, so neither party needs
to sign. Offchain deadlines use the operator's clock.

| Method | Earliest time after expiry | Required oracle signature |
| --- | --- | --- |
| `vault.settle` | 60 seconds | Primary oracle |
| `vault.settleWithBackup` | 6 hours | Either backup oracle |
| `vault.refund` | `voidAfterSeconds` (at least 7 days) | None |

**Settlement.** Both settlement methods require a BTC/USD price report (a DIA print) signed
by one of the vault's two pinned DIA keys. The print must be timestamped between `expiry` and
`expiry + 60`, inclusive, even when using a backup oracle. The oracle signs
`fixingDigest(expiry, print)`. The vault rounds the price to cents, pays the holder the amount
computed by `holderPayoff` and gives the writer the rest.

**Refund.** The holder gets the premium back from the vault and the writer gets the rest.
Settlement stays open after refunds become available. The first successful spend wins.

In either case, if one payout is 330 sats or less, the other party gets the whole vault.

## Other ways to spend

- Both parties can sign a `close` before its own deadline. Either party or `backupPk` can sign
  a batch renewal (`reboard`). Neither method has a TypeScript wrapper.
- Onchain, the depositor can reclaim an intent after the operator's exit delay. The writer and
  holder can spend the vault together after `finalExitDelaySeconds`. After `fallbackDelaySeconds`,
  either party can spend it with `backupPk`.

See the README for a [TypeScript example](../README.md#usage) and
[trust assumptions and limits](../README.md#trust-and-limits).
