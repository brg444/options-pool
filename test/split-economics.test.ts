import type { arkade } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
    ANCHOR_SATS,
    compareShardRegrouping,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    fixingDigest,
    longPayoff,
    MAX_SETTLE_FEE_SATS,
    MIN_MINT_SATS,
    MIN_PAYOUT_SATS,
    MIN_VTXO_MINT_SATS,
    MIN_VTXO_PAYOUT_SATS,
    maxLongPayoff,
    minViableCollateralSats,
    OptionShard,
    OptionShardVtxo,
    p2trScript,
    planStandardLots,
    SeriesKind,
    type ShardState,
    STANDARD_LOTS_SATS,
    settlePayouts,
    settleVtxoPayouts,
    type VtxoShardTerms,
} from "../src";
import {
    client,
    DIA_PRINTS,
    deposit,
    keyPair,
    mintShardCoin,
    ORACLES,
    recordTx,
    runOffchain,
    runOnchain,
    STRANGER,
    TERMS,
} from "./helpers";

const ALICE = keyPair(2);
const BOB = keyPair(3);
const [{ expiry: EXPIRY, print: PRINT }] = DIA_PRINTS;
const NOW = EXPIRY - 10_000n;
const DEADLINE = NOW + 3_600n;
const SETTLE_AT = EXPIRY + 60n;
const FALLBACK_AT = EXPIRY + FALLBACK_DELAY_SECONDS;

const stateAB: ShardState = {
    longPk: ALICE.publicKey,
    longProgram: ALICE.publicKey,
    shortPk: BOB.publicKey,
    shortProgram: BOB.publicKey,
};
const sign = (d: Uint8Array, who: { secret: Uint8Array }) => schnorr.sign(d, who.secret);
const toUtxo = (c: { txid: string; vout: number; value: bigint }): arkade.Utxo => ({
    txid: c.txid,
    vout: c.vout,
    value: Number(c.value),
});
const quorum = (exp = EXPIRY, p = PRINT) => {
    const d = fixingDigest(exp, p);
    return [
        { oracle: 0 as const, signature: sign(d, ORACLES[0]) },
        { oracle: 2 as const, signature: sign(d, ORACLES[2]) },
    ] as const;
};
const fbSigs = (exp: bigint, priceCents: bigint) => {
    const d = fallbackFixingDigest(exp, priceCents);
    return [sign(d, ORACLES[0]), sign(d, ORACLES[1]), sign(d, ORACLES[2])] as const;
};

describe("Option A: split/merge consent, series viability, lot planning, and settlement boundaries", () => {
    it("blocks unilateral split on both offchain VTXO and L1 (neither Short nor Long can wipe out the other's payout)", async () => {
        const vtxoTerms: VtxoShardTerms = {
            kind: SeriesKind.Call,
            strikeCents: 5_000_000n,
            limitCents: 0n,
            expiry: EXPIRY,
            oraclePks: TERMS.oraclePks,
            backupPks: TERMS.backupPks,
            emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
        };
        const vtxoShard = new OptionShardVtxo(client, vtxoTerms);
        const vCoin = toUtxo(mintShardCoin(vtxoShard.contract.pkScript, 20_000n, stateAB));
        const vSplitD = vtxoShard.splitDigest(vCoin, 10_000n, DEADLINE);

        // Short alone cannot split (Bob's sig in both slots fails Long check).
        const [vShortOnly] = await runOffchain(
            vtxoShard.contract,
            "split",
            vtxoShard.split(vCoin, stateAB, {
                splitSats: 10_000n,
                deadline: DEADLINE,
                longSig: sign(vSplitD, BOB),
                shortSig: sign(vSplitD, BOB),
            }),
            NOW,
        );
        expect(vShortOnly.valid).toBe(false);

        // Long alone cannot split either.
        const [vLongOnly] = await runOffchain(
            vtxoShard.contract,
            "split",
            vtxoShard.split(vCoin, stateAB, {
                splitSats: 10_000n,
                deadline: DEADLINE,
                longSig: sign(vSplitD, ALICE),
                shortSig: sign(vSplitD, ALICE),
            }),
            NOW,
        );
        expect(vLongOnly.valid).toBe(false);

        // L1 OptionShard: 200,000-sat $52,800 call (567 whole -> 0 if split to 2x100k sponsored).
        const l1Shard = new OptionShard(client, { ...TERMS, strikeCents: 5_280_000n });
        const l1Coin = mintShardCoin(l1Shard.contract.pkScript, 200_000n, stateAB);
        const l1SplitD = l1Shard.splitDigest(l1Coin, 100_000n, DEADLINE);
        const [l1ShortOnly] = await runOnchain(
            l1Shard
                .split(l1Coin, stateAB, {
                    splitSats: 100_000n,
                    deadline: DEADLINE,
                    longSig: sign(l1SplitD, BOB),
                    shortSig: sign(l1SplitD, BOB),
                })
                .fund(deposit(10_000n))
                .change(STRANGER)
                .fee(500n),
            l1Shard.contract,
            "split",
            NOW,
        );
        expect(l1ShortOnly.valid).toBe(false);

        // With BOTH owners consenting, split succeeds and child settlements match preview exactly.
        const splitTx = l1Shard
            .split(l1Coin, stateAB, {
                splitSats: 100_000n,
                deadline: DEADLINE,
                longSig: sign(l1SplitD, ALICE),
                shortSig: sign(l1SplitD, BOB),
            })
            .fund(deposit(10_000n))
            .change(STRANGER)
            .fee(500n)
            .build();
        expect((await runOnchain(splitTx, l1Shard.contract, "split", NOW))[0].valid).toBe(true);
        recordTx(splitTx);

        const cmp = l1Shard.compareRegrouping(5_295_025n, [200_000n], [100_000n, 100_000n], {
            mode: "sponsored",
        });
        expect(cmp.before.longSats).toBe(567n);
        expect(cmp.after.longSats).toBe(0n);
        expect(cmp.longDeltaSats).toBe(-567n);
        expect(cmp.shortDeltaSats).toBe(567n);
        expect(cmp.feeDeltaSats).toBe(0n);

        // Execute sponsored settlement on both children and confirm contract enforces exact preview.
        for (const vout of [0, 1]) {
            const child = { txid: splitTx.id, vout, value: 100_000n };
            const [res] = await runOnchain(
                l1Shard
                    .settle(child, stateAB, PRINT, quorum(), 0n)
                    .fund(deposit(10_000n))
                    .change(STRANGER)
                    .fee(500n),
                l1Shard.contract,
                "settle",
                SETTLE_AT,
            );
            expect(res.valid).toBe(true);
        }
    });

    it("preserves permanent regressions for fully consented offchain splits (call Long 400->0, put Short 400->0, and asymmetric split)", async () => {
        // 1. 20,000-sat call where Long entitlement is 400 sats whole -> 0 sats when split 10k + 10k.
        const callTerms: VtxoShardTerms = {
            kind: SeriesKind.Call,
            strikeCents: 98_000n,
            limitCents: 0n,
            expiry: EXPIRY,
            oraclePks: TERMS.oraclePks,
            backupPks: TERMS.backupPks,
            emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
        };
        const callShard = new OptionShardVtxo(client, callTerms);
        const callCmp = callShard.compareRegrouping(100_000n, [20_000n], [10_000n, 10_000n]);
        expect(callCmp.before.longSats).toBe(400n);
        expect(callCmp.before.shortSats).toBe(19_600n);
        expect(callCmp.after.longSats).toBe(0n);
        expect(callCmp.after.shortSats).toBe(20_000n);
        expect(callCmp.longDeltaSats).toBe(-400n);

        const callCoin = toUtxo(mintShardCoin(callShard.contract.pkScript, 20_000n, stateAB));
        const callSplitD = callShard.splitDigest(callCoin, 10_000n, DEADLINE);
        const callSplitBuilt = await callShard
            .split(callCoin, stateAB, {
                splitSats: 10_000n,
                deadline: DEADLINE,
                longSig: sign(callSplitD, ALICE),
                shortSig: sign(callSplitD, BOB),
            })
            .build();
        expect((await runOffchain(callShard.contract, "split", callSplitBuilt, NOW))[0].valid).toBe(
            true,
        );
        recordTx(callSplitBuilt.arkTx);

        let callShortPaid = 0n;
        for (const vout of [0, 1]) {
            const child: arkade.Utxo = { txid: callSplitBuilt.arkTx.id, vout, value: 10_000 };
            const settleBuilt = await callShard
                .settleFallback(child, stateAB, 100_000n, fbSigs(EXPIRY, 100_000n))
                .build();
            expect(
                (
                    await runOffchain(
                        callShard.contract,
                        "settleFallback",
                        settleBuilt,
                        FALLBACK_AT,
                    )
                )[0].valid,
            ).toBe(true);
            // Swept entirely to Short: vout 0 is 10,000 sats to BOB (no Long output).
            expect(settleBuilt.arkTx.getOutput(0).amount).toBe(10_000n);
            expect(settleBuilt.arkTx.getOutput(0).script).toEqual(p2trScript(BOB.publicKey));
            callShortPaid += settleBuilt.arkTx.getOutput(0).amount ?? 0n;
        }
        expect(callShortPaid).toBe(callCmp.after.shortSats);

        // 2. 20,000-sat put where Short entitlement is 400 sats whole -> 0 sats when split 10k + 10k.
        // At price = 100_000, strike = 198_000 (limit = 0): diff = 98_000 -> long = 19_600, short = 400.
        const putTerms: VtxoShardTerms = {
            kind: SeriesKind.Put,
            strikeCents: 198_000n,
            limitCents: 0n,
            expiry: EXPIRY,
            oraclePks: TERMS.oraclePks,
            backupPks: TERMS.backupPks,
            emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
        };
        const putShard = new OptionShardVtxo(client, putTerms);
        const putCmp = putShard.compareRegrouping(100_000n, [20_000n], [10_000n, 10_000n]);
        expect(putCmp.before.shortSats).toBe(400n);
        expect(putCmp.before.longSats).toBe(19_600n);
        expect(putCmp.after.shortSats).toBe(0n);
        expect(putCmp.after.longSats).toBe(20_000n);
        expect(putCmp.shortDeltaSats).toBe(-400n);

        const putCoin = toUtxo(mintShardCoin(putShard.contract.pkScript, 20_000n, stateAB));
        const putSplitD = putShard.splitDigest(putCoin, 10_000n, DEADLINE);
        const putSplitBuilt = await putShard
            .split(putCoin, stateAB, {
                splitSats: 10_000n,
                deadline: DEADLINE,
                longSig: sign(putSplitD, ALICE),
                shortSig: sign(putSplitD, BOB),
            })
            .build();
        expect((await runOffchain(putShard.contract, "split", putSplitBuilt, NOW))[0].valid).toBe(
            true,
        );
        recordTx(putSplitBuilt.arkTx);

        for (const vout of [0, 1]) {
            const child: arkade.Utxo = { txid: putSplitBuilt.arkTx.id, vout, value: 10_000 };
            const settleBuilt = await putShard
                .settleFallback(child, stateAB, 100_000n, fbSigs(EXPIRY, 100_000n))
                .build();
            expect(
                (
                    await runOffchain(putShard.contract, "settleFallback", settleBuilt, FALLBACK_AT)
                )[0].valid,
            ).toBe(true);
            // Swept entirely to Long: vout 0 is 10,000 sats to ALICE (no Short output).
            expect(settleBuilt.arkTx.getOutput(0).amount).toBe(10_000n);
            expect(settleBuilt.arkTx.getOutput(0).script).toEqual(p2trScript(ALICE.publicKey));
        }

        // 3. Asymmetric split where ONLY ONE child loses its payment:
        // 25,000-sat call at 2.5% payoff (625 sats whole) split into 10,000 (250 -> 0) + 15,000 (375 -> 375).
        const asymTerms: VtxoShardTerms = {
            kind: SeriesKind.Call,
            strikeCents: 97_500n,
            limitCents: 0n,
            expiry: EXPIRY,
            oraclePks: TERMS.oraclePks,
            backupPks: TERMS.backupPks,
            emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
        };
        const asymShard = new OptionShardVtxo(client, asymTerms);
        const asymCmp = asymShard.compareRegrouping(100_000n, [25_000n], [10_000n, 15_000n]);
        expect(asymCmp.before.longSats).toBe(625n);
        expect(asymCmp.after.longSats).toBe(375n);
        expect(asymCmp.longDeltaSats).toBe(-250n);

        const asymCoin = toUtxo(mintShardCoin(asymShard.contract.pkScript, 25_000n, stateAB));
        const asymSplitD = asymShard.splitDigest(asymCoin, 10_000n, DEADLINE);
        const asymSplitBuilt = await asymShard
            .split(asymCoin, stateAB, {
                splitSats: 10_000n,
                deadline: DEADLINE,
                longSig: sign(asymSplitD, ALICE),
                shortSig: sign(asymSplitD, BOB),
            })
            .build();
        expect((await runOffchain(asymShard.contract, "split", asymSplitBuilt, NOW))[0].valid).toBe(
            true,
        );
        recordTx(asymSplitBuilt.arkTx);

        const smallBuilt = await asymShard
            .settleFallback(
                { txid: asymSplitBuilt.arkTx.id, vout: 0, value: 10_000 },
                stateAB,
                100_000n,
                fbSigs(EXPIRY, 100_000n),
            )
            .build();
        expect(
            (await runOffchain(asymShard.contract, "settleFallback", smallBuilt, FALLBACK_AT))[0]
                .valid,
        ).toBe(true);
        expect(smallBuilt.arkTx.getOutput(0).amount).toBe(10_000n);
        expect(smallBuilt.arkTx.getOutput(0).script).toEqual(p2trScript(BOB.publicKey));

        const largeBuilt = await asymShard
            .settleFallback(
                { txid: asymSplitBuilt.arkTx.id, vout: 1, value: 15_000 },
                stateAB,
                100_000n,
                fbSigs(EXPIRY, 100_000n),
            )
            .build();
        expect(
            (await runOffchain(asymShard.contract, "settleFallback", largeBuilt, FALLBACK_AT))[0]
                .valid,
        ).toBe(true);
        expect(largeBuilt.arkTx.getOutput(0).amount).toBe(375n);
        expect(largeBuilt.arkTx.getOutput(0).script).toEqual(p2trScript(ALICE.publicKey));
        expect(largeBuilt.arkTx.getOutput(1).amount).toBe(14_625n);
        expect(largeBuilt.arkTx.getOutput(1).script).toEqual(p2trScript(BOB.publicKey));
    });

    it("handles inverse put spreads settling below their lower strike (Bitcoin payoff grows as price falls)", async () => {
        // Offchain: $100,000/$99,000 put spread on 10,000 sats pays 101 sats at $99,000,
        // 400 sats at $25,000, and 10,000 sats at $1,000 or below.
        const vtxoPutSpread: VtxoShardTerms = {
            kind: SeriesKind.Put,
            strikeCents: 10_000_000n,
            limitCents: 9_900_000n,
            expiry: EXPIRY,
            oraclePks: TERMS.oraclePks,
            backupPks: TERMS.backupPks,
            emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
        };
        expect(longPayoff(vtxoPutSpread, 9_900_000n, 10_000n)).toBe(101n);
        expect(longPayoff(vtxoPutSpread, 2_500_000n, 10_000n)).toBe(400n);
        expect(maxLongPayoff(vtxoPutSpread, 10_000n)).toBe(10_000n);
        expect(
            minViableCollateralSats(vtxoPutSpread, {
                minimumPayableSats: MIN_VTXO_PAYOUT_SATS,
                protocolMinSats: MIN_VTXO_MINT_SATS,
            }),
        ).toBe(10_000n);
        // Optional venue policy requiring payability already at the lower strike ($99,000):
        // ceil(331 * 9,900,000 / 100,000) = 32,769 sats.
        expect(
            minViableCollateralSats(vtxoPutSpread, {
                minimumPayableSats: MIN_VTXO_PAYOUT_SATS,
                protocolMinSats: MIN_VTXO_MINT_SATS,
                requirePayableAtLimit: true,
            }),
        ).toBe(32_769n);
        expect(longPayoff(vtxoPutSpread, 9_900_000n, 32_768n)).toBe(330n);
        expect(longPayoff(vtxoPutSpread, 9_900_000n, 32_769n)).toBe(331n);

        const vShard = new OptionShardVtxo(client, vtxoPutSpread);
        expect(() => vShard.mintOutputs(10_000n, stateAB)).not.toThrow();
        const vCoin = toUtxo(mintShardCoin(vShard.contract.pkScript, 10_000n, stateAB));
        const vBuilt = await vShard
            .settleFallback(vCoin, stateAB, 2_500_000n, fbSigs(EXPIRY, 2_500_000n))
            .build();
        expect(
            (await runOffchain(vShard.contract, "settleFallback", vBuilt, FALLBACK_AT))[0].valid,
        ).toBe(true);
        expect(vBuilt.arkTx.getOutput(0).amount).toBe(400n);
        expect(vBuilt.arkTx.getOutput(1).amount).toBe(9_600n);

        // L1: $100,000/$99,900 put spread on 100,000 sats pays 100 sats at $99,900,
        // 400 sats at $25,000, and 100,000 sats at $100 or below.
        const l1PutSpread = {
            ...TERMS,
            kind: SeriesKind.Put,
            strikeCents: 10_000_000n,
            limitCents: 9_990_000n,
        };
        expect(longPayoff(l1PutSpread, 9_990_000n, 100_000n)).toBe(100n);
        expect(longPayoff(l1PutSpread, 2_500_000n, 100_000n)).toBe(400n);
        expect(maxLongPayoff(l1PutSpread, 100_000n)).toBe(100_000n);
        expect(
            minViableCollateralSats(l1PutSpread, {
                minimumPayableSats: MIN_PAYOUT_SATS,
                protocolMinSats: MIN_MINT_SATS,
            }),
        ).toBe(100_000n);
        // Optional venue policy at lower strike ($99,900): ceil(350 * 9,990,000 / 10,000) = 349,650.
        expect(
            minViableCollateralSats(l1PutSpread, {
                minimumPayableSats: MIN_PAYOUT_SATS,
                protocolMinSats: MIN_MINT_SATS,
                requirePayableAtLimit: true,
            }),
        ).toBe(349_650n);
        expect(() =>
            planStandardLots(l1PutSpread, 100_000n, { rail: "l1", requirePayableAtLimit: true }),
        ).toThrow(/totalSats/);

        const l1Shard = new OptionShard(client, l1PutSpread);
        expect(() => l1Shard.mintOutputs(100_000n, stateAB)).not.toThrow();
        const l1Coin = mintShardCoin(l1Shard.contract.pkScript, 100_000n, stateAB);
        const l1Tx = l1Shard
            .settleFallback(l1Coin, stateAB, 2_500_000n, fbSigs(EXPIRY, 2_500_000n), 0n)
            .fund(deposit(10_000n))
            .change(STRANGER)
            .fee(500n)
            .build();
        expect(
            (await runOnchain(l1Tx, l1Shard.contract, "settleFallback", FALLBACK_AT))[0].valid,
        ).toBe(true);
        expect(l1Tx.getOutput(0).amount).toBe(400n);
        expect(l1Tx.getOutput(1).amount).toBe(99_600n);
    });

    it("matches L1 regrouping comparisons against actual settlement builder defaults, anchors, and fee caps", async () => {
        const shard = new OptionShard(client, { ...TERMS, maxSettleFeeSats: 5_000n });
        const priceCents = 5_295_025n;

        // Default funding mode is `max-fee` (5,000 sats/shard = 4,760 miner + 240 P2A anchor),
        // matching OptionShard.settle() when feeSats is omitted!
        const defaultCmp = shard.compareRegrouping(priceCents, [400_000n], [200_000n, 200_000n]);
        expect(defaultCmp.before.feeSats).toBe(5_000n);
        expect(defaultCmp.before.anchorSats).toBe(ANCHOR_SATS);
        expect(defaultCmp.before.minerFeeSats).toBe(5_000n - ANCHOR_SATS);
        expect(defaultCmp.after.feeSats).toBe(10_000n);
        expect(defaultCmp.after.anchorSats).toBe(2n * ANCHOR_SATS);
        expect(defaultCmp.after.minerFeeSats).toBe(10_000n - 2n * ANCHOR_SATS);
        expect(defaultCmp.feeDeltaSats).toBe(5_000n);

        // Verify default preview matches actual default-fee OptionShard.settle() outputs & VM!
        const coin400 = mintShardCoin(shard.contract.pkScript, 400_000n, stateAB);
        const tx400 = shard.settle(coin400, stateAB, PRINT, quorum()).build();
        expect((await runOnchain(tx400, shard.contract, "settle", SETTLE_AT))[0].valid).toBe(true);
        expect(tx400.getOutput(0).amount).toBe(defaultCmp.before.longSats);
        expect(tx400.getOutput(1).amount).toBe(defaultCmp.before.shortSats);
        expect(tx400.getOutput(2).amount).toBe(ANCHOR_SATS);
        expect(tx400.fee).toBe(defaultCmp.before.minerFeeSats);

        const coin200a = mintShardCoin(shard.contract.pkScript, 200_000n, stateAB);
        const tx200 = shard.settle(coin200a, stateAB, PRINT, quorum()).build();
        expect((await runOnchain(tx200, shard.contract, "settle", SETTLE_AT))[0].valid).toBe(true);
        expect(2n * (tx200.getOutput(0).amount ?? 0n)).toBe(defaultCmp.after.longSats);
        expect(2n * (tx200.getOutput(1).amount ?? 0n)).toBe(defaultCmp.after.shortSats);
        expect(2n * (tx200.getOutput(2).amount ?? 0n)).toBe(defaultCmp.after.anchorSats);
        expect(2n * tx200.fee).toBe(defaultCmp.after.minerFeeSats);

        // Explicit self-paid fee scenario matches settle(..., 1_000n).
        const selfPaid = shard.compareRegrouping(priceCents, [400_000n], [200_000n, 200_000n], {
            mode: "self-paid",
            feePerShardSats: 1_000n,
        });
        expect(selfPaid.before.feeSats).toBe(1_000n);
        expect(selfPaid.before.anchorSats).toBe(ANCHOR_SATS);
        expect(selfPaid.before.minerFeeSats).toBe(760n);
        expect(selfPaid.after.feeSats).toBe(2_000n);
        expect(selfPaid.after.anchorSats).toBe(480n);
        expect(selfPaid.after.minerFeeSats).toBe(1_520n);
        const txSelfPaid = shard.settle(coin400, stateAB, PRINT, quorum(), 1_000n).build();
        expect(txSelfPaid.getOutput(0).amount).toBe(selfPaid.before.longSats);
        expect(txSelfPaid.getOutput(1).amount).toBe(selfPaid.before.shortSats);
        expect(txSelfPaid.fee).toBe(selfPaid.before.minerFeeSats);

        // Sponsored scenario explicitly deducts 0 fees and 0 anchors.
        const sponsored = shard.compareRegrouping(priceCents, [400_000n], [200_000n, 200_000n], {
            mode: "sponsored",
        });
        expect(sponsored.before.feeSats).toBe(0n);
        expect(sponsored.after.feeSats).toBe(0n);
        expect(sponsored.before.anchorSats).toBe(0n);
        expect(sponsored.after.anchorSats).toBe(0n);

        // Series with maxSettleFeeSats < ANCHOR_SATS defaults to 0n (same as OptionShard.defaultSettleFee()).
        const subAnchorCmp = compareShardRegrouping(
            TERMS,
            priceCents,
            [400_000n],
            [200_000n, 200_000n],
            {
                rail: "l1",
                maxSettleFeeSats: ANCHOR_SATS - 1n,
            },
        );
        expect(subAnchorCmp.before.feeSats).toBe(0n);
        expect(subAnchorCmp.after.feeSats).toBe(0n);

        // Rejects invalid fees/caps that OptionShard.settle() would refuse.
        expect(() =>
            shard.compareRegrouping(priceCents, [400_000n], [200_000n, 200_000n], {
                mode: "self-paid",
                feePerShardSats: 0n,
            }),
        ).toThrow(/feePerShardSats/);
        expect(() =>
            shard.compareRegrouping(priceCents, [400_000n], [200_000n, 200_000n], {
                mode: "self-paid",
                feePerShardSats: ANCHOR_SATS - 1n,
            }),
        ).toThrow(/feePerShardSats/);
        expect(() =>
            shard.compareRegrouping(priceCents, [400_000n], [200_000n, 200_000n], {
                mode: "self-paid",
                feePerShardSats: 5_001n,
            }),
        ).toThrow(/feePerShardSats/);
        expect(() =>
            compareShardRegrouping(TERMS, priceCents, [400_000n], [200_000n, 200_000n], {
                rail: "l1",
                maxSettleFeeSats: MAX_SETTLE_FEE_SATS + 1n,
            }),
        ).toThrow(/maxSettleFeeSats/);
    });

    it("enforces series-dependent minimums and rejects unpayable mints, splits, merges, and sales on both rails", () => {
        // $99,000/$100,000 capped call: maxLongPayoff is floor(Q / 100) -> VTXO minViable = 33,100.
        const tightCap = {
            kind: SeriesKind.Call,
            strikeCents: 9_900_000n,
            limitCents: 10_000_000n,
        };
        expect(maxLongPayoff(tightCap, 10_000n)).toBe(100n);
        expect(maxLongPayoff(tightCap, 33_099n)).toBe(330n);
        expect(maxLongPayoff(tightCap, 33_100n)).toBe(331n);
        expect(
            minViableCollateralSats(tightCap, {
                minimumPayableSats: MIN_VTXO_PAYOUT_SATS,
                protocolMinSats: MIN_VTXO_MINT_SATS,
            }),
        ).toBe(33_100n);
        expect(
            minViableCollateralSats(tightCap, {
                minimumPayableSats: MIN_VTXO_PAYOUT_SATS,
                protocolMinSats: MIN_VTXO_MINT_SATS,
                maxCutoffBps: 33n,
            }),
        ).toBe(100_304n);

        // VTXO: mint, split, merge, fillSale all enforce viability.
        const tightVtxo = new OptionShardVtxo(client, {
            ...tightCap,
            expiry: EXPIRY,
            oraclePks: TERMS.oraclePks,
            backupPks: TERMS.backupPks,
            emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
        });
        expect(() => tightVtxo.mintOutputs(10_000n, stateAB)).toThrow(/viablePayoff/);
        expect(() => tightVtxo.mintOutputs(33_099n, stateAB)).toThrow(/viablePayoff/);
        expect(() => tightVtxo.mintOutputs(33_100n, stateAB)).not.toThrow();

        const coin60k = toUtxo(mintShardCoin(tightVtxo.contract.pkScript, 60_000n, stateAB));
        const d60 = tightVtxo.splitDigest(coin60k, 30_000n, DEADLINE);
        expect(() =>
            tightVtxo.split(coin60k, stateAB, {
                splitSats: 30_000n,
                deadline: DEADLINE,
                longSig: sign(d60, ALICE),
                shortSig: sign(d60, BOB),
            }),
        ).toThrow(/viablePayoff/);

        const vBad0 = toUtxo(mintShardCoin(tightVtxo.contract.pkScript, 15_000n, stateAB));
        const vBad1 = toUtxo(mintShardCoin(tightVtxo.contract.pkScript, 15_000n, stateAB));
        expect(() =>
            tightVtxo.merge(vBad0, vBad1, stateAB, {
                deadline: DEADLINE,
                longSig: new Uint8Array(64),
                shortSig: new Uint8Array(64),
            }),
        ).toThrow(/viablePayoff/);
        const vOkMerge = toUtxo(mintShardCoin(tightVtxo.contract.pkScript, 20_000n, stateAB));
        expect(() =>
            tightVtxo.merge(vBad0, vOkMerge, stateAB, {
                deadline: DEADLINE,
                longSig: new Uint8Array(64),
                shortSig: new Uint8Array(64),
            }),
        ).not.toThrow();

        expect(() =>
            tightVtxo.fillSale(vBad0, stateAB, {
                side: "long",
                buyerPk: ALICE.publicKey,
                buyerProgram: ALICE.publicKey,
                minSats: 1_000n,
                sellerScript: p2trScript(BOB.publicKey),
                deadline: DEADLINE,
                sellerSig: new Uint8Array(64),
            }),
        ).toThrow(/viablePayoff/);

        // L1: super-tight $99,850/$100,000 capped call (maxPayoff = floor(Q * 15 / 10000), minViable = 233,334).
        const tightL1 = new OptionShard(client, {
            ...TERMS,
            strikeCents: 9_985_000n,
            limitCents: 10_000_000n,
        });
        expect(maxLongPayoff(tightL1.terms, 100_000n)).toBe(150n);
        expect(
            minViableCollateralSats(tightL1.terms, {
                minimumPayableSats: MIN_PAYOUT_SATS,
                protocolMinSats: MIN_MINT_SATS,
            }),
        ).toBe(233_334n);
        expect(() => tightL1.mintOutputs(200_000n, stateAB)).toThrow(/viablePayoff/);
        expect(() => tightL1.mintOutputs(233_334n, stateAB)).not.toThrow();

        // L1 split rejects unpayable children (300k -> 150k + 150k).
        const l1Coin300 = mintShardCoin(tightL1.contract.pkScript, 300_000n, stateAB);
        expect(() =>
            tightL1.split(l1Coin300, stateAB, {
                splitSats: 150_000n,
                deadline: DEADLINE,
                longSig: new Uint8Array(64),
                shortSig: new Uint8Array(64),
            }),
        ).toThrow(/viablePayoff/);

        // L1 merge rejects unpayable combined total (100k + 100k = 200k < 233,334), accepts 150k + 150k.
        const l1Bad0 = mintShardCoin(tightL1.contract.pkScript, 100_000n, stateAB);
        const l1Bad1 = mintShardCoin(tightL1.contract.pkScript, 100_000n, stateAB);
        expect(() =>
            tightL1.merge(l1Bad0, l1Bad1, stateAB, {
                deadline: DEADLINE,
                longSig: new Uint8Array(64),
                shortSig: new Uint8Array(64),
            }),
        ).toThrow(/viablePayoff/);
        const l1Ok0 = mintShardCoin(tightL1.contract.pkScript, 150_000n, stateAB);
        const l1Ok1 = mintShardCoin(tightL1.contract.pkScript, 150_000n, stateAB);
        expect(() =>
            tightL1.merge(l1Ok0, l1Ok1, stateAB, {
                deadline: DEADLINE,
                longSig: new Uint8Array(64),
                shortSig: new Uint8Array(64),
            }),
        ).not.toThrow();

        // L1 fillSale refuses acquiring an unpayable coin.
        expect(() =>
            tightL1.fillSale(l1Bad0, stateAB, {
                side: "long",
                buyerPk: ALICE.publicKey,
                buyerProgram: ALICE.publicKey,
                minSats: 1_000n,
                sellerScript: p2trScript(BOB.publicKey),
                deadline: DEADLINE,
                sellerSig: new Uint8Array(64),
            }),
        ).toThrow(/viablePayoff/);
    });

    it("plans standardized and arbitrary custom lot denominations exactly (including non-greedy sets)", () => {
        // Default canonical ladder.
        expect(planStandardLots(TERMS, 5_200_000n, { rail: "l1" })).toEqual([
            { lotSats: STANDARD_LOTS_SATS.standard, count: 5 },
            { lotSats: STANDARD_LOTS_SATS.small, count: 2 },
        ]);

        // Unviable small lot (100k on $99.7k/$100k capped call, minViable = 116,667) is filtered out.
        const tightCap = {
            kind: SeriesKind.Call,
            strikeCents: 9_970_000n,
            limitCents: 10_000_000n,
        };
        expect(() => planStandardLots(tightCap, 100_000n, { rail: "l1" })).toThrow(/totalSats/);
        expect(planStandardLots(tightCap, 2_000_000n, { rail: "l1" })).toEqual([
            { lotSats: STANDARD_LOTS_SATS.standard, count: 2 },
        ]);

        // Codex's 2-denomination non-greedy case: 600k with [400k, 300k] -> 2 x 300k.
        expect(
            planStandardLots(TERMS, 600_000n, {
                rail: "l1",
                lots: [400_000n, 300_000n],
            }),
        ).toEqual([{ lotSats: 300_000n, count: 2 }]);

        // Duplicate entries in custom lots are ignored cleanly.
        expect(
            planStandardLots(TERMS, 600_000n, {
                rail: "l1",
                lots: [300_000n, 400_000n, 300_000n],
            }),
        ).toEqual([{ lotSats: 300_000n, count: 2 }]);

        // 3-denomination non-greedy cases (DP path): 700k -> 400k + 300k; 1,100k -> 3 shards.
        expect(
            planStandardLots(TERMS, 700_000n, {
                rail: "l1",
                lots: [500_000n, 400_000n, 300_000n],
            }),
        ).toEqual([
            { lotSats: 400_000n, count: 1 },
            { lotSats: 300_000n, count: 1 },
        ]);
        const plan1100 = planStandardLots(TERMS, 1_100_000n, {
            rail: "l1",
            lots: [500_000n, 400_000n, 300_000n],
        });
        expect(plan1100.reduce((s, a) => s + a.lotSats * BigInt(a.count), 0n)).toBe(1_100_000n);
        expect(plan1100.reduce((s, a) => s + a.count, 0)).toBe(3);

        // Large coprime 3-denomination case (branch-and-bound path, scaled target > 200,000):
        // 1,100,000 with [500,001, 400,000, 300,000] -> 2 x 400,000 + 1 x 300,000 (3 shards).
        expect(
            planStandardLots(TERMS, 1_100_000n, {
                rail: "l1",
                lots: [500_001n, 400_000n, 300_000n],
            }),
        ).toEqual([
            { lotSats: 400_000n, count: 2 },
            { lotSats: 300_000n, count: 1 },
        ]);

        // Genuinely unpartitionable totals still throw clearly.
        expect(() =>
            planStandardLots(TERMS, 500_000n, {
                rail: "l1",
                lots: [400_000n, 300_000n],
            }),
        ).toThrow(/cannot be partitioned/);
    });

    it("enforces exact payout boundary cutoffs (329/330/331 offchain, 349/350/351 L1) for both Long and Short", async () => {
        for (const [grossLong, expectLongPaid] of [
            [329n, 0n],
            [330n, 0n],
            [331n, 331n],
            [10_000n - 331n, 10_000n - 331n],
            [10_000n - 330n, 10_000n],
            [10_000n - 329n, 10_000n],
        ] as const) {
            const vTerms: VtxoShardTerms = {
                kind: SeriesKind.Call,
                strikeCents: 100_000n - grossLong * 10n,
                limitCents: 0n,
                expiry: EXPIRY,
                oraclePks: TERMS.oraclePks,
                backupPks: TERMS.backupPks,
                emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
            };
            const preview = settleVtxoPayouts(vTerms, 100_000n, 10_000n);
            expect(preview.longGrossSats).toBe(grossLong);
            expect(preview.longSats).toBe(expectLongPaid);
            expect(preview.shortSats).toBe(10_000n - expectLongPaid);

            const vShard = new OptionShardVtxo(client, vTerms);
            const coin = toUtxo(mintShardCoin(vShard.contract.pkScript, 10_000n, stateAB));
            const [res] = await runOffchain(
                vShard.contract,
                "settleFallback",
                vShard.settleFallback(coin, stateAB, 100_000n, fbSigs(EXPIRY, 100_000n)),
                FALLBACK_AT,
            );
            expect(res.valid).toBe(true);
        }

        for (const [grossLong, expectLongPaid] of [
            [349n, 0n],
            [350n, 350n],
            [351n, 351n],
            [100_000n - 351n, 100_000n - 351n],
            [100_000n - 350n, 100_000n - 350n],
            [100_000n - 349n, 100_000n],
        ] as const) {
            const l1Terms = { ...TERMS, strikeCents: 100_000n - grossLong };
            const preview = settlePayouts(l1Terms, 100_000n, 100_000n, 0n);
            expect(preview.longSats).toBe(expectLongPaid);
            expect(preview.shortSats).toBe(100_000n - expectLongPaid);

            const l1Shard = new OptionShard(client, l1Terms);
            const coin = mintShardCoin(l1Shard.contract.pkScript, 100_000n, stateAB);
            const [res] = await runOnchain(
                l1Shard
                    .settleFallback(coin, stateAB, 100_000n, fbSigs(EXPIRY, 100_000n), 0n)
                    .fund(deposit(10_000n))
                    .change(STRANGER)
                    .fee(500n),
                l1Shard.contract,
                "settleFallback",
                FALLBACK_AT,
            );
            expect(res.valid).toBe(true);
        }
    });
});
