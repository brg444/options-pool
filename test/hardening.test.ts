import { arkade, UnknownPacket } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import {
    centsOf,
    encodeShardState,
    fixingDigest,
    longPayoff,
    OnchainSpend,
    OptionShard,
    p2trScript,
    type ShardState,
    STATE_PACKET_TYPE,
} from "../src";
import {
    client,
    DIA_PRINTS,
    keyPair,
    deposit,
    mintShardCoin,
    ORACLES,
    runOnchain,
    TERMS,
} from "./helpers";

const [{ expiry, print }] = DIA_PRINTS;
const BEFORE_EXPIRY = expiry - 60n;
const DEADLINE = expiry + 3_600n;
const SETTLE_AT = expiry + 60n;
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
const statePacket = (state: ShardState) =>
    new UnknownPacket(STATE_PACKET_TYPE, encodeShardState(state));
const quorum = () => {
    const digest = fixingDigest(expiry, print);
    return [
        { oracle: 0 as const, signature: schnorr.sign(digest, ORACLES[0].secret) },
        { oracle: 2 as const, signature: schnorr.sign(digest, ORACLES[2].secret) },
    ] as const;
};

const shard = new OptionShard(client, { ...TERMS, maxSettleFeeSats: 2_000n });
const { contract } = shard;
const state = stateOf(ALICE, BOB);
const mint = (owners = state) => mintShardCoin(contract.pkScript, 100_000n, owners);
const paid = (spend: OnchainSpend) =>
    spend.fund(deposit(20_000n, 41)).change(attackerScript).fee(2_000n);

/** The Arkade Script opcode a spend fails on, so a case cannot pass for another reason. */
async function failsOn(spend: OnchainSpend, fn: string, now: bigint, opcode: string) {
    const results = await runOnchain(spend, contract, fn, now);
    expect(results.every((r) => !r.valid)).toBe(true);
    expect(results[0]?.error).toContain(opcode);
}

describe("hardening", () => {
    describe("valid", () => {
        it("settles with a foreign fee input when both sides receive their full amount", async () => {
            const spend = paid(shard.settle(mint(), state, print, quorum(), 0n));
            const [res] = await runOnchain(spend, contract, "settle", SETTLE_AT);
            expect(res.error).toBeUndefined();
        });

        it("settles with one input at any fee up to the cap, shared in proportion", async () => {
            for (const feeSats of [300n, 2_000n]) {
                const spend = shard.settle(mint(), state, print, quorum(), feeSats);
                const [res] = await runOnchain(spend, contract, "settle", SETTLE_AT);
                expect(res.error).toBeUndefined();
                const paidOut = spend.baseOutputs.reduce((sum, out) => sum + out.amount, 0n);
                expect(paidOut).toBe(100_000n - feeSats);
            }
        });

        it("sweeps a payout below 350 sats whatever the fee, and pays one of 350", async () => {
            for (const { strikeCents, owed } of [
                { strikeCents: 5_276_542n, owed: 349n },
                { strikeCents: 5_276_489n, owed: 350n },
            ]) {
                const series = new OptionShard(client, { ...shard.terms, strikeCents });
                const cents = centsOf(print.price);
                expect(longPayoff(series.terms, cents, 100_000n)).toBe(owed);
                for (const feeSats of [0n, 2_000n]) {
                    const coin = mintShardCoin(series.contract.pkScript, 100_000n, state);
                    const spend = series.settle(coin, state, print, quorum(), feeSats);
                    expect(spend.baseOutputs.length).toBe(owed < 350n ? 1 : 2);
                    const funded = feeSats === 0n ? paid(spend) : spend;
                    const [res] = await runOnchain(funded, series.contract, "settle", SETTLE_AT);
                    expect(res.error).toBeUndefined();
                }
            }
        });
    });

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
                .fee(1_760n);
            await failsOn(hijack, "netBurn", BEFORE_EXPIRY, "OP_CHECKSIGFROMSTACK");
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
                    { script: attackerScript, amount: 18_760n },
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
                    ? shard.burn(coin0, params).fee(1_760n)
                    : shard.netBurn(coin0, state0, coin1, state1, params).fee(1_760n);
            };

            it(`rejects a ${fn} from its deadline on`, async () => {
                const early = await runOnchain(
                    close(BEFORE_EXPIRY),
                    contract,
                    fn,
                    BEFORE_EXPIRY - 1n,
                );
                expect(early.every((r) => r.valid)).toBe(true);
                await failsOn(close(BEFORE_EXPIRY), fn, BEFORE_EXPIRY, "OP_VERIFY");
                expect(() => close(0n)).toThrow("deadline");
            });

            it(`rejects a ${fn} whose deadline was moved after signing`, async () => {
                await failsOn(
                    close(BEFORE_EXPIRY, DEADLINE),
                    fn,
                    BEFORE_EXPIRY - 1n,
                    "OP_CHECKSIGFROMSTACK",
                );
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
                    .fee(760n);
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
                    .fee(1_760n);
                await failsOn(spend, "netBurn", BEFORE_EXPIRY, "OP_CHECKSIGFROMSTACK");
            });
        }

        it("H4: rejects a split below 20 times the settlement fee cap", async () => {
            const coin = mint();
            const d = shard.splitDigest(coin, 10_000n, DEADLINE);
            const lSig = sign(d, ALICE);
            const sSig = sign(d, BOB);
            expect(() =>
                shard.split(coin, state, {
                    splitSats: 10_000n,
                    deadline: DEADLINE,
                    longSig: lSig,
                    shortSig: sSig,
                }),
            ).toThrow("splitSats");
            const spend = paid(
                new OnchainSpend(
                    client,
                    [{ contract, fn: "split", args: [10_000n, DEADLINE, lSig, sSig], coin }],
                    [
                        { script: contract.pkScript, amount: 10_000n },
                        { script: contract.pkScript, amount: 90_000n },
                    ],
                    [statePacket(state)],
                ),
            );
            await failsOn(spend, "split", BEFORE_EXPIRY, "OP_VERIFY");
        });

        it("H4: rejects a one-input settlement that pays the settler", async () => {
            const { covenantInputs, baseOutputs } = shard.settle(mint(), state, print, quorum());
            const spend = new OnchainSpend(client, covenantInputs, baseOutputs)
                .version(3)
                .to(attackerScript, 400n)
                .fee(1_360n);
            await failsOn(spend, "settle", SETTLE_AT, "OP_NUMEQUALVERIFY");
        });

        it("H4: rejects a sponsored settlement that withholds the fee cap", async () => {
            const { covenantInputs, baseOutputs } = shard.settle(mint(), state, print, quorum());
            const spend = paid(new OnchainSpend(client, covenantInputs, baseOutputs).version(3));
            await failsOn(spend, "settle", SETTLE_AT, "OP_VERIFY");
        });

        it("H4: rejects a split whose remainder is below 20 times the fee cap", async () => {
            const coin = mint();
            const d = shard.splitDigest(coin, 90_000n, DEADLINE);
            const spend = paid(
                new OnchainSpend(
                    client,
                    [
                        {
                            contract,
                            fn: "split",
                            args: [90_000n, DEADLINE, sign(d, ALICE), sign(d, BOB)],
                            coin,
                        },
                    ],
                    [
                        { script: contract.pkScript, amount: 90_000n },
                        { script: contract.pkScript, amount: 10_000n },
                    ],
                    [statePacket(state)],
                ),
            );
            await failsOn(spend, "split", BEFORE_EXPIRY, "OP_VERIFY");
        });

        for (const [settler, victim] of [
            [0, 1],
            [1, 0],
        ] as const) {
            it(`H4: rejects an owner settling output ${settler} with the other's fee share`, async () => {
                const { covenantInputs, baseOutputs } = shard.settle(
                    mint(),
                    state,
                    print,
                    quorum(),
                );
                const outputs = baseOutputs.map((out) => ({ ...out }));
                outputs[settler]!.amount = 100_000n - outputs[victim]!.amount - 300n;
                const spend = new OnchainSpend(client, covenantInputs, outputs).version(3).fee(60n);
                await failsOn(spend, "settle", SETTLE_AT, "OP_VERIFY");
            });
        }

        for (const [side, strikeCents] of [
            ["Long", 18_000n],
            ["Short", 5_276_542n],
        ] as const) {
            it(`H4: rejects a swept settlement that does not pay ${side}`, async () => {
                const series = new OptionShard(client, { ...shard.terms, strikeCents });
                const coin = mintShardCoin(series.contract.pkScript, 100_000n, state);
                const { covenantInputs, baseOutputs } = series.settle(coin, state, print, quorum());
                expect(baseOutputs).toEqual([
                    { script: spk(side === "Long" ? ALICE : BOB), amount: 98_000n },
                ]);
                const outputs = [{ script: attackerScript, amount: 98_000n }];
                const spend = new OnchainSpend(client, covenantInputs, outputs)
                    .version(3)
                    .fee(1_760n);
                const [res] = await runOnchain(spend, series.contract, "settle", SETTLE_AT);
                expect(res.error).toContain("OP_VERIFY");
            });
        }

        it("M3: rejects a one-input fee above the cap or above 5% of the shard", async () => {
            const coin = mintShardCoin(contract.pkScript, 100_000n, state);
            const { covenantInputs } = shard.settle(coin, state, print, quorum(), 0n);
            const owed = longPayoff(shard.terms, centsOf(print.price), 100_000n);
            const feeSats = 2_001n;
            const long = owed - (feeSats * owed) / 100_000n;
            const spend = new OnchainSpend(client, covenantInputs, [
                { script: spk(ALICE), amount: long },
                { script: spk(BOB), amount: 100_000n - feeSats - long },
            ])
                .version(3)
                .fee(feeSats - 240n);
            await failsOn(spend, "settle", SETTLE_AT, "OP_VERIFY");
        });

        it("C1: rejects a refresh signed by a stranger", async () => {
            const coin = mint();
            const sig = sign(shard.refreshDigest(coin, "long"), ATTACKER);
            const spend = paid(shard.refresh(coin, state, "long", sig));
            await failsOn(spend, "refresh", BEFORE_EXPIRY, "OP_CHECKSIGFROMSTACK");
        });

        it("M1: rejects raising a shard's value", async () => {
            const coin = mint();
            const args: arkade.ArkadeNestedValue[] = [
                0n,
                sign(shard.refreshDigest(coin, "long"), ALICE),
            ];
            const spend = paid(
                new OnchainSpend(
                    client,
                    [{ contract, fn: "refresh", args, coin }],
                    [{ script: contract.pkScript, amount: coin.value + 1n }],
                    [statePacket(state)],
                ),
            );
            await failsOn(spend, "refresh", BEFORE_EXPIRY, "OP_NUMEQUALVERIFY");
        });

        it("L1: rejects minting to the shard's own program", () => {
            const alias = { ...state, longProgram: contract.pkScript.slice(2) };
            expect(() => shard.mintOutputs(100_000n, alias)).toThrow("longProgram");
        });

        it("L1: rejects a payout program equal to the shard's own", async () => {
            const coin = mint();
            const newProgram = contract.pkScript.slice(2);
            const ownerSig = sign(
                shard.transferDigest(coin, "long", ALICE.publicKey, newProgram),
                ALICE,
            );
            const spend = paid(
                shard.transfer(coin, state, {
                    side: "long",
                    newPk: ALICE.publicKey,
                    newProgram,
                    ownerSig,
                }),
            );
            await failsOn(spend, "transfer", BEFORE_EXPIRY, "OP_VERIFY");
        });

        it("C1: rejects a merge signed by a stranger", async () => {
            const [coin0, coin1] = [mint(), mint()];
            const d = shard.mergeDigest(coin0, coin1, DEADLINE);
            const spend = paid(
                shard.merge(coin0, coin1, state, {
                    deadline: DEADLINE,
                    longSig: sign(d, ATTACKER),
                    shortSig: sign(d, BOB),
                }),
            );
            await failsOn(spend, "merge", BEFORE_EXPIRY, "OP_CHECKSIGFROMSTACK");
        });

        it("M1: rejects raising the value of a transferred, merged or netBurned shard", async () => {
            const raised = async (spend: OnchainSpend, fn: string, opcode = "OP_VERIFY") => {
                const { covenantInputs, baseOutputs, extraPackets } = spend;
                const [first, ...rest] = baseOutputs;
                const outputs = [{ ...first!, amount: first!.amount + 1n }, ...rest];
                const honest = await runOnchain(paid(spend), contract, fn, BEFORE_EXPIRY);
                expect(honest.every((r) => r.valid)).toBe(true);
                const bad = new OnchainSpend(client, covenantInputs, outputs, extraPackets);
                await failsOn(paid(bad), fn, BEFORE_EXPIRY, opcode);
            };
            const [coin0, coin1] = [mint(), mint()];
            const { publicKey: newPk } = MM;
            const ownerSig = sign(shard.transferDigest(coin0, "long", newPk, newPk), ALICE);
            const params = { side: "long" as const, newPk, newProgram: newPk, ownerSig };
            await raised(shard.transfer(coin0, state, params), "transfer", "OP_NUMEQUALVERIFY");

            const mergeD = shard.mergeDigest(coin0, coin1, DEADLINE);
            await raised(
                shard.merge(coin0, coin1, state, {
                    deadline: DEADLINE,
                    longSig: sign(mergeD, ALICE),
                    shortSig: sign(mergeD, BOB),
                }),
                "merge",
            );

            const [state0, state1] = [stateOf(MM, BOB), stateOf(ALEX, MM)];
            const [net0, net1] = [mint(state0), mint(state1)];
            const sig = sign(
                shard.netBurnDigest(net0, net1, 100_000n, spk(MM), 0n, spk(MM), DEADLINE),
                MM,
            );
            const legs = {
                longOutSats: 100_000n,
                longScript: spk(MM),
                shortOutSats: 0n,
                shortScript: spk(MM),
                deadline: DEADLINE,
                longSig: sig,
                shortSig: sig,
            };
            await raised(shard.netBurn(net0, state0, net1, state1, legs), "netBurn");
        });

        it("rejects a refresh whose side is neither Long nor Short", async () => {
            const coin = mint();
            // The digest the contract would check, so only the side rule can refuse it.
            const message = [...hex.decode(coin.txid).reverse(), coin.vout, 0, 0, 0];
            const tag = new TextEncoder().encode("os/refresh/v1");
            const program = contract.pkScript.slice(2);
            const digest = sha256(Uint8Array.from([...tag, 1, ...program, ...message, 2]));
            const args = [2n, sign(digest, ALICE)];
            const spend = new OnchainSpend(
                client,
                [{ contract, fn: "refresh", args, coin }],
                [{ script: contract.pkScript, amount: coin.value }],
                [statePacket(state)],
            );
            await failsOn(paid(spend), "refresh", BEFORE_EXPIRY, "OP_VERIFY");
        });
    });
});
