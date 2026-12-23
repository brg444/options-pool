import { execSync } from "node:child_process";
import {
    type ArkTxInput,
    arkade,
    DefaultVtxo,
    networks,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    Transaction,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { beforeAll, describe, expect, it } from "vitest";
import {
    FALLBACK_DELAY_SECONDS,
    fallbackFixingDigest,
    ListedVtxoSeries,
    OptionShardVtxo,
    SeriesKind,
    type ShardState,
    type VtxoShardTerms,
} from "../../src";

const ARKD = process.env.ARKD_URL ?? "http://localhost:7070";
const ARKD_CONTAINER = process.env.ARKD_CONTAINER ?? "arkd";
const indexer = new RestIndexerProvider(ARKD);

interface OffchainParty {
    identity: SingleKey;
    secret: Uint8Array;
    pk: Uint8Array;
    script: DefaultVtxo.Script;
    pkScript: Uint8Array;
    program: Uint8Array;
    address: string;
    spendable: (coin: VirtualCoin) => ArkTxInput;
}

function connect(identity?: SingleKey): Promise<arkade.Arkade> {
    return arkade.Arkade.connect({
        arkade: new RestOperatorProvider(ARKD),
        indexer,
        identity,
    });
}

async function makeParty(client: arkade.Arkade): Promise<OffchainParty> {
    const secret = schnorr.utils.randomSecretKey();
    const identity = SingleKey.fromHex(hex.encode(secret));
    const pk = await identity.xOnlyPublicKey();
    const script = new DefaultVtxo.Script({
        pubKey: pk,
        serverPubKey: client.operatorKey,
        csvTimelock: { type: "seconds", value: client.operatorExitDelay ?? 512n },
    });
    return {
        identity,
        secret,
        pk,
        script,
        pkScript: script.pkScript,
        program: script.pkScript.slice(2),
        address: script.address(networks.regtest.hrp, client.operatorKey).encode(),
        spendable: (coin: VirtualCoin): ArkTxInput => ({
            ...coin,
            tapLeafScript: script.forfeit(),
            tapTree: script.encode(),
        }),
    };
}

function makeKey(): { secret: Uint8Array; publicKey: Uint8Array } {
    const secret = schnorr.utils.randomSecretKey();
    return { secret, publicKey: schnorr.getPublicKey(secret) };
}

function makeState(longOwner: OffchainParty, shortOwner: OffchainParty): ShardState {
    return {
        longPk: longOwner.pk,
        longProgram: longOwner.program,
        shortPk: shortOwner.pk,
        shortProgram: shortOwner.program,
    };
}

function sign(digest: Uint8Array, who: { secret: Uint8Array }): Uint8Array {
    return schnorr.sign(digest, who.secret);
}

function nowSec(): bigint {
    return BigInt(Math.floor(Date.now() / 1000));
}

async function sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

async function faucetOffchain(address: string, sats: bigint): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 8; attempt++) {
        try {
            execSync(
                `docker exec ${ARKD_CONTAINER} ark send --to ${address} --amount ${sats} --password secret`,
                { timeout: 30_000, encoding: "utf8", stdio: "pipe" },
            );
            return;
        } catch (err) {
            lastError = err;
            await sleep(1_000);
        }
    }
    const e = lastError as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
        `ark send (${sats} sats) failed after retries: ${e.stderr || e.stdout || e.message}`,
    );
}

async function waitForVtxos(
    txid: string,
    count: number,
    pkScript: Uint8Array,
): Promise<VirtualCoin[]> {
    for (let attempt = 0; attempt < 60; attempt++) {
        const { vtxos } = await indexer.getVtxos({
            scripts: [hex.encode(pkScript)],
            spendableOnly: true,
        });
        const matching = vtxos
            .filter((v) => v.txid === txid && v.vout < count)
            .sort((a, b) => a.vout - b.vout);
        if (matching.length === count) return matching;
        await sleep(500);
    }
    throw new Error(`expected ${count} spendable vtxos from ${txid}`);
}

async function balanceAt(pkScript: Uint8Array): Promise<bigint> {
    const { vtxos } = await indexer.getVtxos({
        scripts: [hex.encode(pkScript)],
        spendableOnly: true,
    });
    return vtxos.reduce((sum, v) => sum + BigInt(v.value), 0n);
}

async function waitForBalance(pkScript: Uint8Array, expectedSats: bigint): Promise<bigint> {
    let last = 0n;
    for (let attempt = 0; attempt < 60; attempt++) {
        last = await balanceAt(pkScript);
        if (last === expectedSats) return last;
        await sleep(500);
    }
    return last;
}

async function runPool<T, R>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
    return out;
}

/** Mint `contracts` identical fixed-lot VTXOs in ONE single offchain `arkTx`. */
async function submitMintLots(
    listed: ListedVtxoSeries,
    funder: OffchainParty,
    contracts: number,
    state: ShardState,
): Promise<{ coins: VirtualCoin[]; txBytes: number; submitMs: number }> {
    const provider = new RestOperatorProvider(ARKD);
    const needed = listed.lotSats * BigInt(contracts);
    await faucetOffchain(funder.address, needed + 5_000n);
    let coins: VirtualCoin[] = [];
    for (let attempt = 0; attempt < 60; attempt++) {
        const { vtxos } = await indexer.getVtxos({
            scripts: [hex.encode(funder.pkScript)],
            spendableOnly: true,
        });
        if (vtxos.reduce((s, v) => s + BigInt(v.value), 0n) >= needed) {
            coins = vtxos;
            break;
        }
        await sleep(500);
    }
    const t0 = performance.now();
    const { arkTx, checkpoints } = listed.buildMintTx(
        coins.map(funder.spendable),
        contracts,
        state,
        funder.pkScript,
    );
    const txBytes = arkTx.toBytes(true).length;
    const signedArk = await funder.identity.sign(arkTx);
    const submitted = await provider.submitTx(
        base64.encode(signedArk.toPSBT()),
        checkpoints.map((cp) => base64.encode(cp.toPSBT())),
    );
    const signedCheckpoints = await Promise.all(
        submitted.signedCheckpointTxs.map(async (b64) => {
            const cp = Transaction.fromPSBT(base64.decode(b64));
            return base64.encode((await funder.identity.sign(cp)).toPSBT());
        }),
    );
    await provider.finalizeTx(submitted.arkTxid, signedCheckpoints);
    const submitMs = Math.round(performance.now() - t0);
    const minted = await waitForVtxos(submitted.arkTxid, contracts, listed.shard.contract.pkScript);
    return { coins: minted, txBytes, submitMs };
}

describe("Fixed-lot OptionShardVtxo multi-lot benchmark (arkd v0.9.29)", () => {
    let keeper: arkade.Arkade;
    let oracles: readonly [
        { secret: Uint8Array; publicKey: Uint8Array },
        { secret: Uint8Array; publicKey: Uint8Array },
        { secret: Uint8Array; publicKey: Uint8Array },
    ];
    let guardians: readonly [
        { secret: Uint8Array; publicKey: Uint8Array },
        { secret: Uint8Array; publicKey: Uint8Array },
    ];
    let openListed: ListedVtxoSeries;
    let expiredListed: ListedVtxoSeries;
    let expiredTerms: VtxoShardTerms;

    beforeAll(async () => {
        const infoRes = await fetch(`${ARKD}/v1/info`);
        expect(infoRes.ok).toBe(true);
        keeper = await connect();
        oracles = [makeKey(), makeKey(), makeKey()] as const;
        guardians = [makeKey(), makeKey()] as const;
        const base = {
            kind: SeriesKind.Call,
            strikeCents: 10_000_000n,
            limitCents: 15_000_000n,
            oraclePks: [oracles[0].publicKey, oracles[1].publicKey, oracles[2].publicKey] as const,
            backupPks: [guardians[0].publicKey, guardians[1].publicKey] as const,
            emergencyDelaySeconds: 512n,
        };
        const openTerms: VtxoShardTerms = {
            ...base,
            expiry: ((nowSec() + 3_600n) / 300n) * 300n,
        };
        expiredTerms = {
            ...base,
            expiry: ((nowSec() - FALLBACK_DELAY_SECONDS - 600n) / 300n) * 300n,
        };
        openListed = new ListedVtxoSeries(new OptionShardVtxo(keeper, openTerms), {
            lotSats: 10_000n,
        });
        expiredListed = new ListedVtxoSeries(new OptionShardVtxo(keeper, expiredTerms), {
            lotSats: 10_000n,
        });
    }, 60_000);

    it("benchmarks fixed-lot mint (20 lots in 1 tx), partial exit (10 lots), 1:1 netBurn (5 pairs), concurrent reboardAll (10 lots), and settlement (25 lots)", {
        timeout: 240_000,
    }, async () => {
        const mm = await makeParty(keeper);
        const bob = await makeParty(keeper);
        const carol = await makeParty(keeper);
        const eve = await makeParty(keeper);
        const funderA = await makeParty(keeper);
        const funderB = await makeParty(keeper);
        const funderExp = await makeParty(keeper);
        const dl = nowSec() + 3_600n;
        const metrics: string[] = [];

        // 1. Single-tx multi-lot mint: 20 identical 10,000-sat VTXO lots in ONE arkTx.
        const stateMB = makeState(mm, bob);
        const mint20 = await submitMintLots(openListed, funderA, 20, stateMB);
        expect(mint20.coins.length).toBe(20);
        expect(mint20.coins.every((c) => c.value === 10_000)).toBe(true);
        metrics.push(
            `mint 20 lots (1 arkTx): ${mint20.submitMs} ms (${mint20.txBytes} B, ${(mint20.txBytes / 20).toFixed(0)} B/lot)`,
        );

        // 2. Unilateral partial exit: MM transfers 5 of 20 lots to Carol (0 Bob consent, 0 split).
        const transferBuilders = openListed.prepareTransfers(mint20.coins.slice(0, 5), stateMB, {
            side: "long",
            newPk: carol.pk,
            newProgram: carol.program,
            sign: (d) => sign(d, mm),
        });
        const tTransfer = performance.now();
        await runPool(transferBuilders, 5, (b) => b.send());
        const transferMs = Math.round(performance.now() - tTransfer);
        metrics.push(
            `partial transfer 5 lots (5 arkTxs, conc=5): ${transferMs} ms (${(transferMs / 5).toFixed(0)} ms/lot)`,
        );

        // 3. Cross-counterparty 1:1 netBurn: mint 5 offsetting (Eve, MM) lots in 1 tx and netBurn 5 pairs.
        const stateEM = makeState(eve, mm);
        const mint5 = await submitMintLots(openListed, funderB, 5, stateEM);
        const netBurnBuilders = openListed.prepareNetBurns(
            mint20.coins.slice(5, 10),
            stateMB,
            mint5.coins,
            stateEM,
            {
                longOutSats: 10_000n,
                longScript: mm.pkScript,
                shortOutSats: 0n,
                shortScript: mm.pkScript,
                deadline: dl,
                signLong: (d) => sign(d, mm),
                signShort: (d) => sign(d, mm),
            },
        );
        const tNetBurn = performance.now();
        await runPool(netBurnBuilders, 5, (b) => b.send());
        const netBurnMs = Math.round(performance.now() - tNetBurn);
        expect(await waitForBalance(mm.pkScript, 50_000n)).toBe(50_000n);
        metrics.push(
            `netBurn 5 pairs (5 arkTxs, conc=5, 50k freed): ${netBurnMs} ms (${(netBurnMs / 5).toFixed(0)} ms/pair)`,
        );

        // 4. Concurrent Arkade round batch renewal (`reboardAll`) of the remaining 10 lots (conc=4).
        const toRenew = mint20.coins.slice(10, 20);
        const tReboard = performance.now();
        const reboardRes = await openListed.reboardAll(toRenew, stateMB, 0, (d) => sign(d, mm), {
            concurrency: 4,
        });
        const reboardMs = Math.round(performance.now() - tReboard);
        expect(reboardRes.results.length).toBe(10);
        expect(reboardRes.commitmentTxids.length).toBeGreaterThanOrEqual(1);
        metrics.push(
            `reboardAll 10 lots (conc=4): ${reboardMs} ms (${(reboardMs / 10).toFixed(0)} ms/lot) across ${reboardRes.commitmentTxids.length} commitment tx(s)`,
        );

        // 5. Post-expiry settlement throughput: mint 25 expired lots in 1 tx and settle all 25!
        const stateExp = makeState(eve, bob);
        const mint25 = await submitMintLots(expiredListed, funderExp, 25, stateExp);
        expect(mint25.coins.length).toBe(25);
        metrics.push(`mint 25 expired lots (1 arkTx): ${mint25.submitMs} ms (${mint25.txBytes} B)`);

        const fixPrice = 12_000_000n;
        const quote = expiredListed.quote({ contracts: 25 }, { settlementCents: fixPrice });
        const fbD = fallbackFixingDigest(expiredTerms.expiry, fixPrice);
        const settleBuilders = expiredListed.prepareFallbackSettlements(
            mint25.coins,
            stateExp,
            fixPrice,
            [sign(fbD, oracles[0]), sign(fbD, oracles[1]), sign(fbD, oracles[2])],
        );
        const tSettle = performance.now();
        await runPool(settleBuilders, 5, (b) => b.send());
        const settleMs = Math.round(performance.now() - tSettle);

        expect(await waitForBalance(eve.pkScript, quote.preview!.totalLongSats)).toBe(
            quote.preview!.totalLongSats,
        );
        expect(await waitForBalance(bob.pkScript, quote.preview!.totalShortSats)).toBe(
            quote.preview!.totalShortSats,
        );
        metrics.push(
            `settleFallback 25 lots (25 arkTxs, conc=5, 0 fee): ${settleMs} ms (${(settleMs / 25).toFixed(0)} ms/lot)`,
        );

        console.log("\n=== OptionShardVtxo Fixed-Lot Benchmark (arkd v0.9.29) ===");
        for (const line of metrics) console.log(`  - ${line}`);
        console.log("========================================================\n");
    });
});
