import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import { OptionShard, p2trScript, type ShardState } from "../src";
import { client, deposit, keyPair, mintShardCoin, runOnchain, STRANGER, TERMS } from "./helpers";

const ALICE = keyPair(2);
const BOB = keyPair(3);
const CAROL = keyPair(4);
const MM = keyPair(5);

const state = (l: { publicKey: Uint8Array }, s: { publicKey: Uint8Array }): ShardState => ({
    longPk: l.publicKey,
    longProgram: l.publicKey,
    shortPk: s.publicKey,
    shortProgram: s.publicKey,
});

const sign = (digest: Uint8Array, who: { secret: Uint8Array }) => schnorr.sign(digest, who.secret);

describe("post-expiry move lock (expiry - 1 accepted, expiry refused)", () => {
    const shard = new OptionShard(client, TERMS);
    const { expiry } = TERMS;
    const before = expiry - 1n;
    const atExpiry = expiry;
    const futureDeadline = expiry + 3_600n;
    const sAB = state(ALICE, BOB);

    it("transfer (direct) and fillSale pass at expiry - 1 and fail at expiry", async () => {
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, sAB);
        const direct = shard
            .transfer(coin, sAB, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: sign(
                    shard.transferDigest(coin, "long", CAROL.publicKey, CAROL.publicKey),
                    ALICE,
                ),
            })
            .fund(deposit(10_000n))
            .change(STRANGER)
            .fee(1_000n);
        expect((await runOnchain(direct, shard.contract, "transfer", before))[0].valid).toBe(true);
        const [directLate] = await runOnchain(direct, shard.contract, "transfer", atExpiry);
        expect(directLate.valid).toBe(false);
        expect(directLate.error).toContain("OP_VERIFY");

        const saleCoin = mintShardCoin(shard.contract.pkScript, 100_000n, sAB);
        const sellerScript = p2trScript(ALICE.publicKey);
        const sale = shard
            .fillSale(saleCoin, sAB, {
                side: "long",
                buyerPk: CAROL.publicKey,
                buyerProgram: CAROL.publicKey,
                minSats: 2_000n,
                sellerScript,
                deadline: futureDeadline,
                sellerSig: sign(
                    shard.sellDigest(saleCoin, "long", 2_000n, sellerScript, futureDeadline),
                    ALICE,
                ),
            })
            .fund(deposit(10_000n))
            .change(STRANGER)
            .fee(1_000n);
        expect((await runOnchain(sale, shard.contract, "transfer", before))[0].valid).toBe(true);
        const [saleLate] = await runOnchain(sale, shard.contract, "transfer", atExpiry);
        expect(saleLate.valid).toBe(false);
    });

    it("split passes at expiry - 1 and fails at expiry", async () => {
        const coin = mintShardCoin(shard.contract.pkScript, 200_000n, sAB);
        const d = shard.splitDigest(coin, 100_000n, futureDeadline);
        const spend = shard
            .split(coin, sAB, {
                splitSats: 100_000n,
                deadline: futureDeadline,
                longSig: sign(d, ALICE),
                shortSig: sign(d, BOB),
            })
            .fund(deposit(10_000n))
            .change(STRANGER)
            .fee(1_000n);
        expect((await runOnchain(spend, shard.contract, "split", before))[0].valid).toBe(true);
        expect((await runOnchain(spend, shard.contract, "split", atExpiry))[0].valid).toBe(false);
    });

    it("merge passes at expiry - 1 and fails at expiry", async () => {
        const c0 = mintShardCoin(shard.contract.pkScript, 100_000n, sAB);
        const c1 = mintShardCoin(shard.contract.pkScript, 100_000n, sAB);
        const d = shard.mergeDigest(c0, c1, futureDeadline);
        const spend = shard
            .merge(c0, c1, sAB, {
                deadline: futureDeadline,
                longSig: sign(d, ALICE),
                shortSig: sign(d, BOB),
            })
            .fund(deposit(10_000n))
            .change(STRANGER)
            .fee(1_000n);
        expect(
            (await runOnchain(spend, shard.contract, "merge", before)).every((r) => r.valid),
        ).toBe(true);
        expect(
            (await runOnchain(spend, shard.contract, "merge", atExpiry)).every((r) => !r.valid),
        ).toBe(true);
    });

    it("netBurn passes at expiry - 1 and fails at expiry", async () => {
        const s0 = state(MM, BOB);
        const s1 = state(ALICE, MM);
        const c0 = mintShardCoin(shard.contract.pkScript, 100_000n, s0);
        const c1 = mintShardCoin(shard.contract.pkScript, 100_000n, s1);
        const mmScript = p2trScript(MM.publicKey);
        const d = shard.netBurnDigest(c0, c1, 98_000n, mmScript, 0n, mmScript, futureDeadline);
        const spend = shard
            .netBurn(c0, s0, c1, s1, {
                longOutSats: 98_000n,
                longScript: mmScript,
                shortOutSats: 0n,
                shortScript: mmScript,
                deadline: futureDeadline,
                longSig: sign(d, MM),
                shortSig: sign(d, MM),
            })
            .fee(1_760n);
        expect(
            (await runOnchain(spend, shard.contract, "netBurn", before)).every((r) => r.valid),
        ).toBe(true);
        expect(
            (await runOnchain(spend, shard.contract, "netBurn", atExpiry)).every((r) => !r.valid),
        ).toBe(true);
    });

    it("refresh passes at expiry - 1 and fails at expiry", async () => {
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, sAB);
        const spend = shard
            .refresh(coin, sAB, "short", sign(shard.refreshDigest(coin, "short"), BOB))
            .fund(deposit(10_000n))
            .change(STRANGER)
            .fee(1_000n);
        expect((await runOnchain(spend, shard.contract, "refresh", before))[0].valid).toBe(true);
        expect((await runOnchain(spend, shard.contract, "refresh", atExpiry))[0].valid).toBe(false);
    });

    it("burn stays open at and after expiry", async () => {
        const coin = mintShardCoin(shard.contract.pkScript, 100_000n, sAB);
        const aScript = p2trScript(ALICE.publicKey);
        const bScript = p2trScript(BOB.publicKey);
        const d = shard.burnDigest(coin, 40_000n, aScript, 58_000n, bScript, futureDeadline);
        const spend = shard
            .burn(coin, {
                longOutSats: 40_000n,
                longScript: aScript,
                shortOutSats: 58_000n,
                shortScript: bScript,
                deadline: futureDeadline,
                longSig: sign(d, ALICE),
                shortSig: sign(d, BOB),
            })
            .fee(1_760n);
        expect((await runOnchain(spend, shard.contract, "burn", atExpiry))[0].valid).toBe(true);
        expect((await runOnchain(spend, shard.contract, "burn", expiry + 300n))[0].valid).toBe(
            true,
        );
    });
});
