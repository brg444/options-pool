import { arkade, timelockToSequence } from "@arkade-os/sdk";
import artifact from "./artifacts/OptionVault.json";
import { centsOf, type DiaPrint } from "./fixing";
import {
    assertPayoffTerms,
    assertValid,
    DUST_SATS,
    holderPayoff,
    type PayoffTerms,
} from "./payoff";

type Builder = arkade.ArkadeTransactionBuilder;

export type Party = "writer" | "holder";

export interface OptionTerms extends PayoffTerms {
    premiumSats: bigint;
    /** Unix seconds. */
    expiry: bigint;
    writerPk: Uint8Array;
    holderPk: Uint8Array;
    writerScript: Uint8Array;
    holderScript: Uint8Array;
    oraclePk: Uint8Array;
    backupOraclePks: readonly [Uint8Array, Uint8Array];
    /** Recovers the vault onchain with the writer or the holder after `fallbackDelaySeconds`. */
    backupPk: Uint8Array;
    /** Seconds after expiry before an unsettled vault can be refunded. */
    voidAfterSeconds: bigint;
    /** Onchain delay before the writer and the holder can exit together. */
    finalExitDelaySeconds: bigint;
    /** Onchain delay before one party and `backupPk` can recover. */
    fallbackDelaySeconds: bigint;
}

export class OptionVault {
    readonly contract: arkade.ArkadeContract;

    constructor(
        client: arkade.Arkade,
        readonly terms: OptionTerms,
    ) {
        assertTerms(client, terms);
        const [oracleB, oracleC] = terms.backupOraclePks;
        const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
        this.contract = client.contract(program, {
            kind: BigInt(terms.kind),
            writerPk: terms.writerPk,
            holderPk: terms.holderPk,
            writerScript: scriptPubKey(terms.writerScript),
            holderScript: scriptPubKey(terms.holderScript),
            strikeCents: terms.strikeCents,
            limitCents: terms.limitCents,
            collateralSats: terms.collateralSats,
            premiumSats: terms.premiumSats,
            expiry: terms.expiry,
            oraclePk: terms.oraclePk,
            oracleB,
            oracleC,
            backupPk: terms.backupPk,
            voidAfterSeconds: terms.voidAfterSeconds,
            fallbackDelay: csvSequence(terms.fallbackDelaySeconds),
            finalExitDelay: csvSequence(terms.finalExitDelaySeconds),
        });
    }

    /** Settles with the primary oracle's signature over `fixingDigest(expiry, print)`. */
    settle(coin: arkade.Utxo, print: DiaPrint, oracleSignature: Uint8Array): Builder {
        const args = [...printArgs(print), oracleSignature];
        const builder = this.contract.functions.settle({ arkadeScript: args }).from(coin);
        return this.paySettlement(builder, coin, print);
    }

    /** Settles six hours after expiry with the signature of `backupOraclePks[backup]`. */
    settleWithBackup(
        coin: arkade.Utxo,
        print: DiaPrint,
        backup: 0 | 1,
        backupSignature: Uint8Array,
    ): Builder {
        const args = [...printArgs(print), BigInt(backup), backupSignature];
        const builder = this.contract.functions.settleWithBackup({ arkadeScript: args }).from(coin);
        return this.paySettlement(builder, coin, print);
    }

    /** Voids an unsettled vault: the premium returns to the holder, the rest to the writer. */
    refund(coin: arkade.Utxo): Builder {
        const { premiumSats } = this.terms;
        const builder = this.contract.functions.refund().from(coin);
        return this.pay(builder, premiumSats, BigInt(coin.value) - premiumSats, "holder");
    }

    private paySettlement(builder: Builder, coin: arkade.Utxo, print: DiaPrint): Builder {
        const locked = BigInt(coin.value);
        const owed = holderPayoff(this.terms, centsOf(print.price));
        const holder = owed > locked ? locked : owed;
        const onDust = holder <= DUST_SATS ? "writer" : "holder";
        return this.pay(builder, holder, locked - holder, onDust);
    }

    private pay(builder: Builder, holder: bigint, writer: bigint, onDust: Party): Builder {
        const payouts: [Party, bigint][] =
            holder <= DUST_SATS || writer <= DUST_SATS
                ? [[onDust, holder + writer]]
                : [
                      ["holder", holder],
                      ["writer", writer],
                  ];
        for (const [party, sats] of payouts) builder.to(this.terms[`${party}Script`], sats);
        return builder;
    }
}

export function scriptPubKey(script: Uint8Array) {
    if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) {
        throw new Error("expected a P2TR output script");
    }
    return { program: script.slice(2), version: 1n };
}

function printArgs(print: DiaPrint) {
    return [
        print.price,
        print.time,
        print.nonce,
        print.intentExpiry,
        BigInt(print.key),
        print.signature,
    ];
}

function assertTerms(client: arkade.Arkade, terms: OptionTerms): void {
    assertPayoffTerms(terms);
    const operatorDelay = client.operatorExitDelay;
    const parties = [terms.writerPk, terms.holderPk];
    assertValid("option terms", {
        premiumSats: terms.premiumSats > DUST_SATS && terms.premiumSats < terms.collateralSats,
        expiry: terms.expiry > 1_800n && terms.expiry % 300n === 0n,
        voidAfterSeconds: terms.voidAfterSeconds >= 604_800n,
        finalExitDelaySeconds:
            operatorDelay !== undefined && terms.finalExitDelaySeconds >= operatorDelay,
        fallbackDelaySeconds: terms.fallbackDelaySeconds > terms.finalExitDelaySeconds,
        oraclePk: distinct([...parties, terms.oraclePk]),
        backupOraclePks: distinct([...parties, terms.oraclePk, ...terms.backupOraclePks]),
        backupPk: distinct([...parties, terms.backupPk]),
    });
}

function distinct(keys: Uint8Array[]): boolean {
    return new Set(keys.map((key) => key.join())).size === keys.length;
}

function csvSequence(seconds: bigint): bigint {
    return BigInt(timelockToSequence({ type: "seconds", value: seconds }));
}
