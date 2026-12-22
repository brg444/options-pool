import { describe, expect, it } from "vitest";
import { longPayoff, SeriesKind, settlePayouts, shortPayoff } from "../src";

describe("SeriesPayoffs", () => {
    it("enforces multi-holder floor-both-sides solvency across Call and Put kinds", () => {
        const cases = [
            { kind: SeriesKind.Call, strikeCents: 5_000_000n, limitCents: 0n },
            { kind: SeriesKind.Call, strikeCents: 5_000_000n, limitCents: 8_000_000n },
            { kind: SeriesKind.Put, strikeCents: 5_000_000n, limitCents: 0n },
            { kind: SeriesKind.Put, strikeCents: 5_000_000n, limitCents: 2_500_000n },
        ];
        const prices = [
            1_000_000n,
            2_500_000n,
            3_750_000n,
            5_000_000n,
            6_500_000n,
            8_000_000n,
            12_000_000n,
        ];
        const splits: [bigint, bigint][] = [
            [10_000n, 90_000n],
            [33_333n, 66_667n],
            [1n, 999_999n],
        ];
        for (const terms of cases) {
            for (const st of prices) {
                for (const [q1, q2] of splits) {
                    const total = q1 + q2;
                    const l1 = longPayoff(terms, st, q1);
                    const l2 = longPayoff(terms, st, q2);
                    const lAll = longPayoff(terms, st, total);
                    const s1 = shortPayoff(terms, st, q1);
                    const s2 = shortPayoff(terms, st, q2);
                    const sAll = shortPayoff(terms, st, total);
                    expect(l1 + l2).toBeLessThanOrEqual(lAll);
                    expect(s1 + s2).toBeLessThanOrEqual(sAll);
                    expect(lAll + sAll).toBeLessThanOrEqual(total);
                }
            }
        }
    });

    it("computes proportional settlePayouts with dust folding", () => {
        const call = { kind: SeriesKind.Call, strikeCents: 5_000_000n, limitCents: 0n };
        const itm = settlePayouts(call, 10_000_000n, 100_000n, 500n);
        expect(itm.longSats + itm.shortSats + itm.feeSats).toBe(100_000n);
        expect(itm.longSats).toBe(49_750n);
        expect(itm.shortSats).toBe(49_750n);

        const otm = settlePayouts(call, 4_000_000n, 100_000n, 500n);
        expect(otm).toEqual({ longSats: 0n, shortSats: 99_500n, feeSats: 500n });
    });
});
