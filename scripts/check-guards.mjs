import { execSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(new URL("../", import.meta.url).pathname);
const files = [
    "contracts/option_shard.ark",
    "contracts/funding_coin.ark",
    "contracts/option_shard_vtxo.ark",
    "contracts/lib/shard_common.ark",
    "contracts/lib/dia_csfs.ark",
    "contracts/lib/series_payoffs.ark",
];

// Rules whose removal is demonstrably covered by another named guard or mathematical invariant.
// Key format: "<filename>:<fn>:<trimmed line>"
const COVERED = new Map([
    [
        'option_shard.ark:lockedInputs:require(tx.inputs[shards].sequence == CONFIRMATIONS, "confirmed input");',
        "Covered by funding_coin.ark:spend (require(tx.inputs[vin].sequence == CONFIRMATIONS)).",
    ],
    [
        'shard_common.ark:readState:require(tx.inputs[vin].packet.has(STATE_PACKET), "missing state");',
        "Covered by shard_common.ark:readState next line (tx.inputs[vin].packet(STATE_PACKET) emits OP_1 OP_EQUALVERIFY).",
    ],
    [
        'shard_common.ark:writeState:require(size(nextState) == STATE_SIZE, "next state size");',
        "Covered statically: every caller constructs nextState as 128 bytes from readState (128B) and 32B pubkey/bytes32.",
    ],
    [
        'shard_common.ark:writeState:require(tx.packet.has(STATE_PACKET), "missing next state");',
        "Covered by shard_common.ark:writeState next line (tx.packet(STATE_PACKET) == nextState emits OP_1 OP_EQUALVERIFY).",
    ],
    [
        'option_shard.ark:transfer:require(this.activeInputIndex == 0, "shard is input 0");',
        "Covered by option_shard.ark:lockedInputs(1) (count == 1 || inputs[1].script == fundingProgram != shardSpk).",
    ],
    [
        'option_shard.ark:transfer:require(minSats >= 0, "minSats");',
        'Covered by option_shard.ark:transfer (else branch require(minSats >= SeriesPayoffs.DUST, "sale dust")).',
    ],
    [
        'option_shard_vtxo.ark:transfer:require(minSats >= 0, "minSats");',
        'Covered by option_shard_vtxo.ark:transfer (else branch require(minSats >= SeriesPayoffs.DUST, "sale dust")).',
    ],
    [
        'option_shard_vtxo.ark:settle:require(this.activeInputIndex == 0, "shard is input 0");',
        'Covered by option_shard_vtxo.ark:settle (require(tx.numInputs == 1, "shard only") implies activeInputIndex == 0).',
    ],
    [
        'option_shard_vtxo.ark:settleFallback:require(this.activeInputIndex == 0, "shard is input 0");',
        'Covered by option_shard_vtxo.ark:settleFallback (require(tx.numInputs == 1, "shard only") implies activeInputIndex == 0).',
    ],
    [
        'option_shard.ark:split:require(this.activeInputIndex == 0, "shard is input 0");',
        "Covered by option_shard.ark:lockedInputs(1) (count == 1 || inputs[1].script == fundingProgram != shardSpk).",
    ],
    [
        'option_shard.ark:merge:require(this.activeInputIndex == 0 || this.activeInputIndex == 1, "merge inputs");',
        "Covered by option_shard.ark:lockedInputs(2) (count == 2 || inputs[2].script == fundingProgram != shardSpk).",
    ],
    [
        'option_shard.ark:burn:require(this.activeInputIndex == 0, "shard is input 0");',
        "Covered by option_shard.ark:lockedInputs(1) (count == 1 || inputs[1].script == fundingProgram != shardSpk).",
    ],
    [
        'option_shard.ark:netBurn:require(this.activeInputIndex == 0 || this.activeInputIndex == 1, "netBurn inputs");',
        "Covered by option_shard.ark:lockedInputs(2) (count == 2 || inputs[2].script == fundingProgram != shardSpk).",
    ],
    [
        'option_shard.ark:settle:require(this.activeInputIndex == 0, "shard is input 0");',
        "Covered by option_shard.ark:lockedInputs(1) (count == 1 || inputs[1].script == fundingProgram != shardSpk).",
    ],
    [
        'option_shard.ark:settleFallback:require(this.activeInputIndex == 0, "shard is input 0");',
        "Covered by option_shard.ark:lockedInputs(1) (count == 1 || inputs[1].script == fundingProgram != shardSpk).",
    ],
    [
        'option_shard.ark:refresh:require(this.activeInputIndex == 0, "shard is input 0");',
        "Covered by option_shard.ark:lockedInputs(1) (count == 1 || inputs[1].script == fundingProgram != shardSpk).",
    ],
    [
        'funding_coin.ark:spend:require(tx.inputs[vin].packet.has(OWNER_PACKET), "missing owner");',
        "Covered by funding_coin.ark:spend next line (tx.inputs[vin].packet(OWNER_PACKET) emits OP_1 OP_EQUALVERIFY).",
    ],
    [
        'dia_csfs.ark:verifyFixing:require(expiry > 1800, "expiry");',
        "Covered by dia_csfs.ark:verifyFixing (time <= expiry + EXPIRY_LAG) together with pinned DIA key signature (checkSigFromStack), since real DIA prints have Unix time >> 1800.",
    ],
    [
        'dia_csfs.ark:verifyFixing:require(price > 0, "nonpositive price");',
        "Covered by dia_csfs.ark:verifyFixing (st > 0) and pinned DIA key signature (checkSigFromStack).",
    ],
    [
        'dia_csfs.ark:verifyFixing:require(st > 0, "price");',
        "Covered by series_payoffs.ark:longPayoff (st > 0 && st <= PRICE_MAX) and pinned DIA key signature.",
    ],
    [
        'dia_csfs.ark:verifyFixing:require(st <= PRICE_MAX, "price cap");',
        "Covered by series_payoffs.ark:longPayoff (st > 0 && st <= PRICE_MAX) and pinned DIA key signature.",
    ],
    [
        'series_payoffs.ark:longPayoff:require(qty > 0 && qty <= Q_MAX, "qty");',
        "Covered by enforceSettlement (locked >= MIN_MINT/MIN_VTXO_MINT && locked <= SeriesPayoffs.Q_MAX).",
    ],
    [
        'series_payoffs.ark:longPayoff:require(pay >= 0 && pay <= qty, "long bounds");',
        "Mathematically invariant given validateParams, st > 0, and qty > 0.",
    ],
]);

// Neutralizations for `nocompile` lines: always-true conditions referencing the same variables
// so arkc compiles and we still verify the test suite catches removing the actual guard.
const NEUTRALIZE = new Map([
    [
        'require(funding.version == 1 && funding.program == fundingProgram, "foreign input");',
        'require(funding.version >= 0 && size(fundingProgram) >= 0, "noop");',
    ],
    [
        'require(spk != shardSpk, "aliases shard");',
        'require(spk.version >= 0 && shardSpk.version >= 0, "noop");',
    ],
    [
        'require(outB == shortScript && outBVal >= shortOutSats, "short payout");',
        'require(outB.version >= 0 && shortScript.version >= 0 && outBVal >= 0 && shortOutSats >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(sig2, pk2, fixMsg), "oracle quorum 2");',
        'require(size(bytes(sig2)) >= 0 && size(bytes(pk2)) >= 0 && size(fixMsg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(ownerSig, ownerPk, msg), "owner sig");',
        'require(size(bytes(ownerSig)) >= 0 && size(bytes(ownerPk)) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(ownerSig, ownerPk, msg), "seller sig");',
        'require(size(bytes(ownerSig)) >= 0 && size(bytes(ownerPk)) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(ownerSig, ownerPk, msg), "split sig");',
        'require(size(bytes(ownerSig)) >= 0 && size(bytes(ownerPk)) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(ownerSig, ownerPk, msg), "merge sig");',
        'require(size(bytes(ownerSig)) >= 0 && size(bytes(ownerPk)) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(tx.outputs[1].script == sellerScript, "seller script");',
        'require(tx.outputs[1].script.version >= 0 && sellerScript.version >= 0, "noop");',
    ],
    [
        'require(tx.outputs[1].value >= minSats, "seller short");',
        'require(tx.outputs[1].value >= 0 && minSats >= 0, "noop");',
    ],
    [
        'require(out1 == sellerScript && out1Val >= minSats, "seller payment");',
        'require(out1.version >= 0 && sellerScript.version >= 0 && out1Val >= 0 && minSats >= 0, "noop");',
    ],
    [
        'require(tx.outputs[0].script == shardSpk, "shard script");',
        'require(tx.outputs[0].script.version >= 0 && shardSpk.version >= 0, "noop");',
    ],
    [
        'require(out0 == shardSpk, "shard script");',
        'require(out0.version >= 0 && shardSpk.version >= 0, "noop");',
    ],
    [
        'require(tx.outputs[0].value == locked, "shard value");',
        'require(tx.outputs[0].value >= 0 && locked >= 0, "noop");',
    ],
    ['require(out0Val == locked, "shard value");', 'require(out0Val >= 0 && locked >= 0, "noop");'],
    [
        'require(out0 == shardSpk && out0Val == splitSats, "split child 0");',
        'require(out0.version >= 0 && shardSpk.version >= 0 && out0Val >= 0 && splitSats >= 0, "noop");',
    ],
    [
        'require(out1 == shardSpk && out1Val == locked - splitSats, "split child 1");',
        'require(out1.version >= 0 && shardSpk.version >= 0 && out1Val >= 0 && locked >= 0 && splitSats >= 0, "noop");',
    ],
    [
        'require(out0 == shardSpk && out0Val == total, "merged shard");',
        'require(out0.version >= 0 && shardSpk.version >= 0 && out0Val >= 0 && total >= 0, "noop");',
    ],
    [
        'require(out0 == shardSpk && out0Val == q0, "surviving shard");',
        'require(out0.version >= 0 && shardSpk.version >= 0 && out0Val >= 0 && q0 >= 0, "noop");',
    ],
    [
        'require(splitSats >= feeFloor && locked - splitSats >= feeFloor, "split fee floor");',
        'require(feeFloor >= 0 && splitSats >= 0 && locked >= 0, "noop");',
    ],
    [
        'require(state0 == state1, "same owners");',
        'require(size(state0) >= 0 && size(state1) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(longSig, ShardCommon.longPk(state), msg), "long sig");',
        'require(size(bytes(longSig)) >= 0 && size(state) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(shortSig, ShardCommon.shortPk(state), msg), "short sig");',
        'require(size(bytes(shortSig)) >= 0 && size(state) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(longSig, ShardCommon.longPk(state0), msg), "long sig");',
        'require(size(bytes(longSig)) >= 0 && size(state0) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(shortSig, ShardCommon.shortPk(state0), msg), "short sig");',
        'require(size(bytes(shortSig)) >= 0 && size(state0) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(longSig, ShardCommon.longPk(state), msg), "long split sig");',
        'require(size(bytes(longSig)) >= 0 && size(state) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(shortSig, ShardCommon.shortPk(state), msg), "short split sig");',
        'require(size(bytes(shortSig)) >= 0 && size(state) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(longSig, ShardCommon.longPk(state0), msg), "long merge sig");',
        'require(size(bytes(longSig)) >= 0 && size(state0) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(shortSig, ShardCommon.shortPk(state0), msg), "short merge sig");',
        'require(size(bytes(shortSig)) >= 0 && size(state0) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(longSig, ShardCommon.longPk(state), msg), "long burn sig");',
        'require(size(bytes(longSig)) >= 0 && size(state) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(shortSig, ShardCommon.shortPk(state), msg), "short burn sig");',
        'require(size(bytes(shortSig)) >= 0 && size(state) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(q0 == q1 && q0 >= SeriesPayoffs.MIN_MINT && q0 <= SeriesPayoffs.Q_MAX, "matching size");',
        'require(q0 >= 0 && q1 >= 0, "noop");',
    ],
    [
        'require(q0 == q1 && q0 >= MIN_VTXO_MINT && q0 <= SeriesPayoffs.Q_MAX, "equal shards");',
        'require(q0 >= 0 && q1 >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(longSig, ShardCommon.longPk(state0), msg), "long0 sig");',
        'require(size(bytes(longSig)) >= 0 && size(state0) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(shortSig, ShardCommon.shortPk(state1), msg), "short1 sig");',
        'require(size(bytes(shortSig)) >= 0 && size(state1) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(longSig, ShardCommon.longPk(state0), msg), "long0 netBurn sig");',
        'require(size(bytes(longSig)) >= 0 && size(state0) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(shortSig, ShardCommon.shortPk(state1), msg), "short1 netBurn sig");',
        'require(size(bytes(shortSig)) >= 0 && size(state1) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(out0 == longScript && out0Val >= longMin, "long short");',
        'require(out0.version >= 0 && longScript.version >= 0 && out0Val >= 0 && longMin >= 0, "noop");',
    ],
    [
        'require(out0 == longScript && out0Val >= longOwed, "long short");',
        'require(out0.version >= 0 && longScript.version >= 0 && out0Val >= 0 && longOwed >= 0, "noop");',
    ],
    [
        'require(out1 == shortScript && out1Val >= shortOwed, "short short");',
        'require(out1.version >= 0 && shortScript.version >= 0 && out1Val >= 0 && shortOwed >= 0, "noop");',
    ],
    [
        'require(tx.outputs[1].script == shortScript && tx.outputs[1].value >= shortMin, "short short");',
        'require(tx.outputs[1].script.version >= 0 && shortScript.version >= 0 && tx.outputs[1].value >= 0 && shortMin >= 0, "noop");',
    ],
    [
        'require(anchor.version == 1 && anchor.program == 0x4e73, "anchor script");',
        'require(anchor.version >= 0 && size(anchor.program) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(sig0, oraclePk, msg), "oracle 0");',
        'require(size(bytes(sig0)) >= 0 && size(bytes(oraclePk)) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(sig1, oracleB, msg), "oracle 1");',
        'require(size(bytes(sig1)) >= 0 && size(bytes(oracleB)) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(sig2, oracleC, msg), "oracle 2");',
        'require(size(bytes(sig2)) >= 0 && size(bytes(oracleC)) >= 0 && size(msg) >= 0, "noop");',
    ],
    [
        'require(tx.outputs[0].value == tx.input.current.value, "shard value");',
        'require(tx.outputs[0].value >= 0 && tx.input.current.value >= 0, "noop");',
    ],
    [
        'require(checkSig(ownerSig, pubkey(owner)), "owner sig");',
        'require(size(bytes(ownerSig)) >= 0 && size(owner) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(sig, diaPk, message), "dia");',
        'require(size(bytes(sig)) >= 0 && size(diaPk) >= 0 && size(message) >= 0, "noop");',
    ],
    [
        'require(checkSigFromStack(oracleSig, oraclePk, fixMsg), "oracle");',
        'require(size(bytes(oracleSig)) >= 0 && size(bytes(oraclePk)) >= 0 && size(fixMsg) >= 0, "noop");',
    ],
]);

// `emergencySweep` is Bitcoin L1 CSV tapscript; `shortPayoff` is an unused helper; `reboard`
// uses OP_INSPECTINTENTMESSAGE which @arkade-os/vm does not yet expose (verified live on arkd
// in test/e2e/vtxo-option.test.ts).
const SKIP_FNS = new Set(["emergencySweep", "shortPayoff", "reboard"]);

const filterArg = process.argv.find((a) => a.startsWith("--lines="))?.slice(8);
const onlyLines = filterArg ? new Set(filterArg.split(",").map(Number)) : null;
const fileArg = process.argv.find((a) => a.startsWith("--file="))?.slice(7);

const targets = [];
for (const f of files) {
    if (fileArg && f !== fileArg && !f.endsWith(`/${fileArg}`)) continue;
    const src = readFileSync(join(repo, f), "utf8");
    const lines = src.split("\n");
    let fn = "";
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/function (\w+)/);
        if (m) fn = m[1];
        if (!/^\s*(require|payable)\(.*\);\s*$/.test(lines[i]) || SKIP_FNS.has(fn)) {
            continue;
        }
        if (onlyLines && !onlyLines.has(i + 1)) continue;
        targets.push({ file: f, base: f.split("/").pop(), line: i + 1, fn, text: lines[i].trim() });
    }
}

function runAsync(cmd, args, cwd, timeoutMs = 45_000) {
    return new Promise((resolvePromise) => {
        const child = spawn(cmd, args, { cwd, stdio: "pipe" });
        let timedOut = false;
        let output = "";
        child.stdout?.on("data", (d) => {
            output += d.toString();
        });
        child.stderr?.on("data", (d) => {
            output += d.toString();
        });
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
            resolvePromise({ code: 1, timedOut: true, output });
        }, timeoutMs);
        child.on("close", (code) => {
            clearTimeout(timer);
            if (!timedOut) resolvePromise({ code: code ?? 1, timedOut: false, output });
        });
    });
}

const BASE_VITEST_ARGS = [
    "run",
    "--pool=threads",
    "--maxWorkers=1",
    "--exclude",
    "test/e2e",
    "-t",
    "^(?!.*1,000 random)",
    "--bail=1",
];

function vitestArgsFor(file) {
    if (file === "contracts/option_shard_vtxo.ark") {
        return [...BASE_VITEST_ARGS, "test/vtxo-shard.test.ts", "test/vtxo-guards.test.ts"];
    }
    if (file === "contracts/option_shard.ark" || file === "contracts/funding_coin.ark") {
        return [...BASE_VITEST_ARGS, "--exclude", "test/vtxo-*.test.ts"];
    }
    return BASE_VITEST_ARGS;
}

function setupWorkdir(work) {
    mkdirSync(work, { recursive: true });
    for (const entry of [
        "contracts",
        "scripts",
        "src",
        "test",
        "package.json",
        "tsconfig.json",
        "biome.json",
    ]) {
        cpSync(join(repo, entry), join(work, entry), { recursive: true });
    }
    execSync(`ln -s "${join(repo, "node_modules")}" "${join(work, "node_modules")}"`);
}

const concurrency = Math.min(4, Math.max(1, cpus().length - 1));
const rootTmp = join(tmpdir(), `check-guards-${Date.now()}`);
mkdirSync(rootTmp, { recursive: true });

const BASELINE_VITEST_ARGS = [
    "run",
    "--exclude",
    "test/e2e",
    "-t",
    "^(?!.*1,000 random)",
    "--bail=1",
];

// Run the unchanged tests first so a broken baseline can never mask surviving guards.
const baselineDir = join(rootTmp, "baseline");
setupWorkdir(baselineDir);
const baseline = await runAsync(
    join(baselineDir, "node_modules/.bin/vitest"),
    BASELINE_VITEST_ARGS,
    baselineDir,
    120_000,
);
if (baseline.timedOut || baseline.code !== 0) {
    console.error(
        `BASELINE FAILED (${baseline.timedOut ? "timeout" : `exit ${baseline.code}`}):\n${baseline.output}`,
    );
    rmSync(rootTmp, { recursive: true, force: true });
    process.exit(1);
}

const results = new Array(targets.length);
let cursor = 0;

async function worker(id) {
    const work = join(rootTmp, `w${id}`);
    setupWorkdir(work);

    while (true) {
        const idx = cursor++;
        if (idx >= targets.length) break;
        const t = targets[idx];
        const fullPath = join(work, t.file);
        const orig = readFileSync(fullPath, "utf8");
        const lines = orig.split("\n");
        const indent = lines[t.line - 1].match(/^(\s*)/)?.[1] ?? "";

        let mode = "deleted";
        lines[t.line - 1] = "";
        writeFileSync(fullPath, lines.join("\n"));

        let comp = await runAsync("node", ["scripts/compile.mjs"], work);
        if (!comp.timedOut && comp.code !== 0 && NEUTRALIZE.has(t.text)) {
            mode = "neutralized";
            lines[t.line - 1] = `${indent}${NEUTRALIZE.get(t.text)}`;
            writeFileSync(fullPath, lines.join("\n"));
            comp = await runAsync("node", ["scripts/compile.mjs"], work);
        }

        let status;
        if (comp.timedOut) {
            status = "TIMEOUT";
        } else if (comp.code !== 0) {
            status = "nocompile";
        } else {
            const fast = await runAsync(
                join(work, "node_modules/.bin/vitest"),
                vitestArgsFor(t.file),
                work,
                45_000,
            );
            if (fast.timedOut) {
                status = "TIMEOUT";
            } else if (fast.code !== 0) {
                status = mode === "deleted" ? "killed" : "killed(neutralized)";
            } else {
                const key = `${t.base}:${t.fn}:${t.text}`;
                status = COVERED.has(key) ? "covered" : "SURVIVED";
            }
        }
        writeFileSync(fullPath, orig);
        results[idx] = { ...t, status };
        if (status === "SURVIVED" || status === "nocompile" || status === "TIMEOUT") {
            console.error(
                `[${idx + 1}/${targets.length}] ${status} | ${t.base}:${t.line} | ${t.fn} | ${t.text}`,
            );
        }
    }
}

try {
    await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
} finally {
    rmSync(rootTmp, { recursive: true, force: true });
}

const counts = {};
let failed = 0;
for (const r of results) {
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    if (r.status === "SURVIVED" || r.status === "nocompile" || r.status === "TIMEOUT") {
        failed++;
        console.error(`${r.status.padEnd(19)} | ${r.base}:${r.line} | ${r.fn} | ${r.text}`);
    } else if (r.status === "covered") {
        const key = `${r.base}:${r.fn}:${r.text}`;
        console.log(`covered             | ${r.base}:${r.line} | ${r.fn} | ${COVERED.get(key)}`);
    }
}
console.log("SUMMARY:", JSON.stringify(counts));
process.exit(failed > 0 ? 1 : 0);
