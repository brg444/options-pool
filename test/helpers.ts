import {
    type ArkTxInput,
    arkade,
    CSVMultisigTapscript,
    DefaultVtxo,
    EmulatorPacket,
    Extension,
    type OperatorInfo,
    Transaction,
} from "@arkade-os/sdk";
import { type ExecuteResult, execute } from "@arkade-os/vm";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer";
import { vi } from "vitest";
import { type DiaPrint, OptionKind, type OptionTerms } from "../src";

export const OPERATOR_EXIT_DELAY = 2_048n;
export const ORACLES = [keyPair(10), keyPair(11), keyPair(12)];
export const STRANGER = p2tr(keyPair(30).publicKey);

export const DIA_PRINTS: { expiry: bigint; print: DiaPrint }[] = [
    {
        expiry: 1_796_310_900n,
        print: {
            price: 52_950_249_541_040_475_209_728n,
            time: 1_796_310_958n,
            nonce: 1_795_165_907_483_585_562n,
            intentExpiry: 1_796_314_558n,
            key: 0,
            signature: hex.decode(
                "ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020",
            ),
        },
    },
    {
        expiry: 1_795_593_000n,
        print: {
            price: 58_728_258_984_125_017_358_336n,
            time: 1_795_593_002n,
            nonce: 1_793_790_301_274_586_439n,
            intentExpiry: 1_795_596_602n,
            key: 1,
            signature: hex.decode(
                "7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280",
            ),
        },
    },
];

export const TERMS: OptionTerms = {
    kind: OptionKind.CoveredCall,
    strikeCents: 5_000_000n,
    limitCents: 0n,
    collateralSats: 50_000n,
    premiumSats: 1_200n,
    expiry: DIA_PRINTS[0].expiry,
    writerPk: keyPair(2).publicKey,
    holderPk: keyPair(3).publicKey,
    writerScript: p2tr(keyPair(4).publicKey),
    holderScript: p2tr(keyPair(5).publicKey),
    oraclePk: ORACLES[0].publicKey,
    backupOraclePks: [ORACLES[1].publicKey, ORACLES[2].publicKey],
    backupPk: keyPair(13).publicKey,
    voidAfterSeconds: 604_800n,
    finalExitDelaySeconds: 108_032n,
    fallbackDelaySeconds: 2_591_744n,
};

const OPERATOR = keyPair(1);
const sources = new Map<string, Transaction>();

export const client = await arkade.Arkade.connect({
    arkade: {
        getInfo: async () =>
            ({
                signerPubkey: `02${hex.encode(OPERATOR.publicKey)}`,
                checkpointTapscript: hex.encode(
                    CSVMultisigTapscript.encode({
                        timelock: { type: "seconds", value: 86_016n },
                        pubkeys: [OPERATOR.publicKey],
                    }).script,
                ),
                network: "regtest",
                unilateralExitDelay: OPERATOR_EXIT_DELAY,
            }) as OperatorInfo,
    },
    indexer: {
        getVtxos: async () => ({ vtxos: [] }),
        getVirtualTxs: async (txids) => ({
            txs: txids.flatMap((txid) => {
                const source = sources.get(txid);
                return source ? [base64.encode(source.toPSBT())] : [];
            }),
        }),
    },
});

export interface Payment {
    what: string;
    to: Uint8Array;
    sats: bigint;
}

export function attacksOn(payments: Payment[]) {
    return payments.flatMap(({ what }, target) => [
        {
            name: `${what} underpaid`,
            payments: payments.map((p, i) => (i === target ? { ...p, sats: p.sats - 1n } : p)),
        },
        {
            name: `${what} paid to a stranger`,
            payments: payments.map((p, i) => (i === target ? { ...p, to: STRANGER } : p)),
        },
    ]);
}

export function pay(builder: arkade.ArkadeTransactionBuilder, payments: Payment[]) {
    for (const { to, sats } of payments) builder.to(to, sats);
    return builder.change(STRANGER);
}

export function keyPair(seed: number) {
    const secret = new Uint8Array(32).fill(seed);
    return { secret, publicKey: schnorr.getPublicKey(secret) };
}

export function p2tr(outputKey: Uint8Array): Uint8Array {
    return Uint8Array.from([0x51, 0x20, ...outputKey]);
}

export function coinAt(script: Uint8Array, sats: bigint): arkade.Utxo {
    const source = new Transaction({ version: 3 });
    source.addInput({ txid: new Uint8Array(32).fill(sources.size + 1), index: 0 });
    source.addOutput({ script, amount: sats });
    sources.set(source.id, source);
    return { txid: source.id, vout: 0, value: Number(sats) };
}

export function walletCoin(sats: bigint): ArkTxInput {
    const script = new DefaultVtxo.Script({
        pubKey: keyPair(20).publicKey,
        serverPubKey: OPERATOR.publicKey,
        csvTimelock: { type: "seconds", value: OPERATOR_EXIT_DELAY },
    });
    return {
        ...coinAt(script.pkScript, sats),
        tapLeafScript: script.forfeit(),
        tapTree: script.encode(),
    };
}

export async function run(
    contract: arkade.ArkadeContract,
    fn: string,
    builder: arkade.ArkadeTransactionBuilder,
    now: bigint,
): Promise<ExecuteResult[]> {
    const { arkTx, checkpoints } = await builder.build();
    const leaf = contract.vtxoScript.functionByName(fn);
    const packet = Extension.fromTx(arkTx).getPacketByType(EmulatorPacket.PACKET_TYPE);
    if (!leaf || !packet) throw new Error(`no Arkade Script for ${fn}`);
    const prevouts = checkpoints.map((checkpoint) => {
        const source = sources.get(hex.encode(checkpoint.getInput(0).txid ?? new Uint8Array()));
        const coin = source?.getOutput(0);
        if (!source || !coin?.script || coin.amount === undefined) throw new Error("unknown coin");
        return {
            amount: coin.amount,
            script: hex.encode(coin.script),
            arkTx: hex.encode(source.unsignedTx),
        };
    });
    const entries = EmulatorPacket.fromBytes(packet.serialize()).entries;
    // @arkade-os/vm takes the operator's time from the system clock.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Number(now) * 1000);
    try {
        const results: ExecuteResult[] = [];
        for (const entry of entries.sort((a, b) => a.vin - b.vin)) {
            results.push(
                await execute({
                    script: hex.encode(entry.script),
                    leaf: hex.encode(leaf.leafScript),
                    stack: RawWitness.decode(entry.witness ?? Uint8Array.of(0)).map(hex.encode),
                    tx: hex.encode(arkTx.unsignedTx),
                    inputIndex: entry.vin,
                    prevouts,
                }),
            );
        }
        return results;
    } finally {
        vi.useRealTimers();
    }
}
