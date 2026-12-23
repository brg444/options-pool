export const DUST_SATS = 330n;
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
 * Used to reject unpayable shards (e.g. tight capped calls / put spreads whose max payout never
 * clears the minimum payout threshold).
 */
export function maxLongPayoff(terms: SeriesPayoffTerms, qtySats: bigint): bigint {
    assertPayoffTerms(terms);
    const bestPrice =
        terms.kind === SeriesKind.Call
            ? terms.limitCents > 0n
                ? terms.limitCents
                : MAX_PRICE_CENTS
            : terms.limitCents > 0n
              ? terms.limitCents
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
 * minimumPayableSats`, optionally raised to satisfy a venue precision floor (`maxCutoffBps`,
 * e.g. `100` bps = cutoff is at most 1% of collateral). Throws if the series cannot pay at any
 * size `<= MAX_SATS`.
 */
export function minViableCollateralSats(
    terms: SeriesPayoffTerms,
    opts: {
        minimumPayableSats: bigint;
        protocolMinSats: bigint;
        /** Optional venue precision limit: `minimumPayableSats / Q <= maxCutoffBps / 10_000`. */
        maxCutoffBps?: bigint;
    },
): bigint {
    assertPayoffTerms(terms);
    const { minimumPayableSats: m, protocolMinSats, maxCutoffBps } = opts;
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
    } else if (limit > 0n) {
        const spread = strike - limit;
        floorQ = spread >= limit ? m : (m * limit + spread - 1n) / spread;
    } else {
        if (strike <= 1n) throw new Error("series has no payable downside");
        floorQ = m;
    }

    let minQ = floorQ > protocolMinSats ? floorQ : protocolMinSats;
    if (maxCutoffBps !== undefined) {
        const precisionFloor = (m * 10_000n + maxCutoffBps - 1n) / maxCutoffBps;
        if (precisionFloor > minQ) minQ = precisionFloor;
    }
    if (minQ > MAX_SATS || maxLongPayoff(terms, minQ) < m) {
        throw new Error("series cannot reach minimum payable payout within MAX_SATS");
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
    },
): LotAllocation[] {
    const minimumPayableSats = opts.rail === "l1" ? MIN_PAYOUT_SATS : MIN_VTXO_PAYOUT_SATS;
    const protocolMinSats = opts.rail === "l1" ? MIN_MINT_SATS : MIN_VTXO_MINT_SATS;
    const minViable = minViableCollateralSats(terms, {
        minimumPayableSats,
        protocolMinSats,
        maxCutoffBps: opts.maxCutoffBps,
    });
    const candidates = [
        ...(opts.lots ?? [
            STANDARD_LOTS_SATS.large,
            STANDARD_LOTS_SATS.standard,
            STANDARD_LOTS_SATS.small,
        ]),
    ]
        .filter((lot) => lot >= minViable && lot <= MAX_SATS)
        .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));

    assertValid("lot plan", {
        totalSats: totalSats >= minViable,
        viableLots: candidates.length > 0,
    });

    const plan: LotAllocation[] = [];
    let rem = totalSats;
    for (const lotSats of candidates) {
        if (rem < lotSats) continue;
        const count = Number(rem / lotSats);
        rem -= lotSats * BigInt(count);
        plan.push({ lotSats, count });
    }
    if (rem !== 0n) {
        throw new Error(
            `totalSats=${totalSats} cannot be partitioned into viable lots (${rem} sats remainder)`,
        );
    }
    return plan;
}

export interface RegroupingComparison {
    before: { longSats: bigint; shortSats: bigint; feeSats: bigint };
    after: { longSats: bigint; shortSats: bigint; feeSats: bigint };
    /** Positive means Long gains under the regrouped sizes; negative means Long loses. */
    longDeltaSats: bigint;
    /** Positive means Short gains under the regrouped sizes; negative means Short loses. */
    shortDeltaSats: bigint;
}

/**
 * Compare exact settlement payouts before and after a proposed `split` or `merge` at
 * `settlementCents`, so both owners can review any dust-cutoff or fee change before signing.
 */
export function compareShardRegrouping(
    terms: SeriesPayoffTerms,
    settlementCents: bigint,
    beforeShards: readonly bigint[],
    afterShards: readonly bigint[],
    opts: { rail: "vtxo" } | { rail: "l1"; feePerShardSats?: bigint },
): RegroupingComparison {
    const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);
    assertValid("regrouping comparison", {
        nonEmpty: beforeShards.length > 0 && afterShards.length > 0,
        conservesCollateral: sum(beforeShards) === sum(afterShards),
    });
    const evalAll = (shards: readonly bigint[]) => {
        let longSats = 0n;
        let shortSats = 0n;
        let feeSats = 0n;
        for (const q of shards) {
            if (opts.rail === "vtxo") {
                const s = settleVtxoPayouts(terms, settlementCents, q);
                longSats += s.longSats;
                shortSats += s.shortSats;
            } else {
                const s = settlePayouts(terms, settlementCents, q, opts.feePerShardSats ?? 0n);
                longSats += s.longSats;
                shortSats += s.shortSats;
                feeSats += s.feeSats;
            }
        }
        return { longSats, shortSats, feeSats };
    };
    const before = evalAll(beforeShards);
    const after = evalAll(afterShards);
    return {
        before,
        after,
        longDeltaSats: after.longSats - before.longSats,
        shortDeltaSats: after.shortSats - before.shortSats,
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
