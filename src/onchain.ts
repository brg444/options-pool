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
import { sha256 } from "@noble/hashes/sha2.js";
import { base64, hex } from "@scure/base";
import { RawWitness, SigHash } from "@scure/btc-signer";
import type { FundingInput } from "./funding";
import { DUST_SATS } from "./payoff";
import { CONFIRMATIONS } from "./timelock";

export const STATE_PACKET_TYPE = 32;
/** Pay-to-Anchor (P2A) fee-bumping output script (`OP_1 OP_PUSHBYTES_2 4e73`). */
export const ANCHOR_SCRIPT = Uint8Array.from([0x51, 0x02, 0x4e, 0x73]);
/** Standard non-dust value for a P2A anchor output. */
export const ANCHOR_SATS = 240n;

/** Input sequence without a relative timelock. */
const NO_WAIT = 0xfffffffe;

/** A Bitcoin L1 UTXO (or VTXO) spent by a covenant function. */
export interface ShardCoin {
    txid: string;
    vout: number;
    value: bigint;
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
 * Bridges multi-input covenant spends, a `FundingCoin` paying price and fees, and Extension
 * state packets until `@arkade-os/sdk`'s `ArkadeTransactionBuilder.buildOnchain()`
 * supports them natively.
 */
export class OnchainSpend {
    private funding?: FundingInput;
    private confirmedShard?: boolean;
    private txVersion: 2 | 3 = 2;
    private anchorEnabled = true;
    private readonly extraOutputs: TxOutput[] = [];
    private changeScript?: Uint8Array;
    private feeSats = 0n;

    constructor(
        readonly client: arkade.Arkade,
        readonly covenantInputs: readonly CovenantInputSpec[],
        readonly baseOutputs: readonly TxOutput[],
        readonly extraPackets: readonly ExtensionPacket[] = [],
        readonly reservedScripts: readonly Uint8Array[] = [],
    ) {}

    /**
     * Pay the purchase price or miner fee from one `FundingCoin` deposit. The shard then waits for
     * `CONFIRMATIONS` as well, unless `requireConfirmedShard(false)` is called.
     */
    fund(funding: FundingInput): this {
        if (this.funding) throw new Error("a shard spend takes one funding deposit");
        this.funding = funding;
        return this;
    }

    /**
     * Whether the shard needs `CONFIRMATIONS`. If a mint is double-spent, so is every spend built
     * on it, and a deposit used in one stays locked until the guardians sweep it. Pass `false`
     * only after checking that the shard descends from a confirmed mint.
     */
    requireConfirmedShard(required: boolean): this {
        this.confirmedShard = required;
        return this;
    }

    /** Transaction version: 2 for regular spends, 3 (TRUC) for settlements. */
    version(v: 2 | 3): this {
        this.txVersion = v;
        return this;
    }

    /** Include the 240-sat P2A anchor directly after base outputs (enabled by default). */
    anchor(enabled = true): this {
        this.anchorEnabled = enabled;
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

    /** Assemble the Bitcoin L1 PSBT for `SubmitOnchainTx`, with the deposit owner's signature. */
    build(): Transaction {
        if (!this.funding) return this.assemble();
        const { contract, sign } = this.funding;
        const leaf = contract.vtxoScript.functionByName("spend");
        if (!leaf) throw new Error("funding contract has no spend function");
        const unsigned = this.assemble();
        const digest = arkadeSighash(unsigned, this.covenantInputs.length, leaf.leafScript);
        return this.assemble(sign(digest, unsigned));
    }

    /** Without `fundingSig` every witness is left out, as the Arkade sighash commits to it. */
    private assemble(fundingSig?: Uint8Array): Transaction {
        const inputs: CovenantInputSpec[] = [...this.covenantInputs];
        if (this.funding) {
            const { contract, coin } = this.funding;
            inputs.push({ contract, fn: "spend", args: [fundingSig ?? new Uint8Array(64)], coin });
        }
        if (inputs.length === 0) throw new Error("onchain spend requires a covenant input");
        const masked = this.funding !== undefined && fundingSig === undefined;
        const anchorOutputs: TxOutput[] = this.anchorEnabled
            ? [{ script: ANCHOR_SCRIPT, amount: ANCHOR_SATS }]
            : [];
        const outputs: TxOutput[] = [...this.baseOutputs, ...anchorOutputs, ...this.extraOutputs];
        const totalIn = inputs.reduce((sum, i) => sum + i.coin.value, 0n);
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

        // A plain payment there has no state or owner packet, so nobody could spend it.
        const own = new Set([
            ...inputs.map(({ contract }) => hex.encode(contract.pkScript)),
            ...this.reservedScripts.map((script) => hex.encode(script)),
            ...(this.anchorEnabled ? [hex.encode(ANCHOR_SCRIPT)] : []),
        ]);
        for (const { script } of outputs.slice(this.baseOutputs.length + anchorOutputs.length)) {
            if (own.has(hex.encode(script))) throw new Error("output pays a contract address");
        }

        const shards = this.covenantInputs.length;
        const shardWaits = (this.confirmedShard ?? this.funding !== undefined) || shards > 1;
        const tx = new Transaction({ version: this.txVersion, allowUnknownOutputs: true });
        const emulatorEntries: { vin: number; script: Uint8Array; witness?: Uint8Array }[] = [];

        inputs.forEach(({ contract, fn: fnName, args, coin }, vin) => {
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
                sequence: vin >= shards || shardWaits ? CONFIRMATIONS : NO_WAIT,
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
                ...(masked ? {} : { witness: RawWitness.encode(stack) }),
            });
        });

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

    /** Build and submit to `arkd`'s `SubmitOnchainTx` (`cosignOnchainTx`) RPC. */
    async send(): Promise<string> {
        const provider = (
            this.client as unknown as {
                arkProvider?: { cosignOnchainTx?: (psbtBase64: string) => Promise<string> };
            }
        ).arkProvider;
        if (!provider?.cosignOnchainTx) {
            throw new Error("Arkade client lacks arkProvider.cosignOnchainTx (SubmitOnchainTx)");
        }
        return provider.cosignOnchainTx(base64.encode(this.build().toPSBT()));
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

/**
 * The digest `checkSig` verifies inside an Arkade Script: BIP342's SIGHASH_DEFAULT message over
 * the transaction with every Emulator packet witness removed, under Arkade's own tag.
 */
export function arkadeSighash(
    masked: Transaction,
    vin: number,
    leafScript: Uint8Array,
): Uint8Array {
    const prevouts: Uint8Array[] = [];
    const amounts: Uint8Array[] = [];
    const scripts: Uint8Array[] = [];
    const sequences: Uint8Array[] = [];
    for (let i = 0; i < masked.inputsLength; i++) {
        const { txid, index, sequence, witnessUtxo } = masked.getInput(i);
        if (!txid || index === undefined || sequence === undefined || !witnessUtxo) {
            throw new Error(`incomplete input ${i}`);
        }
        prevouts.push(Uint8Array.from(txid).reverse(), le(BigInt(index), 4));
        amounts.push(le(witnessUtxo.amount, 8));
        scripts.push(varBytes(witnessUtxo.script));
        sequences.push(le(BigInt(sequence), 4));
    }
    const outputs: Uint8Array[] = [];
    for (let i = 0; i < masked.outputsLength; i++) {
        const { amount, script } = masked.getOutput(i);
        if (amount === undefined || !script) throw new Error(`incomplete output ${i}`);
        outputs.push(le(amount, 8), varBytes(script));
    }
    const tag = sha256(new TextEncoder().encode("ArkadeTapSighash"));
    const leafTag = sha256(new TextEncoder().encode("TapLeaf"));
    const leafHash = hashAll([leafTag, leafTag, Uint8Array.of(0xc0), varBytes(leafScript)]);
    return hashAll([
        tag,
        tag,
        Uint8Array.of(0, SigHash.DEFAULT),
        le(BigInt(masked.version), 4),
        le(BigInt(masked.lockTime), 4),
        hashAll(prevouts),
        hashAll(amounts),
        hashAll(scripts),
        hashAll(sequences),
        hashAll(outputs),
        Uint8Array.of(2),
        le(BigInt(vin), 4),
        leafHash,
        Uint8Array.of(0),
        le(0xffffffffn, 4),
    ]);
}

function hashAll(parts: readonly Uint8Array[]): Uint8Array {
    const hash = sha256.create();
    for (const part of parts) hash.update(part);
    return hash.digest();
}

function le(n: bigint, size: number): Uint8Array {
    return Uint8Array.from({ length: size }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));
}

function varBytes(bytes: Uint8Array): Uint8Array {
    const length =
        bytes.length < 0xfd
            ? Uint8Array.of(bytes.length)
            : Uint8Array.of(0xfd, ...le(BigInt(bytes.length), 2));
    return Uint8Array.from([...length, ...bytes]);
}
