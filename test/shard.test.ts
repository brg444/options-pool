import { decodeTapscript, Extension, UnknownPacket } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
    centsOf,
    encodeShardState,
    fixingDigest,
    OnchainSpend,
    OptionShard,
    p2trScript,
    SeriesKind,
    settlePayouts,
    type ShardState,
    type ShardTerms,
    STATE_PACKET_TYPE,
} from "../src";
import {
    BACKUPS,
    client,
    DIA_PRINTS,
    keyPair,
    deposit,
    mintShardCoin,
    OPERATOR_EXIT_DELAY,
    ORACLES,
    recordTx,
    runOnchain,
    STRANGER,
    TERMS,
} from "./helpers";

const [{ expiry, print }] = DIA_PRINTS;
const SETTLE_AT = expiry + 60n;
const DEADLINE = expiry + 3_600n;

const ALICE = keyPair(2);
const BOB = keyPair(3);
const CHARLIE = keyPair(4);
const MM = keyPair(5);
const KUKKS = keyPair(6);
const ALEX = keyPair(7);

function stateOf(
    longPair: { publicKey: Uint8Array },
    shortPair: { publicKey: Uint8Array },
): ShardState {
    return {
        longPk: longPair.publicKey,
        longProgram: longPair.publicKey,
        shortPk: shortPair.publicKey,
        shortProgram: shortPair.publicKey,
    };
}

function signQuorum(
    targetExpiry: bigint,
    p: typeof print,
    indices: readonly [0 | 1 | 2, 0 | 1 | 2] = [0, 2],
) {
    const digest = fixingDigest(targetExpiry, p);
    return [
        { oracle: indices[0], signature: schnorr.sign(digest, ORACLES[indices[0]].secret) },
        { oracle: indices[1], signature: schnorr.sign(digest, ORACLES[indices[1]].secret) },
    ] as const;
}

describe("OptionShard", () => {
    describe("valid", () => {
        it("encodes 2-of-2 guardian emergencySweep tapscript onchain", () => {
            const shard = new OptionShard(client, TERMS);
            const leaf = shard.contract.vtxoScript.functionByName("emergencySweep");
            expect(leaf?.leafScript && decodeTapscript(leaf.leafScript)).toMatchObject({
                type: "csv-multisig",
                params: {
                    pubkeys: [BACKUPS[0].publicKey, BACKUPS[1].publicKey],
                    timelock: { type: "seconds", value: TERMS.emergencyDelaySeconds },
                },
            });
        });
    });

    describe("invalid", () => {
        const fixtures: { name: string; change: Partial<ShardTerms>; rejects: string }[] = [
            { name: "zero strike", change: { strikeCents: 0n }, rejects: "strikeCents" },
            {
                name: "call limit below strike",
                change: { limitCents: 4_000_000n },
                rejects: "limitCents",
            },
            {
                name: "put limit above strike",
                change: { kind: SeriesKind.Put, limitCents: 6_000_000n },
                rejects: "limitCents",
            },
            { name: "expiry off grid", change: { expiry: expiry + 1n }, rejects: "expiry" },
            {
                name: "duplicate oracle",
                change: {
                    oraclePks: [ORACLES[0].publicKey, ORACLES[0].publicKey, ORACLES[2].publicKey],
                },
                rejects: "oraclePks",
            },
            {
                name: "oracle aliases backup",
                change: { backupPks: [ORACLES[0].publicKey, BACKUPS[1].publicKey] },
                rejects: "distinctRoles",
            },
            {
                name: "emergencyDelay below operator exit delay",
                change: { emergencyDelaySeconds: OPERATOR_EXIT_DELAY - 512n },
                rejects: "emergencyDelaySeconds",
            },
            {
                name: "maxSettleFee too high",
                change: { maxSettleFeeSats: 9_800n },
                rejects: "maxSettleFeeSats",
            },
        ];

        it.each(fixtures)("rejects $name", ({ change, rejects }) => {
            expect(() => new OptionShard(client, { ...TERMS, ...change })).toThrow(rejects);
        });
    });
});

describe("OptionShard.transfer & fillSale", () => {
    it("transfers Long side without Short online", async () => {
        const shard = new OptionShard(client, TERMS);
        const state = stateOf(ALICE, BOB);
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
        const feeCoin = deposit(2_000n);
        const sig = schnorr.sign(
            shard.transferDigest(coin, "long", CHARLIE.publicKey, CHARLIE.publicKey),
            ALICE.secret,
        );
        const spend = shard
            .transfer(coin, state, {
                side: "long",
                newPk: CHARLIE.publicKey,
                newProgram: CHARLIE.publicKey,
                ownerSig: sig,
            })
            .fund(feeCoin)
            .change(p2trScript(ALICE.publicKey))
            .fee(500n);

        const [res] = await runOnchain(spend, shard.contract, "transfer", expiry - 1_000n);
        expect(res.error).toBeUndefined();
        expect(res.valid).toBe(true);
    });

    it("atomically fills an open sell offer onchain from any buyer", async () => {
        const shard = new OptionShard(client, TERMS);
        const state = stateOf(ALICE, BOB);
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
        const buyerCoin = deposit(20_000n, 21);
        const sellerScript = p2trScript(ALICE.publicKey);
        const deadline = expiry - 600n;
        const sellerSig = schnorr.sign(
            shard.sellDigest(coin, "long", 8_000n, sellerScript, deadline),
            ALICE.secret,
        );
        const spend = shard
            .fillSale(coin, state, {
                side: "long",
                buyerPk: CHARLIE.publicKey,
                buyerProgram: CHARLIE.publicKey,
                minSats: 8_000n,
                sellerScript,
                deadline,
                sellerSig,
            })
            .fund(buyerCoin)
            .change(p2trScript(CHARLIE.publicKey))
            .fee(500n);

        const [res] = await runOnchain(spend, shard.contract, "transfer", deadline - 10n);
        expect(res.error).toBeUndefined();
        expect(res.valid).toBe(true);

        // Rejects expired sale offer.
        const [expiredRes] = await runOnchain(spend, shard.contract, "transfer", deadline);
        expect(expiredRes.valid).toBe(false);
    });

    it("rejects forging a transfer with the counterparty's signature or underpaying seller", async () => {
        const shard = new OptionShard(client, TERMS);
        const state = stateOf(ALICE, BOB);
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
        const feeCoin = deposit(2_000n);

        // Bob tries to sign away Alice's Long side.
        const badSig = schnorr.sign(
            shard.transferDigest(coin, "long", BOB.publicKey, BOB.publicKey),
            BOB.secret,
        );
        const forged = shard
            .transfer(coin, state, {
                side: "long",
                newPk: BOB.publicKey,
                newProgram: BOB.publicKey,
                ownerSig: badSig,
            })
            .fund(feeCoin)
            .change(STRANGER)
            .fee(500n);
        const [forgedRes] = await runOnchain(forged, shard.contract, "transfer", expiry - 1_000n);
        expect(forgedRes.valid).toBe(false);

        // Replay Alice's signature from `coin` onto a second shard `coinB` with identical owners.
        const coinB = mintShardCoin(shard.contract.pkScript, 100_000n, state);
        const aliceSigOnA = schnorr.sign(
            shard.transferDigest(coin, "long", CHARLIE.publicKey, CHARLIE.publicKey),
            ALICE.secret,
        );
        const replayed = shard
            .transfer(coinB, state, {
                side: "long",
                newPk: CHARLIE.publicKey,
                newProgram: CHARLIE.publicKey,
                ownerSig: aliceSigOnA,
            })
            .fund(deposit(2_000n))
            .change(STRANGER)
            .fee(500n);
        const [replayRes] = await runOnchain(replayed, shard.contract, "transfer", expiry - 1_000n);
        expect(replayRes.valid).toBe(false);

        // Underpaying the seller by 1 sat on an open sell offer fails.
        const sellerScript = p2trScript(ALICE.publicKey);
        const deadline = expiry - 600n;
        const sellerSig = schnorr.sign(
            shard.sellDigest(coin, "long", 8_000n, sellerScript, deadline),
            ALICE.secret,
        );
        const underpaidSale = new OnchainSpend(
            client,
            [
                {
                    contract: shard.contract,
                    fn: "transfer",
                    args: [
                        0n,
                        CHARLIE.publicKey,
                        CHARLIE.publicKey,
                        8_000n,
                        { program: ALICE.publicKey, version: 1n },
                        deadline,
                        sellerSig,
                    ],
                    coin,
                },
            ],
            [
                { script: shard.contract.pkScript, amount: coin.value },
                { script: sellerScript, amount: 7_999n },
            ],
            [new UnknownPacket(STATE_PACKET_TYPE, encodeShardState(stateOf(CHARLIE, BOB)))],
        )
            .fund(deposit(20_000n, 22))
            .change(STRANGER)
            .fee(500n);
        const [underpaidRes] = await runOnchain(
            underpaidSale,
            shard.contract,
            "transfer",
            deadline - 10n,
        );
        expect(underpaidRes.valid).toBe(false);
    });
});

describe("OptionShard.split & merge", () => {
    it("splits a shard into two child shards and merges them back", async () => {
        const shard = new OptionShard(client, TERMS);
        const state = stateOf(ALICE, BOB);
        const coin = mintShardCoin(shard.contract.pkScript, 250_000n, state);
        const fee1 = deposit(2_000n);

        const splitD = shard.splitDigest(coin, 100_000n, DEADLINE);
        const splitTx = shard
            .split(coin, state, {
                splitSats: 100_000n,
                deadline: DEADLINE,
                longSig: schnorr.sign(splitD, ALICE.secret),
                shortSig: schnorr.sign(splitD, BOB.secret),
            })
            .fund(fee1)
            .change(p2trScript(ALICE.publicKey))
            .fee(500n)
            .build();
        const [splitRes] = await runOnchain(splitTx, shard.contract, "split", expiry - 1_000n);
        expect(splitRes.error).toBeUndefined();
        expect(splitRes.valid).toBe(true);

        // Spend both newly created child shards into merge().
        recordTx(splitTx);
        const child0 = { txid: splitTx.id, vout: 0, value: 100_000n };
        const child1 = { txid: splitTx.id, vout: 1, value: 150_000n };
        const fee2 = deposit(2_000n);
        const mergeD = shard.mergeDigest(child0, child1, DEADLINE);
        const mergeSpend = shard
            .merge(child0, child1, state, {
                deadline: DEADLINE,
                longSig: schnorr.sign(mergeD, ALICE.secret),
                shortSig: schnorr.sign(mergeD, BOB.secret),
            })
            .fund(fee2)
            .change(p2trScript(ALICE.publicKey))
            .fee(500n);
        const mergeRes = await runOnchain(mergeSpend, shard.contract, "merge", expiry - 900n);
        expect(mergeRes.map((r) => r.error)).toEqual([undefined, undefined]);
        expect(mergeRes.every((r) => r.valid)).toBe(true);
    });

    it("rejects merging two shards with different owners", async () => {
        const shard = new OptionShard(client, TERMS);
        const coin0 = mintShardCoin(shard.contract.pkScript, 100_000n, stateOf(ALICE, BOB));
        const coin1 = mintShardCoin(shard.contract.pkScript, 100_000n, stateOf(CHARLIE, BOB));
        const fee = deposit(2_000n);
        const mergeD = shard.mergeDigest(coin0, coin1, DEADLINE);
        const spend = shard
            .merge(coin0, coin1, stateOf(ALICE, BOB), {
                deadline: DEADLINE,
                longSig: schnorr.sign(mergeD, ALICE.secret),
                shortSig: schnorr.sign(mergeD, BOB.secret),
            })
            .fund(fee)
            .change(STRANGER)
            .fee(500n);
        const results = await runOnchain(spend, shard.contract, "merge", expiry - 1_000n);
        expect(results.some((r) => !r.valid)).toBe(true);
    });
});

describe("OptionShard.burn & netBurn", () => {
    it("executes single-shard oracle-free burn paying L1 fee out of collateral", async () => {
        const shard = new OptionShard(client, TERMS);
        const state = stateOf(ALICE, BOB);
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
        const aliceScript = p2trScript(ALICE.publicKey);
        const bobScript = p2trScript(BOB.publicKey);

        const digest = shard.burnDigest(coin, 30_000n, aliceScript, 69_500n, bobScript, DEADLINE);
        const longSig = schnorr.sign(digest, ALICE.secret);
        const shortSig = schnorr.sign(digest, BOB.secret);
        const spend = shard
            .burn(coin, {
                longOutSats: 30_000n,
                longScript: aliceScript,
                shortOutSats: 69_500n,
                shortScript: bobScript,
                deadline: DEADLINE,
                longSig,
                shortSig,
            })
            .fee(260n);

        const [res] = await runOnchain(spend, shard.contract, "burn", expiry - 1_000n);
        expect(res.error).toBeUndefined();
        expect(res.valid).toBe(true);
    });

    it("executes Christian's cross-counterparty netBurn: MM offsets Long vs Kukks and Short vs Alex without either user online, then settles the surviving (Alex, Kukks) shard", async () => {
        const shard = new OptionShard(client, TERMS);
        const state0 = stateOf(MM, KUKKS); // Shard 0: MM is Long, Kukks is Short
        const state1 = stateOf(ALEX, MM); // Shard 1: Alex is Long, MM is Short
        const coin0 = mintShardCoin(shard.contract.pkScript, 100_000n, state0);
        const coin1 = mintShardCoin(shard.contract.pkScript, 100_000n, state1);
        const mmScript = p2trScript(MM.publicKey);

        const digest = shard.netBurnDigest(coin0, coin1, 99_500n, mmScript, 0n, mmScript, DEADLINE);
        const longSig = schnorr.sign(digest, MM.secret);
        const shortSig = schnorr.sign(digest, MM.secret);

        const netBurnTx = shard
            .netBurn(coin0, state0, coin1, state1, {
                longOutSats: 99_500n,
                longScript: mmScript,
                shortOutSats: 0n,
                shortScript: mmScript,
                deadline: DEADLINE,
                longSig,
                shortSig,
            })
            .fee(260n)
            .build();

        const netResults = await runOnchain(netBurnTx, shard.contract, "netBurn", expiry - 500n);
        expect(netResults).toHaveLength(2);
        expect(netResults.map((r) => r.error)).toEqual([undefined, undefined]);
        expect(netResults.every((r) => r.valid)).toBe(true);

        // Verify surviving output 0 pairs Alex (Long) with Kukks (Short) and settles at expiry!
        recordTx(netBurnTx);
        const survivingCoin = { txid: netBurnTx.id, vout: 0, value: 100_000n };
        const survivingState = stateOf(ALEX, KUKKS);
        const pkt = Extension.fromTx(netBurnTx).getPacketByType(STATE_PACKET_TYPE);
        expect(pkt?.serialize()).toEqual(encodeShardState(survivingState));

        const quorum = signQuorum(expiry, print, [0, 2]);
        const settleSpend = shard.settle(survivingCoin, survivingState, print, quorum);
        const [settleRes] = await runOnchain(settleSpend, shard.contract, "settle", SETTLE_AT);
        expect(settleRes.error).toBeUndefined();
        expect(settleRes.valid).toBe(true);
    });

    it("rejects netBurn when surviving state tampers with offline counterparties", async () => {
        const shard = new OptionShard(client, TERMS);
        const state0 = stateOf(MM, KUKKS);
        const state1 = stateOf(ALEX, MM);
        const coin0 = mintShardCoin(shard.contract.pkScript, 100_000n, state0);
        const coin1 = mintShardCoin(shard.contract.pkScript, 100_000n, state1);
        const mmScript = p2trScript(MM.publicKey);
        const digest = shard.netBurnDigest(coin0, coin1, 99_500n, mmScript, 0n, mmScript, DEADLINE);
        const longSig = schnorr.sign(digest, MM.secret);
        const shortSig = schnorr.sign(digest, MM.secret);
        const args = [
            99_500n,
            { program: MM.publicKey, version: 1n },
            0n,
            { program: MM.publicKey, version: 1n },
            DEADLINE,
            longSig,
            shortSig,
        ];
        // Tamper: write MM as surviving Long instead of Alex.
        const badState = encodeShardState(stateOf(MM, KUKKS));
        const tampered = new OnchainSpend(
            client,
            [
                { contract: shard.contract, fn: "netBurn", args, coin: coin0 },
                { contract: shard.contract, fn: "netBurn", args, coin: coin1 },
            ],
            [
                { script: shard.contract.pkScript, amount: 100_000n },
                { script: mmScript, amount: 99_500n },
            ],
            [new UnknownPacket(STATE_PACKET_TYPE, badState)],
        ).fee(260n);
        const results = await runOnchain(tampered, shard.contract, "netBurn", expiry - 500n);
        expect(results.every((r) => !r.valid)).toBe(true);
    });

    it("rejects mixing different shard functions across inputs (burn at vin 0 + netBurn at vin 1)", async () => {
        const shard = new OptionShard(client, TERMS);
        const state0 = stateOf(MM, KUKKS);
        const state1 = stateOf(ALEX, MM);
        const coin0 = mintShardCoin(shard.contract.pkScript, 100_000n, state0);
        const coin1 = mintShardCoin(shard.contract.pkScript, 100_000n, state1);
        const mmScript = p2trScript(MM.publicKey);
        const burnDigest = shard.burnDigest(coin0, 99_500n, mmScript, 0n, mmScript, DEADLINE);
        const burnLongSig = schnorr.sign(burnDigest, MM.secret);
        const burnShortSig = schnorr.sign(burnDigest, KUKKS.secret);
        const netDigest = shard.netBurnDigest(
            coin0,
            coin1,
            99_500n,
            mmScript,
            0n,
            mmScript,
            DEADLINE,
        );
        const netLongSig = schnorr.sign(netDigest, MM.secret);
        const netShortSig = schnorr.sign(netDigest, MM.secret);
        const mixed = new OnchainSpend(
            client,
            [
                {
                    contract: shard.contract,
                    fn: "burn",
                    args: [
                        99_500n,
                        { program: MM.publicKey, version: 1n },
                        0n,
                        { program: MM.publicKey, version: 1n },
                        DEADLINE,
                        burnLongSig,
                        burnShortSig,
                    ],
                    coin: coin0,
                },
                {
                    contract: shard.contract,
                    fn: "netBurn",
                    args: [
                        99_500n,
                        { program: MM.publicKey, version: 1n },
                        0n,
                        { program: MM.publicKey, version: 1n },
                        DEADLINE,
                        netLongSig,
                        netShortSig,
                    ],
                    coin: coin1,
                },
            ],
            [
                { script: shard.contract.pkScript, amount: 100_000n },
                { script: mmScript, amount: 99_500n },
            ],
            [new UnknownPacket(STATE_PACKET_TYPE, encodeShardState(stateOf(ALEX, KUKKS)))],
        ).fee(260n);
        const results = await runOnchain(mixed, shard.contract, ["burn", "netBurn"], expiry - 500n);
        expect(results[1]?.valid).toBe(false);
    });
});

describe("OptionShard.settle & refresh", () => {
    it("settles ITM Covered Call and Put Spread shards with DIA key 0 and key 1 + 2-of-3 quorum", async () => {
        for (const [kind, strike, limit, fixture] of [
            [SeriesKind.Call, 5_000_000n, 0n, DIA_PRINTS[0]],
            [SeriesKind.Call, 5_000_000n, 5_200_000n, DIA_PRINTS[0]],
            [SeriesKind.Put, 6_500_000n, 3_250_000n, DIA_PRINTS[1]],
            [SeriesKind.Put, 5_000_000n, 0n, DIA_PRINTS[1]], // OTM put -> Short gets full totalMin
        ] as const) {
            const shard = new OptionShard(client, {
                ...TERMS,
                kind,
                strikeCents: strike,
                limitCents: limit,
                expiry: fixture.expiry,
            });
            const state = stateOf(ALICE, BOB);
            const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
            const quorum = signQuorum(fixture.expiry, fixture.print, [1, 2]);
            const spend = shard.settle(coin, state, fixture.print, quorum);
            const [res] = await runOnchain(spend, shard.contract, "settle", fixture.expiry + 60n);
            expect(res.error).toBeUndefined();
            expect(res.valid).toBe(true);

            // Underpaying by 1 sat above maxSettleFeeSats must fail.
            const split = settlePayouts(
                shard.terms,
                centsOf(fixture.print.price),
                coin.value,
                shard.terms.maxSettleFeeSats,
            );
            const underpaid = new OnchainSpend(
                client,
                spend.covenantInputs,
                spend.baseOutputs.map((o, idx) =>
                    idx === 0 ? { ...o, amount: o.amount - 1n } : o,
                ),
            )
                .version(3)
                .fee(split.feeSats - 240n + 1n);
            const [badRes] = await runOnchain(
                underpaid,
                shard.contract,
                "settle",
                fixture.expiry + 60n,
            );
            expect(badRes.valid).toBe(false);
        }
    });

    it("refreshes a shard CSV clock with one owner signature while preserving value and state", async () => {
        const shard = new OptionShard(client, TERMS);
        const state = stateOf(ALICE, BOB);
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
        const feeCoin = deposit(2_000n);
        const spend = shard
            .refresh(
                coin,
                state,
                "short",
                schnorr.sign(shard.refreshDigest(coin, "short"), BOB.secret),
            )
            .fund(feeCoin)
            .change(STRANGER)
            .fee(500n);
        const [res] = await runOnchain(spend, shard.contract, "refresh", expiry - 500n);
        expect(res.error).toBeUndefined();
        expect(res.valid).toBe(true);
    });

    it("rejects settling before expiry + 60 or with a forged oracle quorum signature", async () => {
        const shard = new OptionShard(client, TERMS);
        const state = stateOf(ALICE, BOB);
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, state);
        const quorum = signQuorum(expiry, print, [0, 1]);
        const spend = shard.settle(coin, state, print, quorum);

        const [earlyRes] = await runOnchain(spend, shard.contract, "settle", expiry + 59n);
        expect(earlyRes.valid).toBe(false);

        const badQuorum = [
            quorum[0],
            { oracle: 2 as const, signature: quorum[1].signature }, // oracle 1's sig presented as oracle 2
        ] as const;
        const badSpend = shard.settle(coin, state, print, badQuorum);
        const [badSigRes] = await runOnchain(badSpend, shard.contract, "settle", SETTLE_AT);
        expect(badSigRes.valid).toBe(false);
    });
});
