export const DUST_SATS = 330n;
/** Standard non-dust value for a Pay-to-Anchor (P2A) fee-bumping output. */
export const ANCHOR_SATS = 240n;
/** Smallest owed amount L1 `OptionShard.settle` pays out (above dust after max fee share). */
export const MIN_PAYOUT_SATS = 350n;
/** Smallest owed amount offchain `OptionShardVtxo.settle` pays out (`> DUST_SATS`). */
export const MIN_VTXO_PAYOUT_SATS = DUST_SATS + 1n;
export const MIN_MINT_SATS = 100_000n;
/** Smallest offchain VTXO shard size (`10,000` sats; caps dust dead-zone at 3.3%). */
export const MIN_VTXO_MINT_SATS = 10_000n;
export const MAX_SETTLE_FEE_SATS = 5_000n;
export const MAX_SATS = 1_000_000_000n;
export const MAX_PRICE_CENTS = 1_000_000_000n;

/**
 * Default per-shard L1 settlement deduction used by `OptionShard.settle()` and
 * `OptionShard.settleFallback()`: `maxSettleFeeSats` when it can fund a P2A anchor, else `0n`.
 */
export function defaultSettleFeeSats(maxSettleFeeSats: bigint): bigint {
    assertValid("settlement fee cap", {
        maxSettleFeeSats: maxSettleFeeSats >= 0n && maxSettleFeeSats <= MAX_SETTLE_FEE_SATS,
    });
    return maxSettleFeeSats >= ANCHOR_SATS ? maxSettleFeeSats : 0n;
}

export const SeriesKind = {
    Call: 0,
    Put: 1,
} as const;
export type SeriesKind = (typeof SeriesKind)[keyof typeof SeriesKind];

export interface SeriesPayoffTerms {
    kind: SeriesKind;
    /** Primary strike K1 in USD cents. */
    strikeCents: bigint;
    /** Optional cap (Call) or floor (Put) in USD cents. Zero means uncapped/unlimited. */
    limitCents: bigint;
}

/** Sats owed to the Long side for `qtySats` at `settlementCents` (floored). */
export function longPayoff(
    terms: SeriesPayoffTerms,
    settlementCents: bigint,
    qtySats: bigint,
): bigint {
    assertPayoffTerms(terms);
    assertValid("payoff", {
        settlementCents: settlementCents > 0n && settlementCents <= MAX_PRICE_CENTS,
        qtySats: qtySats > 0n && qtySats <= MAX_SATS,
    });
    const { kind, strikeCents: strike, limitCents: limit } = terms;
    const st = settlementCents;
    if (kind === SeriesKind.Call) {
        if (st <= strike) return 0n;
        const eff = limit > 0n && st > limit ? limit : st;
        return (qtySats * (eff - strike)) / st;
    }
    const eff = limit > 0n && st < limit ? limit : st;
    if (eff >= strike) return 0n;
    const diff = strike - eff;
    return diff >= st ? qtySats : (qtySats * diff) / st;
}

/** Sats owed to the Short side for `qtySats` at `settlementCents` (floored independently). */
export function shortPayoff(
    terms: SeriesPayoffTerms,
    settlementCents: bigint,
    qtySats: bigint,
): bigint {
    assertPayoffTerms(terms);
    assertValid("payoff", {
        settlementCents: settlementCents > 0n && settlementCents <= MAX_PRICE_CENTS,
        qtySats: qtySats > 0n && qtySats <= MAX_SATS,
    });
    const { kind, strikeCents: strike, limitCents: limit } = terms;
    const st = settlementCents;
    if (kind === SeriesKind.Call) {
        if (st <= strike) return qtySats;
        if (limit > 0n && st > limit) {
            return (qtySats * (st - (limit - strike))) / st;
        }
        return (qtySats * strike) / st;
    }
    const eff = limit > 0n && st < limit ? limit : st;
    if (eff >= strike) return qtySats;
    const diff = strike - eff;
    if (diff >= st) return 0n;
    return (qtySats * (st - diff)) / st;
}

export interface SettlementSplit {
    longSats: bigint;
    shortSats: bigint;
    feeSats: bigint;
}

export interface VtxoSettlementSplit {
    /** Raw floored Long entitlement before applying the 330-sat dust cutoff. */
    longGrossSats: bigint;
    /** Raw Short remainder (`lockedSats - longGrossSats`) before applying the 330-sat dust cutoff. */
    shortGrossSats: bigint;
    /** Final Long payout enforced by `OptionShardVtxo.settle` / `settleFallback`. */
    longSats: bigint;
    /** Final Short payout enforced by `OptionShardVtxo.settle` / `settleFallback`. */
    shortSats: bigint;
    /** Which side's positive gross entitlement (<= 330 sats) was redirected, or `null`. */
    sweptSide: "long" | "short" | null;
}

/**
 * Maximum gross sats the Long side can ever earn at any valid price in `[1, MAX_PRICE_CENTS]`.
 *
 * - Call (uncapped): monotonically increasing in price → max at `MAX_PRICE_CENTS`.
 * - Capped call: peaks at `limitCents` (above `limitCents`, fixed USD spread buys fewer sats).
 * - Put and put spread: Bitcoin-denominated payout grows as BTC/USD falls (below `limitCents`,
 *   the fixed USD spread `strike - limit` buys more sats until reaching 100% of `qtySats`), so
 *   the maximum over `[1, MAX_PRICE_CENTS]` is always attained at `1n`.
 */
export function maxLongPayoff(terms: SeriesPayoffTerms, qtySats: bigint): bigint {
    assertPayoffTerms(terms);
    const bestPrice =
        terms.kind === SeriesKind.Call
            ? terms.limitCents > 0n
                ? terms.limitCents
                : MAX_PRICE_CENTS
            : 1n;
    return longPayoff(terms, bestPrice, qtySats);
}

/**
 * Exact payouts `OptionShard.settle` enforces for a shard of `lockedSats` that leaves `feeSats`
 * to miners: at most `maxSettleFeeSats` and 5% of the shard, shared in proportion.
 */
export function settlePayouts(
    terms: SeriesPayoffTerms,
    settlementCents: bigint,
    lockedSats: bigint,
    feeSats = 0n,
): SettlementSplit {
    assertValid("settlement", {
        lockedSats: lockedSats >= MIN_MINT_SATS && lockedSats <= MAX_SATS,
        feeSats: feeSats >= 0n && feeSats * 20n <= lockedSats,
    });
    const longOwed = longPayoff(terms, settlementCents, lockedSats);
    const shortOwed = lockedSats - longOwed;
    const total = lockedSats - feeSats;
    if (longOwed < MIN_PAYOUT_SATS) return { longSats: 0n, shortSats: total, feeSats };
    if (shortOwed < MIN_PAYOUT_SATS) return { longSats: total, shortSats: 0n, feeSats };
    const longSats = longOwed - (feeSats * longOwed) / lockedSats;
    return { longSats, shortSats: total - longSats, feeSats };
}

/**
 * Exact payouts `OptionShardVtxo.settle` / `settleFallback` enforce (zero fees, payouts <= 330
 * sats sweep to the other side). Distinguishes raw gross entitlement from redirected payouts.
 */
export function settleVtxoPayouts(
    terms: SeriesPayoffTerms,
    settlementCents: bigint,
    lockedSats: bigint,
): VtxoSettlementSplit {
    assertValid("vtxo settlement", {
        lockedSats: lockedSats >= MIN_VTXO_MINT_SATS && lockedSats <= MAX_SATS,
    });
    const longGrossSats = longPayoff(terms, settlementCents, lockedSats);
    const shortGrossSats = lockedSats - longGrossSats;
    if (longGrossSats < MIN_VTXO_PAYOUT_SATS) {
        return {
            longGrossSats,
            shortGrossSats,
            longSats: 0n,
            shortSats: lockedSats,
            sweptSide: longGrossSats > 0n ? "long" : null,
        };
    }
    if (shortGrossSats < MIN_VTXO_PAYOUT_SATS) {
        return {
            longGrossSats,
            shortGrossSats,
            longSats: lockedSats,
            shortSats: 0n,
            sweptSide: shortGrossSats > 0n ? "short" : null,
        };
    }
    return {
        longGrossSats,
        shortGrossSats,
        longSats: longGrossSats,
        shortSats: shortGrossSats,
        sweptSide: null,
    };
}

/** Standard venue lot sizes (0.001 BTC, 0.01 BTC, 0.1 BTC). */
export const STANDARD_LOTS_SATS = {
    small: 100_000n,
    standard: 1_000_000n,
    large: 10_000_000n,
} as const;

/**
 * Exact smallest collateral `Q >= protocolMinSats` for which `maxLongPayoff(terms, Q) >=
 * minimumPayableSats`, optionally raised to satisfy venue policies:
 * - `maxCutoffBps`: `minimumPayableSats / Q <= maxCutoffBps / 10_000` (e.g. `100n` = 1%).
 * - `requirePayableAtLimit`: for put spreads (`limitCents > 0`), also require the payout to be
 *   payable at the lower strike `limitCents` rather than only at deeper crash prices below it.
 *
 * Throws if the series cannot satisfy the requirements within `MAX_SATS`.
 */
export function minViableCollateralSats(
    terms: SeriesPayoffTerms,
    opts: {
        minimumPayableSats: bigint;
        protocolMinSats: bigint;
        /** Optional venue precision limit: `minimumPayableSats / Q <= maxCutoffBps / 10_000`. */
        maxCutoffBps?: bigint;
        /** Optional venue policy: require put spreads to be payable already at `limitCents`. */
        requirePayableAtLimit?: boolean;
    },
): bigint {
    assertPayoffTerms(terms);
    const { minimumPayableSats: m, protocolMinSats, maxCutoffBps, requirePayableAtLimit } = opts;
    assertValid("viability policy", {
        minimumPayableSats: m > 0n && m <= MAX_SATS,
        protocolMinSats: protocolMinSats > 0n && protocolMinSats <= MAX_SATS,
        maxCutoffBps: maxCutoffBps === undefined || (maxCutoffBps > 0n && maxCutoffBps <= 10_000n),
    });

    const { kind, strikeCents: strike, limitCents: limit } = terms;
    let floorQ: bigint;
    if (kind === SeriesKind.Call) {
        const bestPrice = limit > 0n ? limit : MAX_PRICE_CENTS;
        const spread = bestPrice - strike;
        if (spread <= 0n) throw new Error("series has no payable upside");
        floorQ = (m * bestPrice + spread - 1n) / spread;
    } else {
        if (strike <= 1n) throw new Error("series has no payable downside");
        // For any valid put (unlimited or spread), `diff >= 1` at `st = 1`, so maxLongPayoff === Q.
        floorQ = m;
        if (requirePayableAtLimit && limit > 0n) {
            const spread = strike - limit;
            const atLimitFloor = spread >= limit ? m : (m * limit + spread - 1n) / spread;
            if (atLimitFloor > floorQ) floorQ = atLimitFloor;
        }
    }

    let minQ = floorQ > protocolMinSats ? floorQ : protocolMinSats;
    if (maxCutoffBps !== undefined) {
        const precisionFloor = (m * 10_000n + maxCutoffBps - 1n) / maxCutoffBps;
        if (precisionFloor > minQ) minQ = precisionFloor;
    }
    if (minQ > MAX_SATS || maxLongPayoff(terms, minQ) < m) {
        throw new Error("series cannot reach minimum payable payout within MAX_SATS");
    }
    if (requirePayableAtLimit && kind === SeriesKind.Put && limit > 0n) {
        if (longPayoff(terms, limit, minQ) < m) {
            throw new Error("series cannot reach minimum payable payout at limit within MAX_SATS");
        }
    }
    return minQ;
}

export interface LotAllocation {
    lotSats: bigint;
    count: number;
}

/**
 * Decompose `totalSats` into standardized, independently transferable viable lots so holders
 * can sell partial exposure or match `netBurn` sizes without coordinating a split.
 *
 * Minimizes total shard count and supports arbitrary custom lot denominations (not only
 * greedy-canonical multiple ladders).
 */
export function planStandardLots(
    terms: SeriesPayoffTerms,
    totalSats: bigint,
    opts: {
        rail: "l1" | "vtxo";
        /** Allowed lot denominations (defaults to `[10_000_000n, 1_000_000n, 100_000n]`). */
        lots?: readonly bigint[];
        /** Optional venue precision floor (basis points). */
        maxCutoffBps?: bigint;
        /** Optional venue policy: require put spreads to be payable already at `limitCents`. */
        requirePayableAtLimit?: boolean;
    },
): LotAllocation[] {
    const minimumPayableSats = opts.rail === "l1" ? MIN_PAYOUT_SATS : MIN_VTXO_PAYOUT_SATS;
    const protocolMinSats = opts.rail === "l1" ? MIN_MINT_SATS : MIN_VTXO_MINT_SATS;
    const minViable = minViableCollateralSats(terms, {
        minimumPayableSats,
        protocolMinSats,
        maxCutoffBps: opts.maxCutoffBps,
        requirePayableAtLimit: opts.requirePayableAtLimit,
    });
    const rawLots = opts.lots ?? [
        STANDARD_LOTS_SATS.large,
        STANDARD_LOTS_SATS.standard,
        STANDARD_LOTS_SATS.small,
    ];
    const candidates = [...new Set(rawLots)]
        .filter((lot) => lot >= minViable && lot <= MAX_SATS)
        .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));

    assertValid("lot plan", {
        totalSats: totalSats >= minViable,
        viableLots: candidates.length > 0,
    });

    const counts = solveExactLots(candidates, totalSats);
    if (!counts) {
        throw new Error(`totalSats=${totalSats} cannot be partitioned into viable lots`);
    }
    const plan: LotAllocation[] = [];
    for (let i = 0; i < candidates.length; i++) {
        const count = counts[i];
        if (count === 0n) continue;
        assertValid("lot plan", { countSafeInteger: count <= BigInt(Number.MAX_SAFE_INTEGER) });
        plan.push({ lotSats: candidates[i], count: Number(count) });
    }
    return plan;
}

function gcd(a: bigint, b: bigint): bigint {
    let x = a < 0n ? -a : a;
    let y = b < 0n ? -b : b;
    while (y !== 0n) {
        const t = x % y;
        x = y;
        y = t;
    }
    return x;
}

/** Modular inverse of `a` mod `m` (requires `gcd(a, m) === 1n` and `m > 1n`). */
function modInverse(a: bigint, m: bigint): bigint {
    let oldR = ((a % m) + m) % m;
    let r = m;
    let oldS = 1n;
    let s = 0n;
    while (r !== 0n) {
        const q = oldR / r;
        [oldR, r] = [r, oldR - q * r];
        [oldS, s] = [s, oldS - q * s];
    }
    return ((oldS % m) + m) % m;
}

/** Unique minimum-shard solution `[x, y]` to `x * a + y * b = target` with `a > b > 0`. */
function solveTwoLots(a: bigint, b: bigint, target: bigint): [bigint, bigint] | null {
    const d = gcd(a, b);
    if (target % d !== 0n) return null;
    const a1 = a / d;
    const b1 = b / d;
    const t1 = target / d;
    const y = ((t1 % a1) * modInverse(b1, a1)) % a1;
    const rem = t1 - y * b1;
    if (rem < 0n) return null;
    return [rem / a1, y];
}

const EXACT_DP_LIMIT = 200_000n;
const EXACT_BNB_NODE_LIMIT = 250_000;

/**
 * Exact minimum-shard unbounded coin-change solver for descending-sorted `candidates`.
 * Uses O(k) greedy for divisibility chains, O(log c) closed-form for 2 denominations,
 * exact 1D DP for small scaled targets, and branch-and-bound with a 2-coin leaf solver otherwise.
 */
function solveExactLots(candidates: readonly bigint[], totalSats: bigint): bigint[] | null {
    const k = candidates.length;
    const isDivisibilityChain = candidates.every((c, i) => i === 0 || candidates[i - 1] % c === 0n);
    if (isDivisibilityChain) {
        const counts = new Array<bigint>(k).fill(0n);
        let rem = totalSats;
        for (let i = 0; i < k; i++) {
            const c = candidates[i];
            if (rem < c) continue;
            counts[i] = rem / c;
            rem %= c;
        }
        return rem === 0n ? counts : null;
    }

    const g = candidates.reduce((acc, c) => gcd(acc, c));
    if (totalSats % g !== 0n) return null;
    const scaled = candidates.map((c) => c / g);
    const target = totalSats / g;

    if (k === 2) {
        const pair = solveTwoLots(scaled[0], scaled[1], target);
        return pair ? [pair[0], pair[1]] : null;
    }

    if (target <= EXACT_DP_LIMIT) {
        const n = Number(target);
        const INF = 0x7fffffff;
        const dp = new Int32Array(n + 1).fill(INF);
        const choice = new Int16Array(n + 1).fill(-1);
        dp[0] = 0;
        for (let i = 0; i < k; i++) {
            const w = Number(scaled[i]);
            if (w > n) continue;
            for (let s = w; s <= n; s++) {
                const prev = dp[s - w];
                if (prev !== INF && prev + 1 < dp[s]) {
                    dp[s] = prev + 1;
                    choice[s] = i;
                }
            }
        }
        if (dp[n] === INF) return null;
        const counts = new Array<bigint>(k).fill(0n);
        for (let s = n; s > 0; ) {
            const i = choice[s];
            counts[i] += 1n;
            s -= Number(scaled[i]);
        }
        return counts;
    }

    const suffixGcd = new Array<bigint>(k);
    suffixGcd[k - 1] = scaled[k - 1];
    for (let i = k - 2; i >= 0; i--) suffixGcd[i] = gcd(scaled[i], suffixGcd[i + 1]);

    let bestTotal: bigint | null = null;
    let bestCounts: bigint[] | null = null;
    const current = new Array<bigint>(k).fill(0n);
    let nodes = 0;

    const search = (idx: number, rem: bigint, used: bigint): void => {
        if (++nodes > EXACT_BNB_NODE_LIMIT) {
            throw new Error("custom lot allocation exceeded search budget; use compatible lots");
        }
        if (rem === 0n) {
            if (bestTotal === null || used < bestTotal) {
                bestTotal = used;
                bestCounts = current.slice();
            }
            return;
        }
        if (rem % suffixGcd[idx] !== 0n) return;
        const c = scaled[idx];
        const minAdd = (rem + c - 1n) / c;
        if (bestTotal !== null && used + minAdd >= bestTotal) return;

        if (idx === k - 2) {
            const pair = solveTwoLots(scaled[k - 2], scaled[k - 1], rem);
            if (!pair) return;
            const total = used + pair[0] + pair[1];
            if (bestTotal === null || total < bestTotal) {
                bestTotal = total;
                current[k - 2] = pair[0];
                current[k - 1] = pair[1];
                bestCounts = current.slice();
                current[k - 2] = 0n;
                current[k - 1] = 0n;
            }
            return;
        }

        const nextC = scaled[idx + 1];
        const maxTake = rem / c;
        for (let take = maxTake; take >= 0n; take--) {
            const remAfter = rem - take * c;
            const minRest = remAfter === 0n ? 0n : (remAfter + nextC - 1n) / nextC;
            // `take + ceil((rem - take * c) / nextC)` is non-decreasing as `take` falls (c > nextC).
            if (bestTotal !== null && used + take + minRest >= bestTotal) break;
            current[idx] = take;
            search(idx + 1, remAfter, used + take);
        }
        current[idx] = 0n;
    };

    search(0, target, 0n);
    return bestCounts;
}

export type L1SettlementFunding =
    | { mode: "sponsored" }
    | { mode: "max-fee" }
    | { mode: "self-paid"; feePerShardSats: bigint };

export type RegroupingOptions =
    | { rail: "vtxo" }
    | {
          rail: "l1";
          /** Series `maxSettleFeeSats` cap (`0..MAX_SETTLE_FEE_SATS`). */
          maxSettleFeeSats: bigint;
          /**
           * L1 settlement funding scenario. Defaults to `{ mode: "max-fee" }`, matching
           * `OptionShard.settle()` and `OptionShard.settleFallback()`.
           */
          funding?: L1SettlementFunding;
      };

export interface RegroupingTotals {
    longSats: bigint;
    shortSats: bigint;
    /** Total sats deducted from shards for settlement (`minerFeeSats + anchorSats`). */
    feeSats: bigint;
    /** Miner fee portion of `feeSats` (`feeSats - anchorSats`). */
    minerFeeSats: bigint;
    /** P2A anchor portion of `feeSats` (`ANCHOR_SATS` per self-paid L1 shard, `0n` if sponsored/VTXO). */
    anchorSats: bigint;
}

export interface RegroupingComparison {
    before: RegroupingTotals;
    after: RegroupingTotals;
    /** Positive means Long gains under the regrouped sizes; negative means Long loses. */
    longDeltaSats: bigint;
    /** Positive means Short gains under the regrouped sizes; negative means Short loses. */
    shortDeltaSats: bigint;
    /** Positive means regrouping increases total settlement deductions (miner fees + anchors). */
    feeDeltaSats: bigint;
}

/**
 * Compare exact settlement payouts before and after a proposed `split` or `merge` at
 * `settlementCents`, so both owners can review any dust-cutoff, anchor, or miner-fee change
 * before signing.
 *
 * For L1, `funding` defaults to `{ mode: "max-fee" }` — matching `OptionShard.settle()`'s
 * default fee (`maxSettleFeeSats >= ANCHOR_SATS ? maxSettleFeeSats : 0n`). Self-paid fees are
 * validated with the same rules as `OptionShard.settle()` (`ANCHOR_SATS <= fee <= maxSettleFeeSats`
 * and `fee * 20 <= shardSats`).
 */
export function compareShardRegrouping(
    terms: SeriesPayoffTerms,
    settlementCents: bigint,
    beforeShards: readonly bigint[],
    afterShards: readonly bigint[],
    opts: RegroupingOptions,
): RegroupingComparison {
    const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);
    assertValid("regrouping comparison", {
        nonEmpty: beforeShards.length > 0 && afterShards.length > 0,
        conservesCollateral: sum(beforeShards) === sum(afterShards),
    });

    let l1FeePerShard = 0n;
    if (opts.rail === "l1") {
        const defaultFee = defaultSettleFeeSats(opts.maxSettleFeeSats);
        const funding = opts.funding ?? { mode: "max-fee" };
        if (funding.mode === "sponsored") {
            l1FeePerShard = 0n;
        } else if (funding.mode === "max-fee") {
            l1FeePerShard = defaultFee;
        } else {
            assertValid("regrouping settlement fee", {
                feePerShardSats:
                    funding.feePerShardSats >= ANCHOR_SATS &&
                    funding.feePerShardSats <= opts.maxSettleFeeSats,
            });
            l1FeePerShard = funding.feePerShardSats;
        }
    }

    const evalAll = (shards: readonly bigint[]): RegroupingTotals => {
        let longSats = 0n;
        let shortSats = 0n;
        let feeSats = 0n;
        let minerFeeSats = 0n;
        let anchorSats = 0n;
        for (const q of shards) {
            if (opts.rail === "vtxo") {
                const s = settleVtxoPayouts(terms, settlementCents, q);
                longSats += s.longSats;
                shortSats += s.shortSats;
            } else {
                const s = settlePayouts(terms, settlementCents, q, l1FeePerShard);
                longSats += s.longSats;
                shortSats += s.shortSats;
                feeSats += s.feeSats;
                if (s.feeSats > 0n) {
                    anchorSats += ANCHOR_SATS;
                    minerFeeSats += s.feeSats - ANCHOR_SATS;
                }
            }
        }
        return { longSats, shortSats, feeSats, minerFeeSats, anchorSats };
    };
    const before = evalAll(beforeShards);
    const after = evalAll(afterShards);
    return {
        before,
        after,
        longDeltaSats: after.longSats - before.longSats,
        shortDeltaSats: after.shortSats - before.shortSats,
        feeDeltaSats: after.feeSats - before.feeSats,
    };
}

export function assertPayoffTerms(terms: SeriesPayoffTerms): void {
    const { kind, strikeCents: strike, limitCents: limit } = terms;
    const validLimit =
        kind === SeriesKind.Call
            ? limit === 0n || (limit > strike && limit <= MAX_PRICE_CENTS)
            : limit === 0n || (limit > 0n && limit < strike);
    assertValid("series terms", {
        kind: kind === SeriesKind.Call || kind === SeriesKind.Put,
        strikeCents: strike > 0n && strike <= MAX_PRICE_CENTS,
        limitCents: validLimit,
    });
}

const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SQRT_EXP = (SECP256K1_P + 1n) >> 2n;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
    let result = 1n;
    let b = base % mod;
    let e = exp;
    while (e > 0n) {
        if ((e & 1n) === 1n) result = (result * b) % mod;
        b = (b * b) % mod;
        e >>= 1n;
    }
    return result;
}

/** True iff `bytes` is a valid 32-byte BIP-340 x-only secp256k1 public key (`lift_x` succeeds). */
export function isValidXOnlyPubkey(bytes: Uint8Array): boolean {
    if (bytes.length !== 32) return false;
    let x = 0n;
    for (const byte of bytes) x = (x << 8n) | BigInt(byte);
    if (x === 0n || x >= SECP256K1_P) return false;
    const y2 = (modPow(x, 3n, SECP256K1_P) + 7n) % SECP256K1_P;
    const y = modPow(y2, SQRT_EXP, SECP256K1_P);
    return (y * y) % SECP256K1_P === y2;
}

export function assertValid(what: string, rules: Record<string, boolean>): void {
    const broken = Object.keys(rules).find((rule) => !rules[rule]);
    if (broken) throw new Error(`invalid ${what}: ${broken}`);
}
