import { decodeTapscript } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { OptionIntent, OptionVault, type Party } from "../src";
import {
    attacksOn,
    client,
    coinAt,
    OPERATOR_EXIT_DELAY,
    pay,
    run,
    STRANGER,
    TERMS,
    walletCoin,
} from "./helpers";

const DEADLINE = TERMS.expiry - 3_600n;
const OPEN = DEADLINE - 1n;
const VAULT = new OptionVault(client, TERMS);
const VAULT_SCRIPT = VAULT.contract.pkScript;

describe("OptionIntent", () => {
    describe("valid", () => {
        it("commits to the vault of its terms", () => {
            expect(intentOf("writer").contract.args["optionScript.program"]).toEqual(
                VAULT_SCRIPT.slice(2),
            );
        });

        const fixtures = [
            { user: "writer" as const, pubkey: TERMS.writerPk },
            { user: "holder" as const, pubkey: TERMS.holderPk },
        ];
        it.each(fixtures)("the $user alone exits its intent onchain", ({ user, pubkey }) => {
            const { leafScript } =
                intentOf(user).contract.vtxoScript.functionByName("unilateral") ?? {};
            expect(leafScript && decodeTapscript(leafScript)).toMatchObject({
                type: "csv-multisig",
                params: {
                    pubkeys: [pubkey],
                    timelock: { type: "seconds", value: OPERATOR_EXIT_DELAY },
                },
            });
        });
    });

    describe("invalid", () => {
        it("deadline at the expiry", () => {
            const intent = { user: "writer" as const, deadline: TERMS.expiry };
            expect(() => new OptionIntent(VAULT, intent)).toThrow("invalid intent terms: deadline");
        });
    });
});

describe("OptionIntent.fill", () => {
    describe("valid", () => {
        const fixtures = [
            { name: "writer locks the collateral", user: "writer" as const, locked: 50_000n },
            {
                name: "writer locks more than the collateral",
                user: "writer" as const,
                locked: 50_500n,
            },
            { name: "holder locks the premium", user: "holder" as const, locked: 1_200n },
            { name: "holder locks more than the premium", user: "holder" as const, locked: 2_000n },
        ];
        it.each(fixtures)("$name", async ({ user, locked }) => {
            const intent = intentOf(user);
            const spend = intent
                .fill(coinAt(intent.contract.pkScript, locked))
                .fund([walletCoin(60_000n)]);
            const [result] = await run(intent.contract, "fill", spend.change(STRANGER), OPEN);
            expect(result.valid, result.error).toBe(true);
        });
    });

    describe("invalid", () => {
        const premium = { what: "premium", to: TERMS.writerScript, sats: 1_200n };
        const funding = { what: "vault", to: VAULT_SCRIPT, sats: 50_000n };
        const change = { what: "change", to: TERMS.holderScript, sats: 800n };
        const honest = {
            writer: { locked: 50_000n, payments: [premium, funding] },
            holder: { locked: 2_000n, payments: [premium, funding, change] },
        };
        const attacks = (["writer", "holder"] as const).flatMap((user) =>
            attacksOn(honest[user].payments).map((attack) => ({ user, ...attack })),
        );
        it.each(attacks)("$user intent: $name", async ({ user, payments }) => {
            const intent = intentOf(user);
            const coin = coinAt(intent.contract.pkScript, honest[user].locked);
            const spend = intent.contract.functions
                .fill()
                .from(coin)
                .fund([walletCoin(60_000n)]);
            const [result] = await run(intent.contract, "fill", pay(spend, payments), OPEN);
            expect(result.valid).toBe(false);
        });

        it.each(["writer", "holder"] as const)("%s intent at the deadline", async (user) => {
            const intent = intentOf(user);
            const coin = coinAt(intent.contract.pkScript, honest[user].locked);
            const spend = intent
                .fill(coin)
                .fund([walletCoin(60_000n)])
                .change(STRANGER);
            const [result] = await run(intent.contract, "fill", spend, DEADLINE);
            expect(result.valid).toBe(false);
        });

        it("writer coin below the collateral", async () => {
            const intent = intentOf("writer");
            const spend = intent
                .fill(coinAt(intent.contract.pkScript, 49_000n))
                .fund([walletCoin(60_000n)]);
            const [result] = await run(intent.contract, "fill", spend.change(STRANGER), OPEN);
            expect(result.valid).toBe(false);
        });

        it("holder change at dust kept by the filler", async () => {
            const intent = intentOf("holder");
            const coin = coinAt(intent.contract.pkScript, TERMS.premiumSats + 330n);
            const spend = intent.contract.functions
                .fill()
                .from(coin)
                .fund([walletCoin(60_000n)]);
            const [result] = await run(
                intent.contract,
                "fill",
                pay(spend, [premium, funding]),
                OPEN,
            );
            expect(result.valid).toBe(false);
        });

        it("holder change at dust", () => {
            const intent = intentOf("holder");
            const coin = coinAt(intent.contract.pkScript, TERMS.premiumSats + 330n);
            expect(() => intent.fill(coin)).toThrow("more than dust");
        });

        it("two coins of one intent cannot share the outputs", async () => {
            const intent = intentOf("writer");
            const second = coinAt(intent.contract.pkScript, TERMS.collateralSats);
            const spend = intent
                .fill(coinAt(intent.contract.pkScript, TERMS.collateralSats))
                .from(second)
                .change(STRANGER);
            const [first, shared] = await run(intent.contract, "fill", spend, OPEN);
            expect(first.valid, first.error).toBe(true);
            expect(shared.valid).toBe(false);
        });
    });
});

describe("OptionIntent.cancel", () => {
    describe("valid", () => {
        const fixtures = [
            { user: "writer" as const, locked: 50_000n },
            { user: "holder" as const, locked: 1_200n },
        ];
        it.each(fixtures)("refunds the $user at the deadline", async ({ user, locked }) => {
            const intent = intentOf(user);
            const spend = intent.cancel(coinAt(intent.contract.pkScript, locked));
            const [result] = await run(intent.contract, "cancel", spend, DEADLINE);
            expect(result.valid, result.error).toBe(true);
        });
    });

    describe("invalid", () => {
        it("before the deadline", async () => {
            const intent = intentOf("writer");
            const spend = intent.cancel(coinAt(intent.contract.pkScript, 50_000n));
            const [result] = await run(intent.contract, "cancel", spend, OPEN);
            expect(result.valid).toBe(false);
        });

        const refunded = [{ what: "refund", to: TERMS.writerScript, sats: 50_000n }];
        it.each(attacksOn(refunded))("$name", async ({ payments }) => {
            const intent = intentOf("writer");
            const spend = intent.contract.functions
                .cancel()
                .from(coinAt(intent.contract.pkScript, 50_000n));
            const [result] = await run(intent.contract, "cancel", pay(spend, payments), DEADLINE);
            expect(result.valid).toBe(false);
        });

        it("two coins of one intent cannot share the refund", async () => {
            const intent = intentOf("writer");
            const second = coinAt(intent.contract.pkScript, 50_000n);
            const spend = intent.cancel(coinAt(intent.contract.pkScript, 50_000n)).from(second);
            const results = await run(intent.contract, "cancel", spend.change(STRANGER), DEADLINE);
            expect(results.map(({ valid }) => valid)).toEqual([false, false]);
        });
    });
});

function intentOf(user: Party) {
    return new OptionIntent(VAULT, { user, deadline: DEADLINE });
}
