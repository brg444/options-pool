export const DUST_SATS = 330n;
const MAX_SATS = 1_000_000_000n;
const MAX_PRICE_CENTS = 1_000_000_000n;

export const OptionKind = {
    CoveredCall: 0,
    LimitedPut: 1,
    PutSpread: 2,
    CallSpread: 3,
    CappedInversePut: 4,
    UsdFlatCallSpread: 5,
    Strangle: 6,
    CappedCall: 7,
} as const;
export type OptionKind = (typeof OptionKind)[keyof typeof OptionKind];

export interface PayoffTerms {
    kind: OptionKind;
    strikeCents: bigint;
    /** Floor, cap or second strike. Zero for a covered call or limited put. */
    limitCents: bigint;
    collateralSats: bigint;
}

/** Sats the holder is owed at a fixing of `settlementCents`. */
export function holderPayoff(terms: PayoffTerms, settlementCents: bigint): bigint {
    assertPayoffTerms(terms);
    const { kind, strikeCents: strike, limitCents: limit, collateralSats: collateral } = terms;
    const st = settlementCents;
    assertValid("fixing", { settlementCents: st > 0n && st <= MAX_PRICE_CENTS });
    const min = (a: bigint, b: bigint) => (a < b ? a : b);
    switch (kind) {
        case OptionKind.CoveredCall:
            return st > strike ? (collateral * (st - strike)) / st : 0n;
        case OptionKind.LimitedPut:
            return st < strike ? min(collateral, (collateral * (strike - st)) / st) : 0n;
        case OptionKind.PutSpread:
            if (st <= limit) return collateral;
            return st < strike ? (collateral * (strike - st)) / (strike - limit) : 0n;
        case OptionKind.CallSpread:
            if (st >= limit) return collateral;
            return st > strike ? (collateral * (st - strike)) / (limit - strike) : 0n;
        case OptionKind.CappedInversePut: {
            if (st <= limit) return collateral;
            const notional = (collateral * limit) / (strike - limit);
            return st < strike ? min(collateral, (notional * (strike - st)) / st) : 0n;
        }
        case OptionKind.UsdFlatCallSpread: {
            const notional = (collateral * limit) / (limit - strike);
            const gain = (notional * (min(st, limit) - strike)) / st;
            return st > strike ? min(collateral, gain) : 0n;
        }
        case OptionKind.Strangle:
            if (st < strike) return min(collateral, (collateral * (strike - st)) / st);
            return st > limit ? (collateral * (st - limit)) / st : 0n;
        case OptionKind.CappedCall:
            return st > strike ? (collateral * (min(st, limit) - strike)) / st : 0n;
    }
}

export function assertPayoffTerms(terms: PayoffTerms): void {
    const { kind, strikeCents: strike, limitCents: limit, collateralSats: collateral } = terms;
    const below = limit > 0n && limit < strike;
    const above = limit > strike && limit <= MAX_PRICE_CENTS;
    const limitFits: Record<OptionKind, boolean> = {
        [OptionKind.CoveredCall]: limit === 0n,
        [OptionKind.LimitedPut]: limit === 0n,
        [OptionKind.PutSpread]: below,
        [OptionKind.CallSpread]: above,
        [OptionKind.CappedInversePut]: below,
        [OptionKind.UsdFlatCallSpread]: above,
        [OptionKind.Strangle]: limit >= strike && limit <= MAX_PRICE_CENTS,
        [OptionKind.CappedCall]: above,
    };
    assertValid("option terms", {
        kind: kind in limitFits,
        strikeCents: strike > 0n && strike <= MAX_PRICE_CENTS,
        limitCents: limitFits[kind],
        collateralSats: collateral > DUST_SATS && collateral <= MAX_SATS,
    });
}

export function assertValid(what: string, rules: Record<string, boolean>): void {
    const broken = Object.keys(rules).find((rule) => !rules[rule]);
    if (broken) throw new Error(`invalid ${what}: ${broken}`);
}
