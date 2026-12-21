import { decodeTapscript } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
    centsOf,
    fixingDigest,
    holderPayoff,
    OptionKind,
    type OptionTerms,
    OptionVault,
} from "../src";
import {
    attacksOn,
    client,
    coinAt,
    keyPair,
    OPERATOR_EXIT_DELAY,
    ORACLES,
    DIA_PRINTS,
    pay,
    run,
    STRANGER,
    TERMS,
    walletCoin,
} from "./helpers";

const [{ expiry, print }, other] = DIA_PRINTS;
const FIXING = centsOf(print.price);
const SETTLE_AT = expiry + 60n;
const BACKUP_AT = expiry + 21_600n;
const VOID_AT = expiry + TERMS.voidAfterSeconds;

describe("OptionVault", () => {
    describe("valid", () => {
        const { writerPk, holderPk, backupPk } = TERMS;
        const fixtures = [
            { exit: "unilateral", pubkeys: [writerPk, holderPk], seconds: 108_032n },
            { exit: "recoverWithWriter", pubkeys: [writerPk, backupPk], seconds: 2_591_744n },
            { exit: "recoverWithHolder", pubkeys: [holderPk, backupPk], seconds: 2_591_744n },
        ];
        it.each(fixtures)("$exit needs two keys and its delay onchain", ({ exit, ...leaf }) => {
            const { leafScript } =
                new OptionVault(client, TERMS).contract.vtxoScript.functionByName(exit) ?? {};
            expect(leafScript && decodeTapscript(leafScript)).toMatchObject({
                type: "csv-multisig",
                params: {
                    pubkeys: leaf.pubkeys,
                    timelock: { type: "seconds", value: leaf.seconds },
                },
            });
        });
    });

    describe("invalid", () => {
        const fixtures: { name: string; change: Partial<OptionTerms>; rejects: string }[] = [
            { name: "zero strike", change: { strikeCents: 0n }, rejects: "strikeCents" },
            {
                name: "strike above the price cap",
                change: { strikeCents: 1_000_000_001n },
                rejects: "strikeCents",
            },
            {
                name: "collateral above the cap",
                change: { collateralSats: 1_000_000_001n },
                rejects: "collateralSats",
            },
            {
                name: "strangle call strike below the put strike",
                change: { kind: OptionKind.Strangle, limitCents: 4_999_999n },
                rejects: "limitCents",
            },
            {
                name: "collateral at dust",
                change: { collateralSats: 330n },
                rejects: "collateralSats",
            },
            { name: "limit on a covered call", change: { limitCents: 1n }, rejects: "limitCents" },
            {
                name: "put spread limit above the strike",
                change: { kind: OptionKind.PutSpread, limitCents: 5_000_001n },
                rejects: "limitCents",
            },
            {
                name: "call spread limit below the strike",
                change: { kind: OptionKind.CallSpread, limitCents: 4_999_999n },
                rejects: "limitCents",
            },
            { name: "unknown kind", change: { kind: 8 as OptionKind }, rejects: "kind" },
            { name: "premium at dust", change: { premiumSats: 330n }, rejects: "premiumSats" },
            {
                name: "premium at the collateral",
                change: { premiumSats: 50_000n },
                rejects: "premiumSats",
            },
            { name: "expiry off the grid", change: { expiry: expiry + 1n }, rejects: "expiry" },
            { name: "expiry at 1800", change: { expiry: 1_800n }, rejects: "expiry" },
            {
                name: "void delay under a week",
                change: { voidAfterSeconds: 604_799n },
                rejects: "voidAfterSeconds",
            },
            {
                name: "exit delay under the operator's",
                change: { finalExitDelaySeconds: OPERATOR_EXIT_DELAY - 512n },
                rejects: "finalExitDelaySeconds",
            },
            {
                name: "fallback delay at the exit delay",
                change: { fallbackDelaySeconds: TERMS.finalExitDelaySeconds },
                rejects: "fallbackDelaySeconds",
            },
            {
                name: "writer is an oracle",
                change: { writerPk: TERMS.oraclePk },
                rejects: "oraclePk",
            },
            {
                name: "a backup oracle is the primary oracle",
                change: { backupOraclePks: [TERMS.oraclePk, TERMS.backupOraclePks[1]] },
                rejects: "backupOraclePks",
            },
            {
                name: "holder is the backup key",
                change: { holderPk: TERMS.backupPk },
                rejects: "backupPk",
            },
        ];
        it.each(fixtures)("$name", ({ change, rejects }) => {
            expect(() => new OptionVault(client, { ...TERMS, ...change })).toThrow(
                `invalid option terms: ${rejects}`,
            );
        });
    });
});

describe("OptionVault.settle", () => {
    describe("valid", () => {
        const fixtures: { name: string; change?: Partial<OptionTerms>; locked?: bigint }[] = [
            { name: "in the money pays both parties" },
            { name: "out of the money pays the writer alone", change: { strikeCents: FIXING } },
            {
                name: "a payoff of the whole collateral pays the holder alone",
                change: { kind: OptionKind.LimitedPut, strikeCents: 20_000_000n },
            },
            {
                name: "a holder payout at dust folds into the writer",
                change: { strikeCents: FIXING - 35_000n },
            },
            { name: "an overfunded vault returns the surplus to the writer", locked: 60_000n },
        ];
        it.each(fixtures)("$name", async ({ change, locked }) => {
            const { vault, coin } = fund(change, locked);
            const spend = vault.settle(coin, print, sign(0));
            const [result] = await run(vault.contract, "settle", spend, SETTLE_AT);
            expect(result.valid, result.error).toBe(true);
        });

        it("accepts the second pinned DIA key", async () => {
            const { vault, coin } = fund({ expiry: other.expiry });
            const signature = sign(0, other.print, other.expiry);
            const spend = vault.settle(coin, other.print, signature);
            const [result] = await run(vault.contract, "settle", spend, other.expiry + 60n);
            expect(result.valid, result.error).toBe(true);
        });

        it("pays what the contract computes for every kind on random terms", {
            timeout: 60_000,
        }, async () => {
            const random = seeded(7);
            const between = (low: bigint, high: bigint) => low + (random() % (high - low + 1n));
            for (let round = 0; round < 160; round++) {
                const kind = Number(random() % 8n) as OptionKind;
                const strikeCents = between(2_000_000n, 9_000_000n);
                const limitCents =
                    kind === OptionKind.CoveredCall || kind === OptionKind.LimitedPut
                        ? 0n
                        : kind === OptionKind.PutSpread || kind === OptionKind.CappedInversePut
                          ? between(1_000_000n, strikeCents - 1n)
                          : between(strikeCents + 1n, 12_000_000n);
                const collateralSats = between(400n, 1_000_000_000n);
                const change = { kind, strikeCents, limitCents, collateralSats };
                const { vault, coin } = fund(change, collateralSats + (random() % 3n) * 500n);
                const spend = vault.settle(coin, print, sign(0));
                const [result] = await run(vault.contract, "settle", spend, SETTLE_AT);
                expect(result.valid, `${result.error} with ${Object.values(change)}`).toBe(true);
            }
        });
    });

    describe("invalid", () => {
        const stranger = keyPair(99).secret;
        const fixtures = [
            { name: "before the fixing window closes", at: SETTLE_AT - 1n },
            { name: "signed by a backup oracle", signature: sign(1) },
            {
                name: "signed by a stranger",
                signature: schnorr.sign(fixingDigest(expiry, print), stranger),
            },
            { name: "DIA price changed", used: { ...print, price: print.price + 1n } },
            { name: "DIA print timed before the expiry", used: other.print },
            {
                name: "DIA print timed after the fixing window",
                change: { expiry: other.expiry },
                signature: sign(0, print, other.expiry),
            },
            { name: "wrong DIA key", used: { ...print, key: 1 as const } },
            { name: "underfunded vault", locked: 49_999n },
        ];
        it.each(fixtures)("$name", async ({ at, signature, used, locked, change }) => {
            const { vault, coin } = fund(change, locked);
            const spend = vault.settle(coin, used ?? print, signature ?? sign(0, used));
            const [result] = await run(vault.contract, "settle", spend, at ?? SETTLE_AT);
            expect(result.valid).toBe(false);
        });

        const owed = holderPayoff(TERMS, FIXING);
        const wholeToHolder = { kind: OptionKind.LimitedPut, strikeCents: 20_000_000n };
        const shapes = [
            { shape: "both paid", change: {}, payments: [holder(owed), writer(50_000n - owed)] },
            { shape: "writer alone", change: { strikeCents: FIXING }, payments: [writer(50_000n)] },
            { shape: "holder alone", change: wholeToHolder, payments: [holder(50_000n)] },
        ];
        const attacks = shapes.flatMap(({ shape, change, payments }) =>
            attacksOn(payments).map((attack) => ({ shape, change, ...attack })),
        );
        it.each(attacks)("$shape: $name", async ({ change, payments }) => {
            const { vault, coin } = fund(change);
            const { price, time, nonce, intentExpiry, key, signature } = print;
            const args = [price, time, nonce, intentExpiry, BigInt(key), signature, sign(0)];
            const spend = vault.contract.functions.settle({ arkadeScript: args }).from(coin);
            const [result] = await run(vault.contract, "settle", pay(spend, payments), SETTLE_AT);
            expect(result.valid).toBe(false);
        });

        it("a second input", async () => {
            const { vault, coin } = fund();
            const spend = vault.settle(coin, print, sign(0)).fund([walletCoin(10_000n)]);
            const [result] = await run(vault.contract, "settle", spend.change(STRANGER), SETTLE_AT);
            expect(result.valid).toBe(false);
        });
    });
});

describe("OptionVault.settleWithBackup", () => {
    describe("valid", () => {
        it.each([0, 1] as const)("backup oracle %i six hours after expiry", async (backup) => {
            const { vault, coin } = fund();
            const spend = vault.settleWithBackup(coin, print, backup, sign(backup + 1));
            const [result] = await run(vault.contract, "settleWithBackup", spend, BACKUP_AT);
            expect(result.valid, result.error).toBe(true);
        });
    });

    describe("invalid", () => {
        const fixtures = [
            { name: "before six hours", at: BACKUP_AT - 1n, oracle: 1 },
            { name: "signed by the primary oracle", at: BACKUP_AT, oracle: 0 },
            { name: "signed by the other backup", at: BACKUP_AT, oracle: 2 },
        ];
        it.each(fixtures)("$name", async ({ at, oracle }) => {
            const { vault, coin } = fund();
            const spend = vault.settleWithBackup(coin, print, 0, sign(oracle));
            const [result] = await run(vault.contract, "settleWithBackup", spend, at);
            expect(result.valid).toBe(false);
        });

        it("a second input", async () => {
            const { vault, coin } = fund();
            const spend = vault
                .settleWithBackup(coin, print, 0, sign(1))
                .fund([walletCoin(10_000n)]);
            const [result] = await run(
                vault.contract,
                "settleWithBackup",
                spend.change(STRANGER),
                BACKUP_AT,
            );
            expect(result.valid).toBe(false);
        });
    });
});

describe("OptionVault.refund", () => {
    describe("valid", () => {
        const fixtures = [
            { name: "premium to the holder, the rest to the writer", locked: 50_000n },
            { name: "writer share at dust folds into the holder", locked: 1_530n },
        ];
        it.each(fixtures)("$name", async ({ locked }) => {
            const { vault, coin } = fund({}, locked);
            const [result] = await run(vault.contract, "refund", vault.refund(coin), VOID_AT);
            expect(result.valid, result.error).toBe(true);
        });
    });

    describe("invalid", () => {
        const fixtures = [
            { name: "before the void delay", at: VOID_AT - 1n, locked: 50_000n },
            { name: "vault coin below the premium", at: VOID_AT, locked: 1_000n },
        ];
        it.each(fixtures)("$name", async ({ at, locked }) => {
            const { vault, coin } = fund({}, locked);
            const [result] = await run(vault.contract, "refund", vault.refund(coin), at);
            expect(result.valid).toBe(false);
        });

        const shapes = [
            { shape: "both paid", locked: 50_000n, payments: [holder(1_200n), writer(48_800n)] },
            { shape: "holder alone", locked: 1_530n, payments: [holder(1_530n)] },
        ];
        const attacks = shapes.flatMap(({ shape, locked, payments }) =>
            attacksOn(payments).map((attack) => ({ shape, locked, ...attack })),
        );
        it.each(attacks)("$shape: $name", async ({ locked, payments }) => {
            const { vault, coin } = fund({}, locked);
            const spend = pay(vault.contract.functions.refund().from(coin), payments);
            const [result] = await run(vault.contract, "refund", spend, VOID_AT);
            expect(result.valid).toBe(false);
        });

        it("two coins of one vault cannot share the outputs", async () => {
            const { vault, coin } = fund();
            const second = coinAt(vault.contract.pkScript, TERMS.collateralSats);
            const spend = vault.refund(coin).from(second).to(STRANGER, TERMS.collateralSats);
            const [first, shared] = await run(vault.contract, "refund", spend, VOID_AT);
            expect(first.valid, first.error).toBe(true);
            expect(shared.valid).toBe(false);
        });
    });
});

function fund(change: Partial<OptionTerms> = {}, locked?: bigint) {
    const terms = { ...TERMS, ...change };
    const vault = new OptionVault(client, terms);
    return { vault, coin: coinAt(vault.contract.pkScript, locked ?? terms.collateralSats) };
}

function holder(sats: bigint) {
    return { what: "holder", to: TERMS.holderScript, sats };
}

function writer(sats: bigint) {
    return { what: "writer", to: TERMS.writerScript, sats };
}

function sign(oracle: number, signed = print, at = expiry): Uint8Array {
    return schnorr.sign(fixingDigest(at, signed), ORACLES[oracle].secret);
}

function seeded(seed: number): () => bigint {
    let state = BigInt(seed);
    return () => {
        state = (state * 6_364_136_223_846_793_005n + 1_442_695_040_888_963_407n) % 2n ** 64n;
        return state >> 20n;
    };
}
