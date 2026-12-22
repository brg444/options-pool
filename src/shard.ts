import { arkade } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import artifact from "./artifacts/OptionShard.json";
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
    assertPayoffTerms,
    assertValid,
    DUST_SATS,
    isValidXOnlyPubkey,
    MAX_SATS,
    MAX_SETTLE_FEE_SATS,
    MIN_MINT_SATS,
    type SeriesPayoffTerms,
    settlePayouts,
} from "./payoff";
import {
    assertBoardingDelay,
    assertCsvDelay,
    csvSequence,
    readBoardingExitDelay,
} from "./timelock";

export type Side = "long" | "short";

export interface ShardTerms extends SeriesPayoffTerms {
    /** Unix seconds aligned to the 5-minute DIA grid. */
    expiry: bigint;
    /** Three distinct BIP-340 fixing oracle pubkeys (2-of-3 quorum at maturity). */
    oraclePks: readonly [Uint8Array, Uint8Array, Uint8Array];
    /** Two distinct L1 emergency recovery guardian pubkeys (2-of-2 CSV sweep). */
    backupPks: readonly [Uint8Array, Uint8Array];
    /** Maximum L1 miner fee deductible from a shard during permissionless `settle()`. */
    maxSettleFeeSats: bigint;
    /** Onchain CSV delay (seconds, multiple of 512) before 2-of-2 guardian emergency sweep. */
    emergencyDelaySeconds: bigint;
}

/** The 128-byte state committed in Extension packet 32 for each live `OptionShard` UTXO. */
export interface ShardState {
    longPk: Uint8Array;
    longProgram: Uint8Array;
    shortPk: Uint8Array;
    shortProgram: Uint8Array;
}

export const SHARD_STATE_SIZE = 128;

export function encodeShardState(state: ShardState): Uint8Array {
    assertValid("shard state", {
        longPk: state.longPk.length === 32,
        longProgram: state.longProgram.length === 32,
        shortPk: state.shortPk.length === 32,
        shortProgram: state.shortProgram.length === 32,
    });
    const out = new Uint8Array(SHARD_STATE_SIZE);
    out.set(state.longPk, 0);
    out.set(state.longProgram, 32);
    out.set(state.shortPk, 64);
    out.set(state.shortProgram, 96);
    return out;
}

export function decodeShardState(bytes: Uint8Array): ShardState {
    if (bytes.length !== SHARD_STATE_SIZE) {
        throw new Error(
            `invalid shard state length: expected ${SHARD_STATE_SIZE}, got ${bytes.length}`,
        );
    }
    return {
        longPk: bytes.slice(0, 32),
        longProgram: bytes.slice(32, 64),
        shortPk: bytes.slice(64, 96),
        shortProgram: bytes.slice(96, 128),
    };
}

export function p2trScript(program: Uint8Array): Uint8Array {
    if (program.length !== 32) throw new Error("expected 32-byte P2TR program");
    return Uint8Array.from([0x51, 0x20, ...program]);
}

export function scriptProgram(script: Uint8Array): Uint8Array {
    if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) {
        throw new Error("expected a P2TR output script");
    }
    return script.slice(2);
}

/**
 * UTXO-native pooled option shard contract.
 * Every minted shard UTXO holds `Q` sats of collateral and commits to its Long and Short
 * owners in 128-byte Extension packet 32.
 */
export class OptionShard {
    readonly contract: arkade.ArkadeContract;
    /** The only deposits this series accepts as outside money. Same guardians and delay. */
    readonly funding: FundingCoin;

    constructor(
        readonly client: arkade.Arkade,
        readonly terms: ShardTerms,
    ) {
        assertTerms(client, terms);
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
        const shardProgram = scriptProgram(this.contract.pkScript).join();
        assertValid("mint", {
            longPk: isValidXOnlyPubkey(state.longPk),
            longProgram:
                isValidXOnlyPubkey(state.longProgram) && state.longProgram.join() !== shardProgram,
            shortPk: isValidXOnlyPubkey(state.shortPk),
            shortProgram:
                isValidXOnlyPubkey(state.shortProgram) &&
                state.shortProgram.join() !== shardProgram,
            collateralSats: collateralSats >= this.minShardSats && collateralSats <= MAX_SATS,
        });
        this.assertPayable("mint", state.longProgram, state.shortProgram);
        return encodeShardMintOutputs(
            this.contract.pkScript,
            collateralSats,
            encodeShardState(state),
        );
    }

    /** Digest signed by the current `side` owner for a direct transfer (`minSats == 0`). */
    transferDigest(
        coin: Pick<ShardCoin, "txid" | "vout">,
        side: Side,
        newPk: Uint8Array,
        newProgram: Uint8Array,
    ): Uint8Array {
        return sha256(
            concat(
                utf8("os/transfer/v1"),
                scriptBytes(this.contract.pkScript),
                outpointBytes(coin),
                Uint8Array.of(side === "long" ? 0 : 1),
                newPk,
                newProgram,
            ),
        );
    }

    /** Digest signed by the current `side` owner for an open atomic BTC sell offer. */
    sellDigest(
        coin: Pick<ShardCoin, "txid" | "vout">,
        side: Side,
        minSats: bigint,
        sellerScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return sha256(
            concat(
                utf8("os/sell/v1"),
                scriptBytes(this.contract.pkScript),
                outpointBytes(coin),
                Uint8Array.of(side === "long" ? 0 : 1),
                u64LE(minSats),
                scriptBytes(sellerScript),
                u64LE(deadline),
            ),
        );
    }

    /** Digest signed by either side's owner to split a shard into `splitSats` and `Q - splitSats`. */
    splitDigest(coin: Pick<ShardCoin, "txid" | "vout">, side: Side, splitSats: bigint): Uint8Array {
        return sha256(
            concat(
                utf8("os/split/v1"),
                scriptBytes(this.contract.pkScript),
                outpointBytes(coin),
                Uint8Array.of(side === "long" ? 0 : 1),
                u64LE(splitSats),
            ),
        );
    }

    /** Digest both owners sign for `burn()`: one statement covering both payouts. */
    burnDigest(
        coin: Pick<ShardCoin, "txid" | "vout">,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.pairDigest(
            "os/burn/v2",
            [coin],
            longOutSats,
            longScript,
            shortOutSats,
            shortScript,
            deadline,
        );
    }

    /** Digest `longPk0` and `shortPk1` both sign for `netBurn()`: both shards and both payouts. */
    netBurnDigest(
        coin0: Pick<ShardCoin, "txid" | "vout">,
        coin1: Pick<ShardCoin, "txid" | "vout">,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.pairDigest(
            "os/netburn/v2",
            [coin0, coin1],
            longOutSats,
            longScript,
            shortOutSats,
            shortScript,
            deadline,
        );
    }

    refreshDigest(coin: Pick<ShardCoin, "txid" | "vout">, side: Side): Uint8Array {
        return sha256(
            concat(
                utf8("os/refresh/v1"),
                scriptBytes(this.contract.pkScript),
                outpointBytes(coin),
                Uint8Array.of(side === "long" ? 0 : 1),
            ),
        );
    }

    mergeDigest(
        coin0: Pick<ShardCoin, "txid" | "vout">,
        coin1: Pick<ShardCoin, "txid" | "vout">,
        side: Side,
    ): Uint8Array {
        return sha256(
            concat(
                utf8("os/merge/v1"),
                scriptBytes(this.contract.pkScript),
                outpointBytes(coin0),
                outpointBytes(coin1),
                Uint8Array.of(side === "long" ? 0 : 1),
            ),
        );
    }

    private pairDigest(
        tag: string,
        coins: Pick<ShardCoin, "txid" | "vout">[],
        lo: bigint,
        ls: Uint8Array,
        so: bigint,
        ss: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return sha256(
            concat(
                utf8(tag),
                scriptBytes(this.contract.pkScript),
                ...coins.map(outpointBytes),
                u64LE(lo),
                sha256(scriptBytes(ls)),
                u64LE(so),
                sha256(scriptBytes(ss)),
                u64LE(deadline),
            ),
        );
    }

    /** A payout to the deposit address would lack an owner packet and stay locked. */
    private assertPayable(what: string, ...programs: Uint8Array[]): void {
        const reserved = scriptProgram(this.funding.contract.pkScript).join();
        assertValid(what, { depositAddress: programs.every((p) => p.join() !== reserved) });
    }

    /** Build an `OnchainSpend` that also guards against paying this series's deposit address. */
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

    /** Direct owner-signed transfer of one side to `(newPk, newProgram)` without counterparty online. */
    transfer(
        coin: ShardCoin,
        state: ShardState,
        params: {
            side: Side;
            newPk: Uint8Array;
            newProgram: Uint8Array;
            ownerSig: Uint8Array;
        },
    ): OnchainSpend {
        assertValid("transfer", {
            newPk: isValidXOnlyPubkey(params.newPk),
            newProgram: isValidXOnlyPubkey(params.newProgram),
        });
        const nextState: ShardState =
            params.side === "long"
                ? { ...state, longPk: params.newPk, longProgram: params.newProgram }
                : { ...state, shortPk: params.newPk, shortProgram: params.newProgram };
        this.assertPayable("transfer", params.newProgram);
        const dummySeller = p2trScript(params.newProgram);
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
                        spkArg(dummySeller),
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
        const sellerProgram = scriptProgram(params.sellerScript);
        assertValid("sale", {
            buyerPk: isValidXOnlyPubkey(params.buyerPk),
            buyerProgram: isValidXOnlyPubkey(params.buyerProgram),
            sellerScript: isValidXOnlyPubkey(sellerProgram),
            minSats: params.minSats >= DUST_SATS,
            paidSats: paid >= params.minSats,
            deadline: params.deadline > 0n,
        });
        const nextState: ShardState =
            params.side === "long"
                ? { ...state, longPk: params.buyerPk, longProgram: params.buyerProgram }
                : { ...state, shortPk: params.buyerPk, shortProgram: params.buyerProgram };
        this.assertPayable("sale", params.buyerProgram, sellerProgram);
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

    /** Split one shard into `splitSats` and `coin.value - splitSats` (both >= MIN_MINT_SATS). */
    split(
        coin: ShardCoin,
        state: ShardState,
        params: { side: Side; splitSats: bigint; ownerSig: Uint8Array },
    ): OnchainSpend {
        const rem = coin.value - params.splitSats;
        assertValid("split", {
            splitSats: params.splitSats >= this.minShardSats && rem >= this.minShardSats,
        });
        return this.spend(
            [
                {
                    contract: this.contract,
                    fn: "split",
                    args: [params.side === "long" ? 0n : 1n, params.splitSats, params.ownerSig],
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

    /** Merge, with either owner's signature, two shards with identical owners into one shard. */
    merge(
        coin0: ShardCoin,
        coin1: ShardCoin,
        state: ShardState,
        side: Side,
        ownerSig: Uint8Array,
    ): OnchainSpend {
        const args = [side === "long" ? 0n : 1n, ownerSig];
        const total = coin0.value + coin1.value;
        assertValid("merge", {
            coin0: coin0.value >= MIN_MINT_SATS,
            coin1: coin1.value >= MIN_MINT_SATS,
            total: total <= MAX_SATS,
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
            /** Unix seconds after which the operator no longer signs this close. */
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
        const outputs = pairOutputs(
            params.longOutSats,
            params.longScript,
            params.shortOutSats,
            params.shortScript,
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
            outputs,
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
            /** Unix seconds after which the operator no longer signs this close. */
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
        const outputs: TxOutput[] = [
            { script: this.contract.pkScript, amount: coin0.value },
            ...pairOutputs(
                params.longOutSats,
                params.longScript,
                params.shortOutSats,
                params.shortScript,
            ),
        ];
        return this.spend(
            [
                { contract: this.contract, fn: "netBurn", args, coin: coin0 },
                { contract: this.contract, fn: "netBurn", args, coin: coin1 },
            ],
            outputs,
            [statePacket(encodeShardState(survivingState))],
        );
    }

    /**
     * Permissionless post-expiry settlement with one DIA print and any 2-of-3 oracle signatures.
     * `feeSats` is the total withheld from payouts in a one-input spend (miner fee + 240-sat P2A
     * anchor), or 0 when `.fund()` pays both: the contract then owes both sides their full amount.
     * Settlements always run at tx version 3 and wait for the shard's 2 confirmations.
     */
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

    /**
     * Permissionless fallback settlement open from `expiry + 86400` with all three oracle
     * signatures when no DIA print exists. Shares the exact same v3 + anchor + payout rules
     * as `settle()`.
     */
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

    private defaultSettleFee(): bigint {
        return this.terms.maxSettleFeeSats >= ANCHOR_SATS ? this.terms.maxSettleFeeSats : 0n;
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
}

function pairOutputs(
    longSats: bigint,
    longScript: Uint8Array,
    shortSats: bigint,
    shortScript: Uint8Array,
): TxOutput[] {
    const out: TxOutput[] = [];
    if (longSats > 0n) out.push({ script: longScript, amount: longSats });
    if (shortSats > 0n) out.push({ script: shortScript, amount: shortSats });
    return out;
}

function spkArg(script: Uint8Array) {
    return { program: scriptProgram(script), version: 1n };
}

function scriptBytes(script: Uint8Array): Uint8Array {
    return Uint8Array.from([1, ...scriptProgram(script)]);
}

function outpointBytes(coin: Pick<ShardCoin, "txid" | "vout">): Uint8Array {
    const out = new Uint8Array(36);
    out.set(Uint8Array.from(hex.decode(coin.txid)).reverse(), 0);
    new DataView(out.buffer).setUint32(32, coin.vout, true);
    return out;
}

function u64LE(n: bigint): Uint8Array {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, n, true);
    return out;
}

function utf8(s: string): Uint8Array {
    return new TextEncoder().encode(s);
}

function concat(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

function assertTerms(client: arkade.Arkade, terms: ShardTerms): void {
    assertPayoffTerms(terms);
    const operatorDelay = client.operatorExitDelay;
    const allKeys = [...terms.oraclePks, ...terms.backupPks];
    assertValid("shard terms", {
        expiry: terms.expiry > 1_800n && terms.expiry % 300n === 0n,
        oraclePks: terms.oraclePks.every(isValidXOnlyPubkey) && distinct(terms.oraclePks),
        backupPks: terms.backupPks.every(isValidXOnlyPubkey) && distinct(terms.backupPks),
        distinctRoles: distinct(allKeys),
        maxSettleFeeSats:
            terms.maxSettleFeeSats >= 0n && terms.maxSettleFeeSats <= MAX_SETTLE_FEE_SATS,
        emergencyDelaySeconds:
            operatorDelay !== undefined && terms.emergencyDelaySeconds >= operatorDelay,
    });
    assertCsvDelay(terms.emergencyDelaySeconds);
}

function distinct(keys: readonly Uint8Array[]): boolean {
    return new Set(keys.map((k) => k.join())).size === keys.length;
}
