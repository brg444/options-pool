import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import { OnchainSpend, OptionShard, p2trScript, type ShardState } from "../src";
import { client, DIA_PRINTS, keyPair, mintShardCoin, runOnchain, TERMS } from "./helpers";

const [{ expiry }] = DIA_PRINTS;
const DEADLINE = expiry + 3_600n;
const ALICE = keyPair(2);
const BOB = keyPair(3);
const MM = keyPair(5);
const ALEX = keyPair(7);
const ATTACKER = keyPair(40);
const attackerScript = p2trScript(ATTACKER.publicKey);

type Pair = { publicKey: Uint8Array; secret: Uint8Array };
const stateOf = (long: Pair, short: Pair): ShardState => ({
    longPk: long.publicKey,
    longProgram: long.publicKey,
    shortPk: short.publicKey,
    shortProgram: short.publicKey,
});
const sign = (digest: Uint8Array, pair: Pair) => schnorr.sign(digest, pair.secret);
const spk = (pair: Pair) => p2trScript(pair.publicKey);
const spkArg = (pair: Pair) => ({ program: pair.publicKey, version: 1n });

const shard = new OptionShard(client, { ...TERMS, maxSettleFeeSats: 2_000n });
const { contract } = shard;
const state = stateOf(ALICE, BOB);
const mint = (owners = state) => mintShardCoin(contract.pkScript, 100_000n, owners);

/** The Arkade Script opcode a spend fails on, so a case cannot pass for another reason. */
async function failsOn(spend: OnchainSpend, fn: string, now: bigint, opcode: string) {
    const results = await runOnchain(spend, contract, fn, now);
    expect(results.every((r) => !r.valid)).toBe(true);
    expect(results[0]?.error).toContain(opcode);
}

describe("hardening", () => {
    describe("invalid", () => {
        it("H1: rejects a netBurn leg replayed against another shard", async () => {
            const [coin0, coin1, coinX] = [
                mint(stateOf(MM, BOB)),
                mint(stateOf(ALEX, MM)),
                mint(stateOf(ATTACKER, ATTACKER)),
            ];
            const mmSig = sign(
                shard.netBurnDigest(coin0, coin1, 98_000n, spk(MM), 0n, spk(MM), DEADLINE),
                MM,
            );
            const hijack = shard
                .netBurn(coinX, stateOf(ATTACKER, ATTACKER), coin1, stateOf(ALEX, MM), {
                    longOutSats: 98_000n,
                    longScript: attackerScript,
                    shortOutSats: 0n,
                    shortScript: spk(MM),
                    deadline: DEADLINE,
                    longSig: sign(
                        shard.netBurnDigest(
                            coinX,
                            coin1,
                            98_000n,
                            attackerScript,
                            0n,
                            spk(MM),
                            DEADLINE,
                        ),
                        ATTACKER,
                    ),
                    shortSig: mmSig,
                })
                .fee(2_000n);
            await failsOn(hijack, "netBurn", expiry, "OP_CHECKSIGFROMSTACK");
        });

        it("L3: rejects burn signatures from different negotiation rounds", async () => {
            const coin = mint();
            const spend = new OnchainSpend(
                client,
                [
                    {
                        contract,
                        fn: "burn",
                        args: [
                            30_000n,
                            spkArg(ALICE),
                            50_000n,
                            spkArg(BOB),
                            DEADLINE,
                            sign(
                                shard.burnDigest(
                                    coin,
                                    30_000n,
                                    spk(ALICE),
                                    70_000n,
                                    spk(BOB),
                                    DEADLINE,
                                ),
                                ALICE,
                            ),
                            sign(
                                shard.burnDigest(
                                    coin,
                                    50_000n,
                                    spk(ALICE),
                                    50_000n,
                                    spk(BOB),
                                    DEADLINE,
                                ),
                                BOB,
                            ),
                        ],
                        coin,
                    },
                ],
                [
                    { script: spk(ALICE), amount: 30_000n },
                    { script: spk(BOB), amount: 50_000n },
                    { script: attackerScript, amount: 19_000n },
                ],
            ).fee(1_000n);
            await failsOn(spend, "burn", expiry, "OP_CHECKSIGFROMSTACK");
        });

        for (const fn of ["burn", "netBurn"] as const) {
            const close = (signedDeadline: bigint, deadline = signedDeadline) => {
                const legs = {
                    longOutSats: 49_000n,
                    longScript: spk(MM),
                    shortOutSats: 49_000n,
                    shortScript: spk(BOB),
                };
                const terms = [49_000n, spk(MM), 49_000n, spk(BOB), signedDeadline] as const;
                const [state0, state1] = [stateOf(MM, BOB), stateOf(ALEX, BOB)];
                const [coin0, coin1] = [mint(state0), mint(state1)];
                const digest =
                    fn === "burn"
                        ? shard.burnDigest(coin0, ...terms)
                        : shard.netBurnDigest(coin0, coin1, ...terms);
                const sigs = { longSig: sign(digest, MM), shortSig: sign(digest, BOB) };
                const params = { ...legs, ...sigs, deadline };
                return fn === "burn"
                    ? shard.burn(coin0, params).fee(2_000n)
                    : shard.netBurn(coin0, state0, coin1, state1, params).fee(2_000n);
            };

            it(`rejects a ${fn} from its deadline on`, async () => {
                const early = await runOnchain(close(expiry), contract, fn, expiry - 1n);
                expect(early.every((r) => r.valid)).toBe(true);
                await failsOn(close(expiry), fn, expiry, "OP_VERIFY");
                expect(() => close(0n)).toThrow("deadline");
            });

            it(`rejects a ${fn} whose deadline was moved after signing`, async () => {
                await failsOn(close(expiry, DEADLINE), fn, expiry, "OP_CHECKSIGFROMSTACK");
            });
        }

        for (const forged of ["long", "short"] as const) {
            it(`H1: rejects a burn whose ${forged} signature is another key's`, async () => {
                const coin = mint();
                const digest = shard.burnDigest(
                    coin,
                    30_000n,
                    spk(ALICE),
                    69_000n,
                    spk(BOB),
                    DEADLINE,
                );
                const spend = shard
                    .burn(coin, {
                        longOutSats: 30_000n,
                        longScript: spk(ALICE),
                        shortOutSats: 69_000n,
                        shortScript: spk(BOB),
                        deadline: DEADLINE,
                        longSig: sign(digest, forged === "long" ? ATTACKER : ALICE),
                        shortSig: sign(digest, forged === "short" ? ATTACKER : BOB),
                    })
                    .fee(1_000n);
                await failsOn(spend, "burn", expiry, "OP_CHECKSIGFROMSTACK");
            });

            it(`H1: rejects a netBurn whose ${forged} signature is another key's`, async () => {
                const [state0, state1] = [stateOf(MM, BOB), stateOf(ALEX, MM)];
                const [coin0, coin1] = [mint(state0), mint(state1)];
                const digest = shard.netBurnDigest(
                    coin0,
                    coin1,
                    98_000n,
                    spk(MM),
                    0n,
                    spk(MM),
                    DEADLINE,
                );
                const spend = shard
                    .netBurn(coin0, state0, coin1, state1, {
                        longOutSats: 98_000n,
                        longScript: spk(MM),
                        shortOutSats: 0n,
                        shortScript: spk(MM),
                        deadline: DEADLINE,
                        longSig: sign(digest, forged === "long" ? ATTACKER : MM),
                        shortSig: sign(digest, forged === "short" ? ATTACKER : MM),
                    })
                    .fee(2_000n);
                await failsOn(spend, "netBurn", expiry, "OP_CHECKSIGFROMSTACK");
            });
        }
    });
});
