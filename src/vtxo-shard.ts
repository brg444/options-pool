import {
    type ArkTxInput,
    arkade,
    Batch,
    buildOffchainTx,
    CSVMultisigTapscript,
    EmulatorPacket,
    Extension,
    Intent,
    type SignerSession,
    type Transaction,
    TreeSignerSession,
    type VirtualCoin,
    withPrevTxs,
} from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer";
import artifact from "./artifacts/OptionShardVtxo.json";
import { centsOf, type DiaPrint, type QuorumSignature } from "./fixing";
import { arkadeSighash, statePacket, type TxOutput } from "./onchain";
import {
    assertPayoffTerms,
    assertValid,
    DUST_SATS,
    isValidXOnlyPubkey,
    longPayoff,
    MAX_SATS,
    type SeriesPayoffTerms,
} from "./payoff";
import { encodeShardState, p2trScript, type ShardState, type Side, scriptProgram } from "./shard";
import { assertCsvDelay, csvSequence } from "./timelock";

/** Smallest offchain VTXO shard size (1,000 sats; zero L1 miner fees). */
export const MIN_VTXO_MINT_SATS = 1_000n;

/** Party index authorizing an offchain `reboard()` batch renewal. */
export type ReboardParty = 0 | 1 | 2 | 3;

export interface VtxoShardTerms extends SeriesPayoffTerms {
    /** Unix seconds aligned to the 5-minute DIA grid. */
    expiry: bigint;
    /** Three distinct BIP-340 fixing oracle pubkeys (2-of-3 quorum; 3-of-3 fallback). */
    oraclePks: readonly [Uint8Array, Uint8Array, Uint8Array];
    /** Two distinct emergency recovery guardian pubkeys (2-of-2 CSV Tapscript sweep). */
    backupPks: readonly [Uint8Array, Uint8Array];
    /** Unilateral CSV delay (seconds, multiple of 512, >= operator unilateralExitDelay). */
    emergencyDelaySeconds: bigint;
}

type Builder = arkade.ArkadeTransactionBuilder;

/**
 * Offchain Arkade VTXO pooled option shard contract.
 *
 * Uses the exact same payoff math (`SeriesPayoffs`), oracle fixing (`DiaCsfs`), and 128-byte
 * Extension packet 32 owner layout (`ShardState`) as L1 `OptionShard`, while running natively
 * on offchain VTXOs via `ArkadeTransactionBuilder` and `RegisterIntent` batch renewals:
 * - No `FundingCoin` deposits or 2-confirmation BIP-68 wait.
 * - Zero L1 miner fee deduction and no P2A anchor requirement on settlement.
 * - Signed `reboard()` renews the shard into fresh Arkade batches preserving packet 32.
 */
export class OptionShardVtxo {
    readonly contract: arkade.ArkadeContract;

    constructor(
        readonly client: arkade.Arkade,
        readonly terms: VtxoShardTerms,
    ) {
        assertVtxoTerms(client, terms);
        const [oraclePk, oracleB, oracleC] = terms.oraclePks;
        const [backupPkA, backupPkB] = terms.backupPks;
        const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
        this.contract = client.contract(program, {
            kind: BigInt(terms.kind),
            strikeCents: terms.strikeCents,
            limitCents: terms.limitCents,
            expiry: terms.expiry,
            oraclePk,
            oracleB,
            oracleC,
            backupPkA,
            backupPkB,
            emergencyDelay: csvSequence(terms.emergencyDelaySeconds),
        });
    }

    /** Outputs (shard VTXO + `OP_RETURN` state packet 32) to mint a new offchain shard VTXO. */
    mintOutputs(collateralSats: bigint, state: ShardState): TxOutput[] {
        const shardProg = scriptProgram(this.contract.pkScript);
        assertValid("vtxo shard mint", {
            collateralSats: collateralSats >= MIN_VTXO_MINT_SATS && collateralSats <= MAX_SATS,
            longPk: isValidXOnlyPubkey(state.longPk),
            longProgram:
                isValidXOnlyPubkey(state.longProgram) && !sameBytes(state.longProgram, shardProg),
            shortPk: isValidXOnlyPubkey(state.shortPk),
            shortProgram:
                isValidXOnlyPubkey(state.shortProgram) && !sameBytes(state.shortProgram, shardProg),
        });
        const ext = Extension.create([statePacket(encodeShardState(state))]).txOut();
        return [
            { script: this.contract.pkScript, amount: collateralSats },
            { script: ext.script, amount: ext.amount },
        ];
    }

    /**
     * Build an offchain Arkade mint tx (`arkTx` + `checkpoints`) funded by ordinary wallet VTXOs.
     * Sign with the wallet identity and submit via `arkProvider.submitTx` / `finalizeTx`.
     */
    buildMintTx(
        coins: ArkTxInput[],
        collateralSats: bigint,
        state: ShardState,
        changeScript?: Uint8Array,
    ): { arkTx: Transaction; checkpoints: Transaction[] } {
        const totalIn = coins.reduce((sum, c) => sum + BigInt(c.value), 0n);
        const surplus = totalIn - collateralSats;
        assertValid("vtxo shard mint", {
            inputs: coins.length > 0 && surplus >= 0n,
            change: surplus === 0n || (changeScript !== undefined && surplus > DUST_SATS),
        });
        const [shardOut, extOut] = this.mintOutputs(collateralSats, state);
        const outputs: TxOutput[] = [shardOut];
        if (surplus > 0n && changeScript) outputs.push({ script: changeScript, amount: surplus });
        outputs.push(extOut);
        return buildOffchainTx(coins, outputs, this.serverCheckpoint());
    }

    transferDigest(
        coin: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        side: Side,
        newPk: Uint8Array,
        newProgram: Uint8Array,
    ): Uint8Array {
        return sha256(
            concat(
                utf8("os-vtxo/transfer/v1"),
                scriptBytes(this.contract.pkScript),
                this.checkpointOutpoint(coin, "transfer"),
                Uint8Array.of(side === "long" ? 0 : 1),
                newPk,
                newProgram,
            ),
        );
    }

    sellDigest(
        coin: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        side: Side,
        minSats: bigint,
        sellerScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return sha256(
            concat(
                utf8("os-vtxo/sell/v1"),
                scriptBytes(this.contract.pkScript),
                this.checkpointOutpoint(coin, "transfer"),
                Uint8Array.of(side === "long" ? 0 : 1),
                u64LE(minSats),
                scriptBytes(sellerScript),
                u64LE(deadline),
            ),
        );
    }

    splitDigest(
        coin: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        side: Side,
        splitSats: bigint,
    ): Uint8Array {
        return sha256(
            concat(
                utf8("os-vtxo/split/v1"),
                scriptBytes(this.contract.pkScript),
                this.checkpointOutpoint(coin, "split"),
                Uint8Array.of(side === "long" ? 0 : 1),
                u64LE(splitSats),
            ),
        );
    }

    mergeDigest(
        coin0: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        coin1: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        side: Side,
    ): Uint8Array {
        return sha256(
            concat(
                utf8("os-vtxo/merge/v1"),
                scriptBytes(this.contract.pkScript),
                this.checkpointOutpoint(coin0, "merge"),
                this.checkpointOutpoint(coin1, "merge"),
                Uint8Array.of(side === "long" ? 0 : 1),
            ),
        );
    }

    burnDigest(
        coin: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.pairDigest(
            "os-vtxo/burn/v1",
            "burn",
            [coin],
            longOutSats,
            longScript,
            shortOutSats,
            shortScript,
            deadline,
        );
    }

    netBurnDigest(
        coin0: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        coin1: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.pairDigest(
            "os-vtxo/netburn/v1",
            "netBurn",
            [coin0, coin1],
            longOutSats,
            longScript,
            shortOutSats,
            shortScript,
            deadline,
        );
    }

    /** Direct offchain transfer of Long or Short side without the counterparty online. */
    transfer(
        coin: arkade.Utxo,
        state: ShardState,
        opts: {
            side: Side;
            newPk: Uint8Array;
            newProgram: Uint8Array;
            ownerSig: Uint8Array;
        },
    ): Builder {
        assertValid("vtxo transfer", {
            newPk: isValidXOnlyPubkey(opts.newPk),
            newProgram:
                isValidXOnlyPubkey(opts.newProgram) &&
                !sameBytes(opts.newProgram, scriptProgram(this.contract.pkScript)),
        });
        const nextState: ShardState =
            opts.side === "long"
                ? { ...state, longPk: opts.newPk, longProgram: opts.newProgram }
                : { ...state, shortPk: opts.newPk, shortProgram: opts.newProgram };
        const args = [
            BigInt(opts.side === "long" ? 0 : 1),
            opts.newPk,
            opts.newProgram,
            0n,
            scriptPubKey(this.contract.pkScript),
            0n,
            opts.ownerSig,
        ];
        return this.contract.functions
            .transfer({ arkadeScript: args })
            .from(coin)
            .to(this.contract.pkScript, BigInt(coin.value))
            .withPacket(statePacket(encodeShardState(nextState)));
    }

    /** Fill a seller's offchain `sellDigest` atomically. Chain `.fund(buyerVtxos).change(...).send()`. */
    fillSale(
        coin: arkade.Utxo,
        state: ShardState,
        opts: {
            side: Side;
            buyerPk: Uint8Array;
            buyerProgram: Uint8Array;
            minSats: bigint;
            paySats?: bigint;
            sellerScript: Uint8Array;
            deadline: bigint;
            sellerSig: Uint8Array;
        },
    ): Builder {
        const pay = opts.paySats ?? opts.minSats;
        const shardProg = scriptProgram(this.contract.pkScript);
        const sellerProg = scriptProgram(opts.sellerScript);
        assertValid("vtxo fillSale", {
            buyerPk: isValidXOnlyPubkey(opts.buyerPk),
            buyerProgram:
                isValidXOnlyPubkey(opts.buyerProgram) && !sameBytes(opts.buyerProgram, shardProg),
            sellerScript: isValidXOnlyPubkey(sellerProg) && !sameBytes(sellerProg, shardProg),
            minSats: opts.minSats >= DUST_SATS,
            paySats: pay >= opts.minSats,
            deadline: opts.deadline > 0n,
        });
        const nextState: ShardState =
            opts.side === "long"
                ? { ...state, longPk: opts.buyerPk, longProgram: opts.buyerProgram }
                : { ...state, shortPk: opts.buyerPk, shortProgram: opts.buyerProgram };
        const args = [
            BigInt(opts.side === "long" ? 0 : 1),
            opts.buyerPk,
            opts.buyerProgram,
            opts.minSats,
            scriptPubKey(opts.sellerScript),
            opts.deadline,
            opts.sellerSig,
        ];
        return this.contract.functions
            .transfer({ arkadeScript: args })
            .from(coin)
            .to(this.contract.pkScript, BigInt(coin.value))
            .to(opts.sellerScript, pay)
            .withPacket(statePacket(encodeShardState(nextState)));
    }

    /** Split one offchain shard VTXO into two shards with identical owners. */
    split(
        coin: arkade.Utxo,
        state: ShardState,
        opts: { side: Side; splitSats: bigint; ownerSig: Uint8Array },
    ): Builder {
        const value = BigInt(coin.value);
        const remainder = value - opts.splitSats;
        assertValid("vtxo split", {
            splitSats: opts.splitSats >= MIN_VTXO_MINT_SATS && remainder >= MIN_VTXO_MINT_SATS,
        });
        const args = [BigInt(opts.side === "long" ? 0 : 1), opts.splitSats, opts.ownerSig];
        return this.contract.functions
            .split({ arkadeScript: args })
            .from(coin)
            .to(this.contract.pkScript, opts.splitSats)
            .to(this.contract.pkScript, remainder)
            .withPacket(statePacket(encodeShardState(state)));
    }

    /** Merge two identically owned offchain shards into one shard of `Q0 + Q1`. */
    merge(
        coin0: arkade.Utxo,
        coin1: arkade.Utxo,
        state: ShardState,
        side: Side,
        ownerSig: Uint8Array,
    ): Builder {
        const total = BigInt(coin0.value) + BigInt(coin1.value);
        assertValid("vtxo merge", { total: total <= MAX_SATS });
        const unlocker = this.contract.unlock.merge({
            arkadeScript: [BigInt(side === "long" ? 0 : 1), ownerSig],
        });
        return this.client
            .transaction()
            .from(coin0, unlocker)
            .from(coin1, unlocker)
            .to(this.contract.pkScript, total)
            .withPacket(statePacket(encodeShardState(state)));
    }

    /** Collaborative early close of one offchain shard signed by both owners. */
    burn(
        coin: arkade.Utxo,
        opts: {
            longOutSats: bigint;
            longScript: Uint8Array;
            shortOutSats: bigint;
            shortScript: Uint8Array;
            deadline: bigint;
            longSig: Uint8Array;
            shortSig: Uint8Array;
        },
    ): Builder {
        const shardProg = scriptProgram(this.contract.pkScript);
        const longProg = scriptProgram(opts.longScript);
        const shortProg = scriptProgram(opts.shortScript);
        assertValid("vtxo burn", {
            deadline: opts.deadline > 0n,
            outputs: opts.longOutSats + opts.shortOutSats <= BigInt(coin.value),
            longScript:
                opts.longOutSats === 0n ||
                (isValidXOnlyPubkey(longProg) && !sameBytes(longProg, shardProg)),
            shortScript:
                opts.shortOutSats === 0n ||
                (isValidXOnlyPubkey(shortProg) && !sameBytes(shortProg, shardProg)),
        });
        const args = [
            opts.longOutSats,
            scriptPubKey(opts.longScript),
            opts.shortOutSats,
            scriptPubKey(opts.shortScript),
            opts.deadline,
            opts.longSig,
            opts.shortSig,
        ];
        const builder = this.contract.functions.burn({ arkadeScript: args }).from(coin);
        if (opts.longOutSats > 0n) builder.to(opts.longScript, opts.longOutSats);
        if (opts.shortOutSats > 0n) builder.to(opts.shortScript, opts.shortOutSats);
        return builder;
    }

    /**
     * Cross-counterparty netted burn of two equal offchain shards:
     * Long on `coin0` and Short on `coin1` cancel out, leaving surviving shard `(Long1, Short0, Q0)`
     * and releasing `Q0` sats immediately without `Long1` or `Short0` signing.
     */
    netBurn(
        coin0: arkade.Utxo,
        state0: ShardState,
        coin1: arkade.Utxo,
        state1: ShardState,
        opts: {
            longOutSats: bigint;
            longScript: Uint8Array;
            shortOutSats: bigint;
            shortScript: Uint8Array;
            deadline: bigint;
            longSig: Uint8Array;
            shortSig: Uint8Array;
        },
    ): Builder {
        const q0 = BigInt(coin0.value);
        const shardProg = scriptProgram(this.contract.pkScript);
        const longProg = scriptProgram(opts.longScript);
        const shortProg = scriptProgram(opts.shortScript);
        assertValid("vtxo netBurn", {
            equalShards: q0 === BigInt(coin1.value),
            deadline: opts.deadline > 0n,
            outputs: opts.longOutSats + opts.shortOutSats <= q0,
            longScript:
                opts.longOutSats === 0n ||
                (isValidXOnlyPubkey(longProg) && !sameBytes(longProg, shardProg)),
            shortScript:
                opts.shortOutSats === 0n ||
                (isValidXOnlyPubkey(shortProg) && !sameBytes(shortProg, shardProg)),
        });
        const nextState: ShardState = {
            longPk: state1.longPk,
            longProgram: state1.longProgram,
            shortPk: state0.shortPk,
            shortProgram: state0.shortProgram,
        };
        const unlocker = this.contract.unlock.netBurn({
            arkadeScript: [
                opts.longOutSats,
                scriptPubKey(opts.longScript),
                opts.shortOutSats,
                scriptPubKey(opts.shortScript),
                opts.deadline,
                opts.longSig,
                opts.shortSig,
            ],
        });
        const builder = this.client
            .transaction()
            .from(coin0, unlocker)
            .from(coin1, unlocker)
            .to(this.contract.pkScript, q0);
        if (opts.longOutSats > 0n) builder.to(opts.longScript, opts.longOutSats);
        if (opts.shortOutSats > 0n) builder.to(opts.shortScript, opts.shortOutSats);
        return builder.withPacket(statePacket(encodeShardState(nextState)));
    }

    /** Permissionless post-expiry offchain settlement with DIA print + 2-of-3 oracle quorum. */
    settle(
        coin: arkade.Utxo,
        state: ShardState,
        print: DiaPrint,
        quorum: readonly [QuorumSignature, QuorumSignature],
    ): Builder {
        const [q1, q2] = quorum;
        assertValid("vtxo quorum", { distinctOracles: q1.oracle !== q2.oracle });
        const args = [
            print.price,
            print.time,
            print.nonce,
            print.intentExpiry,
            BigInt(print.key),
            print.signature,
            BigInt(q1.oracle),
            q1.signature,
            BigInt(q2.oracle),
            q2.signature,
        ];
        const builder = this.contract.functions.settle({ arkadeScript: args }).from(coin);
        return this.addSettlementOutputs(builder, BigInt(coin.value), state, centsOf(print.price));
    }

    /** Permissionless fallback settlement from `expiry + 86400` with all 3 oracle signatures. */
    settleFallback(
        coin: arkade.Utxo,
        state: ShardState,
        priceCents: bigint,
        signatures: readonly [Uint8Array, Uint8Array, Uint8Array],
    ): Builder {
        const [sig0, sig1, sig2] = signatures;
        const args = [priceCents, sig0, sig1, sig2];
        const builder = this.contract.functions.settleFallback({ arkadeScript: args }).from(coin);
        return this.addSettlementOutputs(builder, BigInt(coin.value), state, priceCents);
    }

    /**
     * Build a signed BIP-322 intent proof for `reboard()` (`register` or `delete`).
     * `sign(digest, unsignedProof)` must return a BIP-340 signature from `partyIdx`
     * (`0 = longPk`, `1 = shortPk`, `2 = backupPkA`, `3 = backupPkB`).
     */
    buildReboardProof(
        coin: Pick<arkade.Utxo, "txid" | "vout" | "value"> & {
            prevTx?: Uint8Array;
        },
        state: ShardState,
        partyIdx: ReboardParty,
        sign: (digest: Uint8Array, proof: Transaction) => Uint8Array,
        message: Intent.RegisterMessage | Intent.DeleteMessage,
    ): Transaction {
        const leaf = this.contract.vtxoScript.functionByName("reboard");
        if (!leaf?.arkadeScript) throw new Error("OptionShardVtxo has no reboard function");
        const tweaks = this.contract.vtxoScript.operatorKeyTweaks(leaf);
        const stateBytes = encodeShardState(state);
        const proofInput = {
            txid: coin.txid,
            vout: coin.vout,
            value: coin.value,
            status: { confirmed: false },
            tapTree: this.contract.tapTree,
            forfeitTapLeafScript: leaf.tapLeafScript,
            proofTapLeafScript: leaf.tapLeafScript,
            ...(tweaks.length > 0 ? { operatorKeyTweaks: tweaks } : {}),
            ...(coin.prevTx ? { prevTx: coin.prevTx } : {}),
        };
        const buildWith = (sig?: Uint8Array): Transaction => {
            const witnessRefs = leaf.def.arkadeScript?.witness ?? [];
            const stack = sig
                ? witnessRefs.map((ref) =>
                      arkade.witnessRefToBytes(
                          ref,
                          this.contract.unlock.reboard({
                              arkadeScript: [BigInt(partyIdx), sig],
                          }).args.arkadeScript,
                          this.contract.vtxoScript.args,
                      ),
                  )
                : undefined;
            const packets = [
                EmulatorPacket.create([
                    {
                        vin: 1,
                        script: leaf.arkadeScript!,
                        ...(stack ? { witness: RawWitness.encode(stack) } : {}),
                    },
                ]),
                ...(message.type === "register" ? [statePacket(stateBytes)] : []),
            ];
            const outputs =
                message.type === "register"
                    ? [
                          { script: this.contract.pkScript, amount: BigInt(coin.value) },
                          Extension.create(packets).txOut(),
                      ]
                    : [Extension.create(packets).txOut()];
            return Intent.create(message, [proofInput], outputs);
        };
        const masked = buildWith();
        const digest = arkadeSighash(masked, 1, leaf.leafScript);
        return buildWith(sign(digest, masked));
    }

    /**
     * Renew an offchain shard VTXO into a fresh Arkade batch via `reboard()`, preserving its
     * exact script, collateral, and 128-byte Extension packet 32 state on the new batch leaf.
     */
    async reboard(
        coin: VirtualCoin,
        state: ShardState,
        partyIdx: ReboardParty,
        sign: (digest: Uint8Array, proof: Transaction) => Uint8Array,
        opts: { session?: SignerSession; signal?: AbortSignal } = {},
    ): Promise<{ commitmentTxid: string; intentId: string }> {
        const leaf = this.contract.vtxoScript.functionByName("reboard");
        if (!leaf?.arkadeScript) throw new Error("OptionShardVtxo has no reboard function");
        const { arkProvider, indexer, network } = this.client as unknown as {
            arkProvider: {
                registerIntent: (req: {
                    proof: string;
                    message: Intent.RegisterMessage;
                }) => Promise<string>;
                deleteIntent: (req: {
                    proof: string;
                    message: Intent.DeleteMessage;
                }) => Promise<void>;
                getEventStream: (
                    signal: AbortSignal,
                    topics: string[],
                ) => ReturnType<
                    Parameters<typeof Batch.prime>[0] extends never ? never : () => never
                >;
            };
            indexer?: Parameters<typeof withPrevTxs>[1];
            network: Parameters<typeof arkade.createArkadeBatchHandler>[8];
        };
        if (!indexer) throw new Error("OptionShardVtxo.reboard requires an indexer on client");

        const tweaks = this.contract.vtxoScript.operatorKeyTweaks(leaf);
        const [coinWithPrev] = await withPrevTxs(
            [
                {
                    ...coin,
                    tapTree: this.contract.tapTree,
                    forfeitTapLeafScript: leaf.tapLeafScript,
                    proofTapLeafScript: leaf.tapLeafScript,
                    ...(tweaks.length > 0 ? { operatorKeyTweaks: tweaks } : {}),
                },
            ],
            indexer,
        );

        const session = opts.session ?? TreeSignerSession.random();
        const sessionKey = hex.encode(await session.getPublicKey());
        const registerMessage: Intent.RegisterMessage = {
            type: "register",
            onchain_output_indexes: [],
            valid_at: 0,
            expire_at: 0,
            cosigners_public_keys: [sessionKey],
        };
        const deleteMessage: Intent.DeleteMessage = { type: "delete", expire_at: 0 };

        const signedProof = base64.encode(
            this.buildReboardProof(coinWithPrev, state, partyIdx, sign, registerMessage).toPSBT(),
        );
        const deleteProof = base64.encode(
            this.buildReboardProof(coinWithPrev, state, partyIdx, sign, deleteMessage).toPSBT(),
        );

        const recipients = [{ address: this.contract.address, amount: coin.value }];
        const abort = new AbortController();
        const onAbort = () => abort.abort();
        opts.signal?.addEventListener("abort", onAbort, { once: true });

        let registered = false;
        let forfeiting = false;
        try {
            const events = Batch.prime(
                arkProvider.getEventStream(abort.signal, [sessionKey, `${coin.txid}:${coin.vout}`]),
            );
            const intentId = await arkProvider.registerIntent({
                proof: signedProof,
                message: registerMessage,
            });
            registered = true;
            const handler = arkade.createArkadeBatchHandler(
                intentId,
                [{ ...coinWithPrev, arkadeScriptBytes: leaf.arkadeScript }],
                undefined,
                signedProof,
                registerMessage,
                session,
                // @ts-expect-error arkProvider on Arkade matches ArkProvider at runtime
                arkProvider,
                undefined,
                network,
                recipients,
            );
            const commitmentTxid = await Batch.join(
                events,
                {
                    ...handler,
                    onBatchFinalization: (...args) => {
                        forfeiting = true;
                        return handler.onBatchFinalization(...args);
                    },
                },
                { abortController: abort },
            );
            return { commitmentTxid, intentId };
        } catch (error) {
            if (registered && !forfeiting) {
                await arkProvider
                    .deleteIntent({ proof: deleteProof, message: deleteMessage })
                    .catch(() => {});
            }
            throw error;
        } finally {
            opts.signal?.removeEventListener("abort", onAbort);
            abort.abort();
        }
    }

    private addSettlementOutputs(
        builder: Builder,
        locked: bigint,
        state: ShardState,
        settlementCents: bigint,
    ): Builder {
        const longOwed = longPayoff(this.terms, settlementCents, locked);
        const shortOwed = locked - longOwed;
        const longScript = p2trScript(state.longProgram);
        const shortScript = p2trScript(state.shortProgram);
        if (longOwed > DUST_SATS && shortOwed > DUST_SATS) {
            return builder.to(longScript, longOwed).to(shortScript, shortOwed);
        }
        return longOwed <= DUST_SATS
            ? builder.to(shortScript, locked)
            : builder.to(longScript, locked);
    }

    private pairDigest(
        tag: string,
        fnName: string,
        coins: Pick<arkade.Utxo, "txid" | "vout" | "value">[],
        lo: bigint,
        ls: Uint8Array,
        so: bigint,
        ss: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return sha256(
            concat(
                utf8(tag),
                scriptBytes(this.contract.pkScript),
                ...coins.map((c) => this.checkpointOutpoint(c, fnName)),
                u64LE(lo),
                sha256(scriptBytes(ls)),
                u64LE(so),
                sha256(scriptBytes(ss)),
                u64LE(deadline),
            ),
        );
    }

    /**
     * Deterministic `arkTx` input outpoint (`checkpointTx.id : 0`) seen by
     * `OP_INSPECTINPUTOUTPOINT` inside `arkd`'s offchain emulator.
     */
    private checkpointOutpoint(
        coin: Pick<arkade.Utxo, "txid" | "vout" | "value">,
        fnName: string,
    ): Uint8Array {
        const leaf = this.contract.vtxoScript.functionByName(fnName);
        if (!leaf) throw new Error(`OptionShardVtxo has no ${fnName} function`);
        const { checkpoints } = buildOffchainTx(
            [
                {
                    txid: coin.txid,
                    vout: coin.vout,
                    value: coin.value,
                    tapLeafScript: leaf.tapLeafScript,
                    tapTree: this.contract.tapTree,
                },
            ],
            [],
            this.serverCheckpoint(),
        );
        return outpointBytes({ txid: checkpoints[0].id, vout: 0 });
    }

    private serverCheckpoint(): CSVMultisigTapscript.Type {
        const cp = (this.client as unknown as { checkpoint?: CSVMultisigTapscript.Type })
            .checkpoint;
        if (!cp) throw new Error("Arkade client lacks checkpoint tapscript");
        return cp;
    }
}

function assertVtxoTerms(client: arkade.Arkade, terms: VtxoShardTerms): void {
    assertPayoffTerms(terms);
    const operatorDelay = client.operatorExitDelay;
    const [o0, o1, o2] = terms.oraclePks;
    const [b0, b1] = terms.backupPks;
    assertValid("vtxo shard terms", {
        expiry: terms.expiry > 1_800n && terms.expiry % 300n === 0n,
        oraclePks:
            isValidXOnlyPubkey(o0) &&
            isValidXOnlyPubkey(o1) &&
            isValidXOnlyPubkey(o2) &&
            distinct([o0, o1, o2]),
        backupPks: isValidXOnlyPubkey(b0) && isValidXOnlyPubkey(b1) && distinct([b0, b1]),
        emergencyDelaySeconds:
            operatorDelay !== undefined && terms.emergencyDelaySeconds >= operatorDelay,
    });
    assertCsvDelay(terms.emergencyDelaySeconds);
}

function scriptPubKey(script: Uint8Array): { version: bigint; program: Uint8Array } {
    return { version: 1n, program: scriptProgram(script) };
}

function scriptBytes(script: Uint8Array): Uint8Array {
    return Uint8Array.from([1, ...scriptProgram(script)]);
}

function outpointBytes(coin: { txid: string; vout: number }): Uint8Array {
    const rawTxid = hex.decode(coin.txid);
    if (rawTxid.length !== 32) throw new Error("expected 32-byte hex txid");
    const internalTxid = Uint8Array.from(rawTxid).reverse();
    const vout = new Uint8Array(4);
    new DataView(vout.buffer).setUint32(0, coin.vout, true);
    return concat(internalTxid, vout);
}

function u64LE(value: bigint): Uint8Array {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, value, true);
    return out;
}

function utf8(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

function concat(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function distinct(keys: readonly Uint8Array[]): boolean {
    return new Set(keys.map((k) => k.join())).size === keys.length;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((v, i) => v === b[i]);
}
