import {
    type ArkTxInput,
    arkade,
    DefaultVtxo,
    EmulatorPacket,
    Extension,
    type Intent,
    Transaction,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import {
    decodeShardState,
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
const DAVE = keyPair(5);
const EVE = keyPair(6);
const MM = keyPair(7);

const VTXO_TERMS: VtxoShardTerms = {
    kind: SeriesKind.Call,
    strikeCents: TERMS.strikeCents,
    limitCents: TERMS.limitCents,
    expiry: TERMS.expiry,
    oraclePks: TERMS.oraclePks,
    backupPks: TERMS.backupPks,
    emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
};

function makeState(
    longOwner: { publicKey: Uint8Array },
    shortOwner: { publicKey: Uint8Array },
): ShardState {
    return {
        longPk: longOwner.publicKey,
        longProgram: longOwner.publicKey,
        shortPk: shortOwner.publicKey,
        shortProgram: shortOwner.publicKey,
    };
}

function sign(digest: Uint8Array, who: { secret: Uint8Array }): Uint8Array {
    return schnorr.sign(digest, who.secret);
}

function toUtxo(coin: { txid: string; vout: number; value: bigint }): arkade.Utxo {
    return { txid: coin.txid, vout: coin.vout, value: Number(coin.value) };
}

function mintWalletVtxo(owner: { publicKey: Uint8Array }, sats: bigint): ArkTxInput {
    const script = new DefaultVtxo.Script({
        pubKey: owner.publicKey,
        serverPubKey: client.operatorKey,
        csvTimelock: { type: "seconds", value: client.operatorExitDelay ?? 2_048n },
    });
    const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill(99), index: Number(sats % 1000n) });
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

function oracleQuorum(expiry: bigint, print: (typeof DIA_PRINTS)[0]["print"]) {
    const digest = fixingDigest(expiry, print);
    return [
        { oracle: 0 as const, signature: schnorr.sign(digest, ORACLES[0].secret) },
        { oracle: 2 as const, signature: schnorr.sign(digest, ORACLES[2].secret) },
    ] as const;
}

describe("OptionShardVtxo (offchain VTXO pooled options)", () => {
    const shard = new OptionShardVtxo(client, VTXO_TERMS);
    const stateAB = makeState(ALICE, BOB);
    const now = VTXO_TERMS.expiry - 10_000n;
    const deadline = now + 3_600n;

    it("constructor validates terms, pubkeys, and BIP-68 CSV delay", () => {
        expect(shard.contract.pkScript.length).toBe(34);
        expect(
            () =>
                new OptionShardVtxo(client, {
                    ...VTXO_TERMS,
                    oraclePks: [new Uint8Array(32), ORACLES[1].publicKey, ORACLES[2].publicKey],
                }),
        ).toThrow(/invalid vtxo shard terms/);
        expect(
            () =>
                new OptionShardVtxo(client, {
                    ...VTXO_TERMS,
                    emergencyDelaySeconds: 512n, // below operatorExitDelay (2048)
                }),
        ).toThrow(/invalid vtxo shard terms/);
        expect(
            () =>
                new OptionShardVtxo(client, {
                    ...VTXO_TERMS,
                    emergencyDelaySeconds: 2_500n, // not a multiple of 512
                }),
        ).toThrow(/multiple of 512/);
    });

    it("mints a small retail shard (10,000 sats) with packet 32", () => {
        const funding = mintWalletVtxo(ALICE, 15_000n);
        const { arkTx, checkpoints } = shard.buildMintTx(
            [funding],
            MIN_VTXO_MINT_SATS,
            stateAB,
            p2trScript(ALICE.publicKey),
        );
        expect(arkTx.version).toBe(3);
        expect(checkpoints.length).toBe(1);
        expect(arkTx.getOutput(0).amount).toBe(MIN_VTXO_MINT_SATS);
        expect(arkTx.getOutput(1).amount).toBe(5_000n);
        const pkt = Extension.fromTx(arkTx).getPacketByType(STATE_PACKET_TYPE);
        expect(pkt).not.toBeNull();
        expect(hex.encode(encodeShardState(decodeShardState(pkt!.serialize())))).toBe(
            hex.encode(encodeShardState(stateAB)),
        );
    });

    it("transfers Long side without Short online and rejects wrong signer or v2 tx", async () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const built = await shard
            .transfer(coin, stateAB, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: sign(
                    shard.transferDigest(coin, "long", CAROL.publicKey, CAROL.publicKey),
                    ALICE,
                ),
            })
            .build();
        const [res] = await runOffchain(shard.contract, "transfer", built, now);
        expect(res.valid).toBe(true);

        // Wrong owner signature refused.
        const [badSig] = await runOffchain(
            shard.contract,
            "transfer",
            shard.transfer(coin, stateAB, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: sign(
                    shard.transferDigest(coin, "long", CAROL.publicKey, CAROL.publicKey),
                    BOB,
                ),
            }),
            now,
        );
        expect(badSig.valid).toBe(false);

        // Version 2 (intent proof) refused by arktx-only guard.
        const v2Tx = new Transaction({ version: 2, allowUnknownOutputs: true });
        for (let i = 0; i < built.arkTx.inputsLength; i++) v2Tx.addInput(built.arkTx.getInput(i));
        for (let i = 0; i < built.arkTx.outputsLength; i++)
            v2Tx.addOutput(built.arkTx.getOutput(i));
        const [badVer] = await runOffchain(
            shard.contract,
            "transfer",
            { arkTx: v2Tx, checkpoints: built.checkpoints },
            now,
        );
        expect(badVer.valid).toBe(false);
    });

    it("atomically fills an open sell offer funded by ordinary wallet VTXOs (0 confirmations)", async () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 20_000n, stateAB));
        const sellerScript = p2trScript(ALICE.publicKey);
        const price = 2_500n;
        const buyerVtxo = mintWalletVtxo(MM, 4_000n);
        const built = await shard
            .fillSale(coin, stateAB, {
                side: "long",
                buyerPk: MM.publicKey,
                buyerProgram: MM.publicKey,
                minSats: price,
                sellerScript,
                deadline,
                sellerSig: sign(
                    shard.sellDigest(coin, "long", price, sellerScript, deadline),
                    ALICE,
                ),
            })
            .fund([buyerVtxo])
            .change(p2trScript(MM.publicKey))
            .build();
        const [ok] = await runOffchain(shard.contract, "transfer", built, now);
        expect(ok.valid).toBe(true);

        // Past deadline refused.
        const [late] = await runOffchain(shard.contract, "transfer", built, deadline + 1n);
        expect(late.valid).toBe(false);

        // Underpaying seller refused.
        built.arkTx.updateOutput(1, { amount: price - 1n });
        const [shortPaid] = await runOffchain(shard.contract, "transfer", built, now);
        expect(shortPaid.valid).toBe(false);
    });

    it("splits and merges shards down to 10,000 sats with dual consent and enforces bounds/owners", async () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 25_000n, stateAB));
        const splitD = shard.splitDigest(coin, 10_000n, deadline);
        const splitBuilt = await shard
            .split(coin, stateAB, {
                splitSats: 10_000n,
                deadline,
                longSig: sign(splitD, ALICE),
                shortSig: sign(splitD, BOB),
            })
            .build();
        const [splitRes] = await runOffchain(shard.contract, "split", splitBuilt, now);
        expect(splitRes.valid).toBe(true);
        recordTx(splitBuilt.arkTx);

        const c0: arkade.Utxo = { txid: splitBuilt.arkTx.id, vout: 0, value: 10_000 };
        const c1: arkade.Utxo = { txid: splitBuilt.arkTx.id, vout: 1, value: 15_000 };
        const mergeD = shard.mergeDigest(c0, c1, deadline);
        const mergeRes = await runOffchain(
            shard.contract,
            "merge",
            shard.merge(c0, c1, stateAB, {
                deadline,
                longSig: sign(mergeD, ALICE),
                shortSig: sign(mergeD, BOB),
            }),
            now,
        );
        expect(mergeRes.every((r) => r.valid)).toBe(true);

        // Merging shards with mismatched owners refused.
        const other = toUtxo(
            mintShardCoin(shard.contract.pkScript, 15_000n, makeState(CAROL, BOB)),
        );
        const badMergeD = shard.mergeDigest(c0, other, deadline);
        const badMergeRes = await runOffchain(
            shard.contract,
            "merge",
            shard.merge(c0, other, stateAB, {
                deadline,
                longSig: sign(badMergeD, ALICE),
                shortSig: sign(badMergeD, BOB),
            }),
            now,
        );
        expect(badMergeRes.some((r) => !r.valid)).toBe(true);
    });

    it("supports direct burn and cross-counterparty netBurn without offline owners", async () => {
        // Direct collaborative burn.
        const cBurn = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const bd = shard.burnDigest(
            cBurn,
            3_000n,
            p2trScript(ALICE.publicKey),
            7_000n,
            p2trScript(BOB.publicKey),
            deadline,
        );
        const [burnOk] = await runOffchain(
            shard.contract,
            "burn",
            shard.burn(cBurn, {
                longOutSats: 3_000n,
                longScript: p2trScript(ALICE.publicKey),
                shortOutSats: 7_000n,
                shortScript: p2trScript(BOB.publicKey),
                deadline,
                longSig: sign(bd, ALICE),
                shortSig: sign(bd, BOB),
            }),
            now,
        );
        expect(burnOk.valid).toBe(true);

        // Cross-counterparty netBurn: MM is Long on (MM, Bob) and Short on (Eve, MM).
        const s0 = makeState(MM, BOB);
        const s1 = makeState(EVE, MM);
        const n0 = toUtxo(mintShardCoin(shard.contract.pkScript, 15_000n, s0));
        const n1 = toUtxo(mintShardCoin(shard.contract.pkScript, 15_000n, s1));
        const nbd = shard.netBurnDigest(
            n0,
            n1,
            15_000n,
            p2trScript(MM.publicKey),
            0n,
            p2trScript(MM.publicKey),
            deadline,
        );
        const nbBuilt = await shard
            .netBurn(n0, s0, n1, s1, {
                longOutSats: 15_000n,
                longScript: p2trScript(MM.publicKey),
                shortOutSats: 0n,
                shortScript: p2trScript(MM.publicKey),
                deadline,
                longSig: sign(nbd, MM),
                shortSig: sign(nbd, MM),
            })
            .build();
        const nbRes = await runOffchain(shard.contract, "netBurn", nbBuilt, now);
        expect(nbRes.every((r) => r.valid)).toBe(true);
        const survivorPkt = Extension.fromTx(nbBuilt.arkTx).getPacketByType(STATE_PACKET_TYPE);
        expect(hex.encode(encodeShardState(decodeShardState(survivorPkt!.serialize())))).toBe(
            hex.encode(encodeShardState(makeState(EVE, BOB))),
        );
    });

    it("settles 100% of collateral with zero fee deduction on both DIA settle and 3-of-3 settleFallback", async () => {
        const [{ expiry, print }] = DIA_PRINTS;
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 50_000n, stateAB));
        const settleBuilt = await shard
            .settle(coin, stateAB, print, oracleQuorum(expiry, print))
            .build();
        const [settleOk] = await runOffchain(shard.contract, "settle", settleBuilt, expiry + 60n);
        expect(settleOk.error).toBeUndefined();
        expect(settleOk.valid).toBe(true);
        const longPaid = settleBuilt.arkTx.getOutput(0).amount ?? 0n;
        const shortPaid = settleBuilt.arkTx.getOutput(1).amount ?? 0n;
        expect(longPaid + shortPaid).toBe(50_000n);

        // Underpaying either side by 1 sat is refused.
        settleBuilt.arkTx.updateOutput(0, { amount: longPaid - 1n });
        const [shorted] = await runOffchain(shard.contract, "settle", settleBuilt, expiry + 60n);
        expect(shorted.valid).toBe(false);

        // Fallback settlement open at expiry + 86400, refused at expiry + 86399.
        const coinFb = toUtxo(mintShardCoin(shard.contract.pkScript, 50_000n, stateAB));
        const fbPrice = 5_295_024n;
        const fbMsg = fallbackFixingDigest(expiry, fbPrice);
        const fbSigs = [
            schnorr.sign(fbMsg, ORACLES[0].secret),
            schnorr.sign(fbMsg, ORACLES[1].secret),
            schnorr.sign(fbMsg, ORACLES[2].secret),
        ] as const;
        const fbBuilt = await shard.settleFallback(coinFb, stateAB, fbPrice, fbSigs).build();
        const [tooEarly] = await runOffchain(
            shard.contract,
            "settleFallback",
            fbBuilt,
            expiry + FALLBACK_DELAY_SECONDS - 1n,
        );
        expect(tooEarly.valid).toBe(false);
        const [fbOk] = await runOffchain(
            shard.contract,
            "settleFallback",
            fbBuilt,
            expiry + FALLBACK_DELAY_SECONDS,
        );
        expect(fbOk.valid).toBe(true);
        expect(
            (fbBuilt.arkTx.getOutput(0).amount ?? 0n) + (fbBuilt.arkTx.getOutput(1).amount ?? 0n),
        ).toBe(50_000n);
    });

    it("builds valid register and delete BIP-322 reboard proofs preserving packet 32 for all 4 parties", () => {
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const signers = [ALICE, BOB, BACKUPS[0], BACKUPS[1]] as const;
        const registerMsg: Intent.RegisterMessage = {
            type: "register",
            onchain_output_indexes: [],
            valid_at: 0,
            expire_at: 0,
            cosigners_public_keys: [hex.encode(DAVE.publicKey)],
        };
        const deleteMsg: Intent.DeleteMessage = { type: "delete", expire_at: 0 };

        for (const [idx, signer] of signers.entries()) {
            const regProof = shard.buildReboardProof(
                coin,
                stateAB,
                idx as 0 | 1 | 2 | 3,
                (d) => schnorr.sign(d, signer.secret),
                registerMsg,
            );
            expect(regProof.version).toBe(2);
            expect(regProof.inputsLength).toBe(2);
            expect(regProof.getOutput(0).amount).toBe(10_000n);
            const ext = Extension.fromTx(regProof);
            expect(ext.getPacketByType(EmulatorPacket.PACKET_TYPE)).not.toBeNull();
            const statePkt = ext.getPacketByType(STATE_PACKET_TYPE);
            expect(statePkt).not.toBeNull();
            expect(hex.encode(encodeShardState(decodeShardState(statePkt!.serialize())))).toBe(
                hex.encode(encodeShardState(stateAB)),
            );

            const delProof = shard.buildReboardProof(
                coin,
                stateAB,
                idx as 0 | 1 | 2 | 3,
                (d) => schnorr.sign(d, signer.secret),
                deleteMsg,
            );
            expect(delProof.version).toBe(2);
            expect(delProof.inputsLength).toBe(2);
            expect(
                Extension.fromTx(delProof).getPacketByType(EmulatorPacket.PACKET_TYPE),
            ).not.toBeNull();
        }
        expect(STRANGER.length).toBe(34);
    });

    it("locks owner moves at expiry while keeping burn open", async () => {
        const exp = VTXO_TERMS.expiry;
        const postDeadline = exp + 3_600n;

        // transfer
        const cTr = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const trBuilt = await shard
            .transfer(cTr, stateAB, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: sign(
                    shard.transferDigest(cTr, "long", CAROL.publicKey, CAROL.publicKey),
                    ALICE,
                ),
            })
            .build();
        expect((await runOffchain(shard.contract, "transfer", trBuilt, exp - 1n))[0].valid).toBe(
            true,
        );
        expect((await runOffchain(shard.contract, "transfer", trBuilt, exp))[0].valid).toBe(false);

        // split
        const cSp = toUtxo(mintShardCoin(shard.contract.pkScript, 25_000n, stateAB));
        const spD = shard.splitDigest(cSp, 10_000n, postDeadline);
        const spBuilt = await shard
            .split(cSp, stateAB, {
                splitSats: 10_000n,
                deadline: postDeadline,
                longSig: sign(spD, ALICE),
                shortSig: sign(spD, BOB),
            })
            .build();
        expect((await runOffchain(shard.contract, "split", spBuilt, exp - 1n))[0].valid).toBe(true);
        expect((await runOffchain(shard.contract, "split", spBuilt, exp))[0].valid).toBe(false);

        // merge
        const m0 = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const m1 = toUtxo(mintShardCoin(shard.contract.pkScript, 15_000n, stateAB));
        const mgD = shard.mergeDigest(m0, m1, postDeadline);
        const mgBuilt = await shard
            .merge(m0, m1, stateAB, {
                deadline: postDeadline,
                longSig: sign(mgD, ALICE),
                shortSig: sign(mgD, BOB),
            })
            .build();
        expect(
            (await runOffchain(shard.contract, "merge", mgBuilt, exp - 1n)).every((r) => r.valid),
        ).toBe(true);
        expect(
            (await runOffchain(shard.contract, "merge", mgBuilt, exp)).every((r) => !r.valid),
        ).toBe(true);

        // netBurn
        const s0 = makeState(MM, BOB);
        const s1 = makeState(EVE, MM);
        const n0 = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, s0));
        const n1 = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, s1));
        const nbd = shard.netBurnDigest(
            n0,
            n1,
            10_000n,
            p2trScript(MM.publicKey),
            0n,
            p2trScript(MM.publicKey),
            postDeadline,
        );
        const nbBuilt = await shard
            .netBurn(n0, s0, n1, s1, {
                longOutSats: 10_000n,
                longScript: p2trScript(MM.publicKey),
                shortOutSats: 0n,
                shortScript: p2trScript(MM.publicKey),
                deadline: postDeadline,
                longSig: sign(nbd, MM),
                shortSig: sign(nbd, MM),
            })
            .build();
        expect(
            (await runOffchain(shard.contract, "netBurn", nbBuilt, exp - 1n)).every((r) => r.valid),
        ).toBe(true);
        expect(
            (await runOffchain(shard.contract, "netBurn", nbBuilt, exp)).every((r) => !r.valid),
        ).toBe(true);

        // burn remains open at and after expiry
        const cBurn = toUtxo(mintShardCoin(shard.contract.pkScript, 10_000n, stateAB));
        const bd = shard.burnDigest(
            cBurn,
            4_000n,
            p2trScript(ALICE.publicKey),
            6_000n,
            p2trScript(BOB.publicKey),
            postDeadline,
        );
        const burnBuilt = await shard
            .burn(cBurn, {
                longOutSats: 4_000n,
                longScript: p2trScript(ALICE.publicKey),
                shortOutSats: 6_000n,
                shortScript: p2trScript(BOB.publicKey),
                deadline: postDeadline,
                longSig: sign(bd, ALICE),
                shortSig: sign(bd, BOB),
            })
            .build();
        expect((await runOffchain(shard.contract, "burn", burnBuilt, exp))[0].valid).toBe(true);
    });

    it("scopes pubkey checks to caller-added keys so a bad counterparty key never blocks the honest side", async () => {
        const badKey = new Uint8Array(32).fill(0xff); // not a valid x-only secp256k1 point
        const badCounterpartyState: ShardState = {
            longPk: ALICE.publicKey,
            longProgram: ALICE.publicKey,
            shortPk: badKey,
            shortProgram: badKey,
        };
        const coin = toUtxo(mintShardCoin(shard.contract.pkScript, 50_000n, badCounterpartyState));

        // Caller cannot introduce invalid keys on mint or transfer.
        expect(() => shard.mintOutputs(10_000n, badCounterpartyState)).toThrow(/vtxo shard mint/);
        expect(() =>
            shard.transfer(coin, stateAB, {
                side: "long",
                newPk: badKey,
                newProgram: CAROL.publicKey,
                ownerSig: new Uint8Array(64),
            }),
        ).toThrow(/vtxo transfer/);

        // Honest side can still transfer, settle, settleFallback, and build a reboard proof.
        const trBuilt = await shard
            .transfer(coin, badCounterpartyState, {
                side: "long",
                newPk: CAROL.publicKey,
                newProgram: CAROL.publicKey,
                ownerSig: sign(
                    shard.transferDigest(coin, "long", CAROL.publicKey, CAROL.publicKey),
                    ALICE,
                ),
            })
            .build();
        expect((await runOffchain(shard.contract, "transfer", trBuilt, now))[0].valid).toBe(true);

        const [{ expiry, print }] = DIA_PRINTS;
        const settleBuilt = await shard
            .settle(coin, badCounterpartyState, print, oracleQuorum(expiry, print))
            .build();
        expect(
            (await runOffchain(shard.contract, "settle", settleBuilt, expiry + 60n))[0].valid,
        ).toBe(true);

        const fbMsg = fallbackFixingDigest(expiry, 5_295_024n);
        const fbBuilt = await shard
            .settleFallback(coin, badCounterpartyState, 5_295_024n, [
                schnorr.sign(fbMsg, ORACLES[0].secret),
                schnorr.sign(fbMsg, ORACLES[1].secret),
                schnorr.sign(fbMsg, ORACLES[2].secret),
            ])
            .build();
        expect(
            (
                await runOffchain(
                    shard.contract,
                    "settleFallback",
                    fbBuilt,
                    expiry + FALLBACK_DELAY_SECONDS,
                )
            )[0].valid,
        ).toBe(true);

        const regProof = shard.buildReboardProof(
            coin,
            badCounterpartyState,
            0,
            (d) => schnorr.sign(d, ALICE.secret),
            {
                type: "register",
                onchain_output_indexes: [],
                valid_at: 0,
                expire_at: 0,
                cosigners_public_keys: [hex.encode(DAVE.publicKey)],
            },
        );
        expect(regProof.version).toBe(2);
    });
});
