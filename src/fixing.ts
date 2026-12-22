import { sha256 } from "@noble/hashes/sha2.js";

/** A DIA OracleUpdate for BTC/USD, as its EIP-712 signature covers it. */
export interface DiaPrint {
    /** USD with 18 decimals. */
    price: bigint;
    /** Unix seconds. */
    time: bigint;
    nonce: bigint;
    intentExpiry: bigint;
    /** Which of the two DIA keys pinned in `contracts/lib/dia_csfs.ark` signed. */
    key: 0 | 1;
    /** 64 bytes, `r || s`. */
    signature: Uint8Array;
}

/** One fixing oracle's BIP-340 signature in the 2-of-3 quorum (`oracle: 0 | 1 | 2`). */
export interface QuorumSignature {
    oracle: 0 | 1 | 2;
    signature: Uint8Array;
}

const CENT = 10n ** 16n;

/** The price a shard settles at: `price` rounded half up to USD cents. */
export function centsOf(price: bigint): bigint {
    return (price + CENT / 2n) / CENT;
}

/** The message an oracle signs with BIP-340 to publish the fixing of `expiry`. */
export function fixingDigest(expiry: bigint, print: DiaPrint): Uint8Array {
    const tag = new TextEncoder().encode("BTCUSD-FIXfix");
    const message = new Uint8Array(tag.length + 24);
    message.set(tag);
    const numbers = new DataView(message.buffer, tag.length);
    [expiry, centsOf(print.price), print.time].forEach((number, i) => {
        numbers.setBigUint64(8 * i, number, true);
    });
    return sha256(message);
}
