export const DUST_SATS = 330n;
/** Smallest owed amount `settle` pays out. Still above dust after the largest fee share. */
export const MIN_PAYOUT_SATS = 350n;
export const MIN_MINT_SATS = 100_000n;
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
