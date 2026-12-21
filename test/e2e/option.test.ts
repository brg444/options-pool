import { execSync } from "node:child_process";
import {
    type ArkTxInput,
    arkade,
    DefaultVtxo,
    type Identity,
    networks,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
} from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import {
    centsOf,
    type DiaPrint,
    fixingDigest,
    holderPayoff,
    OptionIntent,
    OptionKind,
    type OptionTerms,
    OptionVault,
} from "../../src";

const ARKD = "http://localhost:7070";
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

const indexer = new RestIndexerProvider(ARKD);

describe("covered call", () => {
    it("is written, filled and settled at the DIA fixing", { timeout: 600_000 }, async () => {
        const keeper = await connect();
        const writer = await party(keeper);
        const holder = await party(keeper);
        const oracle = schnorr.utils.randomSecretKey();

        const spotCents = centsOf((await diaPrint(now() - 60n, now() + 60n)).price);
        const expiry = ((now() + 60n) / 300n + 1n) * 300n;
        const terms: OptionTerms = {
            kind: OptionKind.CoveredCall,
            strikeCents: (spotCents * 8n) / 10n,
            limitCents: 0n,
            collateralSats: 50_000n,
            premiumSats: 1_200n,
            expiry,
            writerPk: writer.pk,
            holderPk: holder.pk,
            writerScript: writer.pkScript,
            holderScript: holder.pkScript,
            oraclePk: schnorr.getPublicKey(oracle),
            backupOraclePks: [randomKey(), randomKey()],
            backupPk: randomKey(),
            voidAfterSeconds: 604_800n,
            finalExitDelaySeconds: 1_024n,
            fallbackDelaySeconds: 2_048n,
        };

        const vault = new OptionVault(await connect(holder.identity), terms);
        const intent = new OptionIntent(vault, { user: "writer", deadline: expiry - 30n });

        faucet(intent.contract.address, terms.collateralSats);
        faucet(holder.address, terms.premiumSats);
        const [writerDeposit] = await coinsAt(intent.contract.pkScript);
        const holderCoins = await coinsAt(holder.pkScript);

        await intent.fill(writerDeposit).fund(holderCoins.map(holder.spendable)).send();

        const [vaultCoin] = await coinsAt(vault.contract.pkScript);
        expect(vaultCoin.value).toBe(Number(terms.collateralSats));
        expect(await balanceAt(writer.pkScript)).toBe(terms.premiumSats);

        await sleepUntil(expiry);
        const print = await diaPrint(expiry, expiry + 60n);
        const oracleSignature = schnorr.sign(fixingDigest(expiry, print), oracle);
        await sleepUntil(expiry + 60n);

        await new OptionVault(keeper, terms).settle(vaultCoin, print, oracleSignature).send();

        const owed = holderPayoff(terms, centsOf(print.price));
        expect(await balanceAt(holder.pkScript)).toBe(owed);
        expect(await balanceAt(writer.pkScript)).toBe(
            terms.premiumSats + terms.collateralSats - owed,
        );
    });
});

function connect(identity?: Identity): Promise<arkade.Arkade> {
    return arkade.Arkade.connect({ arkade: new RestOperatorProvider(ARKD), indexer, identity });
}

async function party(client: arkade.Arkade) {
    const identity = SingleKey.fromRandomBytes();
    const pk = await identity.xOnlyPublicKey();
    const script = new DefaultVtxo.Script({
        pubKey: pk,
        serverPubKey: client.operatorKey,
        csvTimelock: { type: "seconds", value: client.operatorExitDelay ?? 0n },
    });
    return {
        identity,
        pk,
        pkScript: script.pkScript,
        address: script.address(networks.regtest.hrp, client.operatorKey).encode(),
        spendable: (coin: arkade.Utxo): ArkTxInput => ({
            ...coin,
            tapLeafScript: script.forfeit(),
            tapTree: script.encode(),
        }),
    };
}

function randomKey(): Uint8Array {
    return schnorr.getPublicKey(schnorr.utils.randomSecretKey());
}

function faucet(address: string, sats: bigint): void {
    execSync(`docker exec arkd ark send --to ${address} --amount ${sats} --password secret`, {
        timeout: 30_000,
    });
}

async function coinsAt(pkScript: Uint8Array): Promise<arkade.Utxo[]> {
    for (let attempt = 0; attempt < 30; attempt++) {
        const { vtxos } = await indexer.getVtxos({
            scripts: [hex.encode(pkScript)],
            spendableOnly: true,
        });
        if (vtxos.length > 0) return vtxos;
        await sleep(500);
    }
    throw new Error("no coin arrived");
}

async function balanceAt(pkScript: Uint8Array): Promise<bigint> {
    const coins = await coinsAt(pkScript);
    return coins.reduce((sum, coin) => sum + BigInt(coin.value), 0n);
}

async function diaPrint(from: bigint, to: bigint): Promise<DiaPrint> {
    let unreachable: unknown;
    while (now() <= to + 10n) {
        const print = await latestDiaPrint().catch((error) => {
            unreachable = error;
            return undefined;
        });
        if (print && print.time >= from && print.time <= to) return print;
        await sleep(2_000);
    }
    throw new Error(`no BTC/USD print from a pinned DIA key between ${from} and ${to}`, {
        cause: unreachable,
    });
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

function lowS(r: bigint, s: bigint): Uint8Array {
    const order = secp256k1.Point.Fn.ORDER;
    return new secp256k1.Signature(r, s > order / 2n ? order - s : s).toBytes("compact");
}

function abiWord(value: bigint): string {
    return value.toString(16).padStart(64, "0");
}

function abiString(text: string): string {
    return (
        abiWord(BigInt(text.length)) + hex.encode(new TextEncoder().encode(text)).padEnd(64, "0")
    );
}

function now(): bigint {
    return BigInt(Math.floor(Date.now() / 1000));
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepUntil(unixSeconds: bigint): Promise<void> {
    await sleep(Math.max(0, Number(unixSeconds - now()) * 1000 + 2_000));
}
