import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
    encodeShardState,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    FundingCoin,
    fixingDigest,
    OptionShard,
    p2trScript,
    type ShardState,
} from "../src";
import {
    BACKUPS,
    client,
    DIA_PRINTS,
    deposit,
    keyPair,
    mintShardCoin,
    ORACLES,
    runOnchain,
    STRANGER,
    TERMS,
} from "./helpers";

const ALICE = keyPair(2);
const BOB = keyPair(3);
const CAROL = keyPair(4);
const DEADLINE = TERMS.expiry - 1_000n;

// x = 5 is not a quadratic residue for y^2 = x^3 + 7 (mod p): 5^3 + 7 = 132 has Legendre symbol -1.
const NOT_ON_CURVE = Uint8Array.from([...new Uint8Array(31), 5]);
const ALL_ZERO = new Uint8Array(32);
const ALL_FF = new Uint8Array(32).fill(0xff);
const TOO_SHORT = new Uint8Array(31).fill(1);
const TOO_LONG = new Uint8Array(33).fill(1);

const BAD_KEYS = [
    ["all-zero 32B", ALL_ZERO],
    ["all-0xff (>= p)", ALL_FF],
    ["x=5 (not on curve)", NOT_ON_CURVE],
    ["31 bytes", TOO_SHORT],
    ["33 bytes", TOO_LONG],
] as const;

describe("SDK public key validation", () => {
    const shard = new OptionShard(client, TERMS);
    const funding = new FundingCoin(client, TERMS);
    const validState: ShardState = {
        longPk: ALICE.publicKey,
        longProgram: ALICE.publicKey,
        shortPk: BOB.publicKey,
        shortProgram: BOB.publicKey,
    };

    for (const [label, badKey] of BAD_KEYS) {
        it(`rejects ${label} when caller introduces keys (constructors, deposit, mint, transfer, sale)`, () => {
            expect(
                () =>
                    new OptionShard(client, {
                        ...TERMS,
                        oraclePks: [badKey, ORACLES[1].publicKey, ORACLES[2].publicKey],
                    }),
            ).toThrow();

            expect(
                () =>
                    new OptionShard(client, {
                        ...TERMS,
                        backupPks: [badKey, BACKUPS[1].publicKey],
                    }),
            ).toThrow();

            expect(
                () =>
                    new FundingCoin(client, {
                        backupPks: [badKey, BACKUPS[1].publicKey],
                        emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
                    }),
            ).toThrow();

            expect(() => funding.depositOutputs(10_000n, badKey)).toThrow();

            expect(() => shard.mintOutputs(100_000n, { ...validState, longPk: badKey })).toThrow();
            expect(() =>
                shard.mintOutputs(100_000n, { ...validState, shortProgram: badKey }),
            ).toThrow();

            const coin = mintShardCoin(shard.contract.pkScript, 100_000n, validState);
            expect(() =>
                shard.transfer(coin, validState, {
                    side: "long",
                    newPk: badKey,
                    newProgram: CAROL.publicKey,
                    ownerSig: new Uint8Array(64),
                }),
            ).toThrow();
            expect(() =>
                shard.transfer(coin, validState, {
                    side: "long",
                    newPk: CAROL.publicKey,
                    newProgram: badKey,
                    ownerSig: new Uint8Array(64),
                }),
            ).toThrow();
            expect(() =>
                shard.fillSale(coin, validState, {
                    side: "long",
                    buyerPk: badKey,
                    buyerProgram: CAROL.publicKey,
                    minSats: 1_000n,
                    sellerScript: p2trScript(ALICE.publicKey),
                    deadline: DEADLINE,
                    sellerSig: new Uint8Array(64),
                }),
            ).toThrow();
            expect(() =>
                shard.fillSale(coin, validState, {
                    side: "long",
                    buyerPk: CAROL.publicKey,
                    buyerProgram: badKey,
                    minSats: 1_000n,
                    sellerScript: p2trScript(ALICE.publicKey),
                    deadline: DEADLINE,
                    sellerSig: new Uint8Array(64),
                }),
            ).toThrow();
            if (badKey.length === 32) {
                expect(() =>
                    shard.fillSale(coin, validState, {
                        side: "long",
                        buyerPk: CAROL.publicKey,
                        buyerProgram: CAROL.publicKey,
                        minSats: 1_000n,
                        sellerScript: p2trScript(badKey),
                        deadline: DEADLINE,
                        sellerSig: new Uint8Array(64),
                    }),
                ).toThrow();
            }
        });
    }

    it("still lets the honest side settle, settleFallback, transfer, and refresh when the counterparty has an invalid key/program in existing state", async () => {
        const [{ expiry, print }] = DIA_PRINTS;
        const fixDigest = fixingDigest(expiry, print);
        const quorum = [
            { oracle: 0 as const, signature: schnorr.sign(fixDigest, ORACLES[0].secret) },
            { oracle: 2 as const, signature: schnorr.sign(fixDigest, ORACLES[2].secret) },
        ] as const;

        // Counterparty (Short) moved on-chain to an off-curve key and all-zero payout program.
        const taintedState: ShardState = {
            longPk: ALICE.publicKey,
            longProgram: ALICE.publicKey,
            shortPk: NOT_ON_CURVE,
            shortProgram: ALL_ZERO,
        };
        expect(encodeShardState(taintedState).length).toBe(128);

        // 1. settle() works for the honest side.
        const cSettle = mintShardCoin(shard.contract.pkScript, 100_000n, taintedState);
        const [rSettle] = await runOnchain(
            shard.settle(cSettle, taintedState, print, quorum, 500n),
            shard.contract,
            "settle",
            expiry + 60n,
        );
        expect(rSettle.error).toBeUndefined();
        expect(rSettle.valid).toBe(true);

        // 2. settleFallback() works for the honest side.
        const cFb = mintShardCoin(shard.contract.pkScript, 100_000n, taintedState);
        const fbPrice = 5_295_024n;
        const fbMsg = fallbackFixingDigest(expiry, fbPrice);
        const [rFb] = await runOnchain(
            shard.settleFallback(
                cFb,
                taintedState,
                fbPrice,
                [
                    schnorr.sign(fbMsg, ORACLES[0].secret),
                    schnorr.sign(fbMsg, ORACLES[1].secret),
                    schnorr.sign(fbMsg, ORACLES[2].secret),
                ],
                500n,
            ),
            shard.contract,
            "settleFallback",
            expiry + FALLBACK_DELAY_SECONDS,
        );
        expect(rFb.error).toBeUndefined();
        expect(rFb.valid).toBe(true);

        // 3. transfer() works for the honest Long side moving to Carol.
        const cTransfer = mintShardCoin(shard.contract.pkScript, 100_000n, taintedState);
        const [rTransfer] = await runOnchain(
            shard
                .transfer(cTransfer, taintedState, {
                    side: "long",
                    newPk: CAROL.publicKey,
                    newProgram: CAROL.publicKey,
                    ownerSig: schnorr.sign(
                        shard.transferDigest(cTransfer, "long", CAROL.publicKey, CAROL.publicKey),
                        ALICE.secret,
                    ),
                })
                .fund(deposit(10_000n))
                .change(STRANGER)
                .fee(1_000n),
            shard.contract,
            "transfer",
            expiry - 10n,
        );
        expect(rTransfer.error).toBeUndefined();
        expect(rTransfer.valid).toBe(true);

        // 4. refresh() works for the honest Long side.
        const cRefresh = mintShardCoin(shard.contract.pkScript, 100_000n, taintedState);
        const [rRefresh] = await runOnchain(
            shard
                .refresh(
                    cRefresh,
                    taintedState,
                    "long",
                    schnorr.sign(shard.refreshDigest(cRefresh, "long"), ALICE.secret),
                )
                .fund(deposit(10_000n))
                .change(STRANGER)
                .fee(1_000n),
            shard.contract,
            "refresh",
            expiry - 10n,
        );
        expect(rRefresh.error).toBeUndefined();
        expect(rRefresh.valid).toBe(true);
    });
});
