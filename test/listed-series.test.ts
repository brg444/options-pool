import type { arkade } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { Transaction } from "@scure/btc-signer";
import { describe, expect, it } from "vitest";
import {
    ANCHOR_SATS,
    assertListedLot,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    fixingDigest,
    ListedOnchainSeries,
    ListedVtxoSeries,
    OptionShard,
    OptionShardVtxo,
    p2trScript,
    quoteListedSeries,
    resolveListedContracts,
    SeriesKind,
    type ShardState,
    type VtxoShardTerms,
    validateListedPolicy,
} from "../src";
import {
    client,
    DIA_PRINTS,
    deposit,
    keyPair,
    mintShardCoin,
    ORACLES,
    recordTx,
    runOffchain,
    runOnchain,
    STRANGER,
    TERMS,
} from "./helpers";

const ALICE = keyPair(2);
const BOB = keyPair(3);
const CAROL = keyPair(4);
const EVE = keyPair(5);
const [{ expiry: EXPIRY, print: PRINT }] = DIA_PRINTS;
const NOW = EXPIRY - 10_000n;
const DEADLINE = NOW + 3_600n;
const SETTLE_AT = EXPIRY + 60n;
const FALLBACK_AT = EXPIRY + FALLBACK_DELAY_SECONDS;

const stateAB: ShardState = {
    longPk: ALICE.publicKey,
    longProgram: ALICE.publicKey,
    shortPk: BOB.publicKey,
    shortProgram: BOB.publicKey,
};
const stateEA: ShardState = {
    longPk: EVE.publicKey,
    longProgram: EVE.publicKey,
    shortPk: ALICE.publicKey,
    shortProgram: ALICE.publicKey,
};
const sign = (d: Uint8Array, who: { secret: Uint8Array }) => schnorr.sign(d, who.secret);
const quorum = (exp = EXPIRY, p = PRINT) => {
    const d = fixingDigest(exp, p);
    return [
        { oracle: 0 as const, signature: sign(d, ORACLES[0]) },
        { oracle: 2 as const, signature: sign(d, ORACLES[2]) },
    ] as const;
};
const fbSigs = (exp: bigint, priceCents: bigint) => {
    const d = fallbackFixingDigest(exp, priceCents);
    return [sign(d, ORACLES[0]), sign(d, ORACLES[1]), sign(d, ORACLES[2])] as const;
};

let multiLotNonce = 900_000;
function mintMultiLotCoins(
    outputs: { script: Uint8Array; amount: bigint }[],
    count: number,
): { txid: string; vout: number; value: bigint }[] {
    const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill(0x55), index: multiLotNonce++ });
    for (const out of outputs) tx.addOutput({ script: out.script, amount: out.amount });
    recordTx(tx);
    return Array.from({ length: count }, (_, vout) => ({
        txid: tx.id,
        vout,
        value: outputs[vout].amount,
    }));
}

describe("Fixed-lot listed series: policy, quoting, multi-lot minting, and VM execution", () => {
    const vtxoTerms: VtxoShardTerms = {
        kind: SeriesKind.Call,
        strikeCents: 9_998_000n, // $99,980 strike
        limitCents: 0n,
        expiry: EXPIRY,
        oraclePks: TERMS.oraclePks,
        backupPks: TERMS.backupPks,
        emergencyDelaySeconds: TERMS.emergencyDelaySeconds,
    };

    it("validates fixed-lot policies and exposes denomination-aware quotes including cutoff bps and settlement costs", () => {
        // Codex's $99,980/$100,000 example:
        // At 0.01 BTC (1,000,000 sats) lot size, gross payoff at $100,000 is 200 sats <= 330 -> swept to 0.
        // At 0.10 BTC (10,000,000 sats) lot size, gross payoff is 2,000 sats -> paid.
        // Exposing `cutoffBps` and `preview.sweptSide` makes the instrument economics explicit in quotes.
        const smallLotQuote = quoteListedSeries(
            vtxoTerms,
            { rail: "vtxo", lotSats: 1_000_000n },
            { targetCollateralSats: 10_000_000n },
            { settlementCents: 10_000_000n },
        );
        expect(smallLotQuote.contracts).toBe(10);
        expect(smallLotQuote.totalCollateralSats).toBe(10_000_000n);
        expect(smallLotQuote.cutoffBps).toBe(4n); // ceil(331 * 10000 / 1,000,000) = 4 bps (0.04%)
        expect(smallLotQuote.settlementCost.totalFeeSats).toBe(0n);
        expect(smallLotQuote.preview?.perLotLongSats).toBe(0n);
        expect(smallLotQuote.preview?.totalLongSats).toBe(0n);
        expect(smallLotQuote.preview?.sweptSide).toBe("long");

        const largeLotQuote = quoteListedSeries(
            vtxoTerms,
            { rail: "vtxo", lotSats: 10_000_000n },
            { contracts: 1 },
            { settlementCents: 10_000_000n },
        );
        expect(largeLotQuote.cutoffBps).toBe(1n); // ceil(331 * 10000 / 10,000,000) = 1 bp
        expect(largeLotQuote.preview?.perLotLongSats).toBe(2_000n);
        expect(largeLotQuote.preview?.totalLongSats).toBe(2_000n);
        expect(largeLotQuote.preview?.sweptSide).toBeNull();

        // Rounding modes for targetCollateralSats.
        const policy = validateListedPolicy(vtxoTerms, {
            rail: "vtxo",
            lotSats: 1_000_000n,
            minContracts: 2,
            maxContracts: 50,
        });
        expect(() => resolveListedContracts(policy, { targetCollateralSats: 2_500_000n })).toThrow(
            /exactLotMultiple/,
        );
        expect(
            resolveListedContracts(policy, {
                targetCollateralSats: 2_500_000n,
                rounding: "floor",
            }),
        ).toBe(2);
        expect(
            resolveListedContracts(policy, {
                targetCollateralSats: 2_500_000n,
                rounding: "ceil",
            }),
        ).toBe(3);
        expect(() => resolveListedContracts(policy, { contracts: 1 })).toThrow(/minContracts/);
        expect(() => resolveListedContracts(policy, { contracts: 51 })).toThrow(/maxContracts/);

        // Venue precision floor (`maxCutoffBps`) rejects lots whose dead-zone is too wide.
        expect(() =>
            validateListedPolicy(vtxoTerms, {
                rail: "vtxo",
                lotSats: 10_000n, // 331 / 10_000 = 331 bps
                maxCutoffBps: 100n, // max 1%
            }),
        ).toThrow(/lotSats/);

        // L1 quote defaults to `max-fee` matching OptionShard.settle() and discloses total fees & anchors.
        const l1Quote = quoteListedSeries(
            TERMS,
            { rail: "l1", lotSats: 1_000_000n, maxSettleFeeSats: 5_000n },
            { contracts: 5 },
            { settlementCents: 5_295_025n },
        );
        expect(l1Quote.txCounts).toEqual({ mint: 1, sell: 5, settle: 5, netBurnMaxPairs: 5 });
        expect(l1Quote.settlementCost).toEqual({
            perLotFeeSats: 5_000n,
            totalFeeSats: 25_000n,
            totalMinerFeeSats: 25_000n - 5n * ANCHOR_SATS,
            totalAnchorSats: 5n * ANCHOR_SATS,
        });
        expect(l1Quote.preview!.totalLongSats + l1Quote.preview!.totalShortSats).toBe(
            5_000_000n - 25_000n,
        );
    });

    it("mints N identical offchain VTXO lots in one tx, transfers partially, netBurns 1:1, and settles all lots in VM", async () => {
        const shard = new OptionShardVtxo(client, {
            ...vtxoTerms,
            strikeCents: 5_000_000n,
        });
        const listed = new ListedVtxoSeries(shard, { lotSats: 100_000n });

        // Rejects non-listed shard sizes at admission.
        const wrongSize = mintShardCoin(shard.contract.pkScript, 150_000n, stateAB);
        expect(() => assertListedLot(wrongSize, 100_000n)).toThrow(/lotSats/);
        expect(() => listed.admitCoin(wrongSize)).toThrow(/lotSats/);

        // Mint 5 identical 100k-sat lots in ONE tx (6 outputs: 5 shard VTXOs + 1 OP_RETURN packet 32).
        const mintOuts = listed.mintOutputs(5, stateAB);
        expect(mintOuts.length).toBe(6);
        const abCoins: arkade.Utxo[] = mintMultiLotCoins(mintOuts, 5).map((c) => ({
            txid: c.txid,
            vout: c.vout,
            value: Number(c.value),
        }));

        // Partial exit: Alice unilaterally transfers 2 of 5 lots to Carol (zero Bob involvement, zero split).
        const transfers = listed.prepareTransfers(abCoins.slice(0, 2), stateAB, {
            side: "long",
            newPk: CAROL.publicKey,
            newProgram: CAROL.publicKey,
            sign: (d) => sign(d, ALICE),
        });
        expect(transfers.length).toBe(2);
        for (const builder of transfers) {
            expect((await runOffchain(shard.contract, "transfer", builder, NOW))[0].valid).toBe(
                true,
            );
        }

        // Cross-counterparty 1:1 netBurn: mint 3 offsetting (Eve, Alice) lots in one tx and netBurn
        // against Alice's remaining 3 (Alice, Bob) lots — 100% size match, zero splitting!
        const eaCoins: arkade.Utxo[] = mintMultiLotCoins(listed.mintOutputs(3, stateEA), 3).map(
            (c) => ({
                txid: c.txid,
                vout: c.vout,
                value: Number(c.value),
            }),
        );
        const netBurns = listed.prepareNetBurns(abCoins.slice(2, 5), stateAB, eaCoins, stateEA, {
            longOutSats: 100_000n,
            longScript: p2trScript(ALICE.publicKey),
            shortOutSats: 0n,
            shortScript: p2trScript(ALICE.publicKey),
            deadline: DEADLINE,
            signLong: (d) => sign(d, ALICE),
            signShort: (d) => sign(d, ALICE),
        });
        expect(netBurns.length).toBe(3);
        const survivors: arkade.Utxo[] = [];
        for (const builder of netBurns) {
            const built = await builder.build();
            const res = await runOffchain(shard.contract, "netBurn", built, NOW);
            expect(res.every((r) => r.valid)).toBe(true);
            recordTx(built.arkTx);
            survivors.push({ txid: built.arkTx.id, vout: 0, value: 100_000 });
        }

        // Settle all 3 netBurn survivors (Eve, Bob) via prepareFallbackSettlements and verify exact quote match.
        const stateEB: ShardState = {
            longPk: EVE.publicKey,
            longProgram: EVE.publicKey,
            shortPk: BOB.publicKey,
            shortProgram: BOB.publicKey,
        };
        const fixPrice = 5_295_025n;
        const quote = listed.quote({ contracts: 3 }, { settlementCents: fixPrice });
        const settles = listed.prepareFallbackSettlements(
            survivors,
            stateEB,
            fixPrice,
            fbSigs(EXPIRY, fixPrice),
        );
        let totalLong = 0n;
        let totalShort = 0n;
        for (const builder of settles) {
            const built = await builder.build();
            expect(
                (await runOffchain(shard.contract, "settleFallback", built, FALLBACK_AT))[0].valid,
            ).toBe(true);
            totalLong += built.arkTx.getOutput(0).amount ?? 0n;
            totalShort += built.arkTx.getOutput(1).amount ?? 0n;
        }
        expect(totalLong).toBe(quote.preview!.totalLongSats);
        expect(totalShort).toBe(quote.preview!.totalShortSats);
    });

    it("mints N identical L1 UTXO lots in one tx, transfers partially, and settles matching quote defaults in VM", async () => {
        const shard = new OptionShard(client, { ...TERMS, maxSettleFeeSats: 5_000n });
        const listed = new ListedOnchainSeries(shard, { lotSats: 200_000n });

        // Mint 3 identical 200k-sat L1 lots in one tx.
        const mintOuts = listed.mintOutputs(3, stateAB);
        expect(mintOuts.length).toBe(4);
        const coins = mintMultiLotCoins(mintOuts, 3);

        // Partial transfer of 1 of 3 lots (vout 2 — proves readState works on any vout index).
        const [trSpend] = listed.prepareTransfers([coins[2]], stateAB, {
            side: "long",
            newPk: CAROL.publicKey,
            newProgram: CAROL.publicKey,
            sign: (d) => sign(d, ALICE),
        });
        expect(
            (
                await runOnchain(
                    trSpend.fund(deposit(10_000n)).change(STRANGER).fee(500n),
                    shard.contract,
                    "transfer",
                    NOW,
                )
            )[0].valid,
        ).toBe(true);

        // Settle remaining 2 lots with default max-fee and verify exact match with listed.quote().
        const quote = listed.quote({ contracts: 2 }, { settlementCents: 5_295_025n });
        const settles = listed.prepareSettlements(coins.slice(0, 2), stateAB, PRINT, quorum());
        let totalLong = 0n;
        let totalShort = 0n;
        let totalMinerFee = 0n;
        let totalAnchor = 0n;
        for (const spend of settles) {
            const tx = spend.build();
            expect((await runOnchain(tx, shard.contract, "settle", SETTLE_AT))[0].valid).toBe(true);
            totalLong += tx.getOutput(0).amount ?? 0n;
            totalShort += tx.getOutput(1).amount ?? 0n;
            totalAnchor += tx.getOutput(2).amount ?? 0n;
            totalMinerFee += tx.fee;
        }
        expect(totalLong).toBe(quote.preview!.totalLongSats);
        expect(totalShort).toBe(quote.preview!.totalShortSats);
        expect(totalAnchor).toBe(quote.settlementCost.totalAnchorSats);
        expect(totalMinerFee).toBe(quote.settlementCost.totalMinerFeeSats);
    });
});
