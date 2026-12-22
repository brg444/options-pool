import { arkade, Extension, type Transaction, UnknownPacket } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import artifact from "./artifacts/FundingCoin.json";
import { OnchainSpend, type ShardCoin, type TxOutput } from "./onchain";
import { assertValid, DUST_SATS, isValidXOnlyPubkey } from "./payoff";
import {
    assertBoardingDelay,
    assertCsvDelay,
    csvSequence,
    readBoardingExitDelay,
} from "./timelock";

export const OWNER_PACKET_TYPE = 33;

/** A deposit at `FundingCoin`'s address and the function that signs for its owner. */
export interface FundingInput {
    contract: arkade.ArkadeContract;
    coin: ShardCoin;
    /** BIP-340 signature by the owner over `digest`, which commits to all of `tx`. Check `tx`. */
    sign: (digest: Uint8Array, tx: Transaction) => Uint8Array;
}

/**
 * Deposit contract paying for shard spends. Only the operator can sign a deposit before
 * `emergencyDelaySeconds`, so a spend it funds cannot be double-spent.
 */
export class FundingCoin {
    readonly contract: arkade.ArkadeContract;

    constructor(
        readonly client: arkade.Arkade,
        terms: {
            backupPks: readonly [Uint8Array, Uint8Array];
            emergencyDelaySeconds: bigint;
        },
    ) {
        const [backupPkA, backupPkB] = terms.backupPks;
        const operatorDelay = client.operatorExitDelay;
        assertValid("deposit terms", {
            backupPks:
                isValidXOnlyPubkey(backupPkA) &&
                isValidXOnlyPubkey(backupPkB) &&
                backupPkA.join() !== backupPkB.join(),
            emergencyDelaySeconds:
                operatorDelay !== undefined && terms.emergencyDelaySeconds >= operatorDelay,
        });
        assertCsvDelay(terms.emergencyDelaySeconds);
        const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
        this.contract = client.contract(program, {
            backupPkA,
            backupPkB,
            emergencyDelay: csvSequence(terms.emergencyDelaySeconds),
        });
    }

    /**
     * Create a `FundingCoin` after checking `emergencyDelaySeconds` against the operator's
     * advertised `boardingExitDelay` (refusing if unavailable or shorter).
     */
    static async create(
        client: arkade.Arkade,
        terms: {
            backupPks: readonly [Uint8Array, Uint8Array];
            emergencyDelaySeconds: bigint;
        },
    ): Promise<FundingCoin> {
        const boardingExitDelay = await readBoardingExitDelay(client);
        assertBoardingDelay(terms.emergencyDelaySeconds, boardingExitDelay);
        return new FundingCoin(client, terms);
    }

    /**
     * Outputs (deposit + `OP_RETURN` owner packet) any L1 wallet can pay to. The packet names the
     * owner of every deposit in its transaction, so never batch deposits of different owners.
     */
    depositOutputs(sats: bigint, ownerPk: Uint8Array): TxOutput[] {
        assertValid("deposit", { ownerPk: isValidXOnlyPubkey(ownerPk), sats: sats > DUST_SATS });
        const ext = Extension.create([new UnknownPacket(OWNER_PACKET_TYPE, ownerPk)]).txOut();
        return [
            { script: this.contract.pkScript, amount: sats },
            { script: ext.script, amount: ext.amount },
        ];
    }

    /** A deposit ready for `OnchainSpend.fund()`. */
    input(coin: ShardCoin, sign: FundingInput["sign"]): FundingInput {
        assertValid("deposit coin", { txid: hex.decode(coin.txid).length === 32 });
        return { contract: this.contract, coin, sign };
    }

    /** Take an unused deposit back: add `.change(script)` and `.fee(sats)`. */
    withdraw(coin: ShardCoin, sign: FundingInput["sign"]): OnchainSpend {
        return new OnchainSpend(this.client, [], []).fund(this.input(coin, sign));
    }
}
