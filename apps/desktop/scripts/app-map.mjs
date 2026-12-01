/**
 * Writes `docs/v4/app-map.json` and `docs/v4/app-map.md`.
 *
 *   cd apps/desktop && pnpm app-map
 *
 * Run with `node --experimental-strip-types` so it can import the two registry
 * `.ts` files on Node 22.13-22.17 (no `pnpm build` needed). Exits 1 and prints
 * the errors, writing nothing, when the declaration does not cover the tree.
 * Only this script touches the disk and git; `map/render.mjs` is pure.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { fsTree } from "../map/fsTree.mjs";
import { scan } from "../map/scan.mjs";
import { resolve } from "../map/resolve.mjs";
import { DOMAINS, FATES } from "../map/domains.mjs";
import { buildMap, renderMarkdown } from "../map/render.mjs";
import { COMMAND_REGISTRY } from "../src/utils/commandRegistry.ts";
import {
  findRegisteredCommands,
  stripRustCommentsAndStrings,
} from "../src/utils/commandRegistryParse.ts";

const desktopRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolvePath(desktopRoot, "../../docs/v4");

const s = scan(fsTree(desktopRoot), COMMAND_REGISTRY, {
  findRegisteredCommands,
  stripRustCommentsAndStrings,
});
const resolved = resolve({ DOMAINS, FATES }, s);

if (resolved.errors.length > 0) {
  console.error(resolved.errors.join("\n"));
  console.error(
    `\n${resolved.errors.length} error(s): add what is missing to apps/desktop/map/domains.mjs, then run pnpm app-map. Nothing written.`,
  );
  process.exit(1);
}

/** One-line message, exit 1, nothing written. */
function fail(message) {
  console.error(`app-map: ${message}`);
  process.exit(1);
}

const repoRoot = resolvePath(desktopRoot, "../..");
const git = (args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let commit;
try {
  commit = git(["rev-parse", "--short", "HEAD"]);
  // The generated files are expected to differ from HEAD; anything else makes the snapshot "dirty".
  const dirty = git([
    "status",
    "--porcelain",
    "--",
    ".",
    ":(exclude)docs/v4/app-map.json",
    ":(exclude)docs/v4/app-map.md",
    ":(exclude)docs/v4/app-map.weights.json",
  ]);
  if (dirty) commit += "-dirty";
} catch (e) {
  fail(`git could not give the current commit (${e instanceof Error ? e.message.split("\n")[0] : e}).`);
}

const weightsPath = resolvePath(outDir, "app-map.weights.json");
let weights = null;
if (existsSync(weightsPath)) {
  try {
    weights = JSON.parse(readFileSync(weightsPath, "utf8"));
  } catch (e) {
    fail(`${weightsPath} is not valid JSON (${e instanceof Error ? e.message : e}); fix it or delete it.`);
  }
}

const map = buildMap(s, resolved, { DOMAINS, FATES }, { commit });

mkdirSync(outDir, { recursive: true });
writeFileSync(resolvePath(outDir, "app-map.json"), JSON.stringify(map, null, 1) + "\n");
writeFileSync(resolvePath(outDir, "app-map.md"), renderMarkdown(map, weights) + "\n");
console.log(`app map written to ${outDir} (commit ${commit}${weights ? ", with weights" : ""})`);
