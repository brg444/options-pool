import type { arkade } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, distinctBytes, u64LE, utf8 } from "./bytes";
import type { TxOutput } from "./onchain";
import {
    assertPayoffTerms,
    assertValid,
    isValidXOnlyPubkey,
    type SeriesPayoffTerms,
} from "./payoff";
import { assertCsvDelay } from "./timelock";

export type Side = "long" | "short";

/** The 128-byte state committed in Extension packet 32 for each live shard UTXO / VTXO. */
export interface ShardState {
    longPk: Uint8Array;
    longProgram: Uint8Array;
    shortPk: Uint8Array;
    shortProgram: Uint8Array;
}

export interface BaseShardTerms extends SeriesPayoffTerms {
    /** Unix seconds aligned to the 5-minute DIA grid. */
    expiry: bigint;
    /** Three distinct BIP-340 fixing oracle pubkeys (2-of-3 quorum; 3-of-3 fallback). */
    oraclePks: readonly [Uint8Array, Uint8Array, Uint8Array];
    /** Two distinct emergency recovery guardian pubkeys (2-of-2 CSV sweep). */
    backupPks: readonly [Uint8Array, Uint8Array];
    /** CSV delay (seconds, multiple of 512, >= operator exit delay) before guardian sweep. */
    emergencyDelaySeconds: bigint;
}

export const SHARD_STATE_SIZE = 128;

export function encodeShardState(state: ShardState): Uint8Array {
    assertValid("shard state", {
        longPk: state.longPk.length === 32,
        longProgram: state.longProgram.length === 32,
        shortPk: state.shortPk.length === 32,
        shortProgram: state.shortProgram.length === 32,
    });
    const out = new Uint8Array(SHARD_STATE_SIZE);
    out.set(state.longPk, 0);
    out.set(state.longProgram, 32);
    out.set(state.shortPk, 64);
    out.set(state.shortProgram, 96);
    return out;
}

export function decodeShardState(bytes: Uint8Array): ShardState {
    if (bytes.length !== SHARD_STATE_SIZE) {
        throw new Error(
            `invalid shard state length: expected ${SHARD_STATE_SIZE}, got ${bytes.length}`,
        );
    }
    return {
        longPk: bytes.slice(0, 32),
        longProgram: bytes.slice(32, 64),
        shortPk: bytes.slice(64, 96),
        shortProgram: bytes.slice(96, 128),
    };
}

export function p2trScript(program: Uint8Array): Uint8Array {
    if (program.length !== 32) throw new Error("expected 32-byte P2TR program");
    return Uint8Array.from([0x51, 0x20, ...program]);
}

export function scriptProgram(script: Uint8Array): Uint8Array {
    if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) {
        throw new Error("expected a P2TR output script");
    }
    return script.slice(2);
}

export function spkArg(script: Uint8Array): { program: Uint8Array; version: bigint } {
    return { program: scriptProgram(script), version: 1n };
}

export function scriptBytes(script: Uint8Array): Uint8Array {
    return Uint8Array.from([1, ...scriptProgram(script)]);
}

export function nextOwnerState(
    state: ShardState,
    side: Side,
    newPk: Uint8Array,
    newProgram: Uint8Array,
): ShardState {
    return side === "long"
        ? { ...state, longPk: newPk, longProgram: newProgram }
        : { ...state, shortPk: newPk, shortProgram: newProgram };
}

export function pairOutputs(
    longSats: bigint,
    longScript: Uint8Array,
    shortSats: bigint,
    shortScript: Uint8Array,
): TxOutput[] {
    const out: TxOutput[] = [];
    if (longSats > 0n) out.push({ script: longScript, amount: longSats });
    if (shortSats > 0n) out.push({ script: shortScript, amount: shortSats });
    return out;
}

export function assertBaseShardTerms(
    label: string,
    client: arkade.Arkade,
    terms: BaseShardTerms,
    extraChecks: Record<string, boolean> = {},
): void {
    assertPayoffTerms(terms);
    const operatorDelay = client.operatorExitDelay;
    const allKeys = [...terms.oraclePks, ...terms.backupPks];
    assertValid(label, {
        expiry: terms.expiry > 1_800n && terms.expiry % 300n === 0n,
        oraclePks: terms.oraclePks.every(isValidXOnlyPubkey) && distinctBytes(terms.oraclePks),
        backupPks: terms.backupPks.every(isValidXOnlyPubkey) && distinctBytes(terms.backupPks),
        distinctRoles: distinctBytes(allKeys),
        emergencyDelaySeconds:
            operatorDelay !== undefined && terms.emergencyDelaySeconds >= operatorDelay,
        ...extraChecks,
    });
    assertCsvDelay(terms.emergencyDelaySeconds);
}

/** Shared BIP-340 preimage builders for both L1 (`os/*`) and VTXO (`os-vtxo/*`) shard digests. */
export function buildShardDigestHelpers<Coin>(
    shardPkScript: Uint8Array,
    tags: {
        transfer: string;
        sell: string;
        split: string;
        merge: string;
        burn: string;
        netBurn: string;
        refresh?: string;
    },
    resolveOutpoint: (coin: Coin, fnName: string) => Uint8Array,
) {
    const shard = scriptBytes(shardPkScript);
    const sideByte = (side: Side) => Uint8Array.of(side === "long" ? 0 : 1);

    const pairDigest = (
        tag: string,
        fnName: string,
        coins: readonly Coin[],
        lo: bigint,
        ls: Uint8Array,
        so: bigint,
        ss: Uint8Array,
        deadline: bigint,
    ) =>
        sha256(
            concat(
                utf8(tag),
                shard,
                ...coins.map((c) => resolveOutpoint(c, fnName)),
                u64LE(lo),
                sha256(scriptBytes(ls)),
                u64LE(so),
                sha256(scriptBytes(ss)),
                u64LE(deadline),
            ),
        );

    return {
        transfer: (coin: Coin, side: Side, newPk: Uint8Array, newProgram: Uint8Array) =>
            sha256(
                concat(
                    utf8(tags.transfer),
                    shard,
                    resolveOutpoint(coin, "transfer"),
                    sideByte(side),
                    newPk,
                    newProgram,
                ),
            ),
        sell: (
            coin: Coin,
            side: Side,
            minSats: bigint,
            sellerScript: Uint8Array,
            deadline: bigint,
        ) =>
            sha256(
                concat(
                    utf8(tags.sell),
                    shard,
                    resolveOutpoint(coin, "transfer"),
                    sideByte(side),
                    u64LE(minSats),
                    scriptBytes(sellerScript),
                    u64LE(deadline),
                ),
            ),
        split: (coin: Coin, splitSats: bigint, deadline: bigint) =>
            sha256(
                concat(
                    utf8(tags.split),
                    shard,
                    resolveOutpoint(coin, "split"),
                    u64LE(splitSats),
                    u64LE(deadline),
                ),
            ),
        merge: (coin0: Coin, coin1: Coin, deadline: bigint) =>
            sha256(
                concat(
                    utf8(tags.merge),
                    shard,
                    resolveOutpoint(coin0, "merge"),
                    resolveOutpoint(coin1, "merge"),
                    u64LE(deadline),
                ),
            ),
        burn: (
            coin: Coin,
            lo: bigint,
            ls: Uint8Array,
            so: bigint,
            ss: Uint8Array,
            deadline: bigint,
        ) => pairDigest(tags.burn, "burn", [coin], lo, ls, so, ss, deadline),
        netBurn: (
            coin0: Coin,
            coin1: Coin,
            lo: bigint,
            ls: Uint8Array,
            so: bigint,
            ss: Uint8Array,
            deadline: bigint,
        ) => pairDigest(tags.netBurn, "netBurn", [coin0, coin1], lo, ls, so, ss, deadline),
        refresh: (coin: Coin, side: Side) => {
            if (!tags.refresh) throw new Error("refresh digest not supported on this rail");
            return sha256(
                concat(utf8(tags.refresh), shard, resolveOutpoint(coin, "refresh"), sideByte(side)),
            );
        },
    };
}
