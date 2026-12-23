import { arkade, Extension, Transaction, UnknownPacket } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import {
    ANCHOR_SATS,
    centsOf,
    encodeShardState,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    fixingDigest,
    OnchainSpend,
    OptionShard,
    p2trScript,
    scriptProgram,
    SeriesKind,
    type ShardCoin,
    type ShardState,
    STATE_PACKET_TYPE,
} from "../src";
import artifact from "../src/artifacts/OptionShard.json";
import { csvSequence } from "../src/timelock";
import {
    client,
    DIA_PRINTS,
    deposit,
    keyPair,
    mintShardCoin,
    ORACLES,
    recordTx,
    runOnchain,
    TERMS,
} from "./helpers";

const [{ expiry, print }] = DIA_PRINTS;
const SETTLE_AT = expiry + 60n;
const FALLBACK_AT = expiry + FALLBACK_DELAY_SECONDS;
const NOW = expiry - 1_000n;
const DEADLINE = expiry + 3_600n;

const ALICE = keyPair(2);
const BOB = keyPair(3);
const CHARLIE = keyPair(4);
const MM = keyPair(5);
const ALEX = keyPair(7);
const ATTACKER = keyPair(40);
const spk = (p: { publicKey: Uint8Array }) => p2trScript(p.publicKey);
const spkArg = (p: { publicKey: Uint8Array }) => ({ program: p.publicKey, version: 1n });
const sign = (digest: Uint8Array, pair: { secret: Uint8Array }) =>
    schnorr.sign(digest, pair.secret);
const stateOf = (
    long: { publicKey: Uint8Array },
    short: { publicKey: Uint8Array },
): ShardState => ({
    longPk: long.publicKey,
    longProgram: long.publicKey,
    shortPk: short.publicKey,
    shortProgram: short.publicKey,
});
const state = stateOf(ALICE, BOB);
const statePkt = (s: ShardState) => new UnknownPacket(STATE_PACKET_TYPE, encodeShardState(s));

const shard = new OptionShard(client, { ...TERMS, maxSettleFeeSats: 2_000n });
const { contract } = shard;
const fundingProg = scriptProgram(shard.funding.contract.pkScript);
const paid = (spend: OnchainSpend) =>
    spend.fund(deposit(20_000n, 41)).change(spk(ATTACKER)).fee(1_000n);

function concat(...parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) {
        out.set(p, off);
        off += p.length;
    }
    return out;
}
const utf8 = (s: string) => new TextEncoder().encode(s);
const u64LE = (n: bigint) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, n, true);
    return b;
};
const i64LE = (n: bigint) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, n, true);
    return b;
};
const spkBytes = (script: Uint8Array) => Uint8Array.from([1, ...scriptProgram(script)]);
const opBytes = (coin: Pick<ShardCoin, "txid" | "vout">) => {
    const out = new Uint8Array(36);
    out.set(Uint8Array.from(hex.decode(coin.txid)).reverse(), 0);
    new DataView(out.buffer).setUint32(32, coin.vout, true);
    return out;
};

function rawContract(overrides: Partial<Record<string, bigint | Uint8Array>> = {}) {
    const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
    return client.contract(program, {
        kind: BigInt(TERMS.kind),
        strikeCents: TERMS.strikeCents,
        limitCents: TERMS.limitCents,
        expiry: TERMS.expiry,
        oraclePk: TERMS.oraclePks[0],
        oracleB: TERMS.oraclePks[1],
        oracleC: TERMS.oraclePks[2],
        backupPkA: TERMS.backupPks[0],
        backupPkB: TERMS.backupPks[1],
        maxSettleFeeSats: 2_000n,
        emergencyDelay: csvSequence(TERMS.emergencyDelaySeconds),
        fundingProgram: fundingProg,
        ...overrides,
    });
}

function signQuorum(exp: bigint, p = print, pair: readonly [0 | 1 | 2, 0 | 1 | 2] = [0, 2]) {
    const d = fixingDigest(exp, p);
    return pair.map((idx) => ({
        oracle: idx,
        signature: schnorr.sign(d, ORACLES[idx].secret),
    })) as [
        { oracle: 0 | 1 | 2; signature: Uint8Array },
        { oracle: 0 | 1 | 2; signature: Uint8Array },
    ];
}

function signFallback(exp: bigint, priceCents: bigint) {
    const d = fallbackFixingDigest(exp, priceCents);
    return [
        schnorr.sign(d, ORACLES[0].secret),
        schnorr.sign(d, ORACLES[1].secret),
        schnorr.sign(d, ORACLES[2].secret),
    ] as const;
}

/**
 * Place the target shard spend at input index `vin` (1 or 2) behind `vin` wallet inputs so ONLY
 * the target shard runs in the VM and fails specifically on `activeInputIndex`.
 */
async function failsAtIndex(
    vin: 1 | 2,
    fn: string,
    args: arkade.ArkadeNestedValue[],
    coin: ShardCoin,
    baseOutputs: { script: Uint8Array; amount: bigint }[],
    extraPackets: UnknownPacket[],
    now: bigint,
    version: 2 | 3 = 2,
) {
    // Build a valid spend at index 0 first, then splice dummy confirmed shard inputs ahead of it?
    // Even cleaner: place `vin` dummy OptionShard inputs in covenantInputs that are NOT checked,
    // by passing `refresh` at index 0 (valid!) when vin=1, or 2 valid `merge` inputs at 0,1 when vin=2.
    const c0 = mintShardCoin(contract.pkScript, 100_000n, state);
    const c1 = mintShardCoin(contract.pkScript, 100_000n, state);
    const inputs =
        vin === 1
            ? [
                  {
                      contract,
                      fn: "refresh",
                      args: [0n, sign(shard.refreshDigest(c0, "long"), ALICE)],
                      coin: c0,
                  },
                  { contract, fn, args, coin },
              ]
            : [
                  {
                      contract,
                      fn: "merge",
                      args: [
                          DEADLINE,
                          sign(shard.mergeDigest(c0, c1, DEADLINE), ALICE),
                          sign(shard.mergeDigest(c0, c1, DEADLINE), BOB),
                      ],
                      coin: c0,
                  },
                  {
                      contract,
                      fn: "merge",
                      args: [
                          DEADLINE,
                          sign(shard.mergeDigest(c0, c1, DEADLINE), ALICE),
                          sign(shard.mergeDigest(c0, c1, DEADLINE), BOB),
                      ],
                      coin: c1,
                  },
                  { contract, fn, args, coin },
              ];
    const fnNames = vin === 1 ? ["refresh", fn] : ["merge", "merge", fn];
    const spend = new OnchainSpend(client, inputs, baseOutputs, extraPackets)
        .version(version)
        .anchor(false)
        .change(spk(ATTACKER))
        .fee(1_000n);
    const results = await runOnchain(spend, contract, fnNames, now);
    const target = results[vin];
    expect(target?.valid).toBe(false);
    expect(target?.error).toMatch(/OP_NUMEQUALVERIFY|OP_VERIFY/);
}

describe("Step 3: guard coverage across OptionShard, FundingCoin, DiaCsfs and SeriesPayoffs", () => {
    it("readState: rejects shard input with malformed state packet size (127 bytes)", async () => {
        const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
        tx.addInput({ txid: new Uint8Array(32).fill(91), index: 0 });
        tx.addOutput({ script: contract.pkScript, amount: 100_000n });
        tx.addOutput(
            Extension.create([new UnknownPacket(STATE_PACKET_TYPE, new Uint8Array(127))]).txOut(),
        );
        recordTx(tx);
        const badCoin = { txid: tx.id, vout: 0, value: 100_000n };
        const sig = sign(shard.refreshDigest(badCoin, "long"), ALICE);
        const spend = paid(shard.refresh(badCoin, state, "long", sig));
        const [res] = await runOnchain(spend, contract, "refresh", NOW);
        expect(res?.valid).toBe(false);
        expect(res?.error).toContain("OP_NUMEQUALVERIFY");
    });

    it("enforcePairPayouts: rejects wrong script or underpaid amount in 2-payout, Long-only, and Short-only burn", async () => {
        for (const tamper of ["longScript", "longVal", "shortScript", "shortVal"] as const) {
            const coin = mintShardCoin(contract.pkScript, 100_000n, state);
            const d = shard.burnDigest(coin, 40_000n, spk(ALICE), 59_000n, spk(BOB), DEADLINE);
            const args = [
                40_000n,
                spkArg(ALICE),
                59_000n,
                spkArg(BOB),
                DEADLINE,
                sign(d, ALICE),
                sign(d, BOB),
            ];
            const longVal = tamper === "longVal" ? 39_999n : 40_000n;
            const shortVal = tamper === "shortVal" ? 58_999n : 59_000n;
            const outputs = [
                { script: tamper === "longScript" ? spk(ATTACKER) : spk(ALICE), amount: longVal },
                { script: tamper === "shortScript" ? spk(ATTACKER) : spk(BOB), amount: shortVal },
            ];
            const spend = new OnchainSpend(
                client,
                [{ contract, fn: "burn", args, coin }],
                outputs,
            ).fee(100_000n - longVal - shortVal - ANCHOR_SATS);
            const [res] = await runOnchain(spend, contract, "burn", NOW);
            expect(res?.valid, tamper).toBe(false);
            expect(res?.error).toContain("OP_VERIFY");
        }

        for (const side of ["longOnly", "shortOnly"] as const) {
            const coin = mintShardCoin(contract.pkScript, 100_000n, state);
            const lo = side === "longOnly" ? 99_000n : 0n;
            const so = side === "shortOnly" ? 99_000n : 0n;
            const d = shard.burnDigest(coin, lo, spk(ALICE), so, spk(BOB), DEADLINE);
            const args = [
                lo,
                spkArg(ALICE),
                so,
                spkArg(BOB),
                DEADLINE,
                sign(d, ALICE),
                sign(d, BOB),
            ];
            const spend = new OnchainSpend(
                client,
                [{ contract, fn: "burn", args, coin }],
                [{ script: spk(ATTACKER), amount: 99_000n }],
            ).fee(760n);
            const [res] = await runOnchain(spend, contract, "burn", NOW);
            expect(res?.valid, side).toBe(false);
            expect(res?.error).toContain("OP_VERIFY");
        }
    });

    it("verifyQuorumFixing: rejects duplicate oracles, out-of-range idx1/idx2, unordered quorum, and forged sig2", async () => {
        const dup = rawContract({ oracleB: TERMS.oraclePks[0] });
        const dupCoin = mintShardCoin(dup.pkScript, 100_000n, state);
        const [q0, q2] = signQuorum(expiry, print, [0, 2]);
        const dupSpend = new OnchainSpend(
            client,
            [
                {
                    contract: dup,
                    fn: "settle",
                    args: [
                        print.price,
                        print.time,
                        print.nonce,
                        print.intentExpiry,
                        BigInt(print.key),
                        print.signature,
                        0n,
                        q0.signature,
                        2n,
                        q2.signature,
                    ],
                    coin: dupCoin,
                },
            ],
            shard.settle(dupCoin, state, print, [q0, q2]).baseOutputs,
        )
            .version(3)
            .fee(2_000n - ANCHOR_SATS);
        const [dupRes] = await runOnchain(dupSpend, dup, "settle", SETTLE_AT);
        expect(dupRes?.valid).toBe(false);
        expect(dupRes?.error).toContain("OP_VERIFY");

        const d = fixingDigest(expiry, print);
        const s0 = schnorr.sign(d, ORACLES[0].secret);
        const s1 = schnorr.sign(d, ORACLES[1].secret);
        for (const [idx1, sig1, idx2, sig2] of [
            [-1n, s0, 1n, s1],
            [0n, s0, 3n, s1],
            [1n, s1, 1n, s1],
            [0n, s0, 2n, sign(d, ATTACKER)],
        ] as const) {
            const coin = mintShardCoin(contract.pkScript, 100_000n, state);
            const base = shard.settle(coin, state, print, [q0, q2]).baseOutputs;
            const spend = new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "settle",
                        args: [
                            print.price,
                            print.time,
                            print.nonce,
                            print.intentExpiry,
                            BigInt(print.key),
                            print.signature,
                            idx1,
                            sig1,
                            idx2,
                            sig2,
                        ],
                        coin,
                    },
                ],
                base,
            )
                .version(3)
                .fee(2_000n - ANCHOR_SATS);
            expect((await runOnchain(spend, contract, "settle", SETTLE_AT))[0]?.valid).toBe(false);
        }
    });

    it("transfer: rejects wrong activeInputIndex, side=2, minSats=-1, sub-dust sale, shard bounds, bad seller/shard scripts", async () => {
        const coin = mintShardCoin(contract.pkScript, 100_000n, state);
        const nextState = stateOf(CHARLIE, BOB);

        // side = 2 with a real signature from longPk over side byte 2 -> ONLY `side == 0 || side == 1` catches it!
        const dSide2 = sha256(
            concat(
                utf8("os/transfer/v1"),
                spkBytes(contract.pkScript),
                opBytes(coin),
                Uint8Array.of(2),
                CHARLIE.publicKey,
                CHARLIE.publicKey,
            ),
        );
        const badSide = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "transfer",
                        args: [
                            2n,
                            CHARLIE.publicKey,
                            CHARLIE.publicKey,
                            0n,
                            spkArg(ALICE),
                            0n,
                            sign(dSide2, ALICE),
                        ],
                        coin,
                    },
                ],
                [{ script: contract.pkScript, amount: 100_000n }],
                [statePkt(nextState)],
            ),
        );
        const [rSide] = await runOnchain(badSide, contract, "transfer", NOW);
        expect(rSide?.valid).toBe(false);
        expect(rSide?.error).toContain("OP_VERIFY");

        // minSats = -1 with a real sellDigest signed for -1 -> ONLY `minSats >= 0` catches it!
        const dNeg = sha256(
            concat(
                utf8("os/sell/v1"),
                spkBytes(contract.pkScript),
                opBytes(coin),
                Uint8Array.of(0),
                i64LE(-1n),
                spkBytes(spk(ALICE)),
                u64LE(DEADLINE),
            ),
        );
        const badMin = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "transfer",
                        args: [
                            0n,
                            CHARLIE.publicKey,
                            CHARLIE.publicKey,
                            -1n,
                            spkArg(ALICE),
                            DEADLINE,
                            sign(dNeg, ALICE),
                        ],
                        coin,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 100_000n },
                    { script: spk(ALICE), amount: 500n },
                ],
                [statePkt(nextState)],
            ),
        );
        const [rMin] = await runOnchain(badMin, contract, "transfer", NOW);
        expect(rMin?.valid).toBe(false);
        expect(rMin?.error).toContain("OP_VERIFY");

        // minSats = 329 (< DUST 330) with valid sell sig -> ONLY `sale dust` catches it!
        const saleDustSig = sign(shard.sellDigest(coin, "long", 329n, spk(ALICE), DEADLINE), ALICE);
        const badDust = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "transfer",
                        args: [
                            0n,
                            CHARLIE.publicKey,
                            CHARLIE.publicKey,
                            329n,
                            spkArg(ALICE),
                            DEADLINE,
                            saleDustSig,
                        ],
                        coin,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 100_000n },
                    { script: spk(ALICE), amount: 329n },
                ],
                [statePkt(nextState)],
            ),
        );
        expect((await runOnchain(badDust, contract, "transfer", NOW))[0]?.valid).toBe(false);

        // sellerScript == shardSpk -> `payable` (`aliases shard`)
        const aliasSellerSig = sign(
            shard.sellDigest(coin, "long", 1_000n, contract.pkScript, DEADLINE),
            ALICE,
        );
        const badAlias = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "transfer",
                        args: [
                            0n,
                            CHARLIE.publicKey,
                            CHARLIE.publicKey,
                            1_000n,
                            { program: contract.pkScript.slice(2), version: 1n },
                            DEADLINE,
                            aliasSellerSig,
                        ],
                        coin,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 100_000n },
                    { script: contract.pkScript, amount: 1_000n },
                ],
                [statePkt(nextState)],
            ),
        );
        expect((await runOnchain(badAlias, contract, "transfer", NOW))[0]?.valid).toBe(false);

        // Forged sellerSig on fillSale -> kills transfer's `seller sig`!
        const forgedSale = paid(
            shard.fillSale(coin, state, {
                side: "long",
                buyerPk: CHARLIE.publicKey,
                buyerProgram: CHARLIE.publicKey,
                minSats: 8_000n,
                sellerScript: spk(ALICE),
                deadline: DEADLINE,
                sellerSig: sign(
                    shard.sellDigest(coin, "long", 8_000n, spk(ALICE), DEADLINE),
                    ATTACKER,
                ),
            }),
        );
        const [rSellerSig] = await runOnchain(forgedSale, contract, "transfer", NOW);
        expect(rSellerSig?.valid).toBe(false);
        expect(rSellerSig?.error).toContain("OP_CHECKSIGFROMSTACK");

        // Wrong seller payout script and wrong continuing shard script
        const okSellSig = sign(shard.sellDigest(coin, "long", 8_000n, spk(ALICE), DEADLINE), ALICE);
        const badSellerOut = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "transfer",
                        args: [
                            0n,
                            CHARLIE.publicKey,
                            CHARLIE.publicKey,
                            8_000n,
                            spkArg(ALICE),
                            DEADLINE,
                            okSellSig,
                        ],
                        coin,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 100_000n },
                    { script: spk(ATTACKER), amount: 8_000n },
                ],
                [statePkt(nextState)],
            ),
        );
        expect((await runOnchain(badSellerOut, contract, "transfer", NOW))[0]?.valid).toBe(false);

        const okTransferSig = sign(
            shard.transferDigest(coin, "long", CHARLIE.publicKey, CHARLIE.publicKey),
            ALICE,
        );
        const badShardScript = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "transfer",
                        args: [
                            0n,
                            CHARLIE.publicKey,
                            CHARLIE.publicKey,
                            0n,
                            spkArg(ALICE),
                            0n,
                            okTransferSig,
                        ],
                        coin,
                    },
                ],
                [{ script: spk(ATTACKER), amount: 100_000n }],
                [statePkt(nextState)],
            ),
        );
        expect((await runOnchain(badShardScript, contract, "transfer", NOW))[0]?.valid).toBe(false);

        // Shard bounds: 99_999 and Q_MAX + 1
        for (const badVal of [99_999n, 1_000_000_001n]) {
            const c = mintShardCoin(contract.pkScript, badVal, state);
            const sig = sign(
                shard.transferDigest(c, "long", CHARLIE.publicKey, CHARLIE.publicKey),
                ALICE,
            );
            const sp = paid(
                new OnchainSpend(
                    client,
                    [
                        {
                            contract,
                            fn: "transfer",
                            args: [
                                0n,
                                CHARLIE.publicKey,
                                CHARLIE.publicKey,
                                0n,
                                spkArg(ALICE),
                                0n,
                                sig,
                            ],
                            coin: c,
                        },
                    ],
                    [{ script: contract.pkScript, amount: badVal }],
                    [statePkt(nextState)],
                ),
            );
            expect((await runOnchain(sp, contract, "transfer", NOW))[0]?.valid).toBe(false);
        }

        // activeInputIndex != 0
        await failsAtIndex(
            1,
            "transfer",
            [0n, CHARLIE.publicKey, CHARLIE.publicKey, 0n, spkArg(ALICE), 0n, okTransferSig],
            coin,
            [{ script: contract.pkScript, amount: 100_000n }],
            [statePkt(nextState)],
            NOW,
        );
    });

    it("split: rejects activeInputIndex != 0, expired deadline, locked > Q_MAX, split < MIN_MINT, split < feeFloor, forged sigs, wrong outputs", async () => {
        const coin = mintShardCoin(contract.pkScript, 250_000n, state);
        const okD = shard.splitDigest(coin, 100_000n, DEADLINE);
        const okLong = sign(okD, ALICE);
        const okShort = sign(okD, BOB);

        // Expired pre-expiry deadline on valid split (isolates `split expired` from `series expired`)
        const shortDl = NOW + 60n;
        const shortD = shard.splitDigest(coin, 100_000n, shortDl);
        const expiredSp = paid(
            shard.split(coin, state, {
                splitSats: 100_000n,
                deadline: shortDl,
                longSig: sign(shortD, ALICE),
                shortSig: sign(shortD, BOB),
            }),
        );
        expect((await runOnchain(expiredSp, contract, "split", shortDl))[0]?.valid).toBe(false);

        // locked > Q_MAX
        const huge = mintShardCoin(contract.pkScript, 1_000_000_001n, state);
        const hugeD = shard.splitDigest(huge, 500_000_000n, DEADLINE);
        const badCap = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "split",
                        args: [500_000_000n, DEADLINE, sign(hugeD, ALICE), sign(hugeD, BOB)],
                        coin: huge,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 500_000_000n },
                    { script: contract.pkScript, amount: 500_000_001n },
                ],
                [statePkt(state)],
            ),
        );
        expect((await runOnchain(badCap, contract, "split", NOW))[0]?.valid).toBe(false);

        // splitSats < MIN_MINT (99_999 / 150_001) and remainder < MIN_MINT (150_001 / 99_999)
        for (const s0 of [99_999n, 150_001n]) {
            const d = shard.splitDigest(coin, s0, DEADLINE);
            const sp = paid(
                new OnchainSpend(
                    client,
                    [
                        {
                            contract,
                            fn: "split",
                            args: [s0, DEADLINE, sign(d, ALICE), sign(d, BOB)],
                            coin,
                        },
                    ],
                    [
                        { script: contract.pkScript, amount: s0 },
                        { script: contract.pkScript, amount: 250_000n - s0 },
                    ],
                    [statePkt(state)],
                ),
            );
            expect((await runOnchain(sp, contract, "split", NOW))[0]?.valid).toBe(false);
        }

        // Non-SDK series with maxSettleFeeSats = 6_000 -> feeFloor = 120_000 (> MIN_MINT 100_000)
        // With REAL ALICE + BOB signatures for hiFee.pkScript -> ONLY `split fee floor` catches it!
        const hiFee = rawContract({ maxSettleFeeSats: 6_000n });
        const hiCoin = mintShardCoin(hiFee.pkScript, 250_000n, state);
        for (const s0 of [110_000n, 140_000n]) {
            const dHi = sha256(
                concat(
                    utf8("os/split/v2"),
                    spkBytes(hiFee.pkScript),
                    opBytes(hiCoin),
                    u64LE(s0),
                    u64LE(DEADLINE),
                ),
            );
            const sp = paid(
                new OnchainSpend(
                    client,
                    [
                        {
                            contract: hiFee,
                            fn: "split",
                            args: [s0, DEADLINE, sign(dHi, ALICE), sign(dHi, BOB)],
                            coin: hiCoin,
                        },
                    ],
                    [
                        { script: hiFee.pkScript, amount: s0 },
                        { script: hiFee.pkScript, amount: 250_000n - s0 },
                    ],
                    [statePkt(state)],
                ),
            );
            const [res] = await runOnchain(sp, hiFee, "split", NOW);
            expect(res?.valid).toBe(false);
            expect(res?.error).toContain("OP_VERIFY");
        }

        // Forged long sig and forged short sig on valid split
        for (const bad of ["long", "short"] as const) {
            const forged = paid(
                shard.split(coin, state, {
                    splitSats: 100_000n,
                    deadline: DEADLINE,
                    longSig: bad === "long" ? sign(okD, ATTACKER) : okLong,
                    shortSig: bad === "short" ? sign(okD, ATTACKER) : okShort,
                }),
            );
            const [rSig] = await runOnchain(forged, contract, "split", NOW);
            expect(rSig?.valid).toBe(false);
            expect(rSig?.error).toContain("OP_CHECKSIGFROMSTACK");
        }

        // Wrong split 0 output and wrong split 1 output
        for (const badIdx of [0, 1] as const) {
            const outs = [
                { script: badIdx === 0 ? spk(ATTACKER) : contract.pkScript, amount: 100_000n },
                { script: badIdx === 1 ? spk(ATTACKER) : contract.pkScript, amount: 150_000n },
            ];
            const sp = paid(
                new OnchainSpend(
                    client,
                    [{ contract, fn: "split", args: [100_000n, DEADLINE, okLong, okShort], coin }],
                    outs,
                    [statePkt(state)],
                ),
            );
            expect((await runOnchain(sp, contract, "split", NOW))[0]?.valid).toBe(false);
        }

        // activeInputIndex != 0
        await failsAtIndex(
            1,
            "split",
            [100_000n, DEADLINE, okLong, okShort],
            coin,
            [
                { script: contract.pkScript, amount: 100_000n },
                { script: contract.pkScript, amount: 150_000n },
            ],
            [statePkt(state)],
            NOW,
        );
    });

    it("merge: rejects wrong activeInputIndex, expired deadline, forged sigs, cross-series vin 1, mixed fn hash, q < MIN_MINT, total > Q_MAX", async () => {
        const other = new OptionShard(client, {
            ...TERMS,
            strikeCents: 6_000_000n,
            maxSettleFeeSats: 2_000n,
        });
        const c0 = mintShardCoin(contract.pkScript, 100_000n, state);
        const c1Other = mintShardCoin(other.contract.pkScript, 100_000n, state);
        const crossD = shard.mergeDigest(c0, c1Other, DEADLINE);
        const crossArgs = [DEADLINE, sign(crossD, ALICE), sign(crossD, BOB)];
        const crossSeries = paid(
            new OnchainSpend(
                client,
                [
                    { contract, fn: "merge", args: crossArgs, coin: c0 },
                    { contract: other.contract, fn: "merge", args: crossArgs, coin: c1Other },
                ],
                [{ script: contract.pkScript, amount: 200_000n }],
                [statePkt(state)],
            ),
        );
        expect((await runOnchain(crossSeries, contract, ["merge", "merge"], NOW))[0]?.valid).toBe(
            false,
        );

        const c1Same = mintShardCoin(contract.pkScript, 100_000n, state);
        const mD = shard.mergeDigest(c0, c1Same, DEADLINE);
        const mLong = sign(mD, ALICE);
        const mShort = sign(mD, BOB);
        const mArgs = [DEADLINE, mLong, mShort];

        // Expired pre-expiry deadline & forged short sig (isolates `merge expired` from `series expired`)
        const shortMergeDl = NOW + 60n;
        const shortMergeD = shard.mergeDigest(c0, c1Same, shortMergeDl);
        const expiredMerge = paid(
            shard.merge(c0, c1Same, state, {
                deadline: shortMergeDl,
                longSig: sign(shortMergeD, ALICE),
                shortSig: sign(shortMergeD, BOB),
            }),
        );
        expect((await runOnchain(expiredMerge, contract, "merge", shortMergeDl))[0]?.valid).toBe(
            false,
        );
        const badShortMerge = paid(
            shard.merge(c0, c1Same, state, {
                deadline: DEADLINE,
                longSig: mLong,
                shortSig: sign(mD, ATTACKER),
            }),
        );
        expect((await runOnchain(badShortMerge, contract, "merge", NOW))[0]?.valid).toBe(false);

        const rSig = sign(shard.refreshDigest(c1Same, "long"), ALICE);
        const mixed = paid(
            new OnchainSpend(
                client,
                [
                    { contract, fn: "merge", args: mArgs, coin: c0 },
                    { contract, fn: "refresh", args: [0n, rSig], coin: c1Same },
                ],
                [{ script: contract.pkScript, amount: 200_000n }],
                [statePkt(state)],
            ),
        );
        expect((await runOnchain(mixed, contract, ["merge", "refresh"], NOW))[0]?.valid).toBe(
            false,
        );

        for (const [v0, v1] of [
            [99_999n, 100_000n],
            [100_000n, 99_999n],
            [600_000_000n, 500_000_000n],
        ] as const) {
            const a = mintShardCoin(contract.pkScript, v0, state);
            const b = mintShardCoin(contract.pkScript, v1, state);
            const d = shard.mergeDigest(a, b, DEADLINE);
            const args = [DEADLINE, sign(d, ALICE), sign(d, BOB)];
            const sp = paid(
                new OnchainSpend(
                    client,
                    [
                        { contract, fn: "merge", args, coin: a },
                        { contract, fn: "merge", args, coin: b },
                    ],
                    [{ script: contract.pkScript, amount: v0 + v1 }],
                    [statePkt(state)],
                ),
            );
            expect((await runOnchain(sp, contract, "merge", NOW))[0]?.valid).toBe(false);
        }

        await failsAtIndex(
            2,
            "merge",
            mArgs,
            c0,
            [{ script: contract.pkScript, amount: 200_000n }],
            [statePkt(state)],
            NOW,
        );
    });

    it("burn and netBurn: rejects activeInputIndex, shard bounds, negative/excess split, cross-series, mismatched sizes", async () => {
        for (const badVal of [99_999n, 1_000_000_001n]) {
            const c = mintShardCoin(contract.pkScript, badVal, state);
            const lo = 50_000n;
            const so = 49_000n;
            const d = shard.burnDigest(c, lo, spk(ALICE), so, spk(BOB), DEADLINE);
            const sp = new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "burn",
                        args: [
                            lo,
                            spkArg(ALICE),
                            so,
                            spkArg(BOB),
                            DEADLINE,
                            sign(d, ALICE),
                            sign(d, BOB),
                        ],
                        coin: c,
                    },
                ],
                [
                    { script: spk(ALICE), amount: lo },
                    { script: spk(BOB), amount: so },
                ],
            )
                .anchor(false)
                .fee(badVal - lo - so);
            expect((await runOnchain(sp, contract, "burn", NOW))[0]?.valid).toBe(false);
        }

        const c = mintShardCoin(contract.pkScript, 100_000n, state);
        for (const [lo, so] of [
            [-1n, 50_000n],
            [50_000n, -1n],
            [60_000n, 40_001n],
        ] as const) {
            const d = sha256(
                concat(
                    utf8("os/burn/v2"),
                    spkBytes(contract.pkScript),
                    opBytes(c),
                    i64LE(lo),
                    sha256(spkBytes(spk(ALICE))),
                    i64LE(so),
                    sha256(spkBytes(spk(BOB))),
                    u64LE(DEADLINE),
                ),
            );
            const sp = paid(
                new OnchainSpend(
                    client,
                    [
                        {
                            contract,
                            fn: "burn",
                            args: [
                                lo,
                                spkArg(ALICE),
                                so,
                                spkArg(BOB),
                                DEADLINE,
                                sign(d, ALICE),
                                sign(d, BOB),
                            ],
                            coin: c,
                        },
                    ],
                    [
                        { script: spk(ALICE), amount: lo > 0n ? lo : 1_000n },
                        { script: spk(BOB), amount: so > 0n ? so : 1_000n },
                    ],
                ),
            );
            expect((await runOnchain(sp, contract, "burn", NOW))[0]?.valid).toBe(false);
        }

        const okBurnD = shard.burnDigest(c, 50_000n, spk(ALICE), 49_000n, spk(BOB), DEADLINE);
        await failsAtIndex(
            1,
            "burn",
            [
                50_000n,
                spkArg(ALICE),
                49_000n,
                spkArg(BOB),
                DEADLINE,
                sign(okBurnD, ALICE),
                sign(okBurnD, BOB),
            ],
            c,
            [{ script: contract.pkScript, amount: 100_000n }],
            [statePkt(state)],
            NOW,
        );

        const s0 = stateOf(MM, BOB);
        const s1 = stateOf(ALEX, MM);
        const other = new OptionShard(client, {
            ...TERMS,
            strikeCents: 6_000_000n,
            maxSettleFeeSats: 2_000n,
        });
        const n0 = mintShardCoin(contract.pkScript, 100_000n, s0);
        const n1Other = mintShardCoin(other.contract.pkScript, 100_000n, s1);
        const dCross = shard.netBurnDigest(n0, n1Other, 99_000n, spk(MM), 0n, spk(MM), DEADLINE);
        const netCross = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "netBurn",
                        args: [
                            99_000n,
                            spkArg(MM),
                            0n,
                            spkArg(MM),
                            DEADLINE,
                            sign(dCross, MM),
                            sign(dCross, MM),
                        ],
                        coin: n0,
                    },
                    {
                        contract: other.contract,
                        fn: "netBurn",
                        args: [
                            99_000n,
                            spkArg(MM),
                            0n,
                            spkArg(MM),
                            DEADLINE,
                            sign(dCross, MM),
                            sign(dCross, MM),
                        ],
                        coin: n1Other,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 100_000n },
                    { script: spk(MM), amount: 99_000n },
                ],
                [statePkt(stateOf(ALEX, BOB))],
            ),
        );
        expect((await runOnchain(netCross, contract, ["netBurn", "netBurn"], NOW))[0]?.valid).toBe(
            false,
        );

        const n1Diff = mintShardCoin(contract.pkScript, 110_000n, s1);
        const dDiff = shard.netBurnDigest(n0, n1Diff, 99_000n, spk(MM), 0n, spk(MM), DEADLINE);
        const netDiff = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "netBurn",
                        args: [
                            99_000n,
                            spkArg(MM),
                            0n,
                            spkArg(MM),
                            DEADLINE,
                            sign(dDiff, MM),
                            sign(dDiff, MM),
                        ],
                        coin: n0,
                    },
                    {
                        contract,
                        fn: "netBurn",
                        args: [
                            99_000n,
                            spkArg(MM),
                            0n,
                            spkArg(MM),
                            DEADLINE,
                            sign(dDiff, MM),
                            sign(dDiff, MM),
                        ],
                        coin: n1Diff,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 100_000n },
                    { script: spk(MM), amount: 99_000n },
                ],
                [statePkt(stateOf(ALEX, BOB))],
            ),
        );
        expect((await runOnchain(netDiff, contract, "netBurn", NOW))[0]?.valid).toBe(false);

        const n1Same = mintShardCoin(contract.pkScript, 100_000n, s1);
        const dOver = shard.netBurnDigest(n0, n1Same, 100_001n, spk(MM), 0n, spk(MM), DEADLINE);
        const netSplit = paid(
            new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "netBurn",
                        args: [
                            100_001n,
                            spkArg(MM),
                            0n,
                            spkArg(MM),
                            DEADLINE,
                            sign(dOver, MM),
                            sign(dOver, MM),
                        ],
                        coin: n0,
                    },
                    {
                        contract,
                        fn: "netBurn",
                        args: [
                            100_001n,
                            spkArg(MM),
                            0n,
                            spkArg(MM),
                            DEADLINE,
                            sign(dOver, MM),
                            sign(dOver, MM),
                        ],
                        coin: n1Same,
                    },
                ],
                [
                    { script: contract.pkScript, amount: 100_000n },
                    { script: spk(MM), amount: 100_001n },
                ],
                [statePkt(stateOf(ALEX, BOB))],
            ),
        );
        expect((await runOnchain(netSplit, contract, "netBurn", NOW))[0]?.valid).toBe(false);

        const dOkNet = shard.netBurnDigest(n0, n1Same, 99_000n, spk(MM), 0n, spk(MM), DEADLINE);
        await failsAtIndex(
            2,
            "netBurn",
            [99_000n, spkArg(MM), 0n, spkArg(MM), DEADLINE, sign(dOkNet, MM), sign(dOkNet, MM)],
            n0,
            [{ script: contract.pkScript, amount: 200_000n }],
            [statePkt(state)],
            NOW,
        );
    });

    it("refresh: rejects activeInputIndex != 0 and wrong continuing shard script", async () => {
        const coin = mintShardCoin(contract.pkScript, 100_000n, state);
        const sig = sign(shard.refreshDigest(coin, "long"), ALICE);
        const wrongScript = paid(
            new OnchainSpend(
                client,
                [{ contract, fn: "refresh", args: [0n, sig], coin }],
                [{ script: spk(ATTACKER), amount: 100_000n }],
                [statePkt(state)],
            ),
        );
        expect((await runOnchain(wrongScript, contract, "refresh", NOW))[0]?.valid).toBe(false);

        await failsAtIndex(
            1,
            "refresh",
            [0n, sig],
            coin,
            [{ script: contract.pkScript, amount: 100_000n }],
            [statePkt(state)],
            NOW,
        );
    });

    it("settle, settleFallback, DiaCsfs, and SeriesPayoffs: rejects bad activeInputIndex, expiry grid/bounds, sample window, diaKey, forged dia/oracle1 sigs, bad kind/strike/limit/price", async () => {
        const priceCents = centsOf(print.price);
        const [q0, q2] = signQuorum(expiry, print, [0, 2]);
        const fbSigs = signFallback(expiry, priceCents);

        const c0 = mintShardCoin(contract.pkScript, 100_000n, state);
        const sBase = shard.settle(c0, state, print, [q0, q2]).baseOutputs;
        await failsAtIndex(
            1,
            "settle",
            shard.settle(c0, state, print, [q0, q2]).covenantInputs[0]!.args,
            c0,
            [{ script: contract.pkScript, amount: 100_000n }],
            [statePkt(state)],
            SETTLE_AT,
            3,
        );
        await failsAtIndex(
            1,
            "settleFallback",
            [priceCents, ...fbSigs],
            c0,
            [{ script: contract.pkScript, amount: 100_000n }],
            [statePkt(state)],
            FALLBACK_AT,
            3,
        );

        // settleFallback: duplicate oracles (signed [sig0, sig0, sig2] so all 3 sigs pass and ONLY distinct oracles rejects!)
        {
            const dupC = rawContract({ oracleB: TERMS.oraclePks[0] });
            const dupCoin = mintShardCoin(dupC.pkScript, 100_000n, state);
            const [d0, , d2] = signFallback(expiry, priceCents);
            const dupSp = new OnchainSpend(
                client,
                [
                    {
                        contract: dupC,
                        fn: "settleFallback",
                        args: [priceCents, d0, d0, d2],
                        coin: dupCoin,
                    },
                ],
                sBase,
            )
                .version(3)
                .fee(2_000n - ANCHOR_SATS);
            expect((await runOnchain(dupSp, dupC, "settleFallback", FALLBACK_AT))[0]?.valid).toBe(
                false,
            );
        }

        // settleFallback: expiry <= 1800, expiry off-grid
        for (const badOverrides of [{ expiry: 1_800n }, { expiry: expiry + 1n }]) {
            const c = rawContract(badOverrides);
            const exp = badOverrides.expiry;
            const coin = mintShardCoin(c.pkScript, 100_000n, state);
            const sigs = signFallback(exp, priceCents);
            const sp = new OnchainSpend(
                client,
                [{ contract: c, fn: "settleFallback", args: [priceCents, ...sigs], coin }],
                sBase,
            )
                .version(3)
                .fee(2_000n - ANCHOR_SATS);
            expect(
                (await runOnchain(sp, c, "settleFallback", exp + FALLBACK_DELAY_SECONDS))[0]?.valid,
            ).toBe(false);
        }

        // enforceSettlement: shard bounds (99_999 sats with exact valid proportional payouts so ONLY shard bounds rejects!)
        {
            const tiny = mintShardCoin(contract.pkScript, 99_999n, state);
            const lo = (99_999n * (priceCents - TERMS.strikeCents)) / priceCents;
            const fee = 2_000n;
            const lFee = (fee * lo) / 99_999n;
            const lNet = lo - lFee;
            const sNet = 99_999n - fee - lNet;
            const tinySp = new OnchainSpend(
                client,
                [{ contract, fn: "settleFallback", args: [priceCents, ...fbSigs], coin: tiny }],
                [
                    { script: spk(ALICE), amount: lNet },
                    { script: spk(BOB), amount: sNet },
                ],
            )
                .version(3)
                .fee(fee - ANCHOR_SATS);
            expect(
                (await runOnchain(tinySp, contract, "settleFallback", FALLBACK_AT))[0]?.valid,
            ).toBe(false);
        }

        // enforceSettlement: anchor script (exact 240 sats to non-P2A script so anchor value passes and ONLY anchor script rejects!)
        {
            const aCoin = mintShardCoin(contract.pkScript, 100_000n, state);
            const spBase = shard.settle(aCoin, state, print, [q0, q2]);
            const badAnchorSp = new OnchainSpend(client, spBase.covenantInputs, [
                ...spBase.baseOutputs,
                { script: spk(ATTACKER), amount: ANCHOR_SATS },
            ])
                .version(3)
                .anchor(false)
                .fee(2_000n - ANCHOR_SATS);
            expect((await runOnchain(badAnchorSp, contract, "settle", SETTLE_AT))[0]?.valid).toBe(
                false,
            );
        }

        // DiaCsfs: off-grid expiry, sample before expiry, sample after expiry+60, bad diaKey=2, forged dia sig, forged oracle1 sig
        for (const [label, expOverride, diaKeyOverride, badDiaSig, badOracle1] of [
            ["off-grid expiry", expiry + 1n, BigInt(print.key), false, false],
            ["sample before expiry", expiry + 300n, BigInt(print.key), false, false],
            ["sample after close", expiry - 300n, BigInt(print.key), false, false],
            ["bad diaKey", expiry, 2n, false, false],
            ["forged dia sig", expiry, BigInt(print.key), true, false],
            ["forged oracle1 sig", expiry, BigInt(print.key), false, true],
        ] as const) {
            const c = rawContract({ expiry: expOverride });
            const coin = mintShardCoin(c.pkScript, 100_000n, state);
            const [qa, qb] = signQuorum(expOverride, print, [0, 2]);
            const diaSig = badDiaSig ? new Uint8Array(64).fill(7) : print.signature;
            const sig1 = badOracle1
                ? sign(fixingDigest(expOverride, print), ATTACKER)
                : qa.signature;
            const sp = new OnchainSpend(
                client,
                [
                    {
                        contract: c,
                        fn: "settle",
                        args: [
                            print.price,
                            print.time,
                            print.nonce,
                            print.intentExpiry,
                            diaKeyOverride,
                            diaSig,
                            0n,
                            sig1,
                            2n,
                            qb.signature,
                        ],
                        coin,
                    },
                ],
                sBase,
            )
                .version(3)
                .fee(2_000n - ANCHOR_SATS);
            const [res] = await runOnchain(sp, c, "settle", expOverride + 60n);
            expect(res?.valid, label).toBe(false);
        }

        // SeriesPayoffs: invalid kind (2), invalid strike (0 with valid Long-wins payout), invalid call limit (> PRICE_MAX
        // with valid ITM payouts), invalid put limit (>= strike), and invalid st (0 and PRICE_MAX + 1) via settleFallback
        for (const [label, overrides, stOverride, outs] of [
            ["kind=2", { kind: 2n }, priceCents, [{ script: spk(BOB), amount: 98_000n }]],
            [
                "strike=0",
                { strikeCents: 0n },
                priceCents,
                [{ script: spk(ALICE), amount: 98_000n }],
            ],
            [
                "call limit > PRICE_MAX",
                { kind: BigInt(SeriesKind.Call), limitCents: 1_000_000_001n },
                priceCents,
                sBase,
            ],
            [
                "put limit >= strike",
                { kind: BigInt(SeriesKind.Put), limitCents: 6_000_000n },
                priceCents,
                [{ script: spk(BOB), amount: 98_000n }],
            ],
            ["st=0", {}, 0n, [{ script: spk(BOB), amount: 98_000n }]],
            ["st > PRICE_MAX", {}, 1_000_000_001n, [{ script: spk(BOB), amount: 98_000n }]],
        ] as const) {
            const c = rawContract(overrides);
            const coin = mintShardCoin(c.pkScript, 100_000n, state);
            const sigs = signFallback(expiry, stOverride);
            const sp = new OnchainSpend(
                client,
                [{ contract: c, fn: "settleFallback", args: [stOverride, ...sigs], coin }],
                outs,
            )
                .version(3)
                .fee(2_000n - ANCHOR_SATS);
            const [res] = await runOnchain(sp, c, "settleFallback", FALLBACK_AT);
            expect(res?.valid, label).toBe(false);
        }
    });
});
