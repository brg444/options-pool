import { getArkPsbtFields, OperatorKeyTweak, VtxoTaprootTree } from "@arkade-os/sdk";
import { SigHash } from "@scure/btc-signer";
import { describe, expect, it } from "vitest";
import { OptionShard, type ShardState } from "../src";
import { client, keyPair, mintShardCoin, TERMS } from "./helpers";

const [ALICE, BOB] = [keyPair(2).publicKey, keyPair(3).publicKey];
const state: ShardState = {
    longPk: ALICE,
    longProgram: ALICE,
    shortPk: BOB,
    shortProgram: BOB,
};

describe("OnchainSpend.build", () => {
    it("sets every PSBT field arkd's SubmitOnchainTx reads on each covenant input", () => {
        const shard = new OptionShard(client, TERMS);
        const coins = [1, 2].map(() => mintShardCoin(shard.contract.pkScript, 100_000n, state));
        const tx = shard
            .merge(coins[0]!, coins[1]!, state, {
                deadline: TERMS.expiry,
                longSig: new Uint8Array(64),
                shortSig: new Uint8Array(64),
            })
            .anchor(false)
            .build();
        for (const vin of [0, 1]) {
            const input = tx.getInput(vin);
            expect(input.witnessUtxo?.amount).toBe(100_000n);
            expect(input.tapLeafScript).toHaveLength(1);
            expect(input.sighashType).toBe(SigHash.DEFAULT);
            expect(getArkPsbtFields(tx, vin, VtxoTaprootTree)).toHaveLength(1);
            // One hash for each of the seven functions the input does not spend through.
            const [tweaks] = getArkPsbtFields(tx, vin, OperatorKeyTweak);
            expect(tweaks).toHaveLength(7);
        }
    });
});
