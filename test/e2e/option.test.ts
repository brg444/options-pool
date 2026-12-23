import { execSync } from "node:child_process";
import {
    arkade,
    Extension,
    RestIndexerProvider,
    RestOperatorProvider,
    Transaction,
    UnknownPacket,
} from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { p2tr, RawTx } from "@scure/btc-signer";
import { beforeAll, describe, expect, it } from "vitest";
import {
    ANCHOR_SATS,
    ANCHOR_SCRIPT,
    centsOf,
    type DiaPrint,
    decodeShardState,
    encodeShardMintOutputs,
    encodeShardState,
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    FundingCoin,
    type FundingInput,
    fixingDigest,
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

const DIA_RPC = "https://rpc.diadata.org/";
const DIA_REGISTRY = "0x5612599CF48032d7428399d5Fcb99eDcc75c06A7";
const DIA_SIGNERS = [
    "6f8b0911b1c77de54e113e326ed4bac69da5c51c",
    "10e34723aa722c7a9860f5ec6446f22252db168a",
];
const LATEST_BTC_USD_PRINT = [
    "0x00d19e19",
    abiWord(64n),
    abiWord(128n),
    abiString("OracleUpdate"),
    abiString("BTC/USD"),
].join("");

const REGTEST_NET = { bech32: "bcrt", pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };

interface KeyPair {
    secret: Uint8Array;
    publicKey: Uint8Array;
    walletScript: Uint8Array;
    walletAddress: string;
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

async function sleepUntil(unixSeconds: bigint): Promise<void> {
    const waitMs = Number(unixSeconds - nowSec()) * 1000 + 2_000;
    if (waitMs > 0) await sleep(waitMs);
}

function abiWord(value: bigint): string {
    return value.toString(16).padStart(64, "0");
}

function abiString(text: string): string {
    return (
        abiWord(BigInt(text.length)) + hex.encode(new TextEncoder().encode(text)).padEnd(64, "0")
    );
}

function lowS(r: bigint, s: bigint): Uint8Array {
    const order = secp256k1.Point.Fn.ORDER;
    return new secp256k1.Signature(r, s > order / 2n ? order - s : s).toBytes("compact");
}

async function latestDiaPrint(): Promise<DiaPrint | undefined> {
    const response = await fetch(DIA_RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_call",
            params: [{ to: DIA_REGISTRY, data: LATEST_BTC_USD_PRINT }, "latest"],
        }),
    });
    const { result } = (await response.json()) as { result: string };
    const words = result.slice(2).match(/.{64}/g) ?? [];
    const word = (index: number) => BigInt(`0x${words[index]}`);
    const signatureAt = 2 + Number(word(10)) / 32;
    const key = DIA_SIGNERS.indexOf(words[11].slice(24));
    if (key !== 0 && key !== 1) return undefined;
    return {
        price: word(7),
        time: word(8),
        nonce: word(4),
        intentExpiry: word(5),
        key,
        signature: lowS(word(signatureAt), word(signatureAt + 1)),
    };
}

async function diaPrint(from: bigint, to: bigint): Promise<DiaPrint> {
    let lastError: unknown;
    while (nowSec() <= to + 20n) {
        const print = await latestDiaPrint().catch((error) => {
            lastError = error;
            return undefined;
        });
        if (print && print.time >= from && print.time <= to) return print;
        await sleep(2_000);
    }
    throw new Error(`no BTC/USD print from a pinned DIA key between ${from} and ${to}`, {
        cause: lastError,
    });
}

async function btcRpc<T>(
    method: string,
    params: unknown[] | Record<string, unknown> = [],
): Promise<T> {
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

/**
 * Fund a wallet P2TR UTXO at an explicit 10 sat/vB fee rate so it always clears `blockmintxfee`
 * and confirms on `mine(1)` regardless of regtest fee-estimation history.
 */
async function fundWalletUtxo(who: KeyPair, sats: bigint, confirm = true): Promise<ShardCoin> {
    const btc = (Number(sats) / 1e8).toFixed(8);
    const txid = await btcRpc<string>("sendtoaddress", {
        address: who.walletAddress,
        amount: btc,
        fee_rate: 10,
    });
    const raw = await getRawTx(txid);
    const want = hex.encode(who.walletScript);
    const vout = raw.vout.findIndex((o) => o.scriptPubKey.hex === want);
    if (vout < 0) throw new Error("funded output not found");
    if (confirm) {
        await mine(1);
        const confirmed = await getRawTx(txid);
        expect(confirmed.confirmations ?? 0).toBeGreaterThanOrEqual(1);
    }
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
 * alongside a **pre-confirmed** owner wallet UTXO — directly to Bitcoin Core with ZERO operator
 * involvement. Requiring `feeUtxo` to be confirmed avoids TRUC v3 spending an unconfirmed v2 parent.
 */
async function cpfpViaP2A(
    owner: KeyPair,
    parentTxid: string,
    feeUtxo: ShardCoin,
    version: 2 | 3,
    cpfpFeeSats: bigint,
): Promise<string> {
    const feeParent = await getRawTx(feeUtxo.txid);
    expect(feeParent.confirmations ?? 0).toBeGreaterThanOrEqual(1);

    const parent = await getRawTx(parentTxid);
    const anchorHex = hex.encode(ANCHOR_SCRIPT);
    const anchorVout = parent.vout.findIndex(
        (o) => o.scriptPubKey.hex === anchorHex && btcToSats(o.value) === ANCHOR_SATS,
    );
    if (anchorVout < 0) throw new Error(`tx ${parentTxid} has no 240-sat P2A anchor`);

    const tx = new Transaction({ version, allowUnknownOutputs: true });
    tx.addInput({
        txid: hex.decode(parentTxid),
        index: anchorVout,
        sequence: 0xfffffffe,
        witnessUtxo: { script: ANCHOR_SCRIPT, amount: ANCHOR_SATS },
    });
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

async function expectRejectsWith(promise: Promise<unknown>, reason: RegExp): Promise<void> {
    let err: unknown;
    try {
        await promise;
    } catch (caught) {
        err = caught;
    }
    if (!err) throw new Error(`expected rejection matching ${reason}, but promise resolved`);
    const msg = err instanceof Error ? err.message : String(err);
    expect(msg).toMatch(reason);
}

describe("OptionShard regtest end-to-end (arkd v0.9.29, mainnet relay rules)", () => {
    let client: arkade.Arkade;
    let oracles: readonly [KeyPair, KeyPair, KeyPair];
    let guardians: readonly [KeyPair, KeyPair];
    /** Open series whose expiry is the next 5-min DIA boundary >= 150s ahead. */
    let liveTerms: ShardTerms;
    let liveShard: OptionShard;
    let funding: FundingCoin;
    /** Open series far in the future (1h) for freeze/control/chain tests so they never race expiry. */
    let openTerms: ShardTerms;
    let openShard: OptionShard;
    /** Past series (>24h ago) for testing `settleFallback()`. */
    let fallbackTerms: ShardTerms;
    let fallbackShard: OptionShard;

    /** Shared survivor from Test 1 to settle in Test 6 once `liveTerms.expiry` arrives. */
    let lifecycleSurvivor: { coin: ShardCoin; state: ShardState; eve: KeyPair; bob: KeyPair };

    beforeAll(async () => {
        const infoRes = await fetch(`${ARKD}/v1/info`);
        expect(infoRes.ok).toBe(true);
        const info = (await infoRes.json()) as { version?: string };
        expect(info.version).toContain("0.9.29");

        // Confirm Bitcoin Core enforces mainnet standardness and relay rules.
        const mempoolInfo = await btcRpc<{ minrelaytxfee: number }>("getmempoolinfo");
        expect(mempoolInfo.minrelaytxfee).toBeGreaterThanOrEqual(0.00001);

        // Probe acceptnonstdtxn=0: a dust P2TR output (100 sats) must be rejected.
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

        // Fetch live BTC/USD price so our Call strike (80% of spot) settles cleanly ITM with 2 payouts.
        const initialPrint = await diaPrint(nowSec() - 120n, nowSec() + 60n);
        const spotCents = centsOf(initialPrint.price);
        const strikeCents = (spotCents * 8n) / 10n;

        const base = {
            kind: SeriesKind.Call,
            strikeCents,
            limitCents: 0n,
            oraclePks: [oracles[0].publicKey, oracles[1].publicKey, oracles[2].publicKey] as const,
            backupPks: [guardians[0].publicKey, guardians[1].publicKey] as const,
            maxSettleFeeSats: 5_000n,
            emergencyDelaySeconds: 1_024n,
        };

        // `liveTerms` expires at the next 5-min DIA boundary >= 150s ahead: open during Test 1,
        // then settles with a live DIA print after Tests 2-5 finish.
        const liveExpiry = ((nowSec() + 150n) / 300n + 1n) * 300n;
        liveTerms = { ...base, expiry: liveExpiry };
        openTerms = { ...base, expiry: ((nowSec() + 3_600n) / 300n + 1n) * 300n };
        fallbackTerms = {
            ...base,
            expiry: ((nowSec() - FALLBACK_DELAY_SECONDS - 600n) / 300n) * 300n,
        };

        liveShard = await OptionShard.create(client, liveTerms);
        openShard = await OptionShard.create(client, openTerms);
        fallbackShard = await OptionShard.create(client, fallbackTerms);
        funding = await FundingCoin.create(client, openTerms);
    }, 120_000);

    it("1. runs an open shard's moves from mint through transfer, fillSale, split, merge, and netBurn (plus deposit withdrawal)", {
        timeout: 300_000,
    }, async () => {
        const alice = makeKey();
        const bob = makeKey();
        const carol = makeKey();
        const dave = makeKey();
        const eve = makeKey();
        const funder = makeKey();
        const dl = liveTerms.expiry + 3_600n;

        // 1a. Mint 300,000-sat shard (Alice, Bob) on the open live series.
        const stateAB = makeState(alice, bob);
        const { coin: minted } = await mintShard(liveShard, funder, 300_000n, stateAB);
        const mintTx = await getRawTx(minted.txid);
        expect(btcToSats(mintTx.vout[0].value)).toBe(300_000n);
        expect(stateEquals(readShardStateFromTx(mintTx), stateAB)).toBe(true);

        // 1b. Transfer Long from Alice to Carol.
        const { input: depTransfer } = await fundDeposit(funding, carol, 30_000n);
        const txTransferId = await liveShard
            .transfer(minted, stateAB, {
                side: "long",
                newPk: carol.publicKey,
                newProgram: carol.publicKey,
                ownerSig: sign(
                    liveShard.transferDigest(minted, "long", carol.publicKey, carol.publicKey),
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
        const txSaleId = await liveShard
            .fillSale(coinCB, stateCB, {
                side: "long",
                buyerPk: dave.publicKey,
                buyerProgram: dave.publicKey,
                minSats: salePrice,
                sellerScript: carol.payoutScript,
                deadline: dl,
                sellerSig: sign(
                    liveShard.sellDigest(coinCB, "long", salePrice, carol.payoutScript, dl),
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
        const splitD = liveShard.splitDigest(coinDB, 150_000n, dl);
        const txSplitId = await liveShard
            .split(coinDB, stateDB, {
                splitSats: 150_000n,
                deadline: dl,
                longSig: sign(splitD, dave),
                shortSig: sign(splitD, bob),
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
        const mergeD = liveShard.mergeDigest(half0, half1, dl);
        const txMergeId = await liveShard
            .merge(half0, half1, stateDB, {
                deadline: dl,
                longSig: sign(mergeD, dave),
                shortSig: sign(mergeD, bob),
            })
            .fund(depMerge)
            .change(dave.payoutScript)
            .fee(10_000n)
            .send();
        await mine(2);
        await waitForEsploraTx(txMergeId, 2);
        const txMerge = await getRawTx(txMergeId);
        expect(btcToSats(txMerge.vout[0].value)).toBe(300_000n);
        expect(stateEquals(readShardStateFromTx(txMerge), stateDB)).toBe(true);

        // 1f. Cross-counterparty `netBurn`: Dave releases 300k and leaves survivor (Eve, Bob).
        const coinA: ShardCoin = { txid: txMergeId, vout: 0, value: 300_000n };
        const stateED = makeState(eve, dave);
        const { coin: coinB } = await mintShard(liveShard, funder, 300_000n, stateED);
        const netBurnRelease = 289_760n;
        const nbDigest = liveShard.netBurnDigest(
            coinA,
            coinB,
            netBurnRelease,
            dave.payoutScript,
            0n,
            dave.payoutScript,
            dl,
        );
        const txNetBurnId = await liveShard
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

        lifecycleSurvivor = {
            coin: { txid: txNetBurnId, vout: 0, value: 300_000n },
            state: stateEB,
            eve,
            bob,
        };

        // Verify FundingCoin.withdraw() returns an unused 2-conf deposit on L1.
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

    it("2. refuses all five freeze attempts (F1-F5) with expected reasons under real L1 RBF double-spends, and each shard still spends honestly", {
        timeout: 300_000,
    }, async () => {
        const alice = makeKey();
        const bob = makeKey();
        const funder = makeKey();
        const state = makeState(alice, bob);

        const honestRefresh = async (coin: ShardCoin) => {
            const { input: dep } = await fundDeposit(funding, alice, 30_000n);
            const txid = await openShard
                .refresh(coin, state, "long", sign(openShard.refreshDigest(coin, "long"), alice))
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
            const { coin } = await mintShard(openShard, funder, 100_000n, state);
            const attacker = makeKey();
            const walletIn = await fundWalletUtxo(attacker, 20_000n, true);
            const psbt = openShard
                .refresh(coin, state, "short", sign(openShard.refreshDigest(coin, "short"), bob))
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
            await expectRejectsWith(
                submitRawPsbt(client, psbt),
                /INVALID_ARK_PSBT.*OP_VERIFY failed/,
            );
            await rbfDoubleSpend(attacker, walletIn);
            await honestRefresh(coin);
        }

        // F2: unconfirmed FundingCoin deposit, RBF double-spent on L1 -> broadcast fails BIP-68.
        {
            const { coin } = await mintShard(openShard, funder, 100_000n, state);
            const { input: unconfDep, walletUtxo } = await fundDeposit(funding, bob, 25_000n, {
                confirmBlocks: 0,
                feeSats: 1_000n,
            });
            expect(await getMempoolEntry(unconfDep.coin.txid)).toBeDefined();
            await expectRejectsWith(
                openShard
                    .refresh(
                        coin,
                        state,
                        "short",
                        sign(openShard.refreshDigest(coin, "short"), bob),
                    )
                    .fund(unconfDep)
                    .change(bob.payoutScript)
                    .fee(8_000n)
                    .send(),
                /INTERNAL_ERROR/,
            );
            await rbfDoubleSpend(bob, walletUtxo);
            expect(await getMempoolEntry(unconfDep.coin.txid)).toBeUndefined();
            await honestRefresh(coin);
        }

        // F3: unconfirmed decoy shard merged in, RBF double-spent on L1 -> broadcast fails BIP-68.
        {
            const { coin } = await mintShard(openShard, funder, 100_000n, state);
            const { input: dep } = await fundDeposit(funding, bob, 30_000n);
            const { coin: decoy, walletUtxo } = await mintShard(openShard, bob, 100_000n, state, {
                confirmBlocks: 0,
                feeSats: 1_000n,
            });
            expect(await getMempoolEntry(decoy.txid)).toBeDefined();
            const f3Dl = BigInt(Math.floor(Date.now() / 1000)) + 3_600n;
            const f3D = openShard.mergeDigest(coin, decoy, f3Dl);
            await expectRejectsWith(
                openShard
                    .merge(coin, decoy, state, {
                        deadline: f3Dl,
                        longSig: sign(f3D, alice),
                        shortSig: sign(f3D, bob),
                    })
                    .fund(dep)
                    .change(bob.payoutScript)
                    .fee(8_000n)
                    .send(),
                /INTERNAL_ERROR/,
            );
            await rbfDoubleSpend(bob, walletUtxo);
            expect(await getMempoolEntry(decoy.txid)).toBeUndefined();
            await honestRefresh(coin);
        }

        // F4: unconfirmed decoy shard with sequence stripped to 0xffffffff -> script rejects sequence.
        {
            const { coin } = await mintShard(openShard, funder, 100_000n, state);
            const { input: dep } = await fundDeposit(funding, bob, 30_000n);
            const { coin: decoy, walletUtxo } = await mintShard(openShard, bob, 100_000n, state, {
                confirmBlocks: 0,
                feeSats: 1_000n,
            });
            expect(await getMempoolEntry(decoy.txid)).toBeDefined();
            const f4Dl = BigInt(Math.floor(Date.now() / 1000)) + 3_600n;
            const f4D = openShard.mergeDigest(coin, decoy, f4Dl);
            const tampered = openShard
                .merge(coin, decoy, state, {
                    deadline: f4Dl,
                    longSig: sign(f4D, alice),
                    shortSig: sign(f4D, bob),
                })
                .fund(dep)
                .change(bob.payoutScript)
                .fee(8_000n)
                .build();
            tampered.updateInput(1, { sequence: 0xffffffff });
            await expectRejectsWith(
                submitRawPsbt(client, tampered),
                /INVALID_ARK_PSBT.*OP_NUMEQUALVERIFY failed/,
            );
            await rbfDoubleSpend(bob, walletUtxo);
            expect(await getMempoolEntry(decoy.txid)).toBeUndefined();
            await honestRefresh(coin);
        }

        // F5: reuse an already-signed deposit for a second shard -> arkd refuses duplicate cosign.
        {
            const { coin: shardA } = await mintShard(openShard, funder, 100_000n, state);
            const { coin: shardB } = await mintShard(openShard, funder, 100_000n, state);
            const { input: sharedDep } = await fundDeposit(funding, bob, 30_000n);

            const txA = await openShard
                .refresh(
                    shardA,
                    state,
                    "short",
                    sign(openShard.refreshDigest(shardA, "short"), bob),
                )
                .fund(sharedDep)
                .change(bob.payoutScript)
                .fee(8_000n)
                .send();
            expect(await getMempoolEntry(txA)).toBeDefined();

            await expectRejectsWith(
                openShard
                    .refresh(
                        shardB,
                        state,
                        "short",
                        sign(openShard.refreshDigest(shardB, "short"), bob),
                    )
                    .fund(sharedDep)
                    .change(bob.payoutScript)
                    .fee(12_000n)
                    .send(),
                /already|spent|cosigned|locked/i,
            );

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
        const [oraclePk, oracleB, oracleC] = openTerms.oraclePks;
        const [backupPkA, backupPkB] = openTerms.backupPks;
        const legacyContract = client.contract(legacyProgram, {
            kind: BigInt(openTerms.kind),
            strikeCents: openTerms.strikeCents,
            limitCents: openTerms.limitCents,
            expiry: openTerms.expiry,
            oraclePk,
            oracleB,
            oracleC,
            backupPkA,
            backupPkB,
            maxSettleFeeSats: openTerms.maxSettleFeeSats,
            emergencyDelay: 4_194_306n,
        });

        const alice = makeKey();
        const bob = makeKey();
        const attacker = makeKey();
        const state = makeState(alice, bob);
        const stateBytes = encodeShardState(state);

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
        attackPsbt.addOutput({ script: attacker.walletScript, amount: rbfUtxo.value - 1_200n });
        attackPsbt.signIdx(attacker.secret, 1);

        const freezeTxid = await submitRawPsbt(client, attackPsbt);
        expect(await getMempoolEntry(freezeTxid)).toBeDefined();

        await rbfDoubleSpend(attacker, rbfUtxo, 15_000n);
        expect(await getMempoolEntry(freezeTxid)).toBeUndefined();
        expect(await getTxOut(legacyCoin.txid, legacyCoin.vout)).not.toBeNull();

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
        honestPsbt.addOutput({
            script: alice.walletScript,
            amount: honestFeeUtxo.value - 8_000n,
        });
        honestPsbt.signIdx(alice.secret, 1);

        await expectRejectsWith(
            submitRawPsbt(client, honestPsbt),
            /already|spent|cosigned|locked/i,
        );
    });

    it("4. speeds up a stuck v3 settlement and a stuck chain of three v2 moves via P2A CPFP with pre-confirmed fee coins (no operator)", {
        timeout: 300_000,
    }, async () => {
        const alice = makeKey();
        const bob = makeKey();
        const funder = makeKey();
        const state = makeState(alice, bob);

        // 4A. Stuck v3 settlement (on fallbackShard) -> Long owner CPFP-bumps via its 240-sat
        // P2A anchor using a pre-confirmed fee UTXO, with ZERO calls to arkd.
        {
            const { coin } = await mintShard(fallbackShard, funder, 200_000n, state);
            // Pre-confirm the CPFP fee coin BEFORE broadcasting the stuck v3 settlement.
            const aliceFeeUtxo = await fundWalletUtxo(alice, 60_000n, true);

            const fixPriceCents = (fallbackTerms.strikeCents * 12n) / 10n;
            const fbDigest = fallbackFixingDigest(fallbackTerms.expiry, fixPriceCents);
            // 1,800 sats total = 240 anchor + 1,560 miner fee (~1.3 sat/vB: relays, below 2 sat/vB block floor).
            const settleTxid = await fallbackShard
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
            const cpfpTxid = await cpfpViaP2A(alice, settleTxid, aliceFeeUtxo, 3, 10_000n);
            await mine(1);
            const settledTx = await getRawTx(settleTxid);
            const childTx = await getRawTx(cpfpTxid);
            expect(settledTx.version).toBe(3);
            expect(childTx.version).toBe(3);
            expect(settledTx.confirmations).toBeGreaterThanOrEqual(1);
            expect(childTx.confirmations).toBeGreaterThanOrEqual(1);
            expect(settledTx.blockhash).toBe(childTx.blockhash);
        }

        // 4B. Stuck chain of three v2 moves (on openShard) -> Short owner CPFP-bumps m3's
        // 240-sat P2A anchor using a pre-confirmed fee UTXO, with ZERO calls to arkd.
        {
            const { coin: c0 } = await mintShard(openShard, funder, 200_000n, state);
            const { input: d1 } = await fundDeposit(funding, alice, 30_000n);
            const { input: d2 } = await fundDeposit(funding, alice, 30_000n);
            const { input: d3 } = await fundDeposit(funding, alice, 30_000n);
            const bobFeeUtxo = await fundWalletUtxo(bob, 80_000n, true);

            // Each v2 refresh (~793 vB) pays 1,000 sats miner fee (~1.26 sat/vB: relays, below 2 sat/vB).
            const m1 = await openShard
                .refresh(c0, state, "long", sign(openShard.refreshDigest(c0, "long"), alice))
                .fund(d1)
                .requireConfirmedShard(false)
                .change(alice.payoutScript)
                .fee(1_000n)
                .send();
            await waitForEsploraTx(m1, 0);

            const c1: ShardCoin = { txid: m1, vout: 0, value: 200_000n };
            const m2 = await openShard
                .refresh(c1, state, "long", sign(openShard.refreshDigest(c1, "long"), alice))
                .fund(d2)
                .requireConfirmedShard(false)
                .change(alice.payoutScript)
                .fee(1_000n)
                .send();
            await waitForEsploraTx(m2, 0);

            const c2: ShardCoin = { txid: m2, vout: 0, value: 200_000n };
            const m3 = await openShard
                .refresh(c2, state, "long", sign(openShard.refreshDigest(c2, "long"), alice))
                .fund(d3)
                .requireConfirmedShard(false)
                .change(alice.payoutScript)
                .fee(1_000n)
                .send();

            expect(await getMempoolEntry(m1)).toBeDefined();
            expect(await getMempoolEntry(m2)).toBeDefined();
            expect(await getMempoolEntry(m3)).toBeDefined();

            await mine(1);
            expect(await getMempoolEntry(m1)).toBeDefined();
            expect(await getMempoolEntry(m2)).toBeDefined();
            expect(await getMempoolEntry(m3)).toBeDefined();

            const cpfpTxid = await cpfpViaP2A(bob, m3, bobFeeUtxo, 2, 25_000n);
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
        const { coin: c0 } = await mintShard(openShard, funder, 200_000n, s0);
        const { input: d1 } = await fundDeposit(funding, alice, 30_000n);
        const { input: d2 } = await fundDeposit(funding, carol, 30_000n);
        const { input: d3 } = await fundDeposit(funding, dave, 30_000n);

        const heightBefore = await blockCount();

        const tx1 = await openShard
            .transfer(c0, s0, {
                side: "long",
                newPk: carol.publicKey,
                newProgram: carol.publicKey,
                ownerSig: sign(
                    openShard.transferDigest(c0, "long", carol.publicKey, carol.publicKey),
                    alice,
                ),
            })
            .fund(d1)
            .requireConfirmedShard(false)
            .change(alice.payoutScript)
            .fee(8_000n)
            .send();
        await waitForEsploraTx(tx1, 0);

        const c1: ShardCoin = { txid: tx1, vout: 0, value: 200_000n };
        const s1 = makeState(carol, bob);
        const tx2 = await openShard
            .transfer(c1, s1, {
                side: "long",
                newPk: dave.publicKey,
                newProgram: dave.publicKey,
                ownerSig: sign(
                    openShard.transferDigest(c1, "long", dave.publicKey, dave.publicKey),
                    carol,
                ),
            })
            .fund(d2)
            .requireConfirmedShard(false)
            .change(carol.payoutScript)
            .fee(8_000n)
            .send();
        await waitForEsploraTx(tx2, 0);

        const c2: ShardCoin = { txid: tx2, vout: 0, value: 200_000n };
        const s2 = makeState(dave, bob);
        const tx3 = await openShard
            .transfer(c2, s2, {
                side: "long",
                newPk: eve.publicKey,
                newProgram: eve.publicKey,
                ownerSig: sign(
                    openShard.transferDigest(c2, "long", eve.publicKey, eve.publicKey),
                    dave,
                ),
            })
            .fund(d3)
            .requireConfirmedShard(false)
            .change(dave.payoutScript)
            .fee(8_000n)
            .send();

        expect(await blockCount()).toBe(heightBefore);
        const entry3 = await getMempoolEntry(tx3);
        expect(entry3).toBeDefined();
        expect(entry3?.ancestorcount).toBe(3);

        await mine(1);
        const [r1, r2, r3] = await Promise.all([getRawTx(tx1), getRawTx(tx2), getRawTx(tx3)]);
        expect(r1.confirmations).toBeGreaterThanOrEqual(1);
        expect(r2.confirmations).toBeGreaterThanOrEqual(1);
        expect(r3.confirmations).toBeGreaterThanOrEqual(1);
        expect(r1.blockhash).toBe(r3.blockhash);
        expect(r2.blockhash).toBe(r3.blockhash);
        expect(stateEquals(readShardStateFromTx(r3), makeState(eve, bob))).toBe(true);
    });

    it("6. refuses refresh after expiry and settles the netBurn survivor (self-paid) plus a second shard (sponsored) using a real live DIA print", {
        timeout: 420_000,
    }, async () => {
        expect(lifecycleSurvivor).toBeDefined();
        const { coin: survivor, state: stateEB, eve, bob } = lifecycleSurvivor;

        // Prepare a second shard + deposit for sponsored DIA settlement while waiting for expiry.
        const funder = makeKey();
        const sponsor = makeKey();
        const { coin: sponsoredCoin } = await mintShard(liveShard, funder, 200_000n, stateEB);
        const { input: sponsorDep } = await fundDeposit(funding, sponsor, 30_000n);
        const { input: postExpiryRefreshDep } = await fundDeposit(funding, bob, 30_000n);

        // Wait until liveTerms.expiry has arrived, then prove refresh() is refused by the contract!
        await sleepUntil(liveTerms.expiry);
        await expectRejectsWith(
            liveShard
                .refresh(
                    survivor,
                    stateEB,
                    "short",
                    sign(liveShard.refreshDigest(survivor, "short"), bob),
                )
                .fund(postExpiryRefreshDep)
                .change(bob.payoutScript)
                .fee(8_000n)
                .send(),
            /INVALID_ARK_PSBT.*OP_VERIFY failed/,
        );

        // Fetch real live DIA BTC/USD print in [expiry, expiry + 60] and wait for expiry + 60.
        const print = await diaPrint(liveTerms.expiry, liveTerms.expiry + 60n);
        const fixDigest = fixingDigest(liveTerms.expiry, print);
        const quorum = [
            { oracle: 0 as const, signature: sign(fixDigest, oracles[0]) },
            { oracle: 2 as const, signature: sign(fixDigest, oracles[2]) },
        ] as const;
        await sleepUntil(liveTerms.expiry + 60n);

        // 6a. Self-paid settle() with real live DIA print on the Test 1 netBurn survivor.
        const settleFee = 4_500n; // 240 anchor + 4,260 miner fee (~2.58 sat/vB > 2 sat/vB block floor)
        const selfPaidTxid = await liveShard
            .settle(survivor, stateEB, print, quorum, settleFee)
            .send();
        await mine(1);
        await waitForEsploraTx(selfPaidTxid, 1);
        const selfPaidTx = await getRawTx(selfPaidTxid);
        const expectedSelf = settlePayouts(liveTerms, centsOf(print.price), 300_000n, settleFee);
        expect(selfPaidTx.version).toBe(3);
        expect(selfPaidTx.confirmations).toBeGreaterThanOrEqual(1);
        expect(outputValueForScript(selfPaidTx, eve.payoutScript)).toBe(expectedSelf.longSats);
        expect(outputValueForScript(selfPaidTx, bob.payoutScript)).toBe(expectedSelf.shortSats);
        expect(outputValueForScript(selfPaidTx, ANCHOR_SCRIPT)).toBe(ANCHOR_SATS);
        expect(expectedSelf.longSats + expectedSelf.shortSats + settleFee).toBe(300_000n);

        // 6b. Sponsored settle() with real live DIA print (full payouts, fee paid by deposit).
        const sponsoredTxid = await liveShard
            .settle(sponsoredCoin, stateEB, print, quorum, 0n)
            .fund(sponsorDep)
            .change(sponsor.payoutScript)
            .fee(8_000n)
            .send();
        await mine(1);
        await waitForEsploraTx(sponsoredTxid, 1);
        const sponsoredTx = await getRawTx(sponsoredTxid);
        const expectedSpon = settlePayouts(liveTerms, centsOf(print.price), 200_000n, 0n);
        expect(sponsoredTx.version).toBe(3);
        expect(sponsoredTx.confirmations).toBeGreaterThanOrEqual(1);
        expect(outputValueForScript(sponsoredTx, eve.payoutScript)).toBe(expectedSpon.longSats);
        expect(outputValueForScript(sponsoredTx, bob.payoutScript)).toBe(expectedSpon.shortSats);
        expect(outputValueForScript(sponsoredTx, ANCHOR_SCRIPT)).toBe(ANCHOR_SATS);
        expect(expectedSpon.longSats + expectedSpon.shortSats).toBe(200_000n);
    });
});
