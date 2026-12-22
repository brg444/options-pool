import {
    arkade,
    CSVMultisigTapscript,
    EmulatorPacket,
    Extension,
    type OperatorInfo,
    Transaction,
    UnknownPacket,
} from "@arkade-os/sdk";
import { type ExecuteResult, execute } from "@arkade-os/vm";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer";
import { vi } from "vitest";
import {
    type DiaPrint,
    encodeShardState,
    FundingCoin,
    type FundingInput,
    type OnchainSpend,
    p2trScript,
    SeriesKind,
    type ShardCoin,
    type ShardState,
    type ShardTerms,
    STATE_PACKET_TYPE,
} from "../src";

export const OPERATOR_EXIT_DELAY = 2_048n;
export const ORACLES = [keyPair(10), keyPair(11), keyPair(12)] as const;
export const BACKUPS = [keyPair(13), keyPair(14)] as const;
export const STRANGER = p2trScript(keyPair(30).publicKey);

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

export const TERMS: ShardTerms = {
    kind: SeriesKind.Call,
    strikeCents: 5_000_000n,
    limitCents: 0n,
    expiry: DIA_PRINTS[0].expiry,
    oraclePks: [ORACLES[0].publicKey, ORACLES[1].publicKey, ORACLES[2].publicKey],
    backupPks: [BACKUPS[0].publicKey, BACKUPS[1].publicKey],
    maxSettleFeeSats: 500n,
    emergencyDelaySeconds: 2_591_744n,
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

export const FUNDING = new FundingCoin(client, TERMS);

const FUNDING_SCRIPT = hex.encode(
    FUNDING.contract.vtxoScript.functionByName("spend")?.arkadeScript ?? new Uint8Array(),
);

export function keyPair(seed: number) {
    const secret = new Uint8Array(32).fill(seed);
    return { secret, publicKey: schnorr.getPublicKey(secret) };
}

/** Register a synthetic L1 mint tx holding one `OptionShard` output + packet 32 state. */
export function mintShardCoin(shardScript: Uint8Array, sats: bigint, state: ShardState): ShardCoin {
    const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill((sources.size % 250) + 1), index: sources.size });
    tx.addOutput({ script: shardScript, amount: sats });
    const ext = Extension.create([
        new UnknownPacket(STATE_PACKET_TYPE, encodeShardState(state)),
    ]).txOut();
    tx.addOutput({ script: ext.script, amount: ext.amount });
    sources.set(tx.id, tx);
    return { txid: tx.id, vout: 0, value: sats };
}

/** Register a synthetic `FundingCoin` deposit paying purchase price or miner fees. */
export function deposit(sats: bigint, seed = 20, funding = FUNDING): FundingInput {
    const owner = keyPair(seed);
    const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill((sources.size % 250) + 1), index: sources.size });
    for (const out of funding.depositOutputs(sats, owner.publicKey)) tx.addOutput(out);
    sources.set(tx.id, tx);
    return funding.input({ txid: tx.id, vout: 0, value: sats }, (digest) =>
        schnorr.sign(digest, owner.secret),
    );
}

/** Register a synthetic output of an ordinary wallet. */
export function walletCoin(sats: bigint) {
    const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill((sources.size % 250) + 1), index: sources.size });
    tx.addOutput({ script: p2trScript(keyPair(20).publicKey), amount: sats });
    sources.set(tx.id, tx);
    return { txid: hex.decode(tx.id), index: 0 };
}

/** Record an executed spend tx so its child outputs can be spent in subsequent VM steps. */
export function recordTx(tx: Transaction): void {
    sources.set(tx.id, tx);
}

/** Execute every covenant input of an `OnchainSpend` (or raw `Transaction`) in `@arkade-os/vm`. */
export async function runOnchain(
    spendOrTx: OnchainSpend | Transaction,
    contract: arkade.ArkadeContract,
    fnNames: string | readonly string[],
    now: bigint,
): Promise<ExecuteResult[]> {
    const tx = spendOrTx instanceof Transaction ? spendOrTx : spendOrTx.build();
    const packet = Extension.fromTx(tx).getPacketByType(EmulatorPacket.PACKET_TYPE);
    if (!packet) throw new Error("missing EmulatorPacket on transaction");

    const prevouts: { amount: bigint; script: string; arkTx: string }[] = [];
    for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        const parentTxid = hex.encode(inp.txid ?? new Uint8Array());
        const source = sources.get(parentTxid);
        const out = source?.getOutput(inp.index ?? 0);
        if (!source || !out?.script || out.amount === undefined) {
            throw new Error(`unknown prevout ${parentTxid}:${inp.index}`);
        }
        prevouts.push({
            amount: out.amount,
            script: hex.encode(out.script),
            arkTx: hex.encode(source.unsignedTx),
        });
    }

    const entries = EmulatorPacket.fromBytes(packet.serialize()).entries.sort(
        (a, b) => a.vin - b.vin,
    );
    const names = typeof fnNames === "string" ? entries.map(() => fnNames) : fnNames;

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Number(now) * 1000);
    try {
        const results: ExecuteResult[] = [];
        for (const [idx, entry] of entries.entries()) {
            const isFunding = hex.encode(entry.script) === FUNDING_SCRIPT;
            const leaf = isFunding
                ? FUNDING.contract.vtxoScript.functionByName("spend")
                : contract.vtxoScript.functionByName(names[idx]!);
            if (!leaf) throw new Error(`unknown function leaf ${names[idx]}`);
            const result = await execute({
                script: hex.encode(entry.script),
                leaf: hex.encode(leaf.leafScript),
                stack: RawWitness.decode(entry.witness ?? Uint8Array.of(0)).map(hex.encode),
                tx: hex.encode(tx.unsignedTx),
                inputIndex: entry.vin,
                prevouts,
            });
            // Deposits are part of the setup: only shard inputs are under test.
            if (!isFunding) results.push(result);
            else if (!result.valid) throw new Error(`deposit refused: ${result.error}`);
        }
        return results;
    } finally {
        vi.useRealTimers();
    }
}

/** Execute every covenant input of an offchain `ArkadeTransactionBuilder` (with checkpoints) in `@arkade-os/vm`. */
export async function runOffchain(
    contract: arkade.ArkadeContract,
    fnNames: string | readonly string[],
    builtOrBuilder:
        | arkade.ArkadeTransactionBuilder
        | { arkTx: Transaction; checkpoints: Transaction[] },
    now: bigint,
): Promise<ExecuteResult[]> {
    const { arkTx, checkpoints } =
        "build" in builtOrBuilder ? await builtOrBuilder.build() : builtOrBuilder;
    const packet = Extension.fromTx(arkTx).getPacketByType(EmulatorPacket.PACKET_TYPE);
    if (!packet) throw new Error("missing EmulatorPacket on arkTx");

    const prevouts = checkpoints.map((checkpoint) => {
        const inp = checkpoint.getInput(0);
        const parentTxid = hex.encode(inp.txid ?? new Uint8Array());
        const source = sources.get(parentTxid);
        const coin = source?.getOutput(inp.index ?? 0);
        if (!source || !coin?.script || coin.amount === undefined) {
            throw new Error(`unknown offchain prevout ${parentTxid}:${inp.index}`);
        }
        return {
            amount: coin.amount,
            script: hex.encode(coin.script),
            arkTx: hex.encode(source.unsignedTx),
        };
    });

    const entries = EmulatorPacket.fromBytes(packet.serialize()).entries.sort(
        (a, b) => a.vin - b.vin,
    );
    const names = typeof fnNames === "string" ? entries.map(() => fnNames) : fnNames;

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Number(now) * 1000);
    try {
        const results: ExecuteResult[] = [];
        for (const [idx, entry] of entries.entries()) {
            const leaf = contract.vtxoScript.functionByName(names[idx]!);
            if (!leaf) throw new Error(`unknown function leaf ${names[idx]}`);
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
