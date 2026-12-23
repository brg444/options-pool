import type { ArkTxInput, arkade, Transaction, VirtualCoin } from "@arkade-os/sdk";
import type { DiaPrint, QuorumSignature } from "./fixing";
import type { OnchainSpend, ShardCoin, TxOutput } from "./onchain";
import {
    ANCHOR_SATS,
    assertPayoffTerms,
    assertValid,
    defaultSettleFeeSats,
    type L1SettlementFunding,
    MAX_SATS,
    MIN_MINT_SATS,
    MIN_PAYOUT_SATS,
    MIN_VTXO_MINT_SATS,
    MIN_VTXO_PAYOUT_SATS,
    maxLongPayoff,
    minViableCollateralSats,
    type SeriesPayoffTerms,
    settlePayouts,
    settleVtxoPayouts,
} from "./payoff";
import type { OptionShard, ShardState, Side } from "./shard";
import type { OptionShardVtxo, ReboardParty } from "./vtxo-shard";

/**
 * Fixed-denomination listing policy for a standardized option market.
 *
 * Every shard admitted into the listed market has the exact same `lotSats` collateral size,
 * making all contracts within the series economically identical (same payoff schedule and
 * cutoff dead-zone) and 1:1 compatible for cross-counterparty `netBurn` without splitting.
 */
export interface ListedSeriesPolicy {
    rail: "l1" | "vtxo";
    /** Fixed collateral denomination per contract in sats. */
    lotSats: bigint;
    /** Minimum integer contracts per order (defaults to `1`). */
    minContracts?: number;
    /** Optional maximum integer contracts per order. */
    maxContracts?: number;
    /** Optional venue precision ceiling: `minimumPayableSats / lotSats <= maxCutoffBps / 10_000`. */
    maxCutoffBps?: bigint;
    /** Optional venue policy: require put spreads to be payable already at `limitCents`. */
    requirePayableAtLimit?: boolean;
    /** Series `maxSettleFeeSats` cap (required when `rail === "l1"`). */
    maxSettleFeeSats?: bigint;
}

export interface ValidatedListedPolicy {
    rail: "l1" | "vtxo";
    lotSats: bigint;
    minContracts: number;
    maxContracts?: number;
    minimumPayablePerLotSats: bigint;
    protocolMinSats: bigint;
    minViableLotSats: bigint;
    /** Payout cutoff dead-zone as basis points of `lotSats` (rounded up). */
    cutoffBps: bigint;
    maxSettleFeeSats: bigint;
}

export type ListedOrderRequest =
    | { contracts: number }
    | {
          targetCollateralSats: bigint;
          /** How to convert `targetCollateralSats` into whole contracts (defaults to `"exact"`). */
          rounding?: "exact" | "floor" | "ceil";
      };

export interface ListedSeriesQuote {
    rail: "l1" | "vtxo";
    lotSats: bigint;
    contracts: number;
    totalCollateralSats: bigint;
    minimumPayablePerLotSats: bigint;
    /** Payout cutoff dead-zone as basis points of `lotSats` (rounded up). */
    cutoffBps: bigint;
    maxLongPayoffPerLotSats: bigint;
    totalMaxLongPayoffSats: bigint;
    /** Transaction counts under the current single-shard `OptionShard` / `OptionShardVtxo` contracts. */
    txCounts: {
        mint: 1;
        sell: number;
        settle: number;
        netBurnMaxPairs: number;
    };
    /** Settlement fee and P2A anchor deductions across all `contracts` (`0n` on VTXO or sponsored L1). */
    settlementCost: {
        perLotFeeSats: bigint;
        totalFeeSats: bigint;
        totalMinerFeeSats: bigint;
        totalAnchorSats: bigint;
    };
    /** Optional exact payout preview at `settlementCents` (per contract and aggregate). */
    preview?: {
        settlementCents: bigint;
        perLotLongSats: bigint;
        perLotShortSats: bigint;
        totalLongSats: bigint;
        totalShortSats: bigint;
        sweptSide: "long" | "short" | null;
    };
}

/** Validate a fixed-lot `ListedSeriesPolicy` against series payoff math and venue precision bounds. */
export function validateListedPolicy(
    terms: SeriesPayoffTerms,
    policy: ListedSeriesPolicy,
): ValidatedListedPolicy {
    assertPayoffTerms(terms);
    const minContracts = policy.minContracts ?? 1;
    assertValid("listed policy", {
        rail: policy.rail === "l1" || policy.rail === "vtxo",
        minContracts: Number.isInteger(minContracts) && minContracts >= 1,
        maxContracts:
            policy.maxContracts === undefined ||
            (Number.isInteger(policy.maxContracts) && policy.maxContracts >= minContracts),
        maxSettleFeeSatsRequired: policy.rail === "vtxo" || policy.maxSettleFeeSats !== undefined,
    });

    const maxSettleFeeSats = policy.rail === "l1" ? policy.maxSettleFeeSats! : 0n;
    if (policy.rail === "l1") defaultSettleFeeSats(maxSettleFeeSats);

    const minimumPayablePerLotSats = policy.rail === "l1" ? MIN_PAYOUT_SATS : MIN_VTXO_PAYOUT_SATS;
    const protocolMinSats =
        policy.rail === "l1"
            ? maxSettleFeeSats * 20n > MIN_MINT_SATS
                ? maxSettleFeeSats * 20n
                : MIN_MINT_SATS
            : MIN_VTXO_MINT_SATS;

    const minViableLotSats = minViableCollateralSats(terms, {
        minimumPayableSats: minimumPayablePerLotSats,
        protocolMinSats,
        maxCutoffBps: policy.maxCutoffBps,
        requirePayableAtLimit: policy.requirePayableAtLimit,
    });

    assertValid("listed policy", {
        lotSats: policy.lotSats >= minViableLotSats && policy.lotSats <= MAX_SATS,
    });

    const cutoffBps = (minimumPayablePerLotSats * 10_000n + policy.lotSats - 1n) / policy.lotSats;

    return {
        rail: policy.rail,
        lotSats: policy.lotSats,
        minContracts,
        maxContracts: policy.maxContracts,
        minimumPayablePerLotSats,
        protocolMinSats,
        minViableLotSats,
        cutoffBps,
        maxSettleFeeSats,
    };
}

/** Resolve an integer contract count from a `ListedOrderRequest` against a validated policy. */
export function resolveListedContracts(
    validated: ValidatedListedPolicy,
    request: ListedOrderRequest,
): number {
    let contractsBig: bigint;
    if ("contracts" in request) {
        assertValid("listed order", {
            contracts: Number.isInteger(request.contracts) && request.contracts >= 1,
        });
        contractsBig = BigInt(request.contracts);
    } else {
        const { targetCollateralSats, rounding = "exact" } = request;
        assertValid("listed order", {
            targetCollateralSats: targetCollateralSats > 0n,
            rounding: rounding === "exact" || rounding === "floor" || rounding === "ceil",
        });
        if (rounding === "exact") {
            assertValid("listed order", {
                exactLotMultiple: targetCollateralSats % validated.lotSats === 0n,
            });
            contractsBig = targetCollateralSats / validated.lotSats;
        } else if (rounding === "floor") {
            contractsBig = targetCollateralSats / validated.lotSats;
        } else {
            contractsBig = (targetCollateralSats + validated.lotSats - 1n) / validated.lotSats;
        }
    }
    assertValid("listed order", {
        contractsSafeInteger: contractsBig >= 1n && contractsBig <= BigInt(Number.MAX_SAFE_INTEGER),
    });
    const contracts = Number(contractsBig);
    assertValid("listed order", {
        minContracts: contracts >= validated.minContracts,
        maxContracts: validated.maxContracts === undefined || contracts <= validated.maxContracts,
    });
    return contracts;
}

/**
 * Produce a denomination-aware quote for a fixed-lot listed series, exposing executable contract
 * counts, payout cutoff precision, transaction counts, settlement costs, and optional payout
 * previews at `settlementCents`.
 *
 * For L1, `l1Funding` defaults to `{ mode: "max-fee" }`, matching `OptionShard.settle()`.
 */
export function quoteListedSeries(
    terms: SeriesPayoffTerms,
    policy: ListedSeriesPolicy,
    request: ListedOrderRequest,
    opts: { settlementCents?: bigint; l1Funding?: L1SettlementFunding } = {},
): ListedSeriesQuote {
    const v = validateListedPolicy(terms, policy);
    const contracts = resolveListedContracts(v, request);
    const n = BigInt(contracts);
    const totalCollateralSats = v.lotSats * n;
    const maxLongPayoffPerLotSats = maxLongPayoff(terms, v.lotSats);

    let perLotFeeSats = 0n;
    if (v.rail === "l1") {
        const funding = opts.l1Funding ?? { mode: "max-fee" };
        if (funding.mode === "sponsored") {
            perLotFeeSats = 0n;
        } else if (funding.mode === "max-fee") {
            perLotFeeSats = defaultSettleFeeSats(v.maxSettleFeeSats);
        } else {
            assertValid("listed quote settlement fee", {
                feePerShardSats:
                    funding.feePerShardSats >= ANCHOR_SATS &&
                    funding.feePerShardSats <= v.maxSettleFeeSats,
            });
            perLotFeeSats = funding.feePerShardSats;
        }
    }

    const totalFeeSats = perLotFeeSats * n;
    const totalAnchorSats = perLotFeeSats > 0n ? ANCHOR_SATS * n : 0n;
    const totalMinerFeeSats = totalFeeSats - totalAnchorSats;

    let preview: ListedSeriesQuote["preview"];
    if (opts.settlementCents !== undefined) {
        if (v.rail === "vtxo") {
            const s = settleVtxoPayouts(terms, opts.settlementCents, v.lotSats);
            preview = {
                settlementCents: opts.settlementCents,
                perLotLongSats: s.longSats,
                perLotShortSats: s.shortSats,
                totalLongSats: s.longSats * n,
                totalShortSats: s.shortSats * n,
                sweptSide: s.sweptSide,
            };
        } else {
            const s = settlePayouts(terms, opts.settlementCents, v.lotSats, perLotFeeSats);
            const sweptSide =
                s.longSats === 0n && s.shortSats > 0n
                    ? "long"
                    : s.shortSats === 0n && s.longSats > 0n
                      ? "short"
                      : null;
            preview = {
                settlementCents: opts.settlementCents,
                perLotLongSats: s.longSats,
                perLotShortSats: s.shortSats,
                totalLongSats: s.longSats * n,
                totalShortSats: s.shortSats * n,
                sweptSide,
            };
        }
    }

    return {
        rail: v.rail,
        lotSats: v.lotSats,
        contracts,
        totalCollateralSats,
        minimumPayablePerLotSats: v.minimumPayablePerLotSats,
        cutoffBps: v.cutoffBps,
        maxLongPayoffPerLotSats,
        totalMaxLongPayoffSats: maxLongPayoffPerLotSats * n,
        txCounts: {
            mint: 1,
            sell: contracts,
            settle: contracts,
            netBurnMaxPairs: contracts,
        },
        settlementCost: {
            perLotFeeSats,
            totalFeeSats,
            totalMinerFeeSats,
            totalAnchorSats,
        },
        ...(preview ? { preview } : {}),
    };
}

/** Venue admission check: reject any shard whose collateral does not equal the listed `lotSats`. */
export function assertListedLot(coin: { value: number | bigint }, lotSats: bigint): void {
    assertValid("listed lot", { lotSats: BigInt(coin.value) === lotSats });
}

function resolveStates<T extends ShardState>(
    count: number,
    states: T | readonly T[],
): readonly T[] {
    if (Array.isArray(states)) {
        assertValid("listed lot states", { lengthMatchesCoins: states.length === count });
        return states;
    }
    return Array.from({ length: count }, () => states as T);
}

/**
 * Fixed-lot offchain VTXO market wrapper around `OptionShardVtxo`.
 *
 * Enforces one `lotSats` contract size across issuance, admission, partial sales, 1:1 `netBurn`
 * pairing, concurrent round renewals (`reboardAll`), and multi-lot settlement.
 */
export class ListedVtxoSeries {
    readonly policy: ValidatedListedPolicy;

    constructor(
        readonly shard: OptionShardVtxo,
        policy: Omit<ListedSeriesPolicy, "rail" | "maxSettleFeeSats">,
    ) {
        this.policy = validateListedPolicy(shard.terms, { ...policy, rail: "vtxo" });
    }

    get lotSats(): bigint {
        return this.policy.lotSats;
    }

    quote(request: ListedOrderRequest, opts: { settlementCents?: bigint } = {}): ListedSeriesQuote {
        return quoteListedSeries(this.shard.terms, this.policy, request, opts);
    }

    admitCoin<C extends { value: number | bigint }>(coin: C): C {
        assertListedLot(coin, this.lotSats);
        return coin;
    }

    admitCoins<C extends { value: number | bigint }>(coins: readonly C[]): readonly C[] {
        assertValid("listed lots", { nonEmpty: coins.length > 0 });
        for (const coin of coins) assertListedLot(coin, this.lotSats);
        return coins;
    }

    /** Outputs (`contracts` identical `lotSats` VTXOs + one `OP_RETURN` state packet) for 1 mint tx. */
    mintOutputs(contracts: number, state: ShardState): TxOutput[] {
        const n = resolveListedContracts(this.policy, { contracts });
        return this.shard.mintLotsOutputs(this.lotSats, n, state);
    }

    /** Build ONE offchain Arkade mint tx creating `contracts` identical `lotSats` VTXOs. */
    buildMintTx(
        coins: ArkTxInput[],
        contracts: number,
        state: ShardState,
        changeScript?: Uint8Array,
    ): { arkTx: Transaction; checkpoints: Transaction[] } {
        const n = resolveListedContracts(this.policy, { contracts });
        return this.shard.buildMintLotsTx(coins, this.lotSats, n, state, changeScript);
    }

    /** Build one `transfer()` builder per listed lot (single-owner partial transfer). */
    prepareTransfers(
        coins: readonly arkade.Utxo[],
        states: ShardState | readonly ShardState[],
        params: {
            side: Side;
            newPk: Uint8Array;
            newProgram: Uint8Array;
            sign: (digest: Uint8Array, coin: arkade.Utxo, index: number) => Uint8Array;
        },
    ): arkade.ArkadeTransactionBuilder[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) => {
            const digest = this.shard.transferDigest(
                coin,
                params.side,
                params.newPk,
                params.newProgram,
            );
            return this.shard.transfer(coin, stateList[i], {
                side: params.side,
                newPk: params.newPk,
                newProgram: params.newProgram,
                ownerSig: params.sign(digest, coin, i),
            });
        });
    }

    /** Build one `fillSale()` builder per listed lot (caller funds each builder from wallet VTXOs). */
    prepareSales(
        coins: readonly arkade.Utxo[],
        states: ShardState | readonly ShardState[],
        params: {
            side: Side;
            buyerPk: Uint8Array;
            buyerProgram: Uint8Array;
            pricePerLotSats: bigint;
            sellerScript: Uint8Array;
            deadline: bigint;
            signSeller: (digest: Uint8Array, coin: arkade.Utxo, index: number) => Uint8Array;
        },
    ): arkade.ArkadeTransactionBuilder[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) => {
            const digest = this.shard.sellDigest(
                coin,
                params.side,
                params.pricePerLotSats,
                params.sellerScript,
                params.deadline,
            );
            return this.shard.fillSale(coin, stateList[i], {
                side: params.side,
                buyerPk: params.buyerPk,
                buyerProgram: params.buyerProgram,
                minSats: params.pricePerLotSats,
                sellerScript: params.sellerScript,
                deadline: params.deadline,
                sellerSig: params.signSeller(digest, coin, i),
            });
        });
    }

    /**
     * Pair `k` matching listed Long and Short lots 1-to-1 and build `k` `netBurn()` builders.
     * Every lot has the exact same `lotSats`, so pairs net cleanly without splitting.
     */
    prepareNetBurns(
        longCoins: readonly arkade.Utxo[],
        longStates: ShardState | readonly ShardState[],
        shortCoins: readonly arkade.Utxo[],
        shortStates: ShardState | readonly ShardState[],
        params: {
            longOutSats: bigint;
            longScript: Uint8Array;
            shortOutSats: bigint;
            shortScript: Uint8Array;
            deadline: bigint;
            signLong: (
                digest: Uint8Array,
                pair: { longCoin: arkade.Utxo; shortCoin: arkade.Utxo },
                index: number,
            ) => Uint8Array;
            signShort: (
                digest: Uint8Array,
                pair: { longCoin: arkade.Utxo; shortCoin: arkade.Utxo },
                index: number,
            ) => Uint8Array;
        },
    ): arkade.ArkadeTransactionBuilder[] {
        this.admitCoins(longCoins);
        this.admitCoins(shortCoins);
        assertValid("listed netBurn pairs", {
            equalCounts: longCoins.length === shortCoins.length,
        });
        const longStateList = resolveStates(longCoins.length, longStates);
        const shortStateList = resolveStates(shortCoins.length, shortStates);
        return longCoins.map((longCoin, i) => {
            const shortCoin = shortCoins[i];
            const digest = this.shard.netBurnDigest(
                longCoin,
                shortCoin,
                params.longOutSats,
                params.longScript,
                params.shortOutSats,
                params.shortScript,
                params.deadline,
            );
            return this.shard.netBurn(longCoin, longStateList[i], shortCoin, shortStateList[i], {
                longOutSats: params.longOutSats,
                longScript: params.longScript,
                shortOutSats: params.shortOutSats,
                shortScript: params.shortScript,
                deadline: params.deadline,
                longSig: params.signLong(digest, { longCoin, shortCoin }, i),
                shortSig: params.signShort(digest, { longCoin, shortCoin }, i),
            });
        });
    }

    /** Build one permissionless `settle()` builder per listed lot. */
    prepareSettlements(
        coins: readonly arkade.Utxo[],
        states: ShardState | readonly ShardState[],
        print: DiaPrint,
        quorum: readonly [QuorumSignature, QuorumSignature],
    ): arkade.ArkadeTransactionBuilder[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) => this.shard.settle(coin, stateList[i], print, quorum));
    }

    /** Build one permissionless `settleFallback()` builder per listed lot. */
    prepareFallbackSettlements(
        coins: readonly arkade.Utxo[],
        states: ShardState | readonly ShardState[],
        priceCents: bigint,
        signatures: readonly [Uint8Array, Uint8Array, Uint8Array],
    ): arkade.ArkadeTransactionBuilder[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) =>
            this.shard.settleFallback(coin, stateList[i], priceCents, signatures),
        );
    }

    /**
     * Renew a portfolio of listed VTXO lots concurrently via `reboard()`.
     *
     * Because each lot registers an independent 2-input BIP-322 intent with its own MuSig2
     * tree-signing session, `concurrency` defaults to `4` (keeping per-round JS tree-signing work
     * well inside `arkd`'s round stage timeout) and retries transient round aborts (`retries = 2`).
     */
    async reboardAll(
        coins: readonly VirtualCoin[],
        states: ShardState | readonly ShardState[],
        partyIdx: ReboardParty,
        sign: (
            digest: Uint8Array,
            proof: Transaction,
            coin: VirtualCoin,
            index: number,
        ) => Uint8Array,
        opts: { concurrency?: number; retries?: number; signal?: AbortSignal } = {},
    ): Promise<{
        results: { coin: VirtualCoin; commitmentTxid: string; intentId: string }[];
        commitmentTxids: string[];
    }> {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        const concurrency = opts.concurrency ?? 4;
        const retries = opts.retries ?? 2;
        assertValid("reboardAll", {
            concurrency: Number.isInteger(concurrency) && concurrency >= 1,
            retries: Number.isInteger(retries) && retries >= 0,
        });

        const results: { coin: VirtualCoin; commitmentTxid: string; intentId: string }[] =
            new Array(coins.length);
        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < coins.length) {
                const i = next++;
                const coin = coins[i];
                let lastError: unknown;
                for (let attempt = 0; attempt <= retries; attempt++) {
                    try {
                        const res = await this.shard.reboard(
                            coin,
                            stateList[i],
                            partyIdx,
                            (digest, proof) => sign(digest, proof, coin, i),
                            { signal: opts.signal },
                        );
                        results[i] = { coin, ...res };
                        lastError = undefined;
                        break;
                    } catch (err) {
                        lastError = err;
                        if (opts.signal?.aborted || attempt === retries) throw err;
                        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
                    }
                }
                if (lastError !== undefined) throw lastError;
            }
        };
        const workers = Math.min(concurrency, coins.length);
        await Promise.all(Array.from({ length: workers }, () => worker()));
        const commitmentTxids = [...new Set(results.map((r) => r.commitmentTxid))];
        return { results, commitmentTxids };
    }
}

/**
 * Fixed-lot Bitcoin L1 UTXO market wrapper around `OptionShard`.
 *
 * Enforces one `lotSats` contract size across issuance, admission, partial sales, 1:1 `netBurn`
 * pairing, and multi-lot settlement, with settlement cost quotes matching `OptionShard.settle()`.
 */
export class ListedOnchainSeries {
    readonly policy: ValidatedListedPolicy;

    constructor(
        readonly shard: OptionShard,
        policy: Omit<ListedSeriesPolicy, "rail" | "maxSettleFeeSats">,
    ) {
        this.policy = validateListedPolicy(shard.terms, {
            ...policy,
            rail: "l1",
            maxSettleFeeSats: shard.terms.maxSettleFeeSats,
        });
    }

    get lotSats(): bigint {
        return this.policy.lotSats;
    }

    quote(
        request: ListedOrderRequest,
        opts: { settlementCents?: bigint; l1Funding?: L1SettlementFunding } = {},
    ): ListedSeriesQuote {
        return quoteListedSeries(this.shard.terms, this.policy, request, opts);
    }

    admitCoin<C extends { value: number | bigint }>(coin: C): C {
        assertListedLot(coin, this.lotSats);
        return coin;
    }

    admitCoins<C extends { value: number | bigint }>(coins: readonly C[]): readonly C[] {
        assertValid("listed lots", { nonEmpty: coins.length > 0 });
        for (const coin of coins) assertListedLot(coin, this.lotSats);
        return coins;
    }

    /** Outputs (`contracts` identical `lotSats` UTXOs + one `OP_RETURN` state packet) for 1 L1 mint tx. */
    mintOutputs(contracts: number, state: ShardState): TxOutput[] {
        const n = resolveListedContracts(this.policy, { contracts });
        return this.shard.mintLotsOutputs(this.lotSats, n, state);
    }

    /** Build one `transfer()` spend per listed lot (caller funds/signs fees on each spend). */
    prepareTransfers(
        coins: readonly ShardCoin[],
        states: ShardState | readonly ShardState[],
        params: {
            side: Side;
            newPk: Uint8Array;
            newProgram: Uint8Array;
            sign: (digest: Uint8Array, coin: ShardCoin, index: number) => Uint8Array;
        },
    ): OnchainSpend[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) => {
            const digest = this.shard.transferDigest(
                coin,
                params.side,
                params.newPk,
                params.newProgram,
            );
            return this.shard.transfer(coin, stateList[i], {
                side: params.side,
                newPk: params.newPk,
                newProgram: params.newProgram,
                ownerSig: params.sign(digest, coin, i),
            });
        });
    }

    /** Build one `fillSale()` spend per listed lot. */
    prepareSales(
        coins: readonly ShardCoin[],
        states: ShardState | readonly ShardState[],
        params: {
            side: Side;
            buyerPk: Uint8Array;
            buyerProgram: Uint8Array;
            pricePerLotSats: bigint;
            sellerScript: Uint8Array;
            deadline: bigint;
            signSeller: (digest: Uint8Array, coin: ShardCoin, index: number) => Uint8Array;
        },
    ): OnchainSpend[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) => {
            const digest = this.shard.sellDigest(
                coin,
                params.side,
                params.pricePerLotSats,
                params.sellerScript,
                params.deadline,
            );
            return this.shard.fillSale(coin, stateList[i], {
                side: params.side,
                buyerPk: params.buyerPk,
                buyerProgram: params.buyerProgram,
                minSats: params.pricePerLotSats,
                sellerScript: params.sellerScript,
                deadline: params.deadline,
                sellerSig: params.signSeller(digest, coin, i),
            });
        });
    }

    /** Pair `k` matching listed L1 Long and Short lots 1-to-1 and build `k` `netBurn()` spends. */
    prepareNetBurns(
        longCoins: readonly ShardCoin[],
        longStates: ShardState | readonly ShardState[],
        shortCoins: readonly ShardCoin[],
        shortStates: ShardState | readonly ShardState[],
        params: {
            longOutSats: bigint;
            longScript: Uint8Array;
            shortOutSats: bigint;
            shortScript: Uint8Array;
            deadline: bigint;
            signLong: (
                digest: Uint8Array,
                pair: { longCoin: ShardCoin; shortCoin: ShardCoin },
                index: number,
            ) => Uint8Array;
            signShort: (
                digest: Uint8Array,
                pair: { longCoin: ShardCoin; shortCoin: ShardCoin },
                index: number,
            ) => Uint8Array;
        },
    ): OnchainSpend[] {
        this.admitCoins(longCoins);
        this.admitCoins(shortCoins);
        assertValid("listed netBurn pairs", {
            equalCounts: longCoins.length === shortCoins.length,
        });
        const longStateList = resolveStates(longCoins.length, longStates);
        const shortStateList = resolveStates(shortCoins.length, shortStates);
        return longCoins.map((longCoin, i) => {
            const shortCoin = shortCoins[i];
            const digest = this.shard.netBurnDigest(
                longCoin,
                shortCoin,
                params.longOutSats,
                params.longScript,
                params.shortOutSats,
                params.shortScript,
                params.deadline,
            );
            return this.shard.netBurn(longCoin, longStateList[i], shortCoin, shortStateList[i], {
                longOutSats: params.longOutSats,
                longScript: params.longScript,
                shortOutSats: params.shortOutSats,
                shortScript: params.shortScript,
                deadline: params.deadline,
                longSig: params.signLong(digest, { longCoin, shortCoin }, i),
                shortSig: params.signShort(digest, { longCoin, shortCoin }, i),
            });
        });
    }

    /** Build one permissionless `settle()` spend per listed lot. */
    prepareSettlements(
        coins: readonly ShardCoin[],
        states: ShardState | readonly ShardState[],
        print: DiaPrint,
        quorum: readonly [QuorumSignature, QuorumSignature],
        feeSats?: bigint,
    ): OnchainSpend[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) =>
            this.shard.settle(coin, stateList[i], print, quorum, feeSats),
        );
    }

    /** Build one permissionless `settleFallback()` spend per listed lot. */
    prepareFallbackSettlements(
        coins: readonly ShardCoin[],
        states: ShardState | readonly ShardState[],
        priceCents: bigint,
        signatures: readonly [Uint8Array, Uint8Array, Uint8Array],
        feeSats?: bigint,
    ): OnchainSpend[] {
        this.admitCoins(coins);
        const stateList = resolveStates(coins.length, states);
        return coins.map((coin, i) =>
            this.shard.settleFallback(coin, stateList[i], priceCents, signatures, feeSats),
        );
    }
}
