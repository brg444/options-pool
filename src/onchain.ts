import {
    arkade,
    EmulatorPacket,
    Extension,
    OperatorKeyTweak,
    type ExtensionPacket,
    setArkPsbtField,
    Transaction,
    UnknownPacket,
    VtxoTaprootTree,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { RawWitness, SigHash } from "@scure/btc-signer";
import { DUST_SATS } from "./payoff";

export const STATE_PACKET_TYPE = 32;

/** A Bitcoin L1 UTXO (or VTXO) spent by a covenant function. */
export interface ShardCoin {
    txid: string;
    vout: number;
    value: bigint;
}

/** A foreign Bitcoin L1 UTXO funding collateral, purchase price, or miner fees. */
export interface ForeignL1Input {
    txid: string;
    vout: number;
    value: bigint;
    script: Uint8Array;
    /** Optional tapInternalKey for P2TR key-path signing. */
    tapInternalKey?: Uint8Array;
}

export interface TxOutput {
    script: Uint8Array;
    amount: bigint;
}

export interface CovenantInputSpec {
    contract: arkade.ArkadeContract;
    fn: string;
    args: arkade.ArkadeNestedValue[];
    coin: ShardCoin;
}

/**
 * Fluent L1 onchain spend builder targeting `arkd`'s `SubmitOnchainTx`.
 * Bridges multi-input covenant spends, foreign L1 funding/fee inputs, and Extension
 * state packets until `@arkade-os/sdk`'s `ArkadeTransactionBuilder.buildOnchain()`
 * supports them natively.
 */
export class OnchainSpend {
    private readonly foreignInputs: ForeignL1Input[] = [];
    private readonly extraOutputs: TxOutput[] = [];
    private changeScript?: Uint8Array;
    private feeSats = 0n;

    constructor(
        readonly client: arkade.Arkade,
        readonly covenantInputs: readonly CovenantInputSpec[],
        readonly baseOutputs: readonly TxOutput[],
        readonly extraPackets: readonly ExtensionPacket[] = [],
    ) {
        if (covenantInputs.length === 0) {
            throw new Error("onchain spend requires at least one covenant input");
        }
    }

    /** Attach foreign L1 inputs supplying purchase BTC, collateral, or miner fees. */
    fund(inputs: readonly ForeignL1Input[]): this {
        this.foreignInputs.push(...inputs);
        return this;
    }

    /** Append additional outputs after the covenant-constrained outputs. */
    to(script: Uint8Array, amount: bigint): this {
        this.extraOutputs.push({ script, amount });
        return this;
    }

    /** Destination for surplus sats (`inputs - outputs - fee`). */
    change(script: Uint8Array): this {
        this.changeScript = script;
        return this;
    }

    /** Bitcoin L1 miner fee in satoshis. */
    fee(sats: bigint): this {
        if (sats < 0n) throw new Error("fee cannot be negative");
        this.feeSats = sats;
        return this;
    }

    /** Assemble the unsigned Bitcoin L1 version-2 PSBT ready for foreign signing + `SubmitOnchainTx`. */
    build(): Transaction {
        const outputs: TxOutput[] = [...this.baseOutputs, ...this.extraOutputs];
        const totalIn =
            this.covenantInputs.reduce((sum, i) => sum + i.coin.value, 0n) +
            this.foreignInputs.reduce((sum, i) => sum + i.value, 0n);
        const totalOut = outputs.reduce((sum, o) => sum + o.amount, 0n);
        const surplus = totalIn - totalOut - this.feeSats;
        if (surplus < 0n) {
            throw new Error(
                `insufficient inputs: inputs=${totalIn} < outputs+fee=${totalOut + this.feeSats}`,
            );
        }
        if (surplus > 0n) {
            if (!this.changeScript) {
                throw new Error(`unassigned surplus of ${surplus} sats: call .change(script)`);
            }
            if (surplus <= DUST_SATS) {
                throw new Error(`change output ${surplus} sats is at or below dust`);
            }
            outputs.push({ script: this.changeScript, amount: surplus });
        }

        const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
        const emulatorEntries: { vin: number; script: Uint8Array; witness: Uint8Array }[] = [];

        this.covenantInputs.forEach(({ contract, fn: fnName, args, coin }, vin) => {
            const unlockFn = contract.unlock[fnName];
            if (!unlockFn) throw new Error(`unknown contract function: ${fnName}`);
            const unlocker = args.length > 0 ? unlockFn({ arkadeScript: [...args] }) : unlockFn();
            const leaf = unlocker.fn;
            if (!leaf.arkadeScript) {
                throw new Error(`contract function ${fnName} has no Arkade Script`);
            }
            const witnessRefs = leaf.def.arkadeScript?.witness ?? [];
            const stack = witnessRefs.map((ref) =>
                arkade.witnessRefToBytes(ref, unlocker.args.arkadeScript, contract.vtxoScript.args),
            );
            tx.addInput({
                txid: hex.decode(coin.txid),
                index: coin.vout,
                witnessUtxo: { script: contract.pkScript, amount: coin.value },
                tapLeafScript: [leaf.tapLeafScript],
                sighashType: SigHash.DEFAULT,
            });
            setArkPsbtField(tx, vin, VtxoTaprootTree, contract.tapTree);
            const tweaks = contract.vtxoScript.operatorKeyTweaks(leaf);
            if (tweaks.length > 0) setArkPsbtField(tx, vin, OperatorKeyTweak, tweaks);
            emulatorEntries.push({
                vin,
                script: leaf.arkadeScript,
                witness: RawWitness.encode(stack),
            });
        });

        for (const foreign of this.foreignInputs) {
            tx.addInput({
                txid: hex.decode(foreign.txid),
                index: foreign.vout,
                witnessUtxo: { script: foreign.script, amount: foreign.value },
                ...(foreign.tapInternalKey ? { tapInternalKey: foreign.tapInternalKey } : {}),
            });
        }

        for (const out of outputs) {
            tx.addOutput({ script: out.script, amount: out.amount });
        }

        const packets: ExtensionPacket[] = [
            EmulatorPacket.create(emulatorEntries),
            ...this.extraPackets,
        ];
        const ext = Extension.create(packets).txOut();
        tx.addOutput({ script: ext.script, amount: ext.amount });
        return tx;
    }

    /**
     * Build, optionally sign foreign L1 inputs with `signForeign`, and submit to `arkd`'s
     * `SubmitOnchainTx` (`cosignOnchainTx`) RPC.
     */
    async send(
        signForeign?: (psbt: Transaction) => Promise<Transaction> | Transaction,
    ): Promise<string> {
        const provider = (
            this.client as unknown as {
                arkProvider?: { cosignOnchainTx?: (psbtBase64: string) => Promise<string> };
            }
        ).arkProvider;
        if (!provider?.cosignOnchainTx) {
            throw new Error("Arkade client lacks arkProvider.cosignOnchainTx (SubmitOnchainTx)");
        }
        let psbt = this.build();
        if (signForeign) psbt = await signForeign(psbt);
        return provider.cosignOnchainTx(base64.encode(psbt.toPSBT()));
    }
}

/** Build the L1 outputs (`shardOutput` + `OP_RETURN` state packet) to mint a new shard UTXO. */
export function encodeShardMintOutputs(
    shardPkScript: Uint8Array,
    collateralSats: bigint,
    stateBytes: Uint8Array,
): TxOutput[] {
    const ext = Extension.create([new UnknownPacket(STATE_PACKET_TYPE, stateBytes)]).txOut();
    return [
        { script: shardPkScript, amount: collateralSats },
        { script: ext.script, amount: ext.amount },
    ];
}

export function statePacket(stateBytes: Uint8Array): UnknownPacket {
    return new UnknownPacket(STATE_PACKET_TYPE, stateBytes);
}
