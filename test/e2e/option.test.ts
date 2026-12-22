import { execSync } from "node:child_process";
import {
    arkade,
    Extension,
    RestIndexerProvider,
    RestOperatorProvider,
    Transaction,
    UnknownPacket,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { p2tr, RawTx } from "@scure/btc-signer";
import { beforeAll, describe, expect, it } from "vitest";
import {
    ANCHOR_SATS,
    ANCHOR_SCRIPT,
    decodeShardState,
    encodeShardMintOutputs,
    encodeShardState,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    FundingCoin,
    type FundingInput,
    OnchainSpend,
    OptionShard,
    p2trScript,
    SeriesKind,
    type ShardCoin,
    type ShardState,
    type ShardTerms,
    STATE_PACKET_TYPE,
    settlePayouts,
} from "../../src";

const ARKD = process.env.ARKD_URL ?? "http://localhost:7070";
const ESPLORA = process.env.ESPLORA_URL ?? "http://localhost:3000/api";
const NBXPLORER = process.env.NBXPLORER_URL ?? "http://localhost:32838";
const BITCOIN_RPC = process.env.BITCOIN_RPC_URL ?? "http://127.0.0.1:18443";
const BITCOIN_AUTH = `Basic ${Buffer.from(
    `${process.env.BITCOIN_RPC_USER ?? "admin1"}:${process.env.BITCOIN_RPC_PASS ?? "123"}`,
).toString("base64")}`;

const REGTEST_NET = { bech32: "bcrt", pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };

interface KeyPair {
    secret: Uint8Array;
    publicKey: Uint8Array;
    /** Key-path P2TR output script for wallet UTXOs (tweaked internal key). */
    walletScript: Uint8Array;
    /** Bech32m bcrt1p... address for `walletScript`. */
    walletAddress: string;
    /** Raw x-only P2TR script (`5120 || publicKey`) for shard payouts. */
    payoutScript: Uint8Array;
}

interface RawTxVout {
    value: number;
    n: number;
    scriptPubKey: { hex: string };
}

interface RawTxInfo {
    txid: string;
    version: number;
    confirmations?: number;
    blockhash?: string;
    vsize: number;
    vout: RawTxVout[];
}

interface MempoolEntry {
    vsize: number;
    ancestorcount: number;
    fees: { base: number; ancestor: number };
}

function makeKey(): KeyPair {
    const secret = schnorr.utils.randomSecretKey();
    const publicKey = schnorr.getPublicKey(secret);
    const payment = p2tr(publicKey, undefined, REGTEST_NET);
    if (!payment.address) throw new Error("failed to derive regtest P2TR address");
    return {
        secret,
        publicKey,
        walletScript: payment.script,
        walletAddress: payment.address,
        payoutScript: p2trScript(publicKey),
    };
}

function makeState(longOwner: KeyPair, shortOwner: KeyPair): ShardState {
    return {
        longPk: longOwner.publicKey,
        longProgram: longOwner.publicKey,
        shortPk: shortOwner.publicKey,
        shortProgram: shortOwner.publicKey,
    };
}

function stateEquals(a: ShardState, b: ShardState): boolean {
    return hex.encode(encodeShardState(a)) === hex.encode(encodeShardState(b));
}

function sign(digest: Uint8Array, who: KeyPair): Uint8Array {
    return schnorr.sign(digest, who.secret);
}

function nowSec(): bigint {
    return BigInt(Math.floor(Date.now() / 1000));
}

async function sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

async function btcRpc<T>(method: string, params: unknown[] = []): Promise<T> {
    const res = await fetch(BITCOIN_RPC, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: BITCOIN_AUTH },
        body: JSON.stringify({ jsonrpc: "1.0", id: "e2e", method, params }),
    });
    const body = (await res.json()) as {
        result: T;
        error: { code: number; message: string } | null;
    };
    if (body.error) {
        throw new Error(`bitcoind ${method}: ${body.error.message} (code ${body.error.code})`);
    }
    return body.result;
}

async function blockCount(): Promise<number> {
    return btcRpc<number>("getblockcount");
}

async function mine(blocks = 1): Promise<string[]> {
    const addr = await btcRpc<string>("getnewaddress");
    const hashes = await btcRpc<string[]>("generatetoaddress", [blocks, addr]);
    const target = await blockCount();
    await Promise.all([waitForEsploraHeight(target), waitForNbxplorerHeight(target)]);
    return hashes;
}

async function waitForNbxplorerHeight(target: number): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(`${NBXPLORER}/v1/cryptos/btc/status`);
            if (res.ok) {
                const status = (await res.json()) as { syncHeight?: number };
                if ((status.syncHeight ?? 0) >= target) return;
            }
        } catch {
            // retry while nbxplorer reconnects/syncs
        }
        await sleep(500);
    }
    throw new Error(`NBXplorer did not reach syncHeight ${target}`);
}

async function waitForEsploraHeight(target: number): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(`${ESPLORA}/blocks/tip/height`);
            if (res.ok) {
                const h = Number(await res.text());
                if (Number.isFinite(h) && h >= target) return;
            }
        } catch {
            // retry while mempool/fulcrum catches up
        }
        await sleep(500);
    }
    throw new Error(`Esplora did not reach height ${target}`);
}

async function waitForEsploraTx(txid: string, minConfirmations = 0): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(`${ESPLORA}/tx/${txid}`);
            if (res.ok) {
                const info = (await res.json()) as {
                    status?: { confirmed?: boolean; block_height?: number };
                };
                if (minConfirmations === 0) return;
                if (info.status?.confirmed && info.status.block_height !== undefined) {
                    const tip = await blockCount();
                    if (tip - info.status.block_height + 1 >= minConfirmations) return;
                }
            }
        } catch {
            // retry while mempool/fulcrum indexes
        }
        await sleep(500);
    }
    throw new Error(`Esplora did not index tx ${txid} with ${minConfirmations} confs`);
}

async function getRawTx(txid: string): Promise<RawTxInfo> {
    return btcRpc<RawTxInfo>("getrawtransaction", [txid, true]);
}

async function getMempoolEntry(txid: string): Promise<MempoolEntry | undefined> {
    try {
        return await btcRpc<MempoolEntry>("getmempoolentry", [txid]);
    } catch {
        return undefined;
    }
}

async function getTxOut(txid: string, vout: number): Promise<unknown> {
    return btcRpc<unknown>("gettxout", [txid, vout, true]);
}

function btcToSats(btc: number): bigint {
    return BigInt(Math.round(btc * 1e8));
}

function outputValueForScript(tx: RawTxInfo, script: Uint8Array): bigint {
    const want = hex.encode(script);
    return tx.vout
        .filter((o) => o.scriptPubKey.hex === want)
        .reduce((sum, o) => sum + btcToSats(o.value), 0n);
}

function readShardStateFromTx(tx: RawTxInfo): ShardState {
    const opReturn = tx.vout.find((o) => o.scriptPubKey.hex.startsWith("6a"));
    if (!opReturn) throw new Error(`tx ${tx.txid} has no OP_RETURN output`);
    const ext = Extension.fromBytes(hex.decode(opReturn.scriptPubKey.hex));
    const packet = ext.getPacketByType(STATE_PACKET_TYPE);
    if (!packet) throw new Error(`tx ${tx.txid} has no packet ${STATE_PACKET_TYPE}`);
    return decodeShardState(packet.serialize());
}

async function fundWalletUtxo(who: KeyPair, sats: bigint, confirm = true): Promise<ShardCoin> {
    const btc = (Number(sats) / 1e8).toFixed(8);
    const txid = await btcRpc<string>("sendtoaddress", [who.walletAddress, btc]);
    const raw = await getRawTx(txid);
    const want = hex.encode(who.walletScript);
    const vout = raw.vout.findIndex((o) => o.scriptPubKey.hex === want);
    if (vout < 0) throw new Error("funded output not found");
    if (confirm) await mine(1);
    return { txid, vout, value: btcToSats(raw.vout[vout].value) };
}

/** Spend one confirmed key-path P2TR wallet UTXO into arbitrary outputs (RBF-enabled). */
async function spendWalletUtxo(
    who: KeyPair,
    utxo: ShardCoin,
    outputs: readonly { script: Uint8Array; amount: bigint }[],
    feeSats: bigint,
): Promise<string> {
    const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
    tx.addInput({
        txid: hex.decode(utxo.txid),
        index: utxo.vout,
        sequence: 0xfffffffd, // BIP-125 RBF signaling
        witnessUtxo: { script: who.walletScript, amount: utxo.value },
        tapInternalKey: who.publicKey,
    });
    let totalOut = 0n;
    for (const out of outputs) {
        tx.addOutput({ script: out.script, amount: out.amount });
        totalOut += out.amount;
    }
    const change = utxo.value - totalOut - feeSats;
    if (change < 0n)
        throw new Error(`wallet input too small: ${utxo.value} < ${totalOut + feeSats}`);
    if (change > 546n) tx.addOutput({ script: who.walletScript, amount: change });
    tx.signIdx(who.secret, 0);
    tx.finalizeIdx(0);
    return btcRpc<string>("sendrawtransaction", [hex.encode(tx.extract())]);
}

/** Mint a shard UTXO from a fresh wallet UTXO; returns both the shard coin and its parent wallet UTXO. */
async function mintShard(
    shard: OptionShard,
    funder: KeyPair,
    collateralSats: bigint,
    state: ShardState,
    opts: { confirmBlocks?: number; feeSats?: bigint } = {},
): Promise<{ coin: ShardCoin; walletUtxo: ShardCoin }> {
    const feeSats = opts.feeSats ?? 4_000n;
    const walletUtxo = await fundWalletUtxo(funder, collateralSats + feeSats + 50_000n, true);
    const txid = await spendWalletUtxo(
        funder,
        walletUtxo,
        shard.mintOutputs(collateralSats, state),
        feeSats,
    );
    const confirmBlocks = opts.confirmBlocks ?? 2;
    if (confirmBlocks > 0) await mine(confirmBlocks);
    await waitForEsploraTx(txid, confirmBlocks);
    return { coin: { txid, vout: 0, value: collateralSats }, walletUtxo };
}

/** Fund a `FundingCoin` deposit from a fresh wallet UTXO. */
async function fundDeposit(
    funding: FundingCoin,
    owner: KeyPair,
    sats: bigint,
    opts: { confirmBlocks?: number; feeSats?: bigint } = {},
): Promise<{ input: FundingInput; walletUtxo: ShardCoin }> {
    const feeSats = opts.feeSats ?? 4_000n;
    const walletUtxo = await fundWalletUtxo(owner, sats + feeSats + 50_000n, true);
    const txid = await spendWalletUtxo(
        owner,
        walletUtxo,
        funding.depositOutputs(sats, owner.publicKey),
        feeSats,
    );
    const confirmBlocks = opts.confirmBlocks ?? 2;
    if (confirmBlocks > 0) await mine(confirmBlocks);
    await waitForEsploraTx(txid, confirmBlocks);
    const coin: ShardCoin = { txid, vout: 0, value: sats };
    const input = funding.input(coin, (digest) => schnorr.sign(digest, owner.secret));
    return { input, walletUtxo };
}

/** Broadcast a higher-fee conflicting L1 spend of `walletUtxo` to RBF-replace an unconfirmed tx. */
async function rbfDoubleSpend(
    who: KeyPair,
    walletUtxo: ShardCoin,
    feeSats = 15_000n,
): Promise<string> {
    const txid = await spendWalletUtxo(who, walletUtxo, [], feeSats);
    await mine(1);
    return txid;
}

/**
 * Build and broadcast a CPFP child spending `parentTxid`'s 240-sat P2A anchor (`51024e73`)
 * alongside an owner wallet UTXO — directly to Bitcoin Core with ZERO operator involvement.
 */
async function cpfpViaP2A(
    owner: KeyPair,
    parentTxid: string,
    version: 2 | 3,
    cpfpFeeSats: bigint,
): Promise<string> {
    const parent = await getRawTx(parentTxid);
    const anchorHex = hex.encode(ANCHOR_SCRIPT);
    const anchorVout = parent.vout.findIndex(
        (o) => o.scriptPubKey.hex === anchorHex && btcToSats(o.value) === ANCHOR_SATS,
    );
    if (anchorVout < 0) throw new Error(`tx ${parentTxid} has no 240-sat P2A anchor`);

    const feeUtxo = await fundWalletUtxo(owner, cpfpFeeSats + 50_000n, true);
    const tx = new Transaction({ version, allowUnknownOutputs: true });
    // Input 0: P2A anyone-can-spend witness v1 output (empty witness stack in serialized raw tx).
    tx.addInput({
        txid: hex.decode(parentTxid),
        index: anchorVout,
        sequence: 0xfffffffe,
        witnessUtxo: { script: ANCHOR_SCRIPT, amount: ANCHOR_SATS },
    });
    // Input 1: owner's confirmed key-path P2TR UTXO paying the package fee.
    tx.addInput({
        txid: hex.decode(feeUtxo.txid),
        index: feeUtxo.vout,
        sequence: 0xfffffffe,
        witnessUtxo: { script: owner.walletScript, amount: feeUtxo.value },
        tapInternalKey: owner.publicKey,
    });
    const outAmount = ANCHOR_SATS + feeUtxo.value - cpfpFeeSats;
    tx.addOutput({ script: owner.walletScript, amount: outAmount });
    tx.signIdx(owner.secret, 1);
    const sig = tx.getInput(1).tapKeySig;
    if (!sig) throw new Error("failed to sign CPFP fee input");
    const raw = RawTx.encode({
        version,
        segwitFlag: true,
        inputs: [
            {
                txid: hex.decode(parentTxid),
                index: anchorVout,
                finalScriptSig: new Uint8Array(),
                sequence: 0xfffffffe,
            },
            {
                txid: hex.decode(feeUtxo.txid),
                index: feeUtxo.vout,
                finalScriptSig: new Uint8Array(),
                sequence: 0xfffffffe,
            },
        ],
        outputs: [{ amount: outAmount, script: owner.walletScript }],
        witnesses: [[], [sig]],
        lockTime: 0,
    });
    return btcRpc<string>("sendrawtransaction", [hex.encode(raw)]);
}

async function submitRawPsbt(client: arkade.Arkade, tx: Transaction): Promise<string> {
    const provider = (
        client as unknown as {
            arkProvider: { cosignOnchainTx: (psbtB64: string) => Promise<string> };
        }
    ).arkProvider;
    return provider.cosignOnchainTx(base64.encode(tx.toPSBT()));
}

function makeTerms(
    oracles: readonly [KeyPair, KeyPair, KeyPair],
    guardians: readonly [KeyPair, KeyPair],
): ShardTerms {
    // Past expiry (>24h ago, aligned to 5-min grid) so settleFallback is open deterministically
    // without waiting on an external oracle feed, while still exercising the full v3 P2A payout path.
    const expiry = ((nowSec() - FALLBACK_DELAY_SECONDS - 600n) / 300n) * 300n;
    return {
        kind: SeriesKind.Call,
        strikeCents: 10_000_000n, // $100,000
        limitCents: 15_000_000n, // $150,000 cap
        expiry,
        oraclePks: [oracles[0].publicKey, oracles[1].publicKey, oracles[2].publicKey],
        backupPks: [guardians[0].publicKey, guardians[1].publicKey],
        maxSettleFeeSats: 5_000n,
        emergencyDelaySeconds: 1_024n,
    };
}

describe("OptionShard regtest end-to-end (arkd v0.9.29, mainnet relay rules)", () => {
    let client: arkade.Arkade;
    let oracles: readonly [KeyPair, KeyPair, KeyPair];
    let guardians: readonly [KeyPair, KeyPair];
    let terms: ShardTerms;
    let shard: OptionShard;
    let funding: FundingCoin;

    beforeAll(async () => {
        const infoRes = await fetch(`${ARKD}/v1/info`);
        expect(infoRes.ok).toBe(true);
        const info = (await infoRes.json()) as { version?: string; boardingExitDelay?: string };
        expect(info.version).toContain("0.9.29");

        // Confirm Bitcoin Core enforces mainnet standardness and relay rules.
        const mempoolInfo = await btcRpc<{ minrelaytxfee: number }>("getmempoolinfo");
        expect(mempoolInfo.minrelaytxfee).toBeGreaterThanOrEqual(0.00001);

        // Probe acceptnonstdtxn=0: a dust P2TR output (100 sats) must be rejected by testmempoolaccept.
        const probeOwner = makeKey();
        const probeUtxo = await fundWalletUtxo(probeOwner, 20_000n, true);
        const dustTx = new Transaction({ version: 2, allowUnknownOutputs: true });
        dustTx.addInput({
            txid: hex.decode(probeUtxo.txid),
            index: probeUtxo.vout,
            sequence: 0xfffffffd,
            witnessUtxo: { script: probeOwner.walletScript, amount: probeUtxo.value },
            tapInternalKey: probeOwner.publicKey,
        });
        dustTx.addOutput({ script: probeOwner.walletScript, amount: 100n });
        dustTx.addOutput({ script: probeOwner.walletScript, amount: 15_000n });
        dustTx.signIdx(probeOwner.secret, 0);
        dustTx.finalizeIdx(0);
        const probeAccept = await btcRpc<Array<{ allowed: boolean; "reject-reason"?: string }>>(
            "testmempoolaccept",
            [[hex.encode(dustTx.extract())]],
        );
        expect(probeAccept[0].allowed).toBe(false);
        expect(probeAccept[0]["reject-reason"]).toContain("dust");

        client = await arkade.Arkade.connect({
            arkade: new RestOperatorProvider(ARKD),
            indexer: new RestIndexerProvider(ARKD),
        });
        oracles = [makeKey(), makeKey(), makeKey()] as const;
        guardians = [makeKey(), makeKey()] as const;
        terms = makeTerms(oracles, guardians);
        shard = await OptionShard.create(client, terms);
        funding = await FundingCoin.create(client, terms);
    }, 120_000);

    it("1. runs a shard's whole life from mint through transfer, fillSale, split, merge, netBurn, to settlement of the netBurn survivor", {
        timeout: 300_000,
    }, async () => {
        const alice = makeKey();
        const bob = makeKey();
        const carol = makeKey();
        const dave = makeKey();
        const eve = makeKey();
        const funder = makeKey();
        const dl = nowSec() + 3_600n;

        // 1a. Mint 300,000-sat shard (Alice, Bob) and confirm 2 blocks.
        const stateAB = makeState(alice, bob);
        const { coin: minted } = await mintShard(shard, funder, 300_000n, stateAB);
        const mintTx = await getRawTx(minted.txid);
        expect(btcToSats(mintTx.vout[0].value)).toBe(300_000n);
        expect(stateEquals(readShardStateFromTx(mintTx), stateAB)).toBe(true);

        // 1b. Transfer Long from Alice to Carol.
        const { input: depTransfer } = await fundDeposit(funding, carol, 30_000n);
        const txTransferId = await shard
            .transfer(minted, stateAB, {
                side: "long",
                newPk: carol.publicKey,
                newProgram: carol.publicKey,
                ownerSig: sign(
                    shard.transferDigest(minted, "long", carol.publicKey, carol.publicKey),
                    alice,
                ),
            })
            .fund(depTransfer)
            .change(carol.payoutScript)
            .fee(8_000n)
            .send();
        await mine(2);
        await waitForEsploraTx(txTransferId, 2);
        const txTransfer = await getRawTx(txTransferId);
        const stateCB = makeState(carol, bob);
        expect(txTransfer.confirmations).toBeGreaterThanOrEqual(2);
        expect(btcToSats(txTransfer.vout[0].value)).toBe(300_000n);
        expect(stateEquals(readShardStateFromTx(txTransfer), stateCB)).toBe(true);
        expect(outputValueForScript(txTransfer, carol.payoutScript)).toBe(
            30_000n - ANCHOR_SATS - 8_000n,
        );

        // 1c. Atomic sell (`fillSale`): Carol sells Long to Dave for 40,000 sats.
        const coinCB: ShardCoin = { txid: txTransferId, vout: 0, value: 300_000n };
        const salePrice = 40_000n;
        const { input: depBuy } = await fundDeposit(funding, dave, 60_000n);
        const txSaleId = await shard
            .fillSale(coinCB, stateCB, {
                side: "long",
                buyerPk: dave.publicKey,
                buyerProgram: dave.publicKey,
                minSats: salePrice,
                sellerScript: carol.payoutScript,
                deadline: dl,
                sellerSig: sign(
                    shard.sellDigest(coinCB, "long", salePrice, carol.payoutScript, dl),
                    carol,
                ),
            })
            .fund(depBuy)
            .change(dave.payoutScript)
            .fee(8_000n)
            .send();
        await mine(2);
        await waitForEsploraTx(txSaleId, 2);
        const txSale = await getRawTx(txSaleId);
        const stateDB = makeState(dave, bob);
        expect(btcToSats(txSale.vout[0].value)).toBe(300_000n);
        expect(stateEquals(readShardStateFromTx(txSale), stateDB)).toBe(true);
        expect(outputValueForScript(txSale, carol.payoutScript)).toBe(salePrice);
        expect(outputValueForScript(txSale, dave.payoutScript)).toBe(
            60_000n - salePrice - ANCHOR_SATS - 8_000n,
        );

        // 1d. Split 300,000 -> 150,000 + 150,000.
        const coinDB: ShardCoin = { txid: txSaleId, vout: 0, value: 300_000n };
        const { input: depSplit } = await fundDeposit(funding, dave, 30_000n);
        const txSplitId = await shard
            .split(coinDB, stateDB, {
                side: "long",
                splitSats: 150_000n,
                ownerSig: sign(shard.splitDigest(coinDB, "long", 150_000n), dave),
            })
            .fund(depSplit)
            .change(dave.payoutScript)
            .fee(8_000n)
            .send();
        await mine(2);
        await waitForEsploraTx(txSplitId, 2);
        const txSplit = await getRawTx(txSplitId);
        expect(btcToSats(txSplit.vout[0].value)).toBe(150_000n);
        expect(btcToSats(txSplit.vout[1].value)).toBe(150_000n);
        expect(stateEquals(readShardStateFromTx(txSplit), stateDB)).toBe(true);

        // 1e. Merge both 2-conf halves back into one 300,000-sat shard (Dave, Bob).
        const half0: ShardCoin = { txid: txSplitId, vout: 0, value: 150_000n };
        const half1: ShardCoin = { txid: txSplitId, vout: 1, value: 150_000n };
        const { input: depMerge } = await fundDeposit(funding, dave, 30_000n);
        const txMergeId = await shard
            .merge(
                half0,
                half1,
                stateDB,
                "long",
                sign(shard.mergeDigest(half0, half1, "long"), dave),
            )
            .fund(depMerge)
            .change(dave.payoutScript)
            .fee(10_000n)
            .send();
        await mine(2);
        await waitForEsploraTx(txMergeId, 2);
        const txMerge = await getRawTx(txMergeId);
        expect(btcToSats(txMerge.vout[0].value)).toBe(300_000n);
        expect(stateEquals(readShardStateFromTx(txMerge), stateDB)).toBe(true);

        // 1f. Cross-counterparty `netBurn`: Dave is Long on Shard 0 (Dave, Bob) and Short on
        // Shard 1 (Eve, Dave). Dave releases his 300,000 sats and leaves survivor (Eve, Bob)
        // without Eve or Bob signing.
        const coinA: ShardCoin = { txid: txMergeId, vout: 0, value: 300_000n };
        const stateED = makeState(eve, dave);
        const { coin: coinB } = await mintShard(shard, funder, 300_000n, stateED);
        const netBurnRelease = 289_760n; // 300,000 - 240 anchor - 10,000 miner fee
        const nbDigest = shard.netBurnDigest(
            coinA,
            coinB,
            netBurnRelease,
            dave.payoutScript,
            0n,
            dave.payoutScript,
            dl,
        );
        const txNetBurnId = await shard
            .netBurn(coinA, stateDB, coinB, stateED, {
                longOutSats: netBurnRelease,
                longScript: dave.payoutScript,
                shortOutSats: 0n,
                shortScript: dave.payoutScript,
                deadline: dl,
                longSig: sign(nbDigest, dave),
                shortSig: sign(nbDigest, dave),
            })
            .fee(300_000n - netBurnRelease - ANCHOR_SATS)
            .send();
        await mine(2);
        await waitForEsploraTx(txNetBurnId, 2);
        const txNetBurn = await getRawTx(txNetBurnId);
        const stateEB = makeState(eve, bob);
        expect(btcToSats(txNetBurn.vout[0].value)).toBe(300_000n);
        expect(stateEquals(readShardStateFromTx(txNetBurn), stateEB)).toBe(true);
        expect(outputValueForScript(txNetBurn, dave.payoutScript)).toBe(netBurnRelease);

        // 1g. Settle the `netBurn` survivor (Eve, Bob) at $120,000 (ITM call) via v3 TRUC + P2A.
        const survivor: ShardCoin = { txid: txNetBurnId, vout: 0, value: 300_000n };
        const fixPriceCents = 12_000_000n;
        const settleFee = 4_500n; // includes 240-sat P2A anchor + 4,260 miner fee (~3.55 sat/vB)
        const fbDigest = fallbackFixingDigest(terms.expiry, fixPriceCents);
        const txSettleId = await shard
            .settleFallback(
                survivor,
                stateEB,
                fixPriceCents,
                [
                    sign(fbDigest, oracles[0]),
                    sign(fbDigest, oracles[1]),
                    sign(fbDigest, oracles[2]),
                ],
                settleFee,
            )
            .send();
        await mine(1);
        await waitForEsploraTx(txSettleId, 1);
        const txSettle = await getRawTx(txSettleId);
        const expected = settlePayouts(terms, fixPriceCents, 300_000n, settleFee);
        expect(txSettle.version).toBe(3);
        expect(txSettle.confirmations).toBeGreaterThanOrEqual(1);
        expect(outputValueForScript(txSettle, eve.payoutScript)).toBe(expected.longSats);
        expect(outputValueForScript(txSettle, bob.payoutScript)).toBe(expected.shortSats);
        expect(outputValueForScript(txSettle, ANCHOR_SCRIPT)).toBe(ANCHOR_SATS);
        expect(expected.longSats + expected.shortSats + settleFee).toBe(300_000n);

        // Bonus: verify FundingCoin.withdraw() returns an unused 2-conf deposit on L1.
        const { input: unusedDep } = await fundDeposit(funding, alice, 20_000n);
        const txWithdrawId = await funding
            .withdraw(unusedDep.coin, unusedDep.sign)
            .change(alice.payoutScript)
            .fee(3_000n)
            .send();
        await mine(1);
        const txWithdraw = await getRawTx(txWithdrawId);
        expect(outputValueForScript(txWithdraw, alice.payoutScript)).toBe(
            20_000n - ANCHOR_SATS - 3_000n,
        );
    });

    it("2. refuses all five freeze attempts (F1-F5) under real L1 RBF double-spends, and each shard still spends honestly", {
        timeout: 300_000,
    }, async () => {
        const alice = makeKey();
        const bob = makeKey();
        const funder = makeKey();
        const state = makeState(alice, bob);

        const honestRefresh = async (coin: ShardCoin) => {
            const { input: dep } = await fundDeposit(funding, alice, 30_000n);
            const txid = await shard
                .refresh(coin, state, "long", sign(shard.refreshDigest(coin, "long"), alice))
                .fund(dep)
                .change(alice.payoutScript)
                .fee(8_000n)
                .send();
            await mine(1);
            const raw = await getRawTx(txid);
            expect(raw.confirmations).toBeGreaterThanOrEqual(1);
            expect(btcToSats(raw.vout[0].value)).toBe(coin.value);
            expect(stateEquals(readShardStateFromTx(raw), state)).toBe(true);
        };

        // F1: ordinary RBF wallet input attached to refresh -> refused by lockedInputs().
        {
            const { coin } = await mintShard(shard, funder, 100_000n, state);
            const attacker = makeKey();
            const walletIn = await fundWalletUtxo(attacker, 20_000n, true);
            const psbt = shard
                .refresh(coin, state, "short", sign(shard.refreshDigest(coin, "short"), bob))
                .anchor(false)
                .build();
            psbt.addInput({
                txid: hex.decode(walletIn.txid),
                index: walletIn.vout,
                sequence: 0xfffffffd,
                witnessUtxo: { script: attacker.walletScript, amount: walletIn.value },
                tapInternalKey: attacker.publicKey,
            });
            psbt.addOutput({ script: attacker.walletScript, amount: walletIn.value - 2_000n });
            psbt.signIdx(attacker.secret, 1);
            await expect(submitRawPsbt(client, psbt)).rejects.toThrow();
            await rbfDoubleSpend(attacker, walletIn);
            await honestRefresh(coin);
        }

        // F2: unconfirmed FundingCoin deposit, RBF double-spent on L1 -> refused by BIP-68.
        {
            const { coin } = await mintShard(shard, funder, 100_000n, state);
            const { input: unconfDep, walletUtxo } = await fundDeposit(funding, bob, 25_000n, {
                confirmBlocks: 0,
                feeSats: 1_000n,
            });
            expect(await getMempoolEntry(unconfDep.coin.txid)).toBeDefined();
            await expect(
                shard
                    .refresh(coin, state, "short", sign(shard.refreshDigest(coin, "short"), bob))
                    .fund(unconfDep)
                    .change(bob.payoutScript)
                    .fee(4_000n)
                    .send(),
            ).rejects.toThrow();
            // Real L1 RBF replaces the unconfirmed deposit tx permanently.
            await rbfDoubleSpend(bob, walletUtxo);
            expect(await getMempoolEntry(unconfDep.coin.txid)).toBeUndefined();
            await honestRefresh(coin);
        }

        // F3: unconfirmed decoy shard merged in, RBF double-spent on L1 -> refused by BIP-68.
        {
            const { coin } = await mintShard(shard, funder, 100_000n, state);
            const { input: dep } = await fundDeposit(funding, bob, 30_000n);
            const { coin: decoy, walletUtxo } = await mintShard(shard, bob, 100_000n, state, {
                confirmBlocks: 0,
                feeSats: 1_000n,
            });
            expect(await getMempoolEntry(decoy.txid)).toBeDefined();
            await expect(
                shard
                    .merge(
                        coin,
                        decoy,
                        state,
                        "short",
                        sign(shard.mergeDigest(coin, decoy, "short"), bob),
                    )
                    .fund(dep)
                    .change(bob.payoutScript)
                    .fee(8_000n)
                    .send(),
            ).rejects.toThrow();
            await rbfDoubleSpend(bob, walletUtxo);
            expect(await getMempoolEntry(decoy.txid)).toBeUndefined();
            await honestRefresh(coin);
        }

        // F4: unconfirmed decoy shard with sequence stripped to 0xffffffff, RBF double-spent ->
        // refused by contract sequence check.
        {
            const { coin } = await mintShard(shard, funder, 100_000n, state);
            const { input: dep } = await fundDeposit(funding, bob, 30_000n);
            const { coin: decoy, walletUtxo } = await mintShard(shard, bob, 100_000n, state, {
                confirmBlocks: 0,
                feeSats: 1_000n,
            });
            expect(await getMempoolEntry(decoy.txid)).toBeDefined();
            const tampered = shard
                .merge(
                    coin,
                    decoy,
                    state,
                    "short",
                    sign(shard.mergeDigest(coin, decoy, "short"), bob),
                )
                .fund(dep)
                .change(bob.payoutScript)
                .fee(8_000n)
                .build();
            tampered.updateInput(1, { sequence: 0xffffffff });
            await expect(submitRawPsbt(client, tampered)).rejects.toThrow();
            await rbfDoubleSpend(bob, walletUtxo);
            expect(await getMempoolEntry(decoy.txid)).toBeUndefined();
            await honestRefresh(coin);
        }

        // F5: reuse an already-signed deposit for a second shard -> refused by arkd.
        {
            const { coin: shardA } = await mintShard(shard, funder, 100_000n, state);
            const { coin: shardB } = await mintShard(shard, funder, 100_000n, state);
            const { input: sharedDep } = await fundDeposit(funding, bob, 30_000n);

            const txA = await shard
                .refresh(shardA, state, "short", sign(shard.refreshDigest(shardA, "short"), bob))
                .fund(sharedDep)
                .change(bob.payoutScript)
                .fee(8_000n)
                .send();
            expect(await getMempoolEntry(txA)).toBeDefined();

            // Attempt to reuse the exact same deposit on shardB at higher fee.
            await expect(
                shard
                    .refresh(
                        shardB,
                        state,
                        "short",
                        sign(shard.refreshDigest(shardB, "short"), bob),
                    )
                    .fund(sharedDep)
                    .change(bob.payoutScript)
                    .fee(12_000n)
                    .send(),
            ).rejects.toThrow();

            await mine(1);
            expect((await getRawTx(txA)).confirmations).toBeGreaterThanOrEqual(1);
            await honestRefresh(shardB);
        }
    });

    it("3. control: original 0f2de8a contract DOES freeze when an attacker RBF-double-spends a wallet input", {
        timeout: 180_000,
    }, async () => {
        const legacyArtifact = JSON.parse(
            execSync("git show 0f2de8a:src/artifacts/OptionShard.json", {
                encoding: "utf8",
                maxBuffer: 10 * 1024 * 1024,
            }),
        ) as Parameters<typeof arkade.programFromArtifact>[0];
        const legacyProgram = arkade.programFromArtifact(legacyArtifact, {
            singleOperatorKey: true,
        });
        const [oraclePk, oracleB, oracleC] = terms.oraclePks;
        const [backupPkA, backupPkB] = terms.backupPks;
        const legacyContract = client.contract(legacyProgram, {
            kind: BigInt(terms.kind),
            strikeCents: terms.strikeCents,
            limitCents: terms.limitCents,
            expiry: terms.expiry,
            oraclePk,
            oracleB,
            oracleC,
            backupPkA,
            backupPkB,
            maxSettleFeeSats: terms.maxSettleFeeSats,
            emergencyDelay: 4_194_306n, // 1024s BIP-68 time-encoded (0x400002)
        });

        const alice = makeKey();
        const bob = makeKey();
        const attacker = makeKey();
        const state = makeState(alice, bob);
        const stateBytes = encodeShardState(state);

        // Mint a 100,000-sat legacy shard and confirm 2 blocks.
        const mintUtxo = await fundWalletUtxo(alice, 150_000n, true);
        const legacyMintTxid = await spendWalletUtxo(
            alice,
            mintUtxo,
            encodeShardMintOutputs(legacyContract.pkScript, 100_000n, stateBytes),
            4_000n,
        );
        await mine(2);
        await waitForEsploraTx(legacyMintTxid, 2);
        const legacyCoin: ShardCoin = { txid: legacyMintTxid, vout: 0, value: 100_000n };

        // Attacker spends legacy shard via 0f2de8a's permissionless refresh() + an RBF wallet input
        // at low fee (~2 sat/vB, below 5 sat/vB blockmintxfee so it stays in mempool).
        const rbfUtxo = await fundWalletUtxo(attacker, 20_000n, true);
        const attackPsbt = new OnchainSpend(
            client,
            [{ contract: legacyContract, fn: "refresh", args: [], coin: legacyCoin }],
            [{ script: legacyContract.pkScript, amount: 100_000n }],
            [new UnknownPacket(STATE_PACKET_TYPE, stateBytes)],
        )
            .anchor(false)
            .build();
        attackPsbt.addInput({
            txid: hex.decode(rbfUtxo.txid),
            index: rbfUtxo.vout,
            sequence: 0xfffffffd,
            witnessUtxo: { script: attacker.walletScript, amount: rbfUtxo.value },
            tapInternalKey: attacker.publicKey,
        });
        attackPsbt.addOutput({ script: attacker.walletScript, amount: rbfUtxo.value - 1_500n });
        attackPsbt.signIdx(attacker.secret, 1);

        // Original 0f2de8a contract accepts the wallet input -> arkd SIGNS and broadcasts it!
        const freezeTxid = await submitRawPsbt(client, attackPsbt);
        expect(await getMempoolEntry(freezeTxid)).toBeDefined();

        // Attacker immediately RBF-double-spends the wallet input on L1 and mines a block.
        await rbfDoubleSpend(attacker, rbfUtxo, 15_000n);
        expect(await getMempoolEntry(freezeTxid)).toBeUndefined();

        // The legacy shard UTXO is STILL unspent onchain in Bitcoin Core...
        expect(await getTxOut(legacyCoin.txid, legacyCoin.vout)).not.toBeNull();

        // ...yet arkd REFUSES any honest spend of it because it already signed freezeTxid!
        const honestFeeUtxo = await fundWalletUtxo(alice, 20_000n, true);
        const honestPsbt = new OnchainSpend(
            client,
            [{ contract: legacyContract, fn: "refresh", args: [], coin: legacyCoin }],
            [{ script: legacyContract.pkScript, amount: 100_000n }],
            [new UnknownPacket(STATE_PACKET_TYPE, stateBytes)],
        )
            .anchor(false)
            .build();
        honestPsbt.addInput({
            txid: hex.decode(honestFeeUtxo.txid),
            index: honestFeeUtxo.vout,
            sequence: 0xfffffffe,
            witnessUtxo: { script: alice.walletScript, amount: honestFeeUtxo.value },
            tapInternalKey: alice.publicKey,
        });
        honestPsbt.addOutput({ script: alice.walletScript, amount: honestFeeUtxo.value - 8_000n });
        honestPsbt.signIdx(alice.secret, 1);

        await expect(submitRawPsbt(client, honestPsbt)).rejects.toThrow();
    });

    it("4. speeds up a stuck v3 settlement and a stuck chain of three v2 moves via P2A CPFP without the operator", {
        timeout: 300_000,
    }, async () => {
        const alice = makeKey();
        const bob = makeKey();
        const funder = makeKey();
        const state = makeState(alice, bob);

        // 4A. Stuck v3 settlement (below 5 sat/vB blockmintxfee) -> Long owner CPFP-bumps via
        // its 240-sat P2A anchor with a v3 child, without calling arkd.
        {
            const { coin } = await mintShard(shard, funder, 200_000n, state);
            const fixPriceCents = 12_500_000n;
            const fbDigest = fallbackFixingDigest(terms.expiry, fixPriceCents);
            // 1,800 sats total = 240 anchor + 1,560 miner fee (~1.3 sat/vB: relays, below 3 sat/vB block floor).
            const settleTxid = await shard
                .settleFallback(
                    coin,
                    state,
                    fixPriceCents,
                    [
                        sign(fbDigest, oracles[0]),
                        sign(fbDigest, oracles[1]),
                        sign(fbDigest, oracles[2]),
                    ],
                    1_800n,
                )
                .send();
            expect(await getMempoolEntry(settleTxid)).toBeDefined();

            // Mine a block: the low-fee settlement remains stuck in the mempool.
            await mine(1);
            expect(await getMempoolEntry(settleTxid)).toBeDefined();

            // Long owner bumps via v3 TRUC P2A CPFP directly on Bitcoin Core (no operator).
            const cpfpTxid = await cpfpViaP2A(alice, settleTxid, 3, 10_000n);
            await mine(1);
            const settledTx = await getRawTx(settleTxid);
            const childTx = await getRawTx(cpfpTxid);
            expect(settledTx.version).toBe(3);
            expect(childTx.version).toBe(3);
            expect(settledTx.confirmations).toBeGreaterThanOrEqual(1);
            expect(childTx.confirmations).toBeGreaterThanOrEqual(1);
            expect(settledTx.blockhash).toBe(childTx.blockhash);
        }

        // 4B. Stuck chain of three v2 moves -> Short owner (the other side) CPFP-bumps the tail
        // move's 240-sat P2A anchor with a v2 child, without calling arkd.
        {
            const { coin: c0 } = await mintShard(shard, funder, 200_000n, state);
            const { input: d1 } = await fundDeposit(funding, alice, 25_000n);
            const { input: d2 } = await fundDeposit(funding, alice, 25_000n);
            const { input: d3 } = await fundDeposit(funding, alice, 25_000n);

            // Each v2 move pays 1,500 sats miner fee (~1.4 sat/vB: relays, below 3 sat/vB block floor).
            const m1 = await shard
                .refresh(c0, state, "long", sign(shard.refreshDigest(c0, "long"), alice))
                .fund(d1)
                .requireConfirmedShard(false)
                .change(alice.payoutScript)
                .fee(1_500n)
                .send();
            await waitForEsploraTx(m1, 0);

            const c1: ShardCoin = { txid: m1, vout: 0, value: 200_000n };
            const m2 = await shard
                .refresh(c1, state, "long", sign(shard.refreshDigest(c1, "long"), alice))
                .fund(d2)
                .requireConfirmedShard(false)
                .change(alice.payoutScript)
                .fee(1_500n)
                .send();
            await waitForEsploraTx(m2, 0);

            const c2: ShardCoin = { txid: m2, vout: 0, value: 200_000n };
            const m3 = await shard
                .refresh(c2, state, "long", sign(shard.refreshDigest(c2, "long"), alice))
                .fund(d3)
                .requireConfirmedShard(false)
                .change(alice.payoutScript)
                .fee(1_500n)
                .send();

            expect(await getMempoolEntry(m1)).toBeDefined();
            expect(await getMempoolEntry(m2)).toBeDefined();
            expect(await getMempoolEntry(m3)).toBeDefined();

            // Mine a block: all three low-fee moves remain stuck in the mempool.
            await mine(1);
            expect(await getMempoolEntry(m1)).toBeDefined();
            expect(await getMempoolEntry(m2)).toBeDefined();
            expect(await getMempoolEntry(m3)).toBeDefined();

            // Short owner (Bob) bumps the 3-move chain via m3's P2A anchor (no operator).
            const cpfpTxid = await cpfpViaP2A(bob, m3, 2, 25_000n);
            await mine(1);

            const [r1, r2, r3, rc] = await Promise.all([
                getRawTx(m1),
                getRawTx(m2),
                getRawTx(m3),
                getRawTx(cpfpTxid),
            ]);
            expect(r1.confirmations).toBeGreaterThanOrEqual(1);
            expect(r2.confirmations).toBeGreaterThanOrEqual(1);
            expect(r3.confirmations).toBeGreaterThanOrEqual(1);
            expect(rc.confirmations).toBeGreaterThanOrEqual(1);
            expect(r1.blockhash).toBe(rc.blockhash);
            expect(r2.blockhash).toBe(rc.blockhash);
            expect(r3.blockhash).toBe(rc.blockhash);
        }
    });

    it("5. runs three back-to-back moves with no block mined between them", {
        timeout: 180_000,
    }, async () => {
        const alice = makeKey();
        const bob = makeKey();
        const carol = makeKey();
        const dave = makeKey();
        const eve = makeKey();
        const funder = makeKey();

        const s0 = makeState(alice, bob);
        const { coin: c0 } = await mintShard(shard, funder, 200_000n, s0);
        const { input: d1 } = await fundDeposit(funding, alice, 30_000n);
        const { input: d2 } = await fundDeposit(funding, carol, 30_000n);
        const { input: d3 } = await fundDeposit(funding, dave, 30_000n);

        const heightBefore = await blockCount();

        // Move 1: Alice -> Carol (0 blocks between moves).
        const tx1 = await shard
            .transfer(c0, s0, {
                side: "long",
                newPk: carol.publicKey,
                newProgram: carol.publicKey,
                ownerSig: sign(
                    shard.transferDigest(c0, "long", carol.publicKey, carol.publicKey),
                    alice,
                ),
            })
            .fund(d1)
            .requireConfirmedShard(false)
            .change(alice.payoutScript)
            .fee(8_000n)
            .send();
        await waitForEsploraTx(tx1, 0);

        // Move 2: Carol -> Dave.
        const c1: ShardCoin = { txid: tx1, vout: 0, value: 200_000n };
        const s1 = makeState(carol, bob);
        const tx2 = await shard
            .transfer(c1, s1, {
                side: "long",
                newPk: dave.publicKey,
                newProgram: dave.publicKey,
                ownerSig: sign(
                    shard.transferDigest(c1, "long", dave.publicKey, dave.publicKey),
                    carol,
                ),
            })
            .fund(d2)
            .requireConfirmedShard(false)
            .change(carol.payoutScript)
            .fee(8_000n)
            .send();
        await waitForEsploraTx(tx2, 0);

        // Move 3: Dave -> Eve.
        const c2: ShardCoin = { txid: tx2, vout: 0, value: 200_000n };
        const s2 = makeState(dave, bob);
        const tx3 = await shard
            .transfer(c2, s2, {
                side: "long",
                newPk: eve.publicKey,
                newProgram: eve.publicKey,
                ownerSig: sign(
                    shard.transferDigest(c2, "long", eve.publicKey, eve.publicKey),
                    dave,
                ),
            })
            .fund(d3)
            .requireConfirmedShard(false)
            .change(dave.payoutScript)
            .fee(8_000n)
            .send();

        // No block was mined between any of the three moves.
        expect(await blockCount()).toBe(heightBefore);
        const entry3 = await getMempoolEntry(tx3);
        expect(entry3).toBeDefined();
        expect(entry3?.ancestorcount).toBe(3);

        // Mine one block: all three confirm together with final state (Eve, Bob).
        await mine(1);
        const [r1, r2, r3] = await Promise.all([getRawTx(tx1), getRawTx(tx2), getRawTx(tx3)]);
        expect(r1.confirmations).toBeGreaterThanOrEqual(1);
        expect(r2.confirmations).toBeGreaterThanOrEqual(1);
        expect(r3.confirmations).toBeGreaterThanOrEqual(1);
        expect(r1.blockhash).toBe(r3.blockhash);
        expect(r2.blockhash).toBe(r3.blockhash);
        expect(stateEquals(readShardStateFromTx(r3), makeState(eve, bob))).toBe(true);
    });
});
