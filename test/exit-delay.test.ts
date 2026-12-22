import { arkade, CSVMultisigTapscript, type OperatorInfo } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { FundingCoin, OptionShard } from "../src";
import { keyPair, TERMS } from "./helpers";

const OPERATOR = keyPair(1);
const BOARDING_90D = 7_776_256n; // 90 days rounded up to a 512s multiple
const UNILATERAL_1D = 86_528n;

async function mockClient(boardingExitDelay?: bigint) {
    return arkade.Arkade.connect({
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
                    unilateralExitDelay: UNILATERAL_1D,
                    ...(boardingExitDelay !== undefined ? { boardingExitDelay } : {}),
                }) as OperatorInfo,
        },
    });
}

describe("Step 2: boardingExitDelay and BIP68 CSV encoding checks", () => {
    it("OptionShard.create and FundingCoin.create accept emergencyDelaySeconds >= boardingExitDelay", async () => {
        const c = await mockClient(BOARDING_90D);
        const terms = { ...TERMS, emergencyDelaySeconds: BOARDING_90D };
        const shard = await OptionShard.create(c, terms);
        const funding = await FundingCoin.create(c, terms);
        expect(shard.contract.pkScript).toHaveLength(34);
        expect(funding.contract.pkScript).toHaveLength(34);
    });

    it("refuses emergencyDelaySeconds shorter than boardingExitDelay even when above unilateralExitDelay", async () => {
        const c = await mockClient(BOARDING_90D);
        const shortTerms = { ...TERMS, emergencyDelaySeconds: 2_591_744n }; // 30d > 1d unilateral, < 90d boarding
        await expect(OptionShard.create(c, shortTerms)).rejects.toThrow("boardingExitDelay");
        await expect(FundingCoin.create(c, shortTerms)).rejects.toThrow("boardingExitDelay");
    });

    it("refuses when the operator does not report boardingExitDelay (never assumes a default)", async () => {
        const missing = await mockClient(undefined);
        const zero = await mockClient(0n);
        const terms = { ...TERMS, emergencyDelaySeconds: BOARDING_90D };
        await expect(OptionShard.create(missing, terms)).rejects.toThrow("boardingExitDelay");
        await expect(FundingCoin.create(missing, terms)).rejects.toThrow("boardingExitDelay");
        await expect(OptionShard.create(zero, terms)).rejects.toThrow("boardingExitDelay");
        await expect(FundingCoin.create(zero, terms)).rejects.toThrow("boardingExitDelay");
    });

    it("refuses delays Bitcoin BIP68 cannot encode (not a multiple of 512s, <= 0, or > 65,535 units)", async () => {
        const c = await mockClient(512n);
        const maxValid = 65_535n * 512n;
        const tooLarge = 65_536n * 512n;

        // Exact max encodable delay (65,535 * 512s) succeeds.
        await expect(
            OptionShard.create(c, { ...TERMS, emergencyDelaySeconds: maxValid }),
        ).resolves.toBeInstanceOf(OptionShard);
        await expect(
            FundingCoin.create(c, { ...TERMS, emergencyDelaySeconds: maxValid }),
        ).resolves.toBeInstanceOf(FundingCoin);

        for (const badDelay of [0n, -512n, 513n, 1_000n, BOARDING_90D + 1n, tooLarge]) {
            expect(
                () => new OptionShard(c, { ...TERMS, emergencyDelaySeconds: badDelay }),
            ).toThrow();
            expect(
                () => new FundingCoin(c, { ...TERMS, emergencyDelaySeconds: badDelay }),
            ).toThrow();
            await expect(
                OptionShard.create(c, { ...TERMS, emergencyDelaySeconds: badDelay }),
            ).rejects.toThrow();
            await expect(
                FundingCoin.create(c, { ...TERMS, emergencyDelaySeconds: badDelay }),
            ).rejects.toThrow();
        }
    });
});
