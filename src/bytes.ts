import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

export function utf8(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

export function u64LE(value: bigint): Uint8Array {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, value, true);
    return out;
}

export function le(value: bigint, size: number): Uint8Array {
    return Uint8Array.from({ length: size }, (_, i) => Number((value >> BigInt(8 * i)) & 0xffn));
}

export function varBytes(bytes: Uint8Array): Uint8Array {
    const length =
        bytes.length < 0xfd
            ? Uint8Array.of(bytes.length)
            : Uint8Array.of(0xfd, ...le(BigInt(bytes.length), 2));
    return concat(length, bytes);
}

export function hashAll(parts: readonly Uint8Array[]): Uint8Array {
    const hash = sha256.create();
    for (const part of parts) hash.update(part);
    return hash.digest();
}

export function outpointBytes(coin: { txid: string; vout: number }): Uint8Array {
    const rawTxid = hex.decode(coin.txid);
    if (rawTxid.length !== 32) throw new Error("expected 32-byte hex txid");
    const out = new Uint8Array(36);
    out.set(Uint8Array.from(rawTxid).reverse(), 0);
    new DataView(out.buffer).setUint32(32, coin.vout, true);
    return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function distinctBytes(items: readonly Uint8Array[]): boolean {
    return new Set(items.map((k) => k.join())).size === items.length;
}
