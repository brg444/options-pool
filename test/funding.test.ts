import { Extension, Transaction, UnknownPacket } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import {
    CONFIRMATIONS,
    FundingCoin,
    type OnchainSpend,
    OptionShard,
    OWNER_PACKET_TYPE,
    p2trScript,
    type ShardState,
} from "../src";
import {
    client,
    DIA_PRINTS,
    deposit,
    keyPair,
    mintShardCoin,
    recordTx,
    runOnchain,
    TERMS,
    walletCoin,
} from "./helpers";

const NOW = DIA_PRINTS[0]!.expiry - 1_000n;
const ALICE = keyPair(2);
const BOB = keyPair(3);
const BUYER = keyPair(5);
const ATTACKER = keyPair(40);
const shard = new OptionShard(client, TERMS);
const { contract } = shard;
const state: ShardState = {
    longPk: ALICE.publicKey,
    longProgram: ALICE.publicKey,
    shortPk: BOB.publicKey,
    shortProgram: BOB.publicKey,
};

function refresh() {
    const coin = mintShardCoin(contract.pkScript, 100_000n, state);
    const sig = schnorr.sign(shard.refreshDigest(coin, "short"), BOB.secret);
    return shard.refresh(coin, state, "short", sig);
}

function funded() {
    return refresh().fund(deposit(20_000n)).change(p2trScript(BOB.publicKey)).fee(500n);
}

/** The same transaction under version 1, for which Bitcoin ignores relative timelocks. */
function asVersion1(tx: Transaction): Transaction {
    const copy = new Transaction({ version: 1, allowUnknownOutputs: true });
    for (let i = 0; i < tx.inputsLength; i++) {
        const { txid, index, sequence } = tx.getInput(i);
        copy.addInput({ txid, index, sequence });
    }
    for (let i = 0; i < tx.outputsLength; i++) copy.addOutput(tx.getOutput(i));
    return copy;
}

/** A P2TR output its owner can spend again at any time. */
function walletInput() {
    const { txid, index } = walletCoin(20_000n);
    return { txid, index, sequence: CONFIRMATIONS };
}

function sale() {
    const coin = mintShardCoin(contract.pkScript, 100_000n, state);
    const deadline = NOW + 600n;
    const sellerScript = p2trScript(ALICE.publicKey);
    const digest = shard.sellDigest(coin, "long", 8_000n, sellerScript, deadline);
    return shard
        .fillSale(coin, state, {
            side: "long",
            buyerPk: BUYER.publicKey,
            buyerProgram: BUYER.publicKey,
            minSats: 8_000n,
            sellerScript,
            deadline,
            sellerSig: schnorr.sign(digest, ALICE.secret),
        })
        .fund(deposit(20_000n))
        .change(p2trScript(BUYER.publicKey))
        .fee(500n);
}

async function expectRefused(tx: Transaction, opcode: string, fn = "refresh") {
    const [res] = await runOnchain(tx, contract, fn, NOW);
    expect(res?.valid).toBe(false);
    expect(res?.error).toContain(opcode);
}

describe("FundingCoin", () => {
    describe("valid", () => {
        it("pays for a shard spend and returns change to an ordinary wallet", async () => {
            const spend = refresh()
                .fund(deposit(20_000n))
                .change(p2trScript(BOB.publicKey))
                .fee(500n);
            const tx = spend.build();
            const [res] = await runOnchain(tx, contract, "refresh", NOW);
            expect(res?.error).toBeUndefined();
            expect(tx.getInput(1).sequence).toBe(CONFIRMATIONS);
        });

        it("lets a shard move again before its last move confirms", async () => {
            const tx = refresh().anchor(false).build();
            expect(tx.getInput(0).sequence).toBe(0xfffffffe);
            const [res] = await runOnchain(tx, contract, "refresh", NOW);
            expect(res?.error).toBeUndefined();
        });

        it("makes every funded spend wait for the shard unless its mint is checked", async () => {
            for (const [spend, fn] of [
                [sale, "transfer"],
                [funded, "refresh"],
            ] as const) {
                const waits = spend().build();
                const checked = spend().requireConfirmedShard(false).build();
                expect(waits.getInput(0).sequence).toBe(CONFIRMATIONS);
                expect(checked.getInput(0).sequence).toBe(0xfffffffe);
                for (const tx of [waits, checked]) {
                    const [res] = await runOnchain(tx, contract, fn, NOW);
                    expect(res?.error).toBeUndefined();
                }
            }
        });

        it("returns an unused deposit to its owner, who signs the exact transaction", async () => {
            const { coin, sign } = deposit(20_000n);
            let seen: Transaction | undefined;
            const tx = shard.funding
                .withdraw(coin, (digest, unsigned) => {
                    seen = unsigned;
                    return sign(digest, unsigned);
                })
                .change(p2trScript(BOB.publicKey))
                .fee(500n)
                .build();
            await runOnchain(tx, contract, [], NOW);
            expect(tx.getInput(0).sequence).toBe(CONFIRMATIONS);
            expect(tx.getOutput(0).amount).toBe(240n);
            expect(tx.getOutput(1)).toMatchObject(seen!.getOutput(1));
            expect(tx.getOutput(1).amount).toBe(19_260n);
        });
    });

    describe("invalid", () => {
        it("rejects a deposit at an address with other guardians", async () => {
            const own = new FundingCoin(client, {
                ...TERMS,
                backupPks: [ATTACKER.publicKey, keyPair(41).publicKey],
            });
            const tx = refresh()
                .fund(deposit(20_000n, 40, own))
                .change(p2trScript(ATTACKER.publicKey))
                .fee(500n)
                .build();
            await expectRefused(tx, "OP_VERIFY");
        });

        it("rejects an input from an ordinary wallet", async () => {
            const tx = refresh().anchor(false).build();
            tx.addInput(walletInput());
            await expectRefused(tx, "OP_VERIFY");
        });

        it("rejects a wallet input hidden behind a real deposit", async () => {
            const tx = refresh().anchor(false).build();
            const { txid, vout } = deposit(20_000n).coin;
            tx.addInput({ txid: hex.decode(txid), index: vout, sequence: CONFIRMATIONS });
            tx.addInput(walletInput());
            await expectRefused(tx, "OP_VERIFY");
        });

        it("rejects a deposit that skips the confirmation rule", async () => {
            const tx = refresh()
                .fund(deposit(20_000n))
                .change(p2trScript(BOB.publicKey))
                .fee(500n)
                .build();
            tx.updateInput(1, { sequence: 0xffffffff });
            await expect(runOnchain(tx, contract, "refresh", NOW)).rejects.toThrow(
                "OP_NUMEQUALVERIFY",
            );
        });

        for (const vin of [0, 1]) {
            it(`rejects a merge whose shard ${vin} skips the confirmation rule`, async () => {
                const coins = [0, 1].map(() => mintShardCoin(contract.pkScript, 100_000n, state));
                const [coin0, coin1] = [coins[0]!, coins[1]!];
                const deadline = NOW + 3_600n;
                const d = shard.mergeDigest(coin0, coin1, deadline);
                const tx = shard
                    .merge(coin0, coin1, state, {
                        deadline,
                        longSig: schnorr.sign(d, ALICE.secret),
                        shortSig: schnorr.sign(d, BOB.secret),
                    })
                    .anchor(false)
                    .build();
                const honest = await runOnchain(tx, contract, "merge", NOW);
                expect(honest.every((res) => res.valid)).toBe(true);
                tx.updateInput(vin, { sequence: 0xffffffff });
                await expectRefused(tx, "OP_NUMEQUALVERIFY", "merge");
            });
        }

        it("rejects a spend redirected after the deposit owner signed it", async () => {
            const honest = refresh()
                .fund(deposit(20_000n))
                .change(p2trScript(BOB.publicKey))
                .fee(500n);
            const [signed, stolen] = [honest.build(), honest.build()];
            stolen.updateOutput(1, { script: p2trScript(ATTACKER.publicKey) });
            const [res] = await runOnchain(signed, contract, "refresh", NOW);
            expect(res?.valid).toBe(true);
            await expect(runOnchain(stolen, contract, "refresh", NOW)).rejects.toThrow(
                "OP_CHECKSIG",
            );
        });

        it("rejects a second deposit in one spend", () => {
            expect(() => refresh().fund(deposit(1_000n)).fund(deposit(1_000n))).toThrow(
                "one funding",
            );
        });

        it("rejects transaction version 1, where the confirmation rule does not apply", async () => {
            await expectRefused(asVersion1(refresh().anchor(false).build()), "OP_VERIFY");
            const { coin, sign } = deposit(20_000n);
            const withdrawal = shard.funding
                .withdraw(coin, sign)
                .change(p2trScript(BOB.publicKey))
                .fee(500n)
                .build();
            await expect(runOnchain(asVersion1(withdrawal), contract, [], NOW)).rejects.toThrow(
                "opcode=OP_VERIFY",
            );
        });

        it("rejects a deposit program under another witness version", async () => {
            const tx = refresh().anchor(false).build();
            const source = new Transaction({ version: 2, allowUnknownOutputs: true });
            source.addInput(walletInput());
            const program = shard.funding.contract.pkScript.slice(2);
            source.addOutput({ script: Uint8Array.from([0, 32, ...program]), amount: 20_000n });
            recordTx(source);
            tx.addInput({ txid: hex.decode(source.id), index: 0, sequence: CONFIRMATIONS });
            await expectRefused(tx, "OP_VERIFY");
        });

        it("rejects a deposit whose owner packet is missing or not a 32-byte key", async () => {
            const { publicKey, secret } = keyPair(20);
            for (const [owner, opcode] of [
                [undefined, "opcode=OP_VERIFY"],
                [Uint8Array.of(0x21, 0x02, ...publicKey), "OP_NUMEQUALVERIFY"],
            ] as const) {
                const source = new Transaction({ version: 2, allowUnknownOutputs: true });
                source.addInput(walletInput());
                source.addOutput({ script: shard.funding.contract.pkScript, amount: 20_000n });
                if (owner) {
                    const packet = new UnknownPacket(OWNER_PACKET_TYPE, owner);
                    source.addOutput(Extension.create([packet]).txOut());
                }
                recordTx(source);
                const spend = shard.funding
                    .withdraw({ txid: source.id, vout: 0, value: 20_000n }, (digest) =>
                        schnorr.sign(digest, secret),
                    )
                    .change(p2trScript(BOB.publicKey))
                    .fee(500n);
                await expect(runOnchain(spend, contract, [], NOW)).rejects.toThrow(opcode);
            }
        });

        it("rejects deposit terms the operator or the contract would refuse", () => {
            const [backup] = TERMS.backupPks;
            for (const [change, rule] of [
                [{ backupPks: [backup, backup] as const }, "backupPks"],
                [{ backupPks: [backup, new Uint8Array(33)] as const }, "backupPks"],
                [{ emergencyDelaySeconds: 512n }, "emergencyDelaySeconds"],
            ] as const) {
                expect(() => new FundingCoin(client, { ...TERMS, ...change })).toThrow(rule);
            }
            expect(() => shard.funding.depositOutputs(330n, BOB.publicKey)).toThrow("sats");
        });

        it("rejects payouts and change to an address that would lock them", () => {
            const locked = shard.funding.contract.pkScript;
            const program = locked.slice(2);
            const coin = mintShardCoin(contract.pkScript, 100_000n, state);
            const sig = new Uint8Array(64);
            const legs = {
                longOutSats: 50_000n,
                longScript: p2trScript(ALICE.publicKey),
                shortOutSats: 50_000n,
                shortScript: locked,
                deadline: NOW,
                longSig: sig,
                shortSig: sig,
            };
            const sellerSig = { side: "long" as const, sellerSig: sig };
            const buyer = { buyerPk: BUYER.publicKey, buyerProgram: BUYER.publicKey };
            const offer = { ...sellerSig, minSats: 8_000n, deadline: NOW, sellerScript: locked };
            for (const build of [
                () => shard.mintOutputs(100_000n, { ...state, longProgram: program }),
                () =>
                    shard.transfer(coin, state, {
                        side: "long",
                        newPk: ALICE.publicKey,
                        newProgram: program,
                        ownerSig: sig,
                    }),
                () => shard.fillSale(coin, state, { ...offer, ...buyer }),
                () => shard.burn(coin, legs),
                () => shard.netBurn(coin, state, coin, state, legs),
            ]) {
                expect(build).toThrow("depositAddress");
            }
            for (const script of [locked, contract.pkScript]) {
                const spend = refresh().fund(deposit(20_000n)).change(script).fee(500n);
                expect(() => spend.build()).toThrow("contract address");
            }
        });

        it("rejects change or extra outputs to the deposit address even on unfunded spends", () => {
            const locked = shard.funding.contract.pkScript;
            const coin = mintShardCoin(contract.pkScript, 100_000n, state);
            const sig = new Uint8Array(64);
            const burnParams = {
                longOutSats: 50_000n,
                longScript: p2trScript(ALICE.publicKey),
                shortOutSats: 40_000n,
                shortScript: p2trScript(BOB.publicKey),
                deadline: NOW,
                longSig: sig,
                shortSig: sig,
            };
            expect(() => shard.burn(coin, burnParams).change(locked).fee(500n).build()).toThrow(
                "contract address",
            );
            expect(() => shard.burn(coin, burnParams).to(locked, 9_260n).fee(500n).build()).toThrow(
                "contract address",
            );
            expect(() =>
                shard.burn(coin, burnParams).change(p2trScript(BOB.publicKey)).fee(500n).build(),
            ).not.toThrow();
        });

        describe("rejects a payout to an address that would lock it, without the SDK's check", () => {
            const raw = new OptionShard(client, TERMS);
            Object.assign(raw, { assertPayable() {} });
            const mint = () => mintShardCoin(contract.pkScript, 100_000n, state);
            const alice = (digest: Uint8Array) => schnorr.sign(digest, ALICE.secret);
            const pay = (spend: OnchainSpend) =>
                spend.fund(deposit(20_000n)).change(p2trScript(BUYER.publicKey)).fee(500n);
            const move = (target: Uint8Array) => {
                const [coin, newPk, newProgram] = [mint(), ALICE.publicKey, target.slice(2)];
                const ownerSig = alice(raw.transferDigest(coin, "long", newPk, newProgram));
                const params = { side: "long" as const, newPk, newProgram, ownerSig };
                return pay(raw.transfer(coin, state, params));
            };
            const sell = (sellerScript: Uint8Array, buyerProgram: Uint8Array) => {
                const [coin, minSats, deadline] = [mint(), 8_000n, NOW + 600n];
                const digest = raw.sellDigest(coin, "long", minSats, sellerScript, deadline);
                const offer = { side: "long" as const, minSats, sellerScript, deadline };
                const buyer = { buyerPk: BUYER.publicKey, buyerProgram };
                const params = { ...offer, ...buyer, sellerSig: alice(digest) };
                return pay(raw.fillSale(coin, state, params));
            };
            const close = (
                fn: "burn" | "netBurn",
                long: Uint8Array,
                short: Uint8Array,
                lo: bigint,
            ) => {
                const [coin0, coin1, so, deadline] = [mint(), mint(), 100_000n - lo, NOW + 600n];
                const terms = [lo, long, so, short, deadline] as const;
                const digest =
                    fn === "burn"
                        ? raw.burnDigest(coin0, ...terms)
                        : raw.netBurnDigest(coin0, coin1, ...terms);
                const params = {
                    longOutSats: lo,
                    longScript: long,
                    shortOutSats: so,
                    shortScript: short,
                    deadline,
                    longSig: alice(digest),
                    shortSig: schnorr.sign(digest, BOB.secret),
                };
                return pay(
                    fn === "burn"
                        ? raw.burn(coin0, params)
                        : raw.netBurn(coin0, state, coin1, state, params),
                );
            };
            const wallet = p2trScript(ALICE.publicKey);
            const paths: [string, string, (target: Uint8Array) => OnchainSpend][] = [
                ["a transferred side", "transfer", move],
                ["a bought side", "transfer", (t) => sell(wallet, t.slice(2))],
                ["a seller", "transfer", (t) => sell(t, BUYER.publicKey)],
                ["Long in a burn", "burn", (t) => close("burn", t, wallet, 50_000n)],
                ["Short in a burn", "burn", (t) => close("burn", wallet, t, 50_000n)],
                ["Long alone in a burn", "burn", (t) => close("burn", t, wallet, 100_000n)],
                ["Short alone in a burn", "burn", (t) => close("burn", wallet, t, 0n)],
                ["Long in a netBurn", "netBurn", (t) => close("netBurn", t, wallet, 50_000n)],
            ];
            for (const [name, fn, build] of paths) {
                it(name, async () => {
                    const honest = await runOnchain(build(wallet), contract, fn, NOW);
                    expect(honest.map((res) => res.error)).toEqual(honest.map(() => undefined));
                    for (const target of [shard.funding.contract.pkScript, contract.pkScript]) {
                        await expectRefused(build(target).build(), "OP_VERIFY", fn);
                    }
                });
            }
        });
    });
});
