import { describe, expect, it } from "vitest";
import {
    encodeShardState,
    FundingCoin,
    OptionShard,
    p2trScript,
    scriptProgram,
    type ShardState,
} from "../src";
import { client, keyPair, mintShardCoin, TERMS } from "./helpers";

const ALICE = keyPair(2);
const BOB = keyPair(3);

// 32-byte inputs that are NOT valid BIP-340 x-only secp256k1 public keys:
const ALL_ZERO = new Uint8Array(32); // x = 0 (y^2 = 7 has no sqrt mod p)
const ALL_FF = new Uint8Array(32).fill(0xff); // x >= p
const NON_RESIDUE = (() => {
    const b = new Uint8Array(32);
    b[31] = 5; // x = 5: 5^3 + 7 = 132 is not a quadratic residue mod secp256k1 p
    return b;
})();
const SHORT_KEY = new Uint8Array(31).fill(1);
const LONG_KEY = new Uint8Array(33).fill(2);

const validState: ShardState = {
    longPk: ALICE.publicKey,
    longProgram: ALICE.publicKey,
    shortPk: BOB.publicKey,
    shortProgram: BOB.publicKey,
};

describe("Step 4: invalid public key refusal in SDK", () => {
    for (const [label, badKey] of [
        ["all-zero 32B", ALL_ZERO],
        ["all-0xff (>= p)", ALL_FF],
        ["x=5 (not on curve)", NON_RESIDUE],
        ["31 bytes", SHORT_KEY],
        ["33 bytes", LONG_KEY],
    ] as const) {
        it(`rejects ${label} across OptionShard, FundingCoin, state encoding, and P2TR scripts`, () => {
            expect(() => p2trScript(badKey)).toThrow();
            if (badKey.length === 32) {
                expect(() => scriptProgram(Uint8Array.from([0x51, 0x20, ...badKey]))).toThrow();
            }
            expect(
                () =>
                    new OptionShard(client, {
                        ...TERMS,
                        oraclePks: [badKey, TERMS.oraclePks[1], TERMS.oraclePks[2]],
                    }),
            ).toThrow();
            expect(
                () =>
                    new OptionShard(client, {
                        ...TERMS,
                        backupPks: [badKey, TERMS.backupPks[1]],
                    }),
            ).toThrow();
            expect(
                () =>
                    new FundingCoin(client, {
                        ...TERMS,
                        backupPks: [badKey, TERMS.backupPks[1]],
                    }),
            ).toThrow();

            const shard = new OptionShard(client, TERMS);
            expect(() => shard.funding.depositOutputs(20_000n, badKey)).toThrow();
            expect(() => encodeShardState({ ...validState, longPk: badKey })).toThrow();
            expect(() => encodeShardState({ ...validState, longProgram: badKey })).toThrow();
            expect(() => encodeShardState({ ...validState, shortPk: badKey })).toThrow();
            expect(() => encodeShardState({ ...validState, shortProgram: badKey })).toThrow();

            const coin = mintShardCoin(shard.contract.pkScript, 100_000n, validState);
            expect(() =>
                shard.transfer(coin, validState, {
                    side: "long",
                    newPk: badKey,
                    newProgram: ALICE.publicKey,
                    ownerSig: new Uint8Array(64),
                }),
            ).toThrow();
            expect(() =>
                shard.transfer(coin, validState, {
                    side: "long",
                    newPk: ALICE.publicKey,
                    newProgram: badKey,
                    ownerSig: new Uint8Array(64),
                }),
            ).toThrow();
        });
    }
});
