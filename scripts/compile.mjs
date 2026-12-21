import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";

const check = process.argv.includes("--check");
const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const sources = (dir) => readdirSync(new URL(dir, root)).filter((name) => name.endsWith(".ark"));
// arkadec stamps updatedAt on every compile.
const unstamped = (artifact) => JSON.stringify({ ...artifact, updatedAt: null });

const contracts = sources("contracts/");
const files = Object.fromEntries([
    ...contracts.map((name) => [name, read(`contracts/${name}`)]),
    ...sources("contracts/lib/").map((name) => [`lib/${name}`, read(`contracts/lib/${name}`)]),
]);

let failed = false;
for (const entry of contracts) {
    const { artifact, diagnostics } = await compile({ entry, files }, { debug: false });
    for (const d of diagnostics)
        console.error(`${d.file}:${d.start?.line} [${d.code}] ${d.message}`);
    if (!artifact || diagnostics.length > 0) {
        failed = true;
        continue;
    }
    const path = `src/artifacts/${artifact.contractName}.json`;
    const committed = existsSync(new URL(path, root)) && unstamped(JSON.parse(read(path)));
    if (committed === unstamped(artifact)) continue;
    if (check) {
        console.error(`${path} does not match ${entry}: run pnpm compile`);
        failed = true;
        continue;
    }
    writeFileSync(new URL(path, root), `${JSON.stringify(artifact, null, 4)}\n`);
    console.log(`wrote ${path}`);
}
process.exit(failed ? 1 : 0);
