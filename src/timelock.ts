import { timelockToSequence } from "@arkade-os/sdk";

/**
 * Confirmations a deposit, or either shard of a two-shard spend, must have, as the BIP68 sequence
 * both contracts require. The network refuses younger inputs, so the operator never records them.
 */
export const CONFIRMATIONS = 2;

export function csvSequence(seconds: bigint): bigint {
    return BigInt(timelockToSequence({ type: "seconds", value: seconds }));
}
