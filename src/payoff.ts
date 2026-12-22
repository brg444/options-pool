export const DUST_SATS = 330n;
export const MIN_MINT_SATS = 10_000n;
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

/**
 * Exact minimum payouts enforced by `OptionShard.settle` for a shard of `lockedSats`
 * given `settlementCents` and `feeSats` (0 <= feeSats <= maxSettleFeeSats).
 */
export function settlePayouts(
    terms: SeriesPayoffTerms,
    settlementCents: bigint,
    lockedSats: bigint,
    feeSats = 0n,
): SettlementSplit {
    assertValid("settlement", {
        lockedSats: lockedSats >= MIN_MINT_SATS && lockedSats <= MAX_SATS,
        feeSats: feeSats >= 0n && feeSats < lockedSats - DUST_SATS,
    });
    const longOwed = longPayoff(terms, settlementCents, lockedSats);
    const shortOwed = lockedSats - longOwed;
    const longFee = (feeSats * longOwed) / lockedSats;
    const shortFee = feeSats - longFee;
    const longNet = longOwed - longFee;
    const shortNet = shortOwed - shortFee;
    const total = lockedSats - feeSats;
    if (longNet <= DUST_SATS) return { longSats: 0n, shortSats: total, feeSats };
    if (shortNet <= DUST_SATS) return { longSats: total, shortSats: 0n, feeSats };
    return { longSats: longNet, shortSats: shortNet, feeSats };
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

export function assertValid(what: string, rules: Record<string, boolean>): void {
    const broken = Object.keys(rules).find((rule) => !rules[rule]);
    if (broken) throw new Error(`invalid ${what}: ${broken}`);
}
