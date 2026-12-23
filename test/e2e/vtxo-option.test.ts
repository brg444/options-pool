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
    longPayoff,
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
    /** 32-byte x-only witness program of `pkScript` (receives offchain VTXO payouts). */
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

async function vtxosAt(pkScript: Uint8Array, minCount = 1): Promise<VirtualCoin[]> {
    for (let attempt = 0; attempt < 40; attempt++) {
        const { vtxos } = await indexer.getVtxos({
            scripts: [hex.encode(pkScript)],
            spendableOnly: true,
        });
        if (vtxos.length >= minCount) return vtxos;
        await sleep(500);
    }
    throw new Error(`expected at least ${minCount} spendable vtxo(s)`);
}

async function waitForVtxo(txid: string, vout: number, pkScript: Uint8Array): Promise<VirtualCoin> {
    for (let attempt = 0; attempt < 40; attempt++) {
        const { vtxos } = await indexer.getVtxos({
            scripts: [hex.encode(pkScript)],
            spendableOnly: true,
        });
        const found = vtxos.find((v) => v.txid === txid && v.vout === vout);
        if (found) return found;
        await sleep(500);
    }
    throw new Error(`vtxo ${txid}:${vout} did not appear in indexer`);
}

async function balanceAt(pkScript: Uint8Array): Promise<bigint> {
    const { vtxos } = await indexer.getVtxos({
        scripts: [hex.encode(pkScript)],
        spendableOnly: true,
    });
    return vtxos.reduce((sum, v) => sum + BigInt(v.value), 0n);
}

/** Submit a wallet-signed offchain mint tx (`buildMintTx`) through `arkd`'s SubmitTx + FinalizeTx. */
async function submitMint(
    shard: OptionShardVtxo,
    funder: OffchainParty,
    collateralSats: bigint,
    state: ShardState,
): Promise<VirtualCoin> {
    const provider = new RestOperatorProvider(ARKD);
    await faucetOffchain(funder.address, collateralSats + 2_000n);
    let coins: VirtualCoin[] = [];
    for (let attempt = 0; attempt < 40; attempt++) {
        const found = await vtxosAt(funder.pkScript);
        if (found.reduce((s, v) => s + BigInt(v.value), 0n) >= collateralSats) {
            coins = found;
            break;
        }
        await sleep(500);
    }
    const { arkTx, checkpoints } = shard.buildMintTx(
        coins.map(funder.spendable),
        collateralSats,
        state,
        funder.pkScript,
    );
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
    return waitForVtxo(submitted.arkTxid, 0, shard.contract.pkScript);
}

describe("OptionShardVtxo offchain regtest end-to-end (arkd v0.9.29)", () => {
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
    let openTerms: VtxoShardTerms;
    let openShard: OptionShardVtxo;
    let expiredTerms: VtxoShardTerms;
    let expiredShard: OptionShardVtxo;

    beforeAll(async () => {
        const infoRes = await fetch(`${ARKD}/v1/info`);
        expect(infoRes.ok).toBe(true);
        const info = (await infoRes.json()) as { version?: string };
        expect(info.version).toContain("0.9.29");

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
        openTerms = { ...base, expiry: ((nowSec() + 3_600n) / 300n) * 300n };
        openShard = new OptionShardVtxo(keeper, openTerms);
        expiredTerms = {
            ...base,
            expiry: ((nowSec() - FALLBACK_DELAY_SECONDS - 600n) / 300n) * 300n,
        };
        expiredShard = new OptionShardVtxo(keeper, expiredTerms);
    }, 60_000);

    it("runs a full open offchain VTXO lifecycle: mint -> transfer -> fillSale -> split -> merge -> reboard batch renewal -> netBurn -> burn (0 fees, 0 confirmations)", {
        timeout: 180_000,
    }, async () => {
        const alice = await makeParty(keeper);
        const bob = await makeParty(keeper);
        const carol = await makeParty(keeper);
        const dave = await makeParty(keeper);
        const eve = await makeParty(keeper);
        const funder = await makeParty(keeper);
        const dl = nowSec() + 3_600n;

        // 1. Mint 20,000-sat offchain shard (Alice, Bob) — instant, 0 confirmations.
        const stateAB = makeState(alice, bob);
        const minted = await submitMint(openShard, funder, 20_000n, stateAB);
        expect(minted.value).toBe(20_000);

        // 2. Direct offchain transfer Long Alice -> Carol (0 fees, 0 confirmations).
        const stateCB = makeState(carol, bob);
        const trRes = await openShard
            .transfer(minted, stateAB, {
                side: "long",
                newPk: carol.pk,
                newProgram: carol.program,
                ownerSig: sign(
                    openShard.transferDigest(minted, "long", carol.pk, carol.program),
                    alice,
                ),
            })
            .send();
        const coinCB = await waitForVtxo(trRes.txid, 0, openShard.contract.pkScript);
        expect(coinCB.value).toBe(20_000);

        // 3. Atomic offchain sell (`fillSale`): Carol sells Long to Dave for 3,000 sats
        // paid from Dave's ordinary DefaultVtxo (no FundingCoin, 0 confirmations).
        const salePrice = 3_000n;
        await faucetOffchain(dave.address, 5_000n);
        const daveCoins = await vtxosAt(dave.pkScript);
        const daveShard = new OptionShardVtxo(await connect(dave.identity), openTerms);
        const saleRes = await daveShard
            .fillSale(coinCB, stateCB, {
                side: "long",
                buyerPk: dave.pk,
                buyerProgram: dave.program,
                minSats: salePrice,
                sellerScript: carol.pkScript,
                deadline: dl,
                sellerSig: sign(
                    openShard.sellDigest(coinCB, "long", salePrice, carol.pkScript, dl),
                    carol,
                ),
            })
            .fund(daveCoins.map(dave.spendable))
            .change(dave.pkScript)
            .send();
        const coinDB = await waitForVtxo(saleRes.txid, 0, openShard.contract.pkScript);
        const stateDB = makeState(dave, bob);
        expect(coinDB.value).toBe(20_000);
        expect(await balanceAt(carol.pkScript)).toBe(salePrice);
        expect(await balanceAt(dave.pkScript)).toBe(2_000n);

        // 4. Split 20,000 -> 10,000 + 10,000 offchain (dual-signed by Dave and Bob).
        const splitD = openShard.splitDigest(coinDB, 10_000n, dl);
        const splitRes = await openShard
            .split(coinDB, stateDB, {
                splitSats: 10_000n,
                deadline: dl,
                longSig: sign(splitD, dave),
                shortSig: sign(splitD, bob),
            })
            .send();
        const half0 = await waitForVtxo(splitRes.txid, 0, openShard.contract.pkScript);
        const half1 = await waitForVtxo(splitRes.txid, 1, openShard.contract.pkScript);
        expect(half0.value).toBe(10_000);
        expect(half1.value).toBe(10_000);

        // 5. Merge 10,000 + 10,000 -> 20,000 offchain (dual-signed by Dave and Bob).
        const mergeD = openShard.mergeDigest(half0, half1, dl);
        const mergeRes = await openShard
            .merge(half0, half1, stateDB, {
                deadline: dl,
                longSig: sign(mergeD, dave),
                shortSig: sign(mergeD, bob),
            })
            .send();
        const merged = await waitForVtxo(mergeRes.txid, 0, openShard.contract.pkScript);
        expect(merged.value).toBe(20_000);

        // 6. Real Arkade round batch renewal (`reboard`) preserving packet 32 state!
        const { commitmentTxid } = await openShard.reboard(merged, stateDB, 0, (digest) =>
            schnorr.sign(digest, dave.secret),
        );
        expect(commitmentTxid).toMatch(/^[0-9a-f]{64}$/);
        // Find the newly settled batch leaf VTXO (different txid from `merged`).
        let renewed: VirtualCoin | undefined;
        for (let i = 0; i < 40; i++) {
            const live = await vtxosAt(openShard.contract.pkScript);
            renewed = live.find((v) => v.txid !== merged.txid && v.value === 20_000);
            if (renewed) break;
            await sleep(500);
        }
        expect(renewed).toBeDefined();

        // 7. Cross-counterparty `netBurn` spending the renewed batch leaf VTXO!
        // Proves packet 32 (Dave, Bob) survived the round renewal intact.
        const stateED = makeState(eve, dave);
        const shardB = await submitMint(openShard, funder, 20_000n, stateED);
        const nbDigest = openShard.netBurnDigest(
            renewed!,
            shardB,
            20_000n,
            dave.pkScript,
            0n,
            dave.pkScript,
            dl,
        );
        const nbRes = await openShard
            .netBurn(renewed!, stateDB, shardB, stateED, {
                longOutSats: 20_000n,
                longScript: dave.pkScript,
                shortOutSats: 0n,
                shortScript: dave.pkScript,
                deadline: dl,
                longSig: sign(nbDigest, dave),
                shortSig: sign(nbDigest, dave),
            })
            .send();
        const survivor = await waitForVtxo(nbRes.txid, 0, openShard.contract.pkScript);
        expect(survivor.value).toBe(20_000);
        expect(await balanceAt(dave.pkScript)).toBe(2_000n + 20_000n);

        // 8. Collaborative `burn` of the `netBurn` survivor (Eve, Bob) paying 100% with 0 fee.
        const burnDigest = openShard.burnDigest(
            survivor,
            7_000n,
            eve.pkScript,
            13_000n,
            bob.pkScript,
            dl,
        );
        await openShard
            .burn(survivor, {
                longOutSats: 7_000n,
                longScript: eve.pkScript,
                shortOutSats: 13_000n,
                shortScript: bob.pkScript,
                deadline: dl,
                longSig: sign(burnDigest, eve),
                shortSig: sign(burnDigest, bob),
            })
            .send();
        await waitForVtxo((await vtxosAt(eve.pkScript))[0].txid, 0, eve.pkScript);
        expect(await balanceAt(eve.pkScript)).toBe(7_000n);
        expect(await balanceAt(bob.pkScript)).toBe(13_000n);
    });

    it("refuses post-expiry owner moves and settles 100% of collateral with zero fee via settleFallback", {
        timeout: 120_000,
    }, async () => {
        const eve = await makeParty(keeper);
        const bob = await makeParty(keeper);
        const carol = await makeParty(keeper);
        const funder = await makeParty(keeper);
        const stateEB = makeState(eve, bob);

        const coin = await submitMint(expiredShard, funder, 20_000n, stateEB);

        // Post-expiry transfer must be refused by arkd.
        await expect(
            expiredShard
                .transfer(coin, stateEB, {
                    side: "long",
                    newPk: carol.pk,
                    newProgram: carol.program,
                    ownerSig: sign(
                        expiredShard.transferDigest(coin, "long", carol.pk, carol.program),
                        eve,
                    ),
                })
                .send(),
        ).rejects.toThrow(/OP_VERIFY failed/i);

        // Permissionless offchain settlement pays 100% of locked sats with 0 fee.
        const fixPriceCents = 12_000_000n;
        const fbDigest = fallbackFixingDigest(expiredTerms.expiry, fixPriceCents);
        await expiredShard
            .settleFallback(coin, stateEB, fixPriceCents, [
                sign(fbDigest, oracles[0]),
                sign(fbDigest, oracles[1]),
                sign(fbDigest, oracles[2]),
            ])
            .send();
        const expectedLong = longPayoff(expiredTerms, fixPriceCents, 20_000n);
        const expectedShort = 20_000n - expectedLong;
        await waitForVtxo((await vtxosAt(eve.pkScript))[0].txid, 0, eve.pkScript);
        expect(await balanceAt(eve.pkScript)).toBe(expectedLong);
        expect(await balanceAt(bob.pkScript)).toBe(expectedShort);
        expect(expectedLong + expectedShort).toBe(20_000n);
    });
});
