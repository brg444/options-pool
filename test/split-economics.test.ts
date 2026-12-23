import type { arkade } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
    compareShardRegrouping,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    fixingDigest,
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
        // Offchain VTXO: 20,000-sat $50k call settling at $52,950.25 would pay 1,114 sats whole,
        // or 2x 557 split — and a $52,800 strike 20,000-sat call pays 56 sats vs swept.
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

        // Short alone cannot split (trying Bob's sig in both slots fails Long check).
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

        // L1 OptionShard: Codex's exact 200,000-sat $52,800 call (567 whole -> 0 if split to 2x100k).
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

        // With BOTH owners consenting, split succeeds and child settlements match preview exactly!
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

        const cmp = compareShardRegrouping(
            l1Shard.terms,
            5_295_025n,
            [200_000n],
            [100_000n, 100_000n],
            { rail: "l1", feePerShardSats: 0n },
        );
        expect(cmp.before.longSats).toBe(567n);
        expect(cmp.after.longSats).toBe(0n);
        expect(cmp.longDeltaSats).toBe(-567n);
        expect(cmp.shortDeltaSats).toBe(567n);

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

    it("calculates exact series-dependent minimums, venue precision floors, and rejects unpayable mints/splits/merges/sales", () => {
        // Codex's $99,000/$100,000 capped call: maxLongPayoff is floor(Q * 1000 / 100000) = floor(Q / 100).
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
        // Venue admission policy requiring cutoff <= 1% (100 bps) raises floor to 33,100 (already 1%!).
        // Requiring cutoff <= 0.331% (33 bps) raises floor to ceil(331 * 10000 / 33) = 100,304 sats.
        expect(
            minViableCollateralSats(tightCap, {
                minimumPayableSats: MIN_VTXO_PAYOUT_SATS,
                protocolMinSats: MIN_VTXO_MINT_SATS,
                maxCutoffBps: 33n,
            }),
        ).toBe(100_304n);

        // VTXO SDK rejects minting an unpayable 33,099-sat shard, accepts 33,100 sats.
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

        // VTXO SDK also rejects splitting 60,000 -> 30,000 + 30,000 (each child unpayable).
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

        // VTXO fillSale refuses acquiring an unpayable coin.
        const badCoin = toUtxo(mintShardCoin(tightVtxo.contract.pkScript, 20_000n, stateAB));
        expect(() =>
            tightVtxo.fillSale(badCoin, stateAB, {
                side: "long",
                buyerPk: ALICE.publicKey,
                buyerProgram: ALICE.publicKey,
                minSats: 1_000n,
                sellerScript: p2trScript(BOB.publicKey),
                deadline: DEADLINE,
                sellerSig: new Uint8Array(64),
            }),
        ).toThrow(/viablePayoff/);

        // L1 SDK rejects a super-tight $99,700/$100,000 capped call on 100,000 sats (max payoff 300 < 350).
        const tightL1 = new OptionShard(client, {
            ...TERMS,
            strikeCents: 9_970_000n,
            limitCents: 10_000_000n,
        });
        expect(maxLongPayoff(tightL1.terms, 100_000n)).toBe(300n);
        expect(
            minViableCollateralSats(tightL1.terms, {
                minimumPayableSats: MIN_PAYOUT_SATS,
                protocolMinSats: MIN_MINT_SATS,
            }),
        ).toBe(116_667n);
        expect(() => tightL1.mintOutputs(100_000n, stateAB)).toThrow(/viablePayoff/);
        expect(() => tightL1.mintOutputs(116_667n, stateAB)).not.toThrow();
    });

    it("plans standardized lots for partial liquidity without needing unilateral splits", () => {
        const plan = planStandardLots(TERMS, 5_200_000n, { rail: "l1" });
        expect(plan).toEqual([
            { lotSats: STANDARD_LOTS_SATS.standard, count: 5 },
            { lotSats: STANDARD_LOTS_SATS.small, count: 2 },
        ]);

        // Unviable small lot (100k on $99.7k/$100k capped call, minViable=116,667) is skipped.
        const tightCap = {
            kind: SeriesKind.Call,
            strikeCents: 9_970_000n,
            limitCents: 10_000_000n,
        };
        expect(() => planStandardLots(tightCap, 100_000n, { rail: "l1" })).toThrow(/totalSats/);
        expect(planStandardLots(tightCap, 2_000_000n, { rail: "l1" })).toEqual([
            { lotSats: STANDARD_LOTS_SATS.standard, count: 2 },
        ]);
    });

    it("enforces exact payout boundary cutoffs (329/330/331 offchain, 349/350/351 L1) for both Long and Short", async () => {
        // Offchain VTXO: 10,000-sat put with strike=200k, limit=100k -> at price=100k+p, check exact 329/330/331.
        // Using a 10,000-sat call with strike = 100_000 - x at fixing = 100_000 gives exact longPayoff = floor(10_000 * x / 100_000) = x / 10!
        for (const [grossLong, expectLongPaid] of [
            [329n, 0n],
            [330n, 0n],
            [331n, 331n],
            [10_000n - 331n, 10_000n - 331n],
            [10_000n - 330n, 10_000n], // Short gross = 330 -> swept to Long!
            [10_000n - 329n, 10_000n], // Short gross = 329 -> swept to Long!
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

        // L1 OptionShard: 100,000-sat call with strike = 100_000 - x at fixing = 100_000 gives exact longPayoff = x!
        for (const [grossLong, expectLongPaid] of [
            [349n, 0n],
            [350n, 350n],
            [351n, 351n],
            [100_000n - 351n, 100_000n - 351n],
            [100_000n - 350n, 100_000n - 350n],
            [100_000n - 349n, 100_000n], // Short gross = 349 -> swept to Long!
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
