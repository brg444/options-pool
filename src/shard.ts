import { arkade } from "@arkade-os/sdk";
import artifact from "./artifacts/OptionShard.json";
import { outpointBytes, sameBytes } from "./bytes";
import { centsOf, type DiaPrint, type QuorumSignature } from "./fixing";
import { FundingCoin } from "./funding";
import {
    ANCHOR_SATS,
    encodeShardMintOutputs,
    OnchainSpend,
    type ShardCoin,
    statePacket,
    type TxOutput,
} from "./onchain";
import {
    assertValid,
    compareShardRegrouping,
    DUST_SATS,
    defaultSettleFeeSats,
    isValidXOnlyPubkey,
    type L1SettlementFunding,
    MAX_SATS,
    MAX_SETTLE_FEE_SATS,
    MIN_MINT_SATS,
    MIN_PAYOUT_SATS,
    maxLongPayoff,
    type RegroupingComparison,
    settlePayouts,
} from "./payoff";
import {
    assertBaseShardTerms,
    type BaseShardTerms,
    buildShardDigestHelpers,
    decodeShardState,
    encodeShardState,
    nextOwnerState,
    p2trScript,
    pairOutputs,
    SHARD_STATE_SIZE,
    type ShardState,
    type Side,
    scriptProgram,
    spkArg,
} from "./state";
import { assertBoardingDelay, csvSequence, readBoardingExitDelay } from "./timelock";

export {
    decodeShardState,
    encodeShardState,
    p2trScript,
    SHARD_STATE_SIZE,
    type ShardState,
    type Side,
    scriptProgram,
};

export interface ShardTerms extends BaseShardTerms {
    /** Maximum L1 miner fee deductible from a shard during permissionless `settle()`. */
    maxSettleFeeSats: bigint;
}

/**
 * Bitcoin L1 UTXO pooled option shard contract (`SubmitOnchainTx`).
 * Every minted shard UTXO holds `Q` sats of collateral and commits to its Long and Short
 * owners in 128-byte Extension packet 32.
 */
export class OptionShard {
    readonly contract: arkade.ArkadeContract;
    /** The only deposits this series accepts as outside money. Same guardians and delay. */
    readonly funding: FundingCoin;
    private readonly digests: ReturnType<
        typeof buildShardDigestHelpers<Pick<ShardCoin, "txid" | "vout">>
    >;

    constructor(
        readonly client: arkade.Arkade,
        readonly terms: ShardTerms,
    ) {
        assertBaseShardTerms("shard terms", client, terms, {
            maxSettleFeeSats:
                terms.maxSettleFeeSats >= 0n && terms.maxSettleFeeSats <= MAX_SETTLE_FEE_SATS,
        });
        const [oraclePk, oracleB, oracleC] = terms.oraclePks;
        const [backupPkA, backupPkB] = terms.backupPks;
        this.funding = new FundingCoin(client, terms);
        const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
        this.contract = client.contract(program, {
            kind: BigInt(terms.kind),
            strikeCents: terms.strikeCents,
            limitCents: terms.limitCents,
            expiry: terms.expiry,
            oraclePk,
            oracleB,
            oracleC,
            backupPkA,
            backupPkB,
            maxSettleFeeSats: terms.maxSettleFeeSats,
            emergencyDelay: csvSequence(terms.emergencyDelaySeconds),
            fundingProgram: scriptProgram(this.funding.contract.pkScript),
        });
        this.digests = buildShardDigestHelpers(
            this.contract.pkScript,
            {
                transfer: "os/transfer/v1",
                sell: "os/sell/v1",
                split: "os/split/v2",
                merge: "os/merge/v2",
                burn: "os/burn/v2",
                netBurn: "os/netburn/v2",
                refresh: "os/refresh/v1",
            },
            (coin) => outpointBytes(coin),
        );
    }

    /**
     * Create an `OptionShard` after checking `emergencyDelaySeconds` against the operator's
     * advertised `boardingExitDelay` (refusing if unavailable or shorter).
     */
    static async create(client: arkade.Arkade, terms: ShardTerms): Promise<OptionShard> {
        const boardingExitDelay = await readBoardingExitDelay(client);
        assertBoardingDelay(terms.emergencyDelaySeconds, boardingExitDelay);
        return new OptionShard(client, terms);
    }

    /** Smallest shard to mint or split to: at least 20 times the settlement fee cap. */
    get minShardSats(): bigint {
        const feeFloor = this.terms.maxSettleFeeSats * 20n;
        return feeFloor > MIN_MINT_SATS ? feeFloor : MIN_MINT_SATS;
    }

    /** Outputs (`shard` + `OP_RETURN` state packet) to mint a new shard from any L1 wallet tx. */
    mintOutputs(collateralSats: bigint, state: ShardState): TxOutput[] {
        const shardProg = scriptProgram(this.contract.pkScript);
        const validSize = collateralSats >= this.minShardSats && collateralSats <= MAX_SATS;
        assertValid("mint", {
            longPk: isValidXOnlyPubkey(state.longPk),
            longProgram:
                isValidXOnlyPubkey(state.longProgram) && !sameBytes(state.longProgram, shardProg),
            shortPk: isValidXOnlyPubkey(state.shortPk),
            shortProgram:
                isValidXOnlyPubkey(state.shortProgram) && !sameBytes(state.shortProgram, shardProg),
            collateralSats: validSize,
            viablePayoff: validSize && maxLongPayoff(this.terms, collateralSats) >= MIN_PAYOUT_SATS,
        });
        this.assertPayable("mint", state.longProgram, state.shortProgram);
        return encodeShardMintOutputs(
            this.contract.pkScript,
            collateralSats,
            encodeShardState(state),
        );
    }

    /**
     * Outputs (`count` identical shard UTXOs + one `OP_RETURN` state packet 32) to mint `count`
     * fixed-lot shards in a single L1 transaction.
     */
    mintLotsOutputs(lotSats: bigint, count: number, state: ShardState): TxOutput[] {
        assertValid("mint lots", { count: Number.isInteger(count) && count >= 1 });
        const [shardOut, extOut] = this.mintOutputs(lotSats, state);
        const outputs: TxOutput[] = [];
        for (let i = 0; i < count; i++) {
            outputs.push({ script: shardOut.script, amount: shardOut.amount });
        }
        outputs.push(extOut);
        return outputs;
    }

    transferDigest(
        coin: Pick<ShardCoin, "txid" | "vout">,
        side: Side,
        newPk: Uint8Array,
        newProgram: Uint8Array,
    ): Uint8Array {
        return this.digests.transfer(coin, side, newPk, newProgram);
    }

    sellDigest(
        coin: Pick<ShardCoin, "txid" | "vout">,
        side: Side,
        minSats: bigint,
        sellerScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.sell(coin, side, minSats, sellerScript, deadline);
    }

    splitDigest(
        coin: Pick<ShardCoin, "txid" | "vout">,
        splitSats: bigint,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.split(coin, splitSats, deadline);
    }

    mergeDigest(
        coin0: Pick<ShardCoin, "txid" | "vout">,
        coin1: Pick<ShardCoin, "txid" | "vout">,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.merge(coin0, coin1, deadline);
    }

    burnDigest(
        coin: Pick<ShardCoin, "txid" | "vout">,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.burn(
            coin,
            longOutSats,
            longScript,
            shortOutSats,
            shortScript,
            deadline,
        );
    }

    netBurnDigest(
        coin0: Pick<ShardCoin, "txid" | "vout">,
        coin1: Pick<ShardCoin, "txid" | "vout">,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.netBurn(
            coin0,
            coin1,
            longOutSats,
            longScript,
            shortOutSats,
            shortScript,
            deadline,
        );
    }

    refreshDigest(coin: Pick<ShardCoin, "txid" | "vout">, side: Side): Uint8Array {
        return this.digests.refresh(coin, side);
    }

    /** Direct owner-signed transfer of one side to `(newPk, newProgram)` without counterparty online. */
    transfer(
        coin: ShardCoin,
        state: ShardState,
        params: { side: Side; newPk: Uint8Array; newProgram: Uint8Array; ownerSig: Uint8Array },
    ): OnchainSpend {
        assertValid("transfer", {
            newPk: isValidXOnlyPubkey(params.newPk),
            newProgram: isValidXOnlyPubkey(params.newProgram),
        });
        this.assertPayable("transfer", params.newProgram);
        const nextState = nextOwnerState(state, params.side, params.newPk, params.newProgram);
        return this.spend(
            [
                {
                    contract: this.contract,
                    fn: "transfer",
                    args: [
                        params.side === "long" ? 0n : 1n,
                        params.newPk,
                        params.newProgram,
                        0n,
                        spkArg(p2trScript(params.newProgram)),
                        0n,
                        params.ownerSig,
                    ],
                    coin,
                },
            ],
            [{ script: this.contract.pkScript, amount: coin.value }],
            [statePacket(encodeShardState(nextState))],
        );
    }

    /** Atomically fill an open offchain-signed sell offer for one side of a shard. */
    fillSale(
        coin: ShardCoin,
        state: ShardState,
        params: {
            side: Side;
            buyerPk: Uint8Array;
            buyerProgram: Uint8Array;
            minSats: bigint;
            sellerScript: Uint8Array;
            deadline: bigint;
            sellerSig: Uint8Array;
            paidSats?: bigint;
        },
    ): OnchainSpend {
        const paid = params.paidSats ?? params.minSats;
        const sellerProg = scriptProgram(params.sellerScript);
        assertValid("sale", {
            buyerPk: isValidXOnlyPubkey(params.buyerPk),
            buyerProgram: isValidXOnlyPubkey(params.buyerProgram),
            sellerScript: isValidXOnlyPubkey(sellerProg),
            viablePayoff:
                coin.value >= MIN_MINT_SATS &&
                maxLongPayoff(this.terms, coin.value) >= MIN_PAYOUT_SATS,
            minSats: params.minSats >= DUST_SATS,
            paidSats: paid >= params.minSats,
            deadline: params.deadline > 0n,
        });
        this.assertPayable("sale", params.buyerProgram, sellerProg);
        const nextState = nextOwnerState(state, params.side, params.buyerPk, params.buyerProgram);
        return this.spend(
            [
                {
                    contract: this.contract,
                    fn: "transfer",
                    args: [
                        params.side === "long" ? 0n : 1n,
                        params.buyerPk,
                        params.buyerProgram,
                        params.minSats,
                        spkArg(params.sellerScript),
                        params.deadline,
                        params.sellerSig,
                    ],
                    coin,
                },
            ],
            [
                { script: this.contract.pkScript, amount: coin.value },
                { script: params.sellerScript, amount: paid },
            ],
            [statePacket(encodeShardState(nextState))],
        );
    }

    /**
     * Split one shard into `splitSats` and `coin.value - splitSats` (both >= `minShardSats`
     * and economically viable), signed by both `longPk` and `shortPk`.
     */
    split(
        coin: ShardCoin,
        state: ShardState,
        params: {
            splitSats: bigint;
            deadline: bigint;
            longSig: Uint8Array;
            shortSig: Uint8Array;
        },
    ): OnchainSpend {
        const rem = coin.value - params.splitSats;
        const validSizes = params.splitSats >= this.minShardSats && rem >= this.minShardSats;
        assertValid("split", {
            splitSats: validSizes,
            viablePayoff:
                validSizes &&
                maxLongPayoff(this.terms, params.splitSats) >= MIN_PAYOUT_SATS &&
                maxLongPayoff(this.terms, rem) >= MIN_PAYOUT_SATS,
            deadline: params.deadline > 0n,
        });
        return this.spend(
            [
                {
                    contract: this.contract,
                    fn: "split",
                    args: [params.splitSats, params.deadline, params.longSig, params.shortSig],
                    coin,
                },
            ],
            [
                { script: this.contract.pkScript, amount: params.splitSats },
                { script: this.contract.pkScript, amount: rem },
            ],
            [statePacket(encodeShardState(state))],
        );
    }

    /** Merge, with both owners' signatures, two shards with identical owners into one shard. */
    merge(
        coin0: ShardCoin,
        coin1: ShardCoin,
        state: ShardState,
        params: { deadline: bigint; longSig: Uint8Array; shortSig: Uint8Array },
    ): OnchainSpend {
        const args = [params.deadline, params.longSig, params.shortSig];
        const total = coin0.value + coin1.value;
        assertValid("merge", {
            coin0: coin0.value >= MIN_MINT_SATS,
            coin1: coin1.value >= MIN_MINT_SATS,
            total: total <= MAX_SATS,
            viablePayoff: total <= MAX_SATS && maxLongPayoff(this.terms, total) >= MIN_PAYOUT_SATS,
            deadline: params.deadline > 0n,
        });
        return this.spend(
            [
                { contract: this.contract, fn: "merge", args, coin: coin0 },
                { contract: this.contract, fn: "merge", args, coin: coin1 },
            ],
            [{ script: this.contract.pkScript, amount: total }],
            [statePacket(encodeShardState(state))],
        );
    }

    /** Single-shard oracle-free early close signed by both `longPk` and `shortPk`. */
    burn(
        coin: ShardCoin,
        params: {
            longOutSats: bigint;
            longScript: Uint8Array;
            shortOutSats: bigint;
            shortScript: Uint8Array;
            deadline: bigint;
            longSig: Uint8Array;
            shortSig: Uint8Array;
        },
    ): OnchainSpend {
        assertValid("burn", {
            longOutSats: params.longOutSats >= 0n,
            shortOutSats: params.shortOutSats >= 0n,
            total: params.longOutSats + params.shortOutSats <= coin.value,
            deadline: params.deadline > 0n,
        });
        this.assertPayable(
            "burn",
            scriptProgram(params.longScript),
            scriptProgram(params.shortScript),
        );
        return this.spend(
            [
                {
                    contract: this.contract,
                    fn: "burn",
                    args: [
                        params.longOutSats,
                        spkArg(params.longScript),
                        params.shortOutSats,
                        spkArg(params.shortScript),
                        params.deadline,
                        params.longSig,
                        params.shortSig,
                    ],
                    coin,
                },
            ],
            pairOutputs(
                params.longOutSats,
                params.longScript,
                params.shortOutSats,
                params.shortScript,
            ),
        );
    }

    /**
     * Cross-counterparty fungible pair burn: burns Long from `coin0` and Short from `coin1`,
     * re-pairing `state1.long` with `state0.short` on output 0 while releasing `coin0.value` sats.
     */
    netBurn(
        coin0: ShardCoin,
        state0: ShardState,
        coin1: ShardCoin,
        state1: ShardState,
        params: {
            longOutSats: bigint;
            longScript: Uint8Array;
            shortOutSats: bigint;
            shortScript: Uint8Array;
            deadline: bigint;
            longSig: Uint8Array;
            shortSig: Uint8Array;
        },
    ): OnchainSpend {
        assertValid("netBurn", {
            matchingSize: coin0.value === coin1.value && coin0.value >= MIN_MINT_SATS,
            longOutSats: params.longOutSats >= 0n,
            shortOutSats: params.shortOutSats >= 0n,
            total: params.longOutSats + params.shortOutSats <= coin0.value,
            deadline: params.deadline > 0n,
        });
        this.assertPayable(
            "netBurn",
            scriptProgram(params.longScript),
            scriptProgram(params.shortScript),
        );
        const survivingState: ShardState = {
            longPk: state1.longPk,
            longProgram: state1.longProgram,
            shortPk: state0.shortPk,
            shortProgram: state0.shortProgram,
        };
        const args: arkade.ArkadeNestedValue[] = [
            params.longOutSats,
            spkArg(params.longScript),
            params.shortOutSats,
            spkArg(params.shortScript),
            params.deadline,
            params.longSig,
            params.shortSig,
        ];
        return this.spend(
            [
                { contract: this.contract, fn: "netBurn", args, coin: coin0 },
                { contract: this.contract, fn: "netBurn", args, coin: coin1 },
            ],
            [
                { script: this.contract.pkScript, amount: coin0.value },
                ...pairOutputs(
                    params.longOutSats,
                    params.longScript,
                    params.shortOutSats,
                    params.shortScript,
                ),
            ],
            [statePacket(encodeShardState(survivingState))],
        );
    }

    /** Permissionless post-expiry settlement with one DIA print and any 2-of-3 oracle signatures. */
    settle(
        coin: ShardCoin,
        state: ShardState,
        print: DiaPrint,
        quorum: readonly [QuorumSignature, QuorumSignature],
        feeSats = this.defaultSettleFee(),
    ): OnchainSpend {
        const [qA, qB] = quorum;
        assertValid("quorum", { distinct: qA.oracle !== qB.oracle });
        const [first, second] = qA.oracle < qB.oracle ? [qA, qB] : [qB, qA];
        return this.settlementSpend(
            "settle",
            [
                print.price,
                print.time,
                print.nonce,
                print.intentExpiry,
                BigInt(print.key),
                print.signature,
                BigInt(first.oracle),
                first.signature,
                BigInt(second.oracle),
                second.signature,
            ],
            coin,
            state,
            centsOf(print.price),
            feeSats,
        );
    }

    /** Permissionless fallback settlement open from `expiry + 86400` with all three oracle signatures. */
    settleFallback(
        coin: ShardCoin,
        state: ShardState,
        priceCents: bigint,
        signatures: readonly [Uint8Array, Uint8Array, Uint8Array],
        feeSats = this.defaultSettleFee(),
    ): OnchainSpend {
        const [sig0, sig1, sig2] = signatures;
        return this.settlementSpend(
            "settleFallback",
            [priceCents, sig0, sig1, sig2],
            coin,
            state,
            priceCents,
            feeSats,
        );
    }

    /** Owner-signed L1 CSV clock refresh preserving exact script, value, and state packet. */
    refresh(coin: ShardCoin, state: ShardState, side: Side, ownerSig: Uint8Array): OnchainSpend {
        return this.spend(
            [
                {
                    contract: this.contract,
                    fn: "refresh",
                    args: [side === "long" ? 0n : 1n, ownerSig],
                    coin,
                },
            ],
            [{ script: this.contract.pkScript, amount: coin.value }],
            [statePacket(encodeShardState(state))],
        );
    }

    /**
     * Preview exact settlement payouts, miner fees, and P2A anchor deductions before and after a
     * proposed `split` or `merge` on this series. Defaults to `{ mode: "max-fee" }`, matching
     * `settle()` and `settleFallback()`.
     */
    compareRegrouping(
        settlementCents: bigint,
        beforeShards: readonly bigint[],
        afterShards: readonly bigint[],
        funding?: L1SettlementFunding,
    ): RegroupingComparison {
        return compareShardRegrouping(this.terms, settlementCents, beforeShards, afterShards, {
            rail: "l1",
            maxSettleFeeSats: this.terms.maxSettleFeeSats,
            funding,
        });
    }

    private defaultSettleFee(): bigint {
        return defaultSettleFeeSats(this.terms.maxSettleFeeSats);
    }

    private settlementSpend(
        fn: "settle" | "settleFallback",
        args: arkade.ArkadeNestedValue[],
        coin: ShardCoin,
        state: ShardState,
        priceCents: bigint,
        feeSats: bigint,
    ): OnchainSpend {
        assertValid("settlement", {
            feeSats:
                feeSats === 0n ||
                (feeSats >= ANCHOR_SATS && feeSats <= this.terms.maxSettleFeeSats),
        });
        const split = settlePayouts(this.terms, priceCents, coin.value, feeSats);
        const outputs = pairOutputs(
            split.longSats,
            p2trScript(state.longProgram),
            split.shortSats,
            p2trScript(state.shortProgram),
        );
        const spend = this.spend([{ contract: this.contract, fn, args, coin }], outputs)
            .version(3)
            .requireConfirmedShard(true);
        return feeSats > 0n ? spend.fee(feeSats - ANCHOR_SATS) : spend;
    }

    /** A payout to the deposit address would lack an owner packet and stay locked. */
    private assertPayable(what: string, ...programs: Uint8Array[]): void {
        const reserved = scriptProgram(this.funding.contract.pkScript);
        assertValid(what, { depositAddress: programs.every((p) => !sameBytes(p, reserved)) });
    }

    private spend(
        covenantInputs: readonly {
            contract: arkade.ArkadeContract;
            fn: string;
            args: arkade.ArkadeNestedValue[];
            coin: ShardCoin;
        }[],
        baseOutputs: readonly TxOutput[],
        extraPackets: readonly ReturnType<typeof statePacket>[] = [],
    ): OnchainSpend {
        return new OnchainSpend(this.client, covenantInputs, baseOutputs, extraPackets, [
            this.funding.contract.pkScript,
        ]);
    }
}
