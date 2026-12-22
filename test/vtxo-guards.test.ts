import {
    type ArkTxInput,
    arkade,
    DefaultVtxo,
    EmulatorPacket,
    Extension,
    Transaction,
    UnknownPacket,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { RawWitness } from "@scure/btc-signer";
import { describe, expect, it } from "vitest";
import {
    encodeShardState,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    fixingDigest,
    MIN_VTXO_MINT_SATS,
    OptionShardVtxo,
    p2trScript,
    SeriesKind,
    type ShardState,
    STATE_PACKET_TYPE,
    type VtxoShardTerms,
} from "../src";
import { concat, u64LE, utf8 } from "../src/bytes";
import { scriptBytes } from "../src/state";
import {
    BACKUPS,
    client,
    DIA_PRINTS,
    keyPair,
    mintShardCoin,
    ORACLES,
    recordTx,
    runOffchain,
    STRANGER,
    TERMS,
} from "./helpers";

const ALICE = keyPair(2);
const BOB = keyPair(3);
const CAROL = keyPair(4);
const EVE = keyPair(6);
const MM = keyPair(7);

const [{ expiry: EXPIRY, print: PRINT }] = DIA_PRINTS;
const NOW = EXPIRY - 10_000n;
const DEADLINE = NOW + 3_600n;
const SETTLE_AT = EXPIRY + 60n;
const FALLBACK_AT = EXPIRY + FALLBACK_DELAY_SECONDS;

const VTXO_TERMS: VtxoShardTerms = {
    kind: SeriesKind.Call,
    strikeCents: TERMS.strikeCents,
    limitCents: TERMS.limitCents,
    expiry: EXPIRY,
    oraclePks: TERMS.oraclePks,
    backupPks: TERMS.backupPks,
    emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
};

const shard = new OptionShardVtxo(client, VTXO_TERMS);
const otherSeries = new OptionShardVtxo(client, {
    ...VTXO_TERMS,
    strikeCents: VTXO_TERMS.strikeCents + 100_000n,
});
const stateAB: ShardState = {
    longPk: ALICE.publicKey,
    longProgram: ALICE.publicKey,
    shortPk: BOB.publicKey,
    shortProgram: BOB.publicKey,
};
const spk = (p: { publicKey: Uint8Array }) => p2trScript(p.publicKey);
const spkObj = (script: Uint8Array) => ({ version: 1n, program: script.slice(2) });
const sign = (digest: Uint8Array, who: { secret: Uint8Array }) => schnorr.sign(digest, who.secret);
const toUtxo = (coin: { txid: string; vout: number; value: bigint }): arkade.Utxo => ({
    txid: coin.txid,
    vout: coin.vout,
    value: Number(coin.value),
});

let walletNonce = 1;
function mintWalletVtxo(owner: { publicKey: Uint8Array }, sats: bigint): ArkTxInput {
    const script = new DefaultVtxo.Script({
        pubKey: owner.publicKey,
        serverPubKey: client.operatorKey,
        csvTimelock: { type: "seconds", value: client.operatorExitDelay ?? 2_048n },
    });
    const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill(91), index: walletNonce++ });
    tx.addOutput({ script: script.pkScript, amount: sats });
    recordTx(tx);
    return {
        txid: tx.id,
        vout: 0,
        value: Number(sats),
        tapLeafScript: script.forfeit(),
        tapTree: script.encode(),
    };
}

function asVersion(built: { arkTx: Transaction; checkpoints: Transaction[] }, version: number) {
    const tx = new Transaction({ version, allowUnknownOutputs: true });
    for (let i = 0; i < built.arkTx.inputsLength; i++) tx.addInput(built.arkTx.getInput(i));
    for (let i = 0; i < built.arkTx.outputsLength; i++) tx.addOutput(built.arkTx.getOutput(i));
    return { arkTx: tx, checkpoints: built.checkpoints };
}

/** Checkpoint outpoint bytes (36B) as seen by `OP_INSPECTINPUTOUTPOINT` inside arkTx. */
function cpOutpoint(built: { checkpoints: Transaction[] }, idx: number): Uint8Array {
    const raw = Buffer.from(built.checkpoints[idx].id, "hex");
    const out = new Uint8Array(36);
    out.set(Uint8Array.from(raw).reverse(), 0);
    return out;
}

/** Run ONLY input `vin` of an already-built multi-input offchain tx (used when vin 1 is foreign). */
function keepOnlyEntry(
    built: { arkTx: Transaction; checkpoints: Transaction[] },
    vin: number,
    stateBytes?: Uint8Array,
) {
    const pkt = Extension.fromTx(built.arkTx).getPacketByType(EmulatorPacket.PACKET_TYPE)!;
    const entry = EmulatorPacket.fromBytes(pkt.serialize()).entries.find((e) => e.vin === vin)!;
    const tx = new Transaction({ version: built.arkTx.version, allowUnknownOutputs: true });
    for (let i = 0; i < built.arkTx.inputsLength; i++) tx.addInput(built.arkTx.getInput(i));
    for (let i = 0; i < built.arkTx.outputsLength - 1; i++) tx.addOutput(built.arkTx.getOutput(i));
    const packets = [
        EmulatorPacket.create([entry]),
        ...(stateBytes ? [new UnknownPacket(STATE_PACKET_TYPE, stateBytes)] : []),
    ];
    const ext = Extension.create(packets).txOut();
    tx.addOutput({ script: ext.script, amount: ext.amount });
    return { arkTx: tx, checkpoints: built.checkpoints };
}

function rawOffchain(
    fn: string,
    args: arkade.ArkadeNestedValue[],
    coin: arkade.Utxo,
    outputs: { script: Uint8Array; amount: bigint }[],
    nextState?: Uint8Array,
    extraCoins: {
        coin: arkade.Utxo;
        fn?: string;
        args?: arkade.ArkadeNestedValue[];
        contract?: arkade.ArkadeContract;
    }[] = [],
) {
    const builder = client.transaction();
    const primary = shard.contract.unlock[fn]!({ arkadeScript: args });
    builder.from(coin, primary);
    for (const extra of extraCoins) {
        const c = extra.contract ?? shard.contract;
        const u = c.unlock[extra.fn ?? fn]!({ arkadeScript: extra.args ?? args });
        builder.from(extra.coin, u);
    }
    for (const o of outputs) builder.to(o.script, o.amount);
    if (nextState) builder.withPacket(new UnknownPacket(STATE_PACKET_TYPE, nextState));
    return builder;
}

/**
 * Piggyback a second identical shard at the end (`vin = 1` for 1-shard fns, `vin = 2` for 2-shard
 * fns) where every other check (vin 0 state, outputs, sigs) passes — isolating `activeInputIndex`.
 */
async function piggybackSecondShard(
    fn: string,
    args: arkade.ArkadeNestedValue[],
    primaryCoins: arkade.Utxo[],
    outputs: { script: Uint8Array; amount: bigint }[],
    extraShardValue: bigint,
    nextState?: Uint8Array,
) {
    const extraShard = toUtxo(mintShardCoin(shard.contract.pkScript, extraShardValue, stateAB));
    const builder = client.transaction();
    const unlocker = shard.contract.unlock[fn]!({ arkadeScript: args });
    for (const c of primaryCoins) builder.from(c, unlocker);
    builder.from(extraShard, unlocker);
    for (const o of outputs) builder.to(o.script, o.amount);
    builder.to(STRANGER, extraShardValue);
    if (nextState) builder.withPacket(new UnknownPacket(STATE_PACKET_TYPE, nextState));
    return builder.build();
}

describe("OptionShardVtxo guard coverage", () => {
    it("OptionShardVtxo.create validates checkpoint and distinctRoles (oracles != guardians)", () => {
        expect(OptionShardVtxo.create(client, VTXO_TERMS)).toBeInstanceOf(OptionShardVtxo);
        expect(() =>
            OptionShardVtxo.create(client, {
                ...VTXO_TERMS,
                backupPks: [ORACLES[0].publicKey, BACKUPS[1].publicKey],
            }),
        ).toThrow(/distinctRoles/);
        // Sorted quorum accepts reversed order [2, 0] via SDK.
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const d = fixingDigest(EXPIRY, PRINT);
        expect(() =>
            shard.settle(coin, stateAB, PRINT, [
                { oracle: 2, signature: sign(d, ORACLES[2]) },
                { oracle: 0, signature: sign(d, ORACLES[0]) },
            ]),
        ).not.toThrow();
    });

    it("transfer: rejects bad activeInputIndex, shard bounds, side, minSats, aliases, dust, bad outputs, wrong state", async () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const validSig = sign(
            shard.transferDigest(coin, "long", CAROL.publicKey, CAROL.publicKey),
            ALICE,
        );
        const nextCB = encodeShardState({
            ...stateAB,
            longPk: CAROL.publicKey,
            longProgram: CAROL.publicKey,
        });
        const validArgs = [
            0n,
            CAROL.publicKey,
            CAROL.publicKey,
            0n,
            spkObj(STRANGER),
            0n,
            validSig,
        ];
        const built = await shard
            .transfer(coin, stateAB, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: validSig,
            })
            .build();
        expect((await runOffchain(shard.contract, "transfer", built, NOW))[0].valid).toBe(true);

        // Piggyback a second shard at vin 1 (vin 0 valid, vin 1 MUST fail activeInputIndex == 0).
        const piggy = await piggybackSecondShard(
            "transfer",
            validArgs,
            [coin],
            [{ script: shard.contract.pkScript, amount: 10_000n }],
            10_000n,
            nextCB,
        );
        const piggyRes = await runOffchain(shard.contract, "transfer", piggy, NOW);
        expect(piggyRes[0].valid).toBe(true);
        expect(piggyRes[1].valid).toBe(false);

        // Shard below MIN_VTXO_MINT
        const tiny = toUtxo(
            mintShardCoin(shard.contract.pkScript, MIN_VTXO_MINT_SATS - 1n, stateAB),
        );
        const tinySig = sign(
            shard.transferDigest(tiny, "long", CAROL.publicKey, CAROL.publicKey),
            ALICE,
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "transfer",
                    rawOffchain(
                        "transfer",
                        [0n, CAROL.publicKey, CAROL.publicKey, 0n, spkObj(STRANGER), 0n, tinySig],
                        tiny,
                        [{ script: shard.contract.pkScript, amount: BigInt(tiny.value) }],
                        nextCB,
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Invalid side=2 with a VALID signature for side=2 (so ONLY `side == 0 || side == 1` catches it!)
        const side2Digest = sha256(
            concat(
                utf8("os-vtxo/transfer/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(built, 0),
                Uint8Array.of(2),
                CAROL.publicKey,
                CAROL.publicKey,
            ),
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "transfer",
                    rawOffchain(
                        "transfer",
                        [
                            2n,
                            CAROL.publicKey,
                            CAROL.publicKey,
                            0n,
                            spkObj(STRANGER),
                            0n,
                            sign(side2Digest, ALICE),
                        ],
                        coin,
                        [{ script: shard.contract.pkScript, amount: 10_000n }],
                        nextCB,
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Negative minSats
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "transfer",
                    rawOffchain(
                        "transfer",
                        [0n, CAROL.publicKey, CAROL.publicKey, -1n, spkObj(STRANGER), 0n, validSig],
                        coin,
                        [{ script: shard.contract.pkScript, amount: 10_000n }],
                        nextCB,
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // newProgram aliases shard
        const shardProg = shard.contract.pkScript.slice(2);
        const aliasSig = sign(
            shard.transferDigest(coin, "long", CAROL.publicKey, shardProg),
            ALICE,
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "transfer",
                    rawOffchain(
                        "transfer",
                        [0n, CAROL.publicKey, shardProg, 0n, spkObj(STRANGER), 0n, aliasSig],
                        coin,
                        [{ script: shard.contract.pkScript, amount: 10_000n }],
                        encodeShardState({
                            ...stateAB,
                            longPk: CAROL.publicKey,
                            longProgram: shardProg,
                        }),
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Sub-dust sale (minSats = 100 < 330)
        const dustSellSig = sign(shard.sellDigest(coin, "long", 100n, spk(ALICE), DEADLINE), ALICE);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "transfer",
                    rawOffchain(
                        "transfer",
                        [
                            0n,
                            CAROL.publicKey,
                            CAROL.publicKey,
                            100n,
                            spkObj(spk(ALICE)),
                            DEADLINE,
                            dustSellSig,
                        ],
                        coin,
                        [
                            { script: shard.contract.pkScript, amount: 10_000n },
                            { script: spk(ALICE), amount: 100n },
                        ],
                        nextCB,
                    )
                        .fund([mintWalletVtxo(MM, 2_000n)])
                        .change(spk(MM)),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Seller aliases shard
        const sellerAliasSig = sign(
            shard.sellDigest(coin, "long", 1_000n, shard.contract.pkScript, DEADLINE),
            ALICE,
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "transfer",
                    rawOffchain(
                        "transfer",
                        [
                            0n,
                            CAROL.publicKey,
                            CAROL.publicKey,
                            1_000n,
                            spkObj(shard.contract.pkScript),
                            DEADLINE,
                            sellerAliasSig,
                        ],
                        coin,
                        [
                            { script: shard.contract.pkScript, amount: 10_000n },
                            { script: shard.contract.pkScript, amount: 1_000n },
                        ],
                        nextCB,
                    )
                        .fund([mintWalletVtxo(MM, 2_000n)])
                        .change(spk(MM)),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Forged seller sig
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "transfer",
                    rawOffchain(
                        "transfer",
                        [
                            0n,
                            CAROL.publicKey,
                            CAROL.publicKey,
                            1_000n,
                            spkObj(spk(ALICE)),
                            DEADLINE,
                            sign(shard.sellDigest(coin, "long", 1_000n, spk(ALICE), DEADLINE), BOB),
                        ],
                        coin,
                        [
                            { script: shard.contract.pkScript, amount: 10_000n },
                            { script: spk(ALICE), amount: 1_000n },
                        ],
                        nextCB,
                    )
                        .fund([mintWalletVtxo(MM, 2_000n)])
                        .change(spk(MM)),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Tampered output script & tampered output value
        const badScriptBuilt = await shard
            .transfer(coin, stateAB, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: validSig,
            })
            .build();
        badScriptBuilt.arkTx.updateOutput(0, { script: STRANGER });
        expect((await runOffchain(shard.contract, "transfer", badScriptBuilt, NOW))[0].valid).toBe(
            false,
        );

        const badValBuilt = await shard
            .transfer(coin, stateAB, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: validSig,
            })
            .build();
        badValBuilt.arkTx.updateOutput(0, { amount: 9_999n });
        expect((await runOffchain(shard.contract, "transfer", badValBuilt, NOW))[0].valid).toBe(
            false,
        );
    });

    it("split: rejects bad version, activeInputIndex, side, bounds, bad sig, bad child outputs", async () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const sig = sign(shard.splitDigest(coin, "long", 4_000n), ALICE);
        const built = await shard
            .split(coin, stateAB, { side: "long", splitSats: 4_000n, ownerSig: sig })
            .build();
        expect((await runOffchain(shard.contract, "split", built, NOW))[0].valid).toBe(true);
        expect(
            (await runOffchain(shard.contract, "split", asVersion(built, 2), NOW))[0].valid,
        ).toBe(false);

        // Piggyback a second shard at vin 1 (isolates activeInputIndex == 0)
        const piggy = await piggybackSecondShard(
            "split",
            [0n, 4_000n, sig],
            [coin],
            [
                { script: shard.contract.pkScript, amount: 4_000n },
                { script: shard.contract.pkScript, amount: 6_000n },
            ],
            10_000n,
            encodeShardState(stateAB),
        );
        const piggyRes = await runOffchain(shard.contract, "split", piggy, NOW);
        expect(piggyRes[0].valid).toBe(true);
        expect(piggyRes[1].valid).toBe(false);

        // Invalid side=2 with a VALID signature for side=2 (isolates `side == 0 || side == 1`)
        const side2Digest = sha256(
            concat(
                utf8("os-vtxo/split/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(built, 0),
                Uint8Array.of(2),
                u64LE(4_000n),
            ),
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "split",
                    rawOffchain(
                        "split",
                        [2n, 4_000n, sign(side2Digest, ALICE)],
                        coin,
                        [
                            { script: shard.contract.pkScript, amount: 4_000n },
                            { script: shard.contract.pkScript, amount: 6_000n },
                        ],
                        encodeShardState(stateAB),
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // locked > Q_MAX with valid splitSats (isolates `locked <= SeriesPayoffs.Q_MAX`)
        const huge = toUtxo(mintShardCoin(shard.contract.pkScript, 1_000_000_002n, stateAB));
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "split",
                    rawOffchain(
                        "split",
                        [
                            0n,
                            500_000_001n,
                            sign(shard.splitDigest(huge, "long", 500_000_001n), ALICE),
                        ],
                        huge,
                        [
                            { script: shard.contract.pkScript, amount: 500_000_001n },
                            { script: shard.contract.pkScript, amount: 500_000_001n },
                        ],
                        encodeShardState(stateAB),
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // splitSats < MIN_VTXO_MINT
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "split",
                    rawOffchain(
                        "split",
                        [0n, 500n, sign(shard.splitDigest(coin, "long", 500n), ALICE)],
                        coin,
                        [
                            { script: shard.contract.pkScript, amount: 500n },
                            { script: shard.contract.pkScript, amount: 9_500n },
                        ],
                        encodeShardState(stateAB),
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Wrong signer
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "split",
                    shard.split(coin, stateAB, {
                        side: "long",
                        splitSats: 4_000n,
                        ownerSig: sign(shard.splitDigest(coin, "long", 4_000n), BOB),
                    }),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Wrong child 0 and child 1 outputs
        const bad0 = await shard
            .split(coin, stateAB, { side: "long", splitSats: 4_000n, ownerSig: sig })
            .build();
        bad0.arkTx.updateOutput(0, { amount: 3_999n });
        expect((await runOffchain(shard.contract, "split", bad0, NOW))[0].valid).toBe(false);

        const bad1 = await shard
            .split(coin, stateAB, { side: "long", splitSats: 4_000n, ownerSig: sig })
            .build();
        bad1.arkTx.updateOutput(1, { amount: 5_999n });
        expect((await runOffchain(shard.contract, "split", bad1, NOW))[0].valid).toBe(false);
    });

    it("merge: rejects bad version, activeInputIndex, side, cross-series, mixed fn, bounds, bad sig, bad output", async () => {
        const c0 = toUtxo(mintShardCoin(shard.contract.pkScript, 4_000n, stateAB));
        const c1 = toUtxo(mintShardCoin(shard.contract.pkScript, 6_000n, stateAB));
        const sig = sign(shard.mergeDigest(c0, c1, "long"), ALICE);
        const built = await shard.merge(c0, c1, stateAB, "long", sig).build();
        expect((await runOffchain(shard.contract, "merge", built, NOW)).every((r) => r.valid)).toBe(
            true,
        );
        expect(
            (await runOffchain(shard.contract, "merge", asVersion(built, 2), NOW)).every(
                (r) => !r.valid,
            ),
        ).toBe(true);

        // Piggyback a third shard at vin 2 (vin 0 & 1 pass, vin 2 MUST fail activeInputIndex 0||1)
        const piggy = await piggybackSecondShard(
            "merge",
            [0n, sig],
            [c0, c1],
            [{ script: shard.contract.pkScript, amount: 10_000n }],
            5_000n,
            encodeShardState(stateAB),
        );
        const piggyRes = await runOffchain(shard.contract, "merge", piggy, NOW);
        expect(piggyRes[0].valid).toBe(true);
        expect(piggyRes[1].valid).toBe(true);
        expect(piggyRes[2].valid).toBe(false);

        // Invalid side=2 with a VALID signature for side=2 (isolates `side == 0 || side == 1`)
        const side2Digest = sha256(
            concat(
                utf8("os-vtxo/merge/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(built, 0),
                cpOutpoint(built, 1),
                Uint8Array.of(2),
            ),
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "merge",
                    rawOffchain(
                        "merge",
                        [2n, sign(side2Digest, ALICE)],
                        c0,
                        [{ script: shard.contract.pkScript, amount: 10_000n }],
                        encodeShardState(stateAB),
                        [{ coin: c1 }],
                    ),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);

        // Cross-series input 1 with a VALID signature over (c0, foreign) checkpoints so ONLY
        // `same series` (and `same function` hash) rejects — we test `same series` by using
        // a matching merge script on otherSeries (or testing vin 0 against foreign vin 1).
        const foreign = toUtxo(mintShardCoin(otherSeries.contract.pkScript, 6_000n, stateAB));
        const dummyCross = await rawOffchain(
            "merge",
            [0n, sig],
            c0,
            [{ script: shard.contract.pkScript, amount: 10_000n }],
            encodeShardState(stateAB),
            [{ coin: foreign, contract: otherSeries.contract }],
        ).build();
        const crossDigest = sha256(
            concat(
                utf8("os-vtxo/merge/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(dummyCross, 0),
                cpOutpoint(dummyCross, 1),
                Uint8Array.of(0),
            ),
        );
        const crossSig = sign(crossDigest, ALICE);
        // To isolate `same series` from `same function`, build a cross-series tx where BOTH
        // inputs carry the EXACT SAME arkadeScript (only input 1's scriptPubKey differs)!
        const crossBuilt = await rawOffchain(
            "merge",
            [0n, crossSig],
            c0,
            [{ script: shard.contract.pkScript, amount: 10_000n }],
            encodeShardState(stateAB),
            [{ coin: foreign, contract: otherSeries.contract }],
        ).build();
        const crossPkt = Extension.fromTx(crossBuilt.arkTx).getPacketByType(
            EmulatorPacket.PACKET_TYPE,
        )!;
        const [ce0, ce1] = EmulatorPacket.fromBytes(crossPkt.serialize()).entries;
        const sameHashCrossTx = new Transaction({ version: 3, allowUnknownOutputs: true });
        for (let i = 0; i < crossBuilt.arkTx.inputsLength; i++)
            sameHashCrossTx.addInput(crossBuilt.arkTx.getInput(i));
        for (let i = 0; i < crossBuilt.arkTx.outputsLength - 1; i++)
            sameHashCrossTx.addOutput(crossBuilt.arkTx.getOutput(i));
        const sameHashExt = Extension.create([
            EmulatorPacket.create([ce0, { ...ce1, script: ce0.script }]),
            new UnknownPacket(STATE_PACKET_TYPE, encodeShardState(stateAB)),
        ]).txOut();
        sameHashCrossTx.addOutput({ script: sameHashExt.script, amount: sameHashExt.amount });
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "merge",
                    { arkTx: sameHashCrossTx, checkpoints: crossBuilt.checkpoints },
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Mixed function hash (input 0 merge, input 1 split) WITH valid merge sig over actual checkpoints!
        const dummyMixed = await rawOffchain(
            "merge",
            [0n, sig],
            c0,
            [{ script: shard.contract.pkScript, amount: 10_000n }],
            encodeShardState(stateAB),
            [{ coin: c1, fn: "split", args: [0n, 3_000n, sig] }],
        ).build();
        const mixedDigest = sha256(
            concat(
                utf8("os-vtxo/merge/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(dummyMixed, 0),
                cpOutpoint(dummyMixed, 1),
                Uint8Array.of(0),
            ),
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    ["merge", "split"],
                    rawOffchain(
                        "merge",
                        [0n, sign(mixedDigest, ALICE)],
                        c0,
                        [{ script: shard.contract.pkScript, amount: 10_000n }],
                        encodeShardState(stateAB),
                        [{ coin: c1, fn: "split", args: [0n, 3_000n, sig] }],
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Input below MIN_VTXO_MINT and total > Q_MAX
        const tiny = toUtxo(mintShardCoin(shard.contract.pkScript, 500n, stateAB));
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "merge",
                    shard.merge(
                        tiny,
                        c1,
                        stateAB,
                        "long",
                        sign(shard.mergeDigest(tiny, c1, "long"), ALICE),
                    ),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);

        const huge0 = toUtxo(mintShardCoin(shard.contract.pkScript, 600_000_000n, stateAB));
        const huge1 = toUtxo(mintShardCoin(shard.contract.pkScript, 600_000_000n, stateAB));
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "merge",
                    rawOffchain(
                        "merge",
                        [0n, sign(shard.mergeDigest(huge0, huge1, "long"), ALICE)],
                        huge0,
                        [{ script: shard.contract.pkScript, amount: 1_200_000_000n }],
                        encodeShardState(stateAB),
                        [{ coin: huge1 }],
                    ),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);

        // Wrong signer & tampered merged output
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "merge",
                    shard.merge(
                        c0,
                        c1,
                        stateAB,
                        "long",
                        sign(shard.mergeDigest(c0, c1, "long"), BOB),
                    ),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);

        const badOut = await shard.merge(c0, c1, stateAB, "long", sig).build();
        badOut.arkTx.updateOutput(0, { amount: 9_999n });
        expect(
            (await runOffchain(shard.contract, "merge", badOut, NOW)).every((r) => !r.valid),
        ).toBe(true);
    });

    it("burn & enforcePairPayouts: rejects bad version, activeInputIndex, deadline, bounds, overpay, sigs, dust, aliases, short payouts", async () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const bd = shard.burnDigest(coin, 3_000n, spk(ALICE), 7_000n, spk(BOB), DEADLINE);
        const lSig = sign(bd, ALICE);
        const sSig = sign(bd, BOB);
        const burnArgs = [
            3_000n,
            spkObj(spk(ALICE)),
            7_000n,
            spkObj(spk(BOB)),
            DEADLINE,
            lSig,
            sSig,
        ];
        const built = await shard
            .burn(coin, {
                longOutSats: 3_000n,
                longScript: spk(ALICE),
                shortOutSats: 7_000n,
                shortScript: spk(BOB),
                deadline: DEADLINE,
                longSig: lSig,
                shortSig: sSig,
            })
            .build();
        expect((await runOffchain(shard.contract, "burn", built, NOW))[0].valid).toBe(true);
        expect((await runOffchain(shard.contract, "burn", asVersion(built, 2), NOW))[0].valid).toBe(
            false,
        );
        expect((await runOffchain(shard.contract, "burn", built, DEADLINE))[0].valid).toBe(false);

        // Piggyback a second shard at vin 1 (isolates `activeInputIndex == 0` in burn)
        const piggy = await piggybackSecondShard(
            "burn",
            burnArgs,
            [coin],
            [
                { script: spk(ALICE), amount: 3_000n },
                { script: spk(BOB), amount: 7_000n },
            ],
            10_000n,
        );
        const piggyRes = await runOffchain(shard.contract, "burn", piggy, NOW);
        expect(piggyRes[0].valid).toBe(true);
        expect(piggyRes[1].valid).toBe(false);

        // Shard bounds (< MIN_VTXO_MINT)
        const tiny = toUtxo(mintShardCoin(shard.contract.pkScript, 500n, stateAB));
        const tinyBd = shard.burnDigest(tiny, 500n, spk(ALICE), 0n, spk(BOB), DEADLINE);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    shard.burn(tiny, {
                        longOutSats: 500n,
                        longScript: spk(ALICE),
                        shortOutSats: 0n,
                        shortScript: spk(BOB),
                        deadline: DEADLINE,
                        longSig: sign(tinyBd, ALICE),
                        shortSig: sign(tinyBd, BOB),
                    }),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Overpaid (longOut + shortOut > locked)
        const overBd = shard.burnDigest(coin, 6_000n, spk(ALICE), 5_000n, spk(BOB), DEADLINE);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    rawOffchain(
                        "burn",
                        [
                            6_000n,
                            spkObj(spk(ALICE)),
                            5_000n,
                            spkObj(spk(BOB)),
                            DEADLINE,
                            sign(overBd, ALICE),
                            sign(overBd, BOB),
                        ],
                        coin,
                        [
                            { script: spk(ALICE), amount: 6_000n },
                            { script: spk(BOB), amount: 5_000n },
                        ],
                    )
                        .fund([mintWalletVtxo(MM, 2_000n)])
                        .change(spk(MM)),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Bad long sig & bad short sig
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    shard.burn(coin, {
                        longOutSats: 3_000n,
                        longScript: spk(ALICE),
                        shortOutSats: 7_000n,
                        shortScript: spk(BOB),
                        deadline: DEADLINE,
                        longSig: sSig,
                        shortSig: sSig,
                    }),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    shard.burn(coin, {
                        longOutSats: 3_000n,
                        longScript: spk(ALICE),
                        shortOutSats: 7_000n,
                        shortScript: spk(BOB),
                        deadline: DEADLINE,
                        longSig: lSig,
                        shortSig: lSig,
                    }),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Negative longOutSats (-1) WITH VALID SIGNATURES over int2bytes(-1, 8) (sign-magnitude LE:
        // 01 00 00 00 00 00 00 80) so ONLY `require(longOutSats >= 0 && shortOutSats >= 0)` rejects!
        const neg1Bytes = Uint8Array.from([0x01, 0, 0, 0, 0, 0, 0, 0x80]);
        const negBd = sha256(
            concat(
                utf8("os-vtxo/burn/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(built, 0),
                neg1Bytes,
                sha256(scriptBytes(spk(ALICE))),
                u64LE(1_000n),
                sha256(scriptBytes(spk(BOB))),
                u64LE(DEADLINE),
            ),
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    rawOffchain(
                        "burn",
                        [
                            -1n,
                            spkObj(spk(ALICE)),
                            1_000n,
                            spkObj(spk(BOB)),
                            DEADLINE,
                            sign(negBd, ALICE),
                            sign(negBd, BOB),
                        ],
                        coin,
                        [{ script: spk(BOB), amount: 1_000n }],
                    ).change(spk(MM)),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Sub-dust long & sub-dust short
        const dustLongBd = shard.burnDigest(coin, 100n, spk(ALICE), 9_000n, spk(BOB), DEADLINE);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    rawOffchain(
                        "burn",
                        [
                            100n,
                            spkObj(spk(ALICE)),
                            9_000n,
                            spkObj(spk(BOB)),
                            DEADLINE,
                            sign(dustLongBd, ALICE),
                            sign(dustLongBd, BOB),
                        ],
                        coin,
                        [
                            { script: spk(ALICE), amount: 100n },
                            { script: spk(BOB), amount: 9_000n },
                        ],
                    ).change(spk(MM)),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        const dustShortBd = shard.burnDigest(coin, 9_000n, spk(ALICE), 100n, spk(BOB), DEADLINE);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    rawOffchain(
                        "burn",
                        [
                            9_000n,
                            spkObj(spk(ALICE)),
                            100n,
                            spkObj(spk(BOB)),
                            DEADLINE,
                            sign(dustShortBd, ALICE),
                            sign(dustShortBd, BOB),
                        ],
                        coin,
                        [
                            { script: spk(ALICE), amount: 9_000n },
                            { script: spk(BOB), amount: 100n },
                        ],
                    ).change(spk(MM)),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Alias long & alias short
        const aliasLongBd = shard.burnDigest(
            coin,
            3_000n,
            shard.contract.pkScript,
            7_000n,
            spk(BOB),
            DEADLINE,
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    rawOffchain(
                        "burn",
                        [
                            3_000n,
                            spkObj(shard.contract.pkScript),
                            7_000n,
                            spkObj(spk(BOB)),
                            DEADLINE,
                            sign(aliasLongBd, ALICE),
                            sign(aliasLongBd, BOB),
                        ],
                        coin,
                        [
                            { script: shard.contract.pkScript, amount: 3_000n },
                            { script: spk(BOB), amount: 7_000n },
                        ],
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        const aliasShortBd = shard.burnDigest(
            coin,
            3_000n,
            spk(ALICE),
            7_000n,
            shard.contract.pkScript,
            DEADLINE,
        );
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "burn",
                    rawOffchain(
                        "burn",
                        [
                            3_000n,
                            spkObj(spk(ALICE)),
                            7_000n,
                            spkObj(shard.contract.pkScript),
                            DEADLINE,
                            sign(aliasShortBd, ALICE),
                            sign(aliasShortBd, BOB),
                        ],
                        coin,
                        [
                            { script: spk(ALICE), amount: 3_000n },
                            { script: shard.contract.pkScript, amount: 7_000n },
                        ],
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Both-sided underpaid long & underpaid short
        const underLong = await shard
            .burn(coin, {
                longOutSats: 3_000n,
                longScript: spk(ALICE),
                shortOutSats: 7_000n,
                shortScript: spk(BOB),
                deadline: DEADLINE,
                longSig: lSig,
                shortSig: sSig,
            })
            .build();
        underLong.arkTx.updateOutput(0, { amount: 2_999n });
        expect((await runOffchain(shard.contract, "burn", underLong, NOW))[0].valid).toBe(false);

        const underShort = await shard
            .burn(coin, {
                longOutSats: 3_000n,
                longScript: spk(ALICE),
                shortOutSats: 7_000n,
                shortScript: spk(BOB),
                deadline: DEADLINE,
                longSig: lSig,
                shortSig: sSig,
            })
            .build();
        underShort.arkTx.updateOutput(1, { amount: 6_999n });
        expect((await runOffchain(shard.contract, "burn", underShort, NOW))[0].valid).toBe(false);

        // Long-only & Short-only burns + underpayment checks
        const loBd = shard.burnDigest(coin, 10_000n, spk(ALICE), 0n, spk(BOB), DEADLINE);
        const loBuilt = await shard
            .burn(coin, {
                longOutSats: 10_000n,
                longScript: spk(ALICE),
                shortOutSats: 0n,
                shortScript: spk(BOB),
                deadline: DEADLINE,
                longSig: sign(loBd, ALICE),
                shortSig: sign(loBd, BOB),
            })
            .build();
        expect((await runOffchain(shard.contract, "burn", loBuilt, NOW))[0].valid).toBe(true);
        loBuilt.arkTx.updateOutput(0, { amount: 9_999n });
        expect((await runOffchain(shard.contract, "burn", loBuilt, NOW))[0].valid).toBe(false);

        const soBd = shard.burnDigest(coin, 0n, spk(ALICE), 10_000n, spk(BOB), DEADLINE);
        const soBuilt = await shard
            .burn(coin, {
                longOutSats: 0n,
                longScript: spk(ALICE),
                shortOutSats: 10_000n,
                shortScript: spk(BOB),
                deadline: DEADLINE,
                longSig: sign(soBd, ALICE),
                shortSig: sign(soBd, BOB),
            })
            .build();
        expect((await runOffchain(shard.contract, "burn", soBuilt, NOW))[0].valid).toBe(true);
        soBuilt.arkTx.updateOutput(0, { amount: 9_999n });
        expect((await runOffchain(shard.contract, "burn", soBuilt, NOW))[0].valid).toBe(false);
    });

    it("netBurn: rejects bad version, activeInputIndex, deadline, cross-series, mixed fn, unequal shards, overpay, bad sigs, tampered survivor", async () => {
        const s0: ShardState = {
            longPk: MM.publicKey,
            longProgram: MM.publicKey,
            shortPk: BOB.publicKey,
            shortProgram: BOB.publicKey,
        };
        const s1: ShardState = {
            longPk: EVE.publicKey,
            longProgram: EVE.publicKey,
            shortPk: MM.publicKey,
            shortProgram: MM.publicKey,
        };
        const survBytes = encodeShardState({
            longPk: EVE.publicKey,
            longProgram: EVE.publicKey,
            shortPk: BOB.publicKey,
            shortProgram: BOB.publicKey,
        });
        const n0 = toUtxo(mintShardCoin(shard.contract.pkScript, 15_000n, s0));
        const n1 = toUtxo(mintShardCoin(shard.contract.pkScript, 15_000n, s1));
        const nbd = shard.netBurnDigest(n0, n1, 15_000n, spk(MM), 0n, spk(MM), DEADLINE);
        const mmSig = sign(nbd, MM);
        const nbArgs = [15_000n, spkObj(spk(MM)), 0n, spkObj(spk(MM)), DEADLINE, mmSig, mmSig];
        const built = await shard
            .netBurn(n0, s0, n1, s1, {
                longOutSats: 15_000n,
                longScript: spk(MM),
                shortOutSats: 0n,
                shortScript: spk(MM),
                deadline: DEADLINE,
                longSig: mmSig,
                shortSig: mmSig,
            })
            .build();
        expect(
            (await runOffchain(shard.contract, "netBurn", built, NOW)).every((r) => r.valid),
        ).toBe(true);
        expect(
            (await runOffchain(shard.contract, "netBurn", asVersion(built, 2), NOW)).every(
                (r) => !r.valid,
            ),
        ).toBe(true);
        expect(
            (await runOffchain(shard.contract, "netBurn", built, DEADLINE)).every((r) => !r.valid),
        ).toBe(true);

        // Piggyback a third shard at vin 2 (vin 0 & 1 pass, vin 2 MUST fail activeInputIndex 0||1)
        const piggy = await piggybackSecondShard(
            "netBurn",
            nbArgs,
            [n0, n1],
            [
                { script: shard.contract.pkScript, amount: 15_000n },
                { script: spk(MM), amount: 15_000n },
            ],
            15_000n,
            survBytes,
        );
        const piggyRes = await runOffchain(shard.contract, "netBurn", piggy, NOW);
        expect(piggyRes[0].valid).toBe(true);
        expect(piggyRes[1].valid).toBe(true);
        expect(piggyRes[2].valid).toBe(false);

        // Cross-series input 1 WITH valid signature over actual checkpoints AND identical script hash
        const foreign = toUtxo(mintShardCoin(otherSeries.contract.pkScript, 15_000n, s1));
        const dummyCross = await rawOffchain(
            "netBurn",
            nbArgs,
            n0,
            [
                { script: shard.contract.pkScript, amount: 15_000n },
                { script: spk(MM), amount: 15_000n },
            ],
            survBytes,
            [{ coin: foreign, contract: otherSeries.contract }],
        ).build();
        const crossDigest = sha256(
            concat(
                utf8("os-vtxo/netburn/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(dummyCross, 0),
                cpOutpoint(dummyCross, 1),
                u64LE(15_000n),
                sha256(scriptBytes(spk(MM))),
                u64LE(0n),
                sha256(scriptBytes(spk(MM))),
                u64LE(DEADLINE),
            ),
        );
        const crossSig = sign(crossDigest, MM);
        const crossBuilt = await rawOffchain(
            "netBurn",
            [15_000n, spkObj(spk(MM)), 0n, spkObj(spk(MM)), DEADLINE, crossSig, crossSig],
            n0,
            [
                { script: shard.contract.pkScript, amount: 15_000n },
                { script: spk(MM), amount: 15_000n },
            ],
            survBytes,
            [{ coin: foreign, contract: otherSeries.contract }],
        ).build();
        const crossPkt = Extension.fromTx(crossBuilt.arkTx).getPacketByType(
            EmulatorPacket.PACKET_TYPE,
        )!;
        const [ce0, ce1] = EmulatorPacket.fromBytes(crossPkt.serialize()).entries;
        const sameHashCrossTx = new Transaction({ version: 3, allowUnknownOutputs: true });
        for (let i = 0; i < crossBuilt.arkTx.inputsLength; i++)
            sameHashCrossTx.addInput(crossBuilt.arkTx.getInput(i));
        for (let i = 0; i < crossBuilt.arkTx.outputsLength - 1; i++)
            sameHashCrossTx.addOutput(crossBuilt.arkTx.getOutput(i));
        const sameHashExt = Extension.create([
            EmulatorPacket.create([ce0, { ...ce1, script: ce0.script }]),
            new UnknownPacket(STATE_PACKET_TYPE, survBytes),
        ]).txOut();
        sameHashCrossTx.addOutput({ script: sameHashExt.script, amount: sameHashExt.amount });
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "netBurn",
                    { arkTx: sameHashCrossTx, checkpoints: crossBuilt.checkpoints },
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Mixed function hash (input 0 netBurn, input 1 split) WITH valid netBurn sig over actual checkpoints
        const dummyMixed = await rawOffchain(
            "netBurn",
            nbArgs,
            n0,
            [
                { script: shard.contract.pkScript, amount: 15_000n },
                { script: spk(MM), amount: 15_000n },
            ],
            survBytes,
            [{ coin: n1, fn: "split", args: [0n, 5_000n, mmSig] }],
        ).build();
        const mixedDigest = sha256(
            concat(
                utf8("os-vtxo/netburn/v1"),
                scriptBytes(shard.contract.pkScript),
                cpOutpoint(dummyMixed, 0),
                cpOutpoint(dummyMixed, 1),
                u64LE(15_000n),
                sha256(scriptBytes(spk(MM))),
                u64LE(0n),
                sha256(scriptBytes(spk(MM))),
                u64LE(DEADLINE),
            ),
        );
        const mixedSig = sign(mixedDigest, MM);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    ["netBurn", "split"],
                    rawOffchain(
                        "netBurn",
                        [
                            15_000n,
                            spkObj(spk(MM)),
                            0n,
                            spkObj(spk(MM)),
                            DEADLINE,
                            mixedSig,
                            mixedSig,
                        ],
                        n0,
                        [
                            { script: shard.contract.pkScript, amount: 15_000n },
                            { script: spk(MM), amount: 15_000n },
                        ],
                        survBytes,
                        [{ coin: n1, fn: "split", args: [0n, 5_000n, mmSig] }],
                    ),
                    NOW,
                )
            )[0].valid,
        ).toBe(false);

        // Unequal shards WITH valid netBurn sig over (n0, diff1) so ONLY `equal shards` catches it!
        const diff1 = toUtxo(mintShardCoin(shard.contract.pkScript, 14_000n, s1));
        const diffDigest = shard.netBurnDigest(n0, diff1, 14_000n, spk(MM), 0n, spk(MM), DEADLINE);
        const diffSig = sign(diffDigest, MM);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "netBurn",
                    rawOffchain(
                        "netBurn",
                        [14_000n, spkObj(spk(MM)), 0n, spkObj(spk(MM)), DEADLINE, diffSig, diffSig],
                        n0,
                        [
                            { script: shard.contract.pkScript, amount: 15_000n },
                            { script: spk(MM), amount: 14_000n },
                        ],
                        survBytes,
                        [{ coin: diff1 }],
                    ),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);

        // Overpaid
        const overD = shard.netBurnDigest(n0, n1, 16_000n, spk(MM), 0n, spk(MM), DEADLINE);
        const overS = sign(overD, MM);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "netBurn",
                    rawOffchain(
                        "netBurn",
                        [16_000n, spkObj(spk(MM)), 0n, spkObj(spk(MM)), DEADLINE, overS, overS],
                        n0,
                        [
                            { script: shard.contract.pkScript, amount: 15_000n },
                            { script: spk(MM), amount: 16_000n },
                        ],
                        survBytes,
                        [{ coin: n1 }],
                    )
                        .fund([mintWalletVtxo(CAROL, 2_005n)])
                        .change(spk(CAROL)),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);

        // Bad long0 sig and bad short1 sig
        const wrongSig = sign(nbd, ALICE);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "netBurn",
                    shard.netBurn(n0, s0, n1, s1, {
                        longOutSats: 15_000n,
                        longScript: spk(MM),
                        shortOutSats: 0n,
                        shortScript: spk(MM),
                        deadline: DEADLINE,
                        longSig: wrongSig,
                        shortSig: mmSig,
                    }),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "netBurn",
                    shard.netBurn(n0, s0, n1, s1, {
                        longOutSats: 15_000n,
                        longScript: spk(MM),
                        shortOutSats: 0n,
                        shortScript: spk(MM),
                        deadline: DEADLINE,
                        longSig: mmSig,
                        shortSig: wrongSig,
                    }),
                    NOW,
                )
            ).every((r) => !r.valid),
        ).toBe(true);

        // Tampered surviving shard output
        const badSurv = await shard
            .netBurn(n0, s0, n1, s1, {
                longOutSats: 15_000n,
                longScript: spk(MM),
                shortOutSats: 0n,
                shortScript: spk(MM),
                deadline: DEADLINE,
                longSig: mmSig,
                shortSig: mmSig,
            })
            .build();
        badSurv.arkTx.updateOutput(0, { amount: 14_999n });
        expect(
            (await runOffchain(shard.contract, "netBurn", badSurv, NOW)).every((r) => !r.valid),
        ).toBe(true);
    });

    it("settle, settleFallback & enforceSettlement: rejects bad version, extra input, bounds, single-sided sweeps, underpays", async () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 50_000n, stateAB));
        const d = fixingDigest(EXPIRY, PRINT);
        const q = [
            { oracle: 0 as const, signature: sign(d, ORACLES[0]) },
            { oracle: 2 as const, signature: sign(d, ORACLES[2]) },
        ] as const;

        const settleBuilt = await shard.settle(coin, stateAB, PRINT, q).build();
        expect((await runOffchain(shard.contract, "settle", settleBuilt, SETTLE_AT))[0].valid).toBe(
            true,
        );
        expect(
            (await runOffchain(shard.contract, "settle", asVersion(settleBuilt, 2), SETTLE_AT))[0]
                .valid,
        ).toBe(false);

        // Extra input on settle & settleFallback (tx.numInputs == 1)
        const extraVtxo = mintWalletVtxo(MM, 2_000n);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "settle",
                    shard.settle(coin, stateAB, PRINT, q).fund([extraVtxo]).change(spk(MM)),
                    SETTLE_AT,
                )
            )[0].valid,
        ).toBe(false);

        // Short underpaid by 1 sat (two-sided settlement)
        const badShort = await shard.settle(coin, stateAB, PRINT, q).build();
        badShort.arkTx.updateOutput(1, { amount: (badShort.arkTx.getOutput(1).amount ?? 0n) - 1n });
        expect((await runOffchain(shard.contract, "settle", badShort, SETTLE_AT))[0].valid).toBe(
            false,
        );

        // settleFallback: bad version, extra input
        const fbPrice = 5_295_024n;
        const fbMsg = fallbackFixingDigest(EXPIRY, fbPrice);
        const fbSigs = [
            sign(fbMsg, ORACLES[0]),
            sign(fbMsg, ORACLES[1]),
            sign(fbMsg, ORACLES[2]),
        ] as const;
        const fbBuilt = await shard.settleFallback(coin, stateAB, fbPrice, fbSigs).build();
        expect(
            (await runOffchain(shard.contract, "settleFallback", fbBuilt, FALLBACK_AT))[0].valid,
        ).toBe(true);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "settleFallback",
                    asVersion(fbBuilt, 2),
                    FALLBACK_AT,
                )
            )[0].valid,
        ).toBe(false);
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "settleFallback",
                    shard
                        .settleFallback(coin, stateAB, fbPrice, fbSigs)
                        .fund([extraVtxo])
                        .change(spk(MM)),
                    FALLBACK_AT,
                )
            )[0].valid,
        ).toBe(false);

        // Shard below MIN_VTXO_MINT in enforceSettlement
        const tiny = toUtxo(mintShardCoin(shard.contract.pkScript, 500n, stateAB));
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "settleFallback",
                    shard.settleFallback(tiny, stateAB, fbPrice, fbSigs),
                    FALLBACK_AT,
                )
            )[0].valid,
        ).toBe(false);

        // OTM call (longOwed <= DUST -> Short gets 100%, underpaying by 1 sat fails)
        const otmPrice = 4_000_000n;
        const otmMsg = fallbackFixingDigest(EXPIRY, otmPrice);
        const otmSigs = [
            sign(otmMsg, ORACLES[0]),
            sign(otmMsg, ORACLES[1]),
            sign(otmMsg, ORACLES[2]),
        ] as const;
        const otmBuilt = await shard.settleFallback(coin, stateAB, otmPrice, otmSigs).build();
        expect(
            (await runOffchain(shard.contract, "settleFallback", otmBuilt, FALLBACK_AT))[0].valid,
        ).toBe(true);
        otmBuilt.arkTx.updateOutput(0, { amount: 49_999n });
        expect(
            (await runOffchain(shard.contract, "settleFallback", otmBuilt, FALLBACK_AT))[0].valid,
        ).toBe(false);

        // Max-payoff put (strike=6M, limit=3M -> at price=3M, longOwed == locked, shortOwed == 0)
        const putCapped = new OptionShardVtxo(client, {
            ...VTXO_TERMS,
            kind: SeriesKind.Put,
            strikeCents: 6_000_000n,
            limitCents: 3_000_000n,
        });
        const capCoin = toUtxo(mintShardCoin(putCapped.contract.pkScript, 50_000n, stateAB));
        const itmPrice = 3_000_000n;
        const itmMsg = fallbackFixingDigest(EXPIRY, itmPrice);
        const itmSigs = [
            sign(itmMsg, ORACLES[0]),
            sign(itmMsg, ORACLES[1]),
            sign(itmMsg, ORACLES[2]),
        ] as const;
        const itmBuilt = await putCapped
            .settleFallback(capCoin, stateAB, itmPrice, itmSigs)
            .build();
        expect(
            (await runOffchain(putCapped.contract, "settleFallback", itmBuilt, FALLBACK_AT))[0]
                .valid,
        ).toBe(true);
        itmBuilt.arkTx.updateOutput(0, { amount: 49_999n });
        expect(
            (await runOffchain(putCapped.contract, "settleFallback", itmBuilt, FALLBACK_AT))[0]
                .valid,
        ).toBe(false);
        expect(RawWitness.encode([]).length).toBeGreaterThan(0);
        expect(keepOnlyEntry(settleBuilt, 0).checkpoints.length).toBe(1);
    });
});
