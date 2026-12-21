import { arkade } from "@arkade-os/sdk";
import artifact from "./artifacts/OptionIntent.json";
import { DUST_SATS } from "./payoff";
import { type OptionVault, type Party, scriptPubKey } from "./vault";

type Builder = arkade.ArkadeTransactionBuilder;

export interface IntentTerms {
    /** Who locks funds in the intent: the writer its collateral, or the holder its premium. */
    user: Party;
    /** Unix seconds. The intent fills before it and refunds from it. */
    deadline: bigint;
}

export class OptionIntent {
    readonly contract: arkade.ArkadeContract;

    constructor(
        readonly vault: OptionVault,
        readonly terms: IntentTerms,
    ) {
        const { user, deadline } = terms;
        const option = vault.terms;
        if (deadline >= option.expiry) throw new Error("invalid intent terms: deadline");
        const solver = user === "writer" ? "holder" : "writer";
        const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
        this.contract = vault.contract.client.contract(program, {
            userPk: option[`${user}Pk`],
            userScript: scriptPubKey(option[`${user}Script`]),
            solverScript: scriptPubKey(option[`${solver}Script`]),
            optionScript: scriptPubKey(vault.contract.pkScript),
            payoutScript: scriptPubKey(option[`${user}Script`]),
            side: user === "writer" ? 0n : 1n,
            fundingMode: 0n,
            collateralSats: option.collateralSats,
            premiumSats: option.premiumSats,
            payoutAmount: 0n,
            deadline,
        });
    }

    /**
     * Fills the intent into its vault. The filler adds its own coins with `fund()` and `change()`:
     * the premium for a writer intent, the collateral for a holder intent.
     */
    fill(coin: arkade.Utxo): Builder {
        const { collateralSats, premiumSats, writerScript, holderScript } = this.vault.terms;
        const vault = this.vault.contract.pkScript;
        const locked = BigInt(coin.value);
        const builder = this.contract.functions.fill().from(coin);
        if (this.terms.user === "writer") {
            const paid = premiumSats + locked - collateralSats;
            return builder.to(writerScript, paid).to(vault, collateralSats);
        }
        const change = locked - premiumSats;
        if (change > 0n && change <= DUST_SATS) {
            throw new Error(
                "a holder intent fills with the premium, or the premium plus more than dust",
            );
        }
        builder.to(writerScript, premiumSats).to(vault, collateralSats);
        return change > 0n ? builder.to(holderScript, change) : builder;
    }

    /** Refunds the unfilled intent to its user, from the deadline on. */
    cancel(coin: arkade.Utxo): Builder {
        const userScript = this.vault.terms[`${this.terms.user}Script`];
        return this.contract.functions.cancel().from(coin).to(userScript, BigInt(coin.value));
    }
}
