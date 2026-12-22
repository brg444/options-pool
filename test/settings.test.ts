import { Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import {
    ANCHOR_SATS,
    ANCHOR_SCRIPT,
    CONFIRMATIONS,
    centsOf,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    fixingDigest,
    MAX_SETTLE_FEE_SATS,
    MIN_MINT_SATS,
    OnchainSpend,
    OptionShard,
    p2trScript,
    SeriesKind,
    type ShardState,
    settlePayouts,
} from "../src";
import {
    client,
    DIA_PRINTS,
    deposit,
    keyPair,
    mintShardCoin,
    ORACLES,
    runOnchain,
    TERMS,
} from "./helpers";

const [{ expiry, print }] = DIA_PRINTS;
const SETTLE_AT = expiry + 60n;
const FALLBACK_AT = expiry + FALLBACK_DELAY_SECONDS;
const ALICE = keyPair(2);
const BOB = keyPair(3);
const ATTACKER = keyPair(40);
const state: ShardState = {
    longPk: ALICE.publicKey,
    longProgram: ALICE.publicKey,
    shortPk: BOB.publicKey,
    shortProgram: BOB.publicKey,
};
const spk = (p: { publicKey: Uint8Array }) => p2trScript(p.publicKey);
const quorum = (exp = expiry, p = print) => {
    const digest = fixingDigest(exp, p);
    return [
        { oracle: 0 as const, signature: schnorr.sign(digest, ORACLES[0].secret) },
        { oracle: 2 as const, signature: schnorr.sign(digest, ORACLES[2].secret) },
    ] as const;
};
const fallbackSigs = (exp: bigint, priceCents: bigint) => {
    const digest = fallbackFixingDigest(exp, priceCents);
    return [
        schnorr.sign(digest, ORACLES[0].secret),
        schnorr.sign(digest, ORACLES[1].secret),
        schnorr.sign(digest, ORACLES[2].secret),
    ] as const;
};

const shard = new OptionShard(client, { ...TERMS, maxSettleFeeSats: 2_000n });
const paid = (spend: OnchainSpend) =>
    spend.fund(deposit(20_000n, 41)).change(spk(ATTACKER)).fee(1_000n);

function seeded(seed: number) {
    let x = seed >>> 0;
    return () => {
        x = (x + 0x6d2b79f5) >>> 0;
        let t = Math.imul(x ^ (x >>> 15), 1 | x);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe("Step 1 settings: sizes, settleFallback, v3 and P2A anchor", () => {
    describe("sizes and constructor bounds", () => {
        it("enforces MIN_MINT = 100,000 sats and maxSettleFeeSats <= 5,000", async () => {
            expect(MIN_MINT_SATS).toBe(100_000n);
            expect(MAX_SETTLE_FEE_SATS).toBe(5_000n);

            expect(
                () => new OptionShard(client, { ...TERMS, maxSettleFeeSats: 5_000n }),
            ).not.toThrow();
            expect(() => new OptionShard(client, { ...TERMS, maxSettleFeeSats: 5_001n })).toThrow(
                "maxSettleFeeSats",
            );
            expect(() => shard.mintOutputs(99_999n, state)).toThrow("collateralSats");
            expect(() => shard.mintOutputs(100_000n, state)).not.toThrow();
            expect(() => settlePayouts(shard.terms, centsOf(print.price), 99_999n, 0n)).toThrow(
                "lockedSats",
            );

            // Contract also refuses a 99,999-sat shard minted outside the SDK.
            const tiny = mintShardCoin(shard.contract.pkScript, 99_999n, state);
            const priceCents = centsOf(print.price);
            const rawSettle = new OnchainSpend(
                client,
                [
                    {
                        contract: shard.contract,
                        fn: "settleFallback",
                        args: [priceCents, ...fallbackSigs(expiry, priceCents)],
                        coin: tiny,
                    },
                ],
                [{ script: spk(BOB), amount: 99_759n }],
            )
                .version(3)
                .fee(0n);
            const [res] = await runOnchain(
                rawSettle,
                shard.contract,
                "settleFallback",
                FALLBACK_AT,
            );
            expect(res?.valid).toBe(false);
            expect(res?.error).toContain("OP_VERIFY");
        });
    });

    describe("settleFallback authorization and timing", () => {
        const priceCents = centsOf(print.price);

        it("settles from expiry + 86400 in self-paid and sponsored modes", async () => {
            const sigs = fallbackSigs(expiry, priceCents);
            for (const feeSats of [0n, ANCHOR_SATS, 2_000n]) {
                const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
                const spend = shard.settleFallback(coin, state, priceCents, sigs, feeSats);
                const tx = (feeSats === 0n ? paid(spend) : spend).build();
                expect(tx.version).toBe(3);
                expect(tx.getInput(0).sequence).toBe(CONFIRMATIONS);
                const [res] = await runOnchain(tx, shard.contract, "settleFallback", FALLBACK_AT);
                expect(res?.error).toBeUndefined();
                expect(res?.valid).toBe(true);
            }
        });

        it("refuses fallback at expiry + 86399 (1 second early)", async () => {
            const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
            const spend = shard.settleFallback(
                coin,
                state,
                priceCents,
                fallbackSigs(expiry, priceCents),
            );
            const [res] = await runOnchain(
                spend,
                shard.contract,
                "settleFallback",
                FALLBACK_AT - 1n,
            );
            expect(res?.valid).toBe(false);
            expect(res?.error).toContain("OP_VERIFY");
        });

        it("refuses two valid signatures (each oracle slot tested) and repeated oracle signatures", async () => {
            const [s0, s1, s2] = fallbackSigs(expiry, priceCents);
            const bad = schnorr.sign(fallbackFixingDigest(expiry, priceCents), ATTACKER.secret);
            const cases: readonly (readonly [Uint8Array, Uint8Array, Uint8Array])[] = [
                [bad, s1, s2], // missing oracle 0
                [s0, bad, s2], // missing oracle 1
                [s0, s1, bad], // missing oracle 2
                [s0, s0, s2], // repeated oracle 0
                [s0, s1, s1], // repeated oracle 1
                [s2, s1, s2], // repeated oracle 2
            ];
            for (const sigs of cases) {
                const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
                const spend = shard.settleFallback(coin, state, priceCents, sigs);
                const [res] = await runOnchain(
                    spend,
                    shard.contract,
                    "settleFallback",
                    FALLBACK_AT,
                );
                expect(res?.valid).toBe(false);
                expect(res?.error).toContain("OP_CHECKSIGFROMSTACK");
            }
        });

        it("refuses a normal fixingDigest signature on settleFallback", async () => {
            const normalDigest = fixingDigest(expiry, print);
            const normalSigs = [
                schnorr.sign(normalDigest, ORACLES[0].secret),
                schnorr.sign(normalDigest, ORACLES[1].secret),
                schnorr.sign(normalDigest, ORACLES[2].secret),
            ] as const;
            const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
            const spend = shard.settleFallback(coin, state, priceCents, normalSigs);
            const [res] = await runOnchain(spend, shard.contract, "settleFallback", FALLBACK_AT);
            expect(res?.valid).toBe(false);
            expect(res?.error).toContain("OP_CHECKSIGFROMSTACK");
        });
    });

    describe("v3 version and P2A anchor rules", () => {
        const priceCents = centsOf(print.price);

        it("keeps non-settlement spends at v2 with a 240-sat P2A anchor by default", () => {
            const coin = mintShardCoin(shard.contract.pkScript, 250_000n, state);
            const sig = schnorr.sign(shard.refreshDigest(coin, "long"), ALICE.secret);
            const tx = paid(shard.refresh(coin, state, "long", sig)).build();
            expect(tx.version).toBe(2);
            expect(tx.getOutput(1).amount).toBe(ANCHOR_SATS);
            expect(hex.encode(tx.getOutput(1).script!)).toBe(hex.encode(ANCHOR_SCRIPT));
        });

        for (const fn of ["settle", "settleFallback"] as const) {
            const now = fn === "settle" ? SETTLE_AT : FALLBACK_AT;
            const build = (
                coin = mintShardCoin(shard.contract.pkScript, 100_000n, state),
                feeSats = 2_000n,
            ) =>
                fn === "settle"
                    ? shard.settle(coin, state, print, quorum(), feeSats)
                    : shard.settleFallback(
                          coin,
                          state,
                          priceCents,
                          fallbackSigs(expiry, priceCents),
                          feeSats,
                      );

            it(`${fn}: rejects v2 transaction`, async () => {
                const spend = build().version(2);
                const [res] = await runOnchain(spend, shard.contract, fn, now);
                expect(res?.valid).toBe(false);
                expect(res?.error).toContain("OP_NUMEQUALVERIFY");
            });

            it(`${fn}: rejects missing anchor (self-paid and sponsored)`, async () => {
                // Self-paid without anchor: output[2] is OP_RETURN, not P2A, and numOutputs == 3 != 4.
                const s1 = build().anchor(false).fee(2_000n);
                const [r1] = await runOnchain(s1, shard.contract, fn, now);
                expect(r1?.valid).toBe(false);
                // Sponsored without anchor: output[2] is change, not P2A.
                const s2 = paid(build(undefined, 0n).anchor(false));
                const [r2] = await runOnchain(s2, shard.contract, fn, now);
                expect(r2?.valid).toBe(false);
            });

            it(`${fn}: rejects a second anchor`, async () => {
                // Self-paid with an extra anchor fails numOutputs == payouts + 2.
                const base = build();
                const tx = new OnchainSpend(client, base.covenantInputs, [
                    ...base.baseOutputs,
                    { script: ANCHOR_SCRIPT, amount: ANCHOR_SATS },
                ])
                    .version(3)
                    .fee(2_000n - ANCHOR_SATS * 2n);
                const [r1] = await runOnchain(tx, shard.contract, fn, now);
                expect(r1?.valid).toBe(false);
                expect(r1?.error).toContain("OP_NUMEQUALVERIFY");
                // SDK also rejects adding a second anchor via .to() or .change().
                expect(() =>
                    paid(build(undefined, 0n)).to(ANCHOR_SCRIPT, ANCHOR_SATS).build(),
                ).toThrow("contract address");
                expect(() =>
                    build(undefined, 0n)
                        .fund(deposit(20_000n))
                        .change(ANCHOR_SCRIPT)
                        .fee(500n)
                        .build(),
                ).toThrow("contract address");
            });

            it(`${fn}: rejects a larger (241) or smaller (239) anchor`, async () => {
                for (const badAnchor of [239n, 241n]) {
                    const base = build(undefined, 0n);
                    const bad = paid(
                        new OnchainSpend(client, base.covenantInputs, [
                            ...base.baseOutputs,
                            { script: ANCHOR_SCRIPT, amount: badAnchor },
                        ])
                            .version(3)
                            .anchor(false),
                    );
                    const [res] = await runOnchain(bad, shard.contract, fn, now);
                    expect(res?.valid).toBe(false);
                    expect(res?.error).toContain("OP_NUMEQUAL");
                }
            });

            it(`${fn}: rejects a misplaced anchor (before payouts or after change)`, async () => {
                // Anchor before payouts
                const base = build();
                const before = new OnchainSpend(client, base.covenantInputs, [
                    { script: ANCHOR_SCRIPT, amount: ANCHOR_SATS },
                    ...base.baseOutputs,
                ])
                    .version(3)
                    .anchor(false)
                    .fee(2_000n - ANCHOR_SATS);
                const [r1] = await runOnchain(before, shard.contract, fn, now);
                expect(r1?.valid).toBe(false);

                // Anchor after change in sponsored mode
                const sp = paid(build(undefined, 0n)).build();
                const anchorOut = sp.getOutput(2);
                const changeOut = sp.getOutput(3);
                const swapped = new Transaction({ version: 3, allowUnknownOutputs: true });
                for (let i = 0; i < sp.inputsLength; i++) swapped.addInput(sp.getInput(i));
                swapped.addOutput(sp.getOutput(0));
                swapped.addOutput(sp.getOutput(1));
                swapped.addOutput(changeOut);
                swapped.addOutput(anchorOut);
                swapped.addOutput(sp.getOutput(4));
                // Check shard input directly (funding input sig covers original order)
                const [r2] = await runOnchain(
                    new OnchainSpend(client, base.covenantInputs, [
                        ...base.baseOutputs,
                        { script: spk(ATTACKER), amount: 1_000n },
                        { script: ANCHOR_SCRIPT, amount: ANCHOR_SATS },
                    ])
                        .version(3)
                        .anchor(false)
                        .fee(760n),
                    shard.contract,
                    fn,
                    now,
                );
                expect(r2?.valid).toBe(false);
            });

            it(`${fn}: rejects self-paid fee below 240 sats`, async () => {
                const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
                expect(() => build(coin, 239n)).toThrow("feeSats");
                const base = build(coin, ANCHOR_SATS);
                const tx = base.build();
                // Inflate output 0 by 1 sat so fee = 239 < 240
                tx.updateOutput(0, { amount: tx.getOutput(0).amount! + 1n });
                const [res] = await runOnchain(tx, shard.contract, fn, now);
                expect(res?.valid).toBe(false);
                expect(res?.error).toContain("OP_VERIFY");
            });
        }
    });

    describe("1,000 random settlements: settle vs settleFallback parity and 1-sat tightness", () => {
        it("matches settle and settleFallback identically over 1,000 random call/put cases and rejects every 1-sat shift", async () => {
            const rand = seeded(20261222);
            let checked = 0;
            let rejectedShifts = 0;

            // Pre-sign DIA quorum and fallback sigs for the two real DIA prints once.
            const fixtures = DIA_PRINTS.map((f) => {
                const cents = centsOf(f.print.price);
                return {
                    expiry: f.expiry,
                    print: f.print,
                    cents,
                    quorum: quorum(f.expiry, f.print),
                    fallback: fallbackSigs(f.expiry, cents),
                };
            });

            // Build a small pool of series (calls & puts, capped & uncapped) to avoid recompiling 1000 contracts.
            const seriesPool = [
                // Calls (fixture 0: 5_295_024 cents)
                { f: fixtures[0]!, kind: SeriesKind.Call, strikeCents: 5_000_000n, limitCents: 0n },
                {
                    f: fixtures[0]!,
                    kind: SeriesKind.Call,
                    strikeCents: 5_000_000n,
                    limitCents: 5_200_000n,
                },
                { f: fixtures[0]!, kind: SeriesKind.Call, strikeCents: 5_276_542n, limitCents: 0n }, // near 350 sweep
                { f: fixtures[0]!, kind: SeriesKind.Call, strikeCents: 5_500_000n, limitCents: 0n }, // OTM
                { f: fixtures[0]!, kind: SeriesKind.Call, strikeCents: 18_000n, limitCents: 0n }, // deep ITM sweep
                // Puts (fixture 1: 5_872_826 cents)
                { f: fixtures[1]!, kind: SeriesKind.Put, strikeCents: 6_500_000n, limitCents: 0n },
                {
                    f: fixtures[1]!,
                    kind: SeriesKind.Put,
                    strikeCents: 6_500_000n,
                    limitCents: 3_250_000n,
                },
                { f: fixtures[1]!, kind: SeriesKind.Put, strikeCents: 5_893_000n, limitCents: 0n }, // near 350 sweep
                { f: fixtures[1]!, kind: SeriesKind.Put, strikeCents: 5_000_000n, limitCents: 0n }, // OTM
                { f: fixtures[1]!, kind: SeriesKind.Put, strikeCents: 12_000_000n, limitCents: 0n }, // deep ITM sweep
            ].map((cfg) => ({
                ...cfg,
                shard: new OptionShard(client, {
                    ...TERMS,
                    kind: cfg.kind,
                    strikeCents: cfg.strikeCents,
                    limitCents: cfg.limitCents,
                    expiry: cfg.f.expiry,
                    maxSettleFeeSats: MAX_SETTLE_FEE_SATS,
                }),
            }));

            const dep = deposit(50_000n, 42);

            for (let i = 0; i < 1_000; i++) {
                const entry = seriesPool[i % seriesPool.length]!;
                const s = entry.shard;
                const locked = 100_000n + BigInt(Math.floor(rand() * 9_900_000));
                const sponsored = i % 3 === 0;
                const feeSats = sponsored
                    ? 0n
                    : ANCHOR_SATS +
                      BigInt(Math.floor(rand() * Number(MAX_SETTLE_FEE_SATS - ANCHOR_SATS + 1n)));
                const coin = mintShardCoin(s.contract.pkScript, locked, state);

                const sp1 = s.settle(coin, state, entry.f.print, entry.f.quorum, feeSats);
                const sp2 = s.settleFallback(coin, state, entry.f.cents, entry.f.fallback, feeSats);

                // Identical payouts across both settlement paths!
                expect(sp1.baseOutputs).toEqual(sp2.baseOutputs);

                // Execute VM checks on a dense subset (all 1000 fallback/settle comparisons in TS + 200 full VM runs including 1-sat tamperings; wait: run ALL 1000 in VM for fallback + settle? Let's run all 1000!).
                const run1 = sponsored ? sp1.fund(dep).change(spk(ATTACKER)).fee(500n) : sp1;
                const run2 = sponsored ? sp2.fund(dep).change(spk(ATTACKER)).fee(500n) : sp2;
                const [r1] = await runOnchain(run1, s.contract, "settle", entry.f.expiry + 60n);
                const [r2] = await runOnchain(
                    run2,
                    s.contract,
                    "settleFallback",
                    entry.f.expiry + FALLBACK_DELAY_SECONDS,
                );
                expect(r1?.valid, `case ${i} settle: ${r1?.error}`).toBe(true);
                expect(r2?.valid, `case ${i} fallback: ${r2?.error}`).toBe(true);
                checked++;

                // Move a payout by 1 sat and verify OptionShard itself refuses (not FundingCoin).
                let badSpend: OnchainSpend;
                if (sp2.baseOutputs.length === 2) {
                    const dir = i % 2 === 0 ? 1n : -1n;
                    const shifted = [
                        { ...sp2.baseOutputs[0]!, amount: sp2.baseOutputs[0]!.amount + dir },
                        { ...sp2.baseOutputs[1]!, amount: sp2.baseOutputs[1]!.amount - dir },
                    ];
                    badSpend = new OnchainSpend(client, sp2.covenantInputs, shifted).version(3);
                    badSpend = sponsored
                        ? badSpend.fund(dep).change(spk(ATTACKER)).fee(500n)
                        : badSpend.fee(feeSats - ANCHOR_SATS);
                } else if (sponsored) {
                    const under = [
                        { ...sp2.baseOutputs[0]!, amount: sp2.baseOutputs[0]!.amount - 1n },
                    ];
                    badSpend = new OnchainSpend(client, sp2.covenantInputs, under)
                        .version(3)
                        .fund(dep)
                        .change(spk(ATTACKER))
                        .fee(500n);
                } else {
                    const badFee = MAX_SETTLE_FEE_SATS + 1n;
                    const under = [{ ...sp2.baseOutputs[0]!, amount: locked - badFee }];
                    badSpend = new OnchainSpend(client, sp2.covenantInputs, under)
                        .version(3)
                        .fee(badFee - ANCHOR_SATS);
                }
                const [resBad] = await runOnchain(
                    badSpend,
                    s.contract,
                    "settleFallback",
                    entry.f.expiry + FALLBACK_DELAY_SECONDS,
                );
                expect(resBad?.valid, `case ${i} 1-sat shift should fail`).toBe(false);
                rejectedShifts++;
            }

            expect(checked).toBe(1_000);
            expect(rejectedShifts).toBe(1_000);
        }, 120_000);
    });
});
