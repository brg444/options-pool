import {
    type ArkTxInput,
    arkade,
    Batch,
    buildOffchainTx,
    EmulatorPacket,
    Extension,
    Intent,
    type SignerSession,
    type Transaction,
    TreeSignerSession,
    type VirtualCoin,
    withPrevTxs,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer";
import artifact from "./artifacts/OptionShardVtxo.json";
import { outpointBytes, sameBytes } from "./bytes";
import { centsOf, type DiaPrint, type QuorumSignature } from "./fixing";
import { arkadeSighash, statePacket, type TxOutput } from "./onchain";
import {
    assertValid,
    compareShardRegrouping,
    DUST_SATS,
    isValidXOnlyPubkey,
    MAX_SATS,
    MIN_VTXO_MINT_SATS,
    MIN_VTXO_PAYOUT_SATS,
    maxLongPayoff,
    type RegroupingComparison,
    settleVtxoPayouts,
} from "./payoff";
import { requireReboardContext, requireServerCheckpoint } from "./sdk-internals";
import {
    assertBaseShardTerms,
    type BaseShardTerms,
    buildShardDigestHelpers,
    encodeShardState,
    nextOwnerState,
    p2trScript,
    type ShardState,
    type Side,
    scriptProgram,
    spkArg,
} from "./state";
import { csvSequence } from "./timelock";

export { MIN_VTXO_MINT_SATS };

/** Party index authorizing an offchain `reboard()` batch renewal. */
export type ReboardParty = 0 | 1 | 2 | 3;

export type VtxoShardTerms = BaseShardTerms;

type Builder = arkade.ArkadeTransactionBuilder;
type VtxoCoinRef = Pick<arkade.Utxo, "txid" | "vout" | "value">;

/**
 * Offchain Arkade VTXO pooled option shard contract (`SubmitTx` + `RegisterIntent`).
 *
 * Shares payoff math, oracle quorum, and 128-byte Extension packet 32 state with L1
 * `OptionShard`, running natively on offchain VTXOs with zero L1 fees, zero confirmation
 * wait, ordinary wallet VTXOs for `fillSale`, and signed `reboard()` batch renewals.
 */
export class OptionShardVtxo {
    readonly contract: arkade.ArkadeContract;
    private readonly digests: ReturnType<typeof buildShardDigestHelpers<VtxoCoinRef>>;

    constructor(
        readonly client: arkade.Arkade,
        readonly terms: VtxoShardTerms,
    ) {
        assertBaseShardTerms("vtxo shard terms", client, terms);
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
        this.digests = buildShardDigestHelpers(
            this.contract.pkScript,
            {
                transfer: "os-vtxo/transfer/v1",
                sell: "os-vtxo/sell/v1",
                split: "os-vtxo/split/v2",
                merge: "os-vtxo/merge/v2",
                burn: "os-vtxo/burn/v1",
                netBurn: "os-vtxo/netburn/v1",
            },
            (coin, fnName) => this.checkpointOutpoint(coin, fnName),
        );
    }

    /**
     * Create an `OptionShardVtxo` after verifying `client.operatorExitDelay` and the server
     * checkpoint tapscript are available on `client`.
     */
    static create(client: arkade.Arkade, terms: VtxoShardTerms): OptionShardVtxo {
        requireServerCheckpoint(client);
        return new OptionShardVtxo(client, terms);
    }

    /** Outputs (shard VTXO + `OP_RETURN` state packet 32) to mint a new offchain shard VTXO. */
    mintOutputs(collateralSats: bigint, state: ShardState): TxOutput[] {
        const shardProg = scriptProgram(this.contract.pkScript);
        const validSize = collateralSats >= MIN_VTXO_MINT_SATS && collateralSats <= MAX_SATS;
        assertValid("vtxo shard mint", {
            collateralSats: validSize,
            viablePayoff:
                validSize && maxLongPayoff(this.terms, collateralSats) >= MIN_VTXO_PAYOUT_SATS,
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
     * Outputs (`count` identical shard VTXOs + one `OP_RETURN` state packet 32) to mint `count`
     * fixed-lot offchain shards in a single Arkade transaction.
     */
    mintLotsOutputs(lotSats: bigint, count: number, state: ShardState): TxOutput[] {
        assertValid("vtxo shard mint lots", { count: Number.isInteger(count) && count >= 1 });
        const [shardOut, extOut] = this.mintOutputs(lotSats, state);
        const outputs: TxOutput[] = [];
        for (let i = 0; i < count; i++) {
            outputs.push({ script: shardOut.script, amount: shardOut.amount });
        }
        outputs.push(extOut);
        return outputs;
    }

    /** Build an offchain Arkade mint tx (`arkTx` + `checkpoints`) funded by ordinary wallet VTXOs. */
    buildMintTx(
        coins: ArkTxInput[],
        collateralSats: bigint,
        state: ShardState,
        changeScript?: Uint8Array,
    ): { arkTx: Transaction; checkpoints: Transaction[] } {
        return this.buildMintLotsTx(coins, collateralSats, 1, state, changeScript);
    }

    /** Build ONE offchain Arkade mint tx creating `count` identical `lotSats` shard VTXOs. */
    buildMintLotsTx(
        coins: ArkTxInput[],
        lotSats: bigint,
        count: number,
        state: ShardState,
        changeScript?: Uint8Array,
    ): { arkTx: Transaction; checkpoints: Transaction[] } {
        assertValid("vtxo shard mint lots", { count: Number.isInteger(count) && count >= 1 });
        const totalCollateral = lotSats * BigInt(count);
        const totalIn = coins.reduce((sum, c) => sum + BigInt(c.value), 0n);
        const surplus = totalIn - totalCollateral;
        assertValid("vtxo shard mint", {
            inputs: coins.length > 0 && surplus >= 0n,
            change: surplus === 0n || (changeScript !== undefined && surplus > DUST_SATS),
        });
        const outputs = this.mintLotsOutputs(lotSats, count, state);
        const extOut = outputs.pop()!;
        if (surplus > 0n && changeScript) outputs.push({ script: changeScript, amount: surplus });
        outputs.push(extOut);
        return buildOffchainTx(coins, outputs, requireServerCheckpoint(this.client));
    }

    transferDigest(
        coin: VtxoCoinRef,
        side: Side,
        newPk: Uint8Array,
        newProgram: Uint8Array,
    ): Uint8Array {
        return this.digests.transfer(coin, side, newPk, newProgram);
    }

    sellDigest(
        coin: VtxoCoinRef,
        side: Side,
        minSats: bigint,
        sellerScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.sell(coin, side, minSats, sellerScript, deadline);
    }

    splitDigest(coin: VtxoCoinRef, splitSats: bigint, deadline: bigint): Uint8Array {
        return this.digests.split(coin, splitSats, deadline);
    }

    mergeDigest(coin0: VtxoCoinRef, coin1: VtxoCoinRef, deadline: bigint): Uint8Array {
        return this.digests.merge(coin0, coin1, deadline);
    }

    burnDigest(
        coin: VtxoCoinRef,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.burn(
            coin,
            longOutSats,
            longScript,
            shortOutSats,
            shortScript,
            deadline,
        );
    }

    netBurnDigest(
        coin0: VtxoCoinRef,
        coin1: VtxoCoinRef,
        longOutSats: bigint,
        longScript: Uint8Array,
        shortOutSats: bigint,
        shortScript: Uint8Array,
        deadline: bigint,
    ): Uint8Array {
        return this.digests.netBurn(
            coin0,
            coin1,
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
        opts: { side: Side; newPk: Uint8Array; newProgram: Uint8Array; ownerSig: Uint8Array },
    ): Builder {
        assertValid("vtxo transfer", {
            newPk: isValidXOnlyPubkey(opts.newPk),
            newProgram:
                isValidXOnlyPubkey(opts.newProgram) &&
                !sameBytes(opts.newProgram, scriptProgram(this.contract.pkScript)),
        });
        const nextState = nextOwnerState(state, opts.side, opts.newPk, opts.newProgram);
        return this.contract.functions
            .transfer({
                arkadeScript: [
                    BigInt(opts.side === "long" ? 0 : 1),
                    opts.newPk,
                    opts.newProgram,
                    0n,
                    spkArg(this.contract.pkScript),
                    0n,
                    opts.ownerSig,
                ],
            })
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
        const coinValue = BigInt(coin.value);
        assertValid("vtxo fillSale", {
            buyerPk: isValidXOnlyPubkey(opts.buyerPk),
            buyerProgram:
                isValidXOnlyPubkey(opts.buyerProgram) && !sameBytes(opts.buyerProgram, shardProg),
            sellerScript: isValidXOnlyPubkey(sellerProg) && !sameBytes(sellerProg, shardProg),
            viablePayoff:
                coinValue >= MIN_VTXO_MINT_SATS &&
                maxLongPayoff(this.terms, coinValue) >= MIN_VTXO_PAYOUT_SATS,
            minSats: opts.minSats >= DUST_SATS,
            paySats: pay >= opts.minSats,
            deadline: opts.deadline > 0n,
        });
        const nextState = nextOwnerState(state, opts.side, opts.buyerPk, opts.buyerProgram);
        return this.contract.functions
            .transfer({
                arkadeScript: [
                    BigInt(opts.side === "long" ? 0 : 1),
                    opts.buyerPk,
                    opts.buyerProgram,
                    opts.minSats,
                    spkArg(opts.sellerScript),
                    opts.deadline,
                    opts.sellerSig,
                ],
            })
            .from(coin)
            .to(this.contract.pkScript, BigInt(coin.value))
            .to(opts.sellerScript, pay)
            .withPacket(statePacket(encodeShardState(nextState)));
    }

    /** Split one offchain shard VTXO into two shards with identical owners (signed by both owners). */
    split(
        coin: arkade.Utxo,
        state: ShardState,
        opts: {
            splitSats: bigint;
            deadline: bigint;
            longSig: Uint8Array;
            shortSig: Uint8Array;
        },
    ): Builder {
        const remainder = BigInt(coin.value) - opts.splitSats;
        const validSizes = opts.splitSats >= MIN_VTXO_MINT_SATS && remainder >= MIN_VTXO_MINT_SATS;
        assertValid("vtxo split", {
            splitSats: validSizes,
            viablePayoff:
                validSizes &&
                maxLongPayoff(this.terms, opts.splitSats) >= MIN_VTXO_PAYOUT_SATS &&
                maxLongPayoff(this.terms, remainder) >= MIN_VTXO_PAYOUT_SATS,
            deadline: opts.deadline > 0n,
        });
        return this.contract.functions
            .split({
                arkadeScript: [opts.splitSats, opts.deadline, opts.longSig, opts.shortSig],
            })
            .from(coin)
            .to(this.contract.pkScript, opts.splitSats)
            .to(this.contract.pkScript, remainder)
            .withPacket(statePacket(encodeShardState(state)));
    }

    /** Merge two identically owned offchain shards into one shard of `Q0 + Q1` (signed by both owners). */
    merge(
        coin0: arkade.Utxo,
        coin1: arkade.Utxo,
        state: ShardState,
        opts: { deadline: bigint; longSig: Uint8Array; shortSig: Uint8Array },
    ): Builder {
        const total = BigInt(coin0.value) + BigInt(coin1.value);
        assertValid("vtxo merge", {
            coin0: BigInt(coin0.value) >= MIN_VTXO_MINT_SATS,
            coin1: BigInt(coin1.value) >= MIN_VTXO_MINT_SATS,
            total: total <= MAX_SATS,
            viablePayoff:
                total <= MAX_SATS && maxLongPayoff(this.terms, total) >= MIN_VTXO_PAYOUT_SATS,
            deadline: opts.deadline > 0n,
        });
        const unlocker = this.contract.unlock.merge({
            arkadeScript: [opts.deadline, opts.longSig, opts.shortSig],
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
        this.assertBurnPayouts("vtxo burn", BigInt(coin.value), opts);
        const builder = this.contract.functions
            .burn({
                arkadeScript: [
                    opts.longOutSats,
                    spkArg(opts.longScript),
                    opts.shortOutSats,
                    spkArg(opts.shortScript),
                    opts.deadline,
                    opts.longSig,
                    opts.shortSig,
                ],
            })
            .from(coin);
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
        assertValid("vtxo netBurn", { equalShards: q0 === BigInt(coin1.value) });
        this.assertBurnPayouts("vtxo netBurn", q0, opts);
        const nextState: ShardState = {
            longPk: state1.longPk,
            longProgram: state1.longProgram,
            shortPk: state0.shortPk,
            shortProgram: state0.shortProgram,
        };
        const unlocker = this.contract.unlock.netBurn({
            arkadeScript: [
                opts.longOutSats,
                spkArg(opts.longScript),
                opts.shortOutSats,
                spkArg(opts.shortScript),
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

    /** Preview exact zero-fee offchain payouts before and after a proposed `split` or `merge`. */
    compareRegrouping(
        settlementCents: bigint,
        beforeShards: readonly bigint[],
        afterShards: readonly bigint[],
    ): RegroupingComparison {
        return compareShardRegrouping(this.terms, settlementCents, beforeShards, afterShards, {
            rail: "vtxo",
        });
    }

    /** Permissionless post-expiry offchain settlement with DIA print + 2-of-3 oracle quorum. */
    settle(
        coin: arkade.Utxo,
        state: ShardState,
        print: DiaPrint,
        quorum: readonly [QuorumSignature, QuorumSignature],
    ): Builder {
        const [qA, qB] = quorum;
        assertValid("vtxo quorum", { distinctOracles: qA.oracle !== qB.oracle });
        const [first, second] = qA.oracle < qB.oracle ? [qA, qB] : [qB, qA];
        const builder = this.contract.functions
            .settle({
                arkadeScript: [
                    print.price,
                    print.time,
                    print.nonce,
                    print.intentExpiry,
                    BigInt(print.key),
                    print.signature,
                    BigInt(first.oracle),
                    first.signature,
                    BigInt(second.oracle),
                    second.signature,
                ],
            })
            .from(coin);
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
        const builder = this.contract.functions
            .settleFallback({ arkadeScript: [priceCents, sig0, sig1, sig2] })
            .from(coin);
        return this.addSettlementOutputs(builder, BigInt(coin.value), state, priceCents);
    }

    /**
     * Build a signed BIP-322 intent proof for `reboard()` (`register` or `delete`).
     * `sign(digest, unsignedProof)` must return a BIP-340 signature from `partyIdx`
     * (`0 = longPk`, `1 = shortPk`, `2 = backupPkA`, `3 = backupPkB`).
     */
    buildReboardProof(
        coin: VtxoCoinRef & { prevTx?: Uint8Array },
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
        const { arkProvider, indexer, network } = requireReboardContext(this.client);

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

    private assertBurnPayouts(
        label: string,
        maxSats: bigint,
        opts: {
            longOutSats: bigint;
            longScript: Uint8Array;
            shortOutSats: bigint;
            shortScript: Uint8Array;
            deadline: bigint;
        },
    ): void {
        const shardProg = scriptProgram(this.contract.pkScript);
        const longProg = scriptProgram(opts.longScript);
        const shortProg = scriptProgram(opts.shortScript);
        assertValid(label, {
            deadline: opts.deadline > 0n,
            outputs:
                opts.longOutSats >= 0n &&
                opts.shortOutSats >= 0n &&
                opts.longOutSats + opts.shortOutSats <= maxSats,
            longScript:
                opts.longOutSats === 0n ||
                (isValidXOnlyPubkey(longProg) && !sameBytes(longProg, shardProg)),
            shortScript:
                opts.shortOutSats === 0n ||
                (isValidXOnlyPubkey(shortProg) && !sameBytes(shortProg, shardProg)),
        });
    }

    private addSettlementOutputs(
        builder: Builder,
        locked: bigint,
        state: ShardState,
        settlementCents: bigint,
    ): Builder {
        const { longSats, shortSats } = settleVtxoPayouts(this.terms, settlementCents, locked);
        const longScript = p2trScript(state.longProgram);
        const shortScript = p2trScript(state.shortProgram);
        if (longSats > 0n) builder.to(longScript, longSats);
        if (shortSats > 0n) builder.to(shortScript, shortSats);
        return builder;
    }

    /**
     * Deterministic `arkTx` input outpoint (`checkpointTx.id : 0`) seen by
     * `OP_INSPECTINPUTOUTPOINT` inside `arkd`'s offchain emulator.
     */
    private checkpointOutpoint(coin: VtxoCoinRef, fnName: string): Uint8Array {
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
            requireServerCheckpoint(this.client),
        );
        return outpointBytes({ txid: checkpoints[0].id, vout: 0 });
    }
}
