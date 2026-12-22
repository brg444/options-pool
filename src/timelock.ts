import { type arkade, timelockToSequence } from "@arkade-os/sdk";

/**
 * Confirmations a deposit, or either shard of a two-shard spend, must have, as the BIP68 sequence
 * both contracts require. The network refuses younger inputs, so the operator never records them.
 */
export const CONFIRMATIONS = 2;

/** BIP68 time-based relative locktime granularity (512 seconds per unit). */
export const CSV_GRANULARITY_SECONDS = 512n;
/** Maximum 16-bit BIP68 relative locktime units (65,535 * 512s = 33,553,920s). */
export const MAX_CSV_UNITS = 65_535n;
export const MAX_CSV_SECONDS = MAX_CSV_UNITS * CSV_GRANULARITY_SECONDS;

export function assertCsvDelay(seconds: bigint): void {
    if (seconds < CSV_GRANULARITY_SECONDS || seconds % CSV_GRANULARITY_SECONDS !== 0n) {
        throw new Error(
            `invalid emergencyDelaySeconds: ${seconds} must be a positive multiple of 512 seconds`,
        );
    }
    if (seconds > MAX_CSV_SECONDS) {
        throw new Error(
            `invalid emergencyDelaySeconds: ${seconds} exceeds BIP68 maximum (${MAX_CSV_SECONDS} seconds / 65,535 units)`,
        );
    }
}

export function csvSequence(seconds: bigint): bigint {
    assertCsvDelay(seconds);
    return BigInt(timelockToSequence({ type: "seconds", value: seconds }));
}

/**
 * Read `boardingExitDelay` directly from the operator's `/v1/info`. Refuses if missing or
 * non-positive rather than ever assuming a default.
 */
export async function readBoardingExitDelay(client: arkade.Arkade): Promise<bigint> {
    const getInfo = (
        client as unknown as {
            arkProvider?: { getInfo?: () => Promise<{ boardingExitDelay?: unknown }> };
        }
    ).arkProvider?.getInfo;
    if (!getInfo) {
        throw new Error("operator provider lacks getInfo(): cannot read boardingExitDelay");
    }
    const info = await getInfo.call((client as unknown as { arkProvider: unknown }).arkProvider);
    const delay = info?.boardingExitDelay;
    if (typeof delay !== "bigint" || delay <= 0n) {
        throw new Error("operator did not report boardingExitDelay");
    }
    return delay;
}

export function assertBoardingDelay(
    emergencyDelaySeconds: bigint,
    boardingExitDelay: bigint,
): void {
    assertCsvDelay(emergencyDelaySeconds);
    if (emergencyDelaySeconds < boardingExitDelay) {
        throw new Error(
            `invalid emergencyDelaySeconds: ${emergencyDelaySeconds} is shorter than operator boardingExitDelay (${boardingExitDelay})`,
        );
    }
}
