/**
 * Writes `docs/v4/app-map.json` and `docs/v4/app-map.md`. With `--weights`, writes
 * `docs/v4/app-map.weights.json` instead, from a build made with
 * `GITWAND_BUNDLE_STATS=1 pnpm build`.
 *
 *   cd apps/desktop && pnpm app-map
 *
 * Run with `node --experimental-strip-types` so it can import the two registry
 * `.ts` files on Node 22.13-22.17 (no `pnpm build` needed). Exits 1 and prints
 * the errors, writing nothing, when the declaration does not cover the tree.
 * Only this script touches the disk and git; `map/render.mjs` is pure.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { fsTree } from "../map/fsTree.mjs";
import { scan } from "../map/scan.mjs";
import { resolve } from "../map/resolve.mjs";
import { DOMAINS, FATES } from "../map/domains.mjs";
import { buildMap, renderMarkdown } from "../map/render.mjs";
import { foldWeights, orphanChunks } from "../map/weights.mjs";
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
    `\n${resolved.errors.length} error(s): add what is missing to apps/desktop/map/domains.mjs. Nothing written.`,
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
  // Only the map's inputs count: an untracked draft elsewhere in the repo does not make the snapshot "dirty".
  const dirty = git([
    "status",
    "--porcelain",
    "--",
    "apps/desktop/src",
    "apps/desktop/src-tauri/src",
    "apps/desktop/map",
    "apps/desktop/scripts/app-map.mjs",
  ]);
  if (dirty) commit += "-dirty";
} catch (e) {
  fail(`git could not give the current commit (${e instanceof Error ? e.message.split("\n")[0] : e}).`);
}

const weightsPath = resolvePath(outDir, "app-map.weights.json");

if (process.argv.includes("--weights")) {
  // Folds the stats of a build made with GITWAND_BUNDLE_STATS=1 into the weights file.
  const dist = resolvePath(desktopRoot, "dist");
  const statsPath = resolvePath(dist, ".vite", "modules.json");
  if (!existsSync(statsPath)) {
    fail("no dist/.vite/modules.json; run `GITWAND_BUNDLE_STATS=1 pnpm build` first.");
  }
  let chunks;
  try {
    chunks = JSON.parse(readFileSync(statsPath, "utf8"));
  } catch {
    chunks = null;
  }
  if (!Array.isArray(chunks)) {
    fail("dist/.vite/modules.json is not a valid stats file; rebuild with `GITWAND_BUNDLE_STATS=1 pnpm build`.");
  }
  const emittedBytes = {};
  for (const chunk of chunks) {
    const file = resolvePath(dist, chunk.file);
    if (!existsSync(file)) fail(`${chunk.file} is in modules.json but not in dist; rebuild with GITWAND_BUNDLE_STATS=1 pnpm build.`);
    emittedBytes[chunk.file] = statSync(file).size;
  }
  // The reverse case: an emitted .js with no stats cannot be attributed to a domain. Warn, keep going.
  const assetsDir = resolvePath(dist, "assets");
  if (existsSync(assetsDir)) {
    for (const file of orphanChunks(chunks, readdirSync(assetsDir).map((name) => `assets/${name}`))) {
      console.error(`app-map: warning: ${file} is in dist but not in modules.json; its weight is not counted.`);
    }
  }
  const weights = foldWeights(
    chunks,
    emittedBytes,
    resolved.fileDomain,
    {
      desktopSrc: resolvePath(desktopRoot, "src"),
      core: resolvePath(repoRoot, "packages/core/src"),
      advent: resolvePath(repoRoot, "packages/cli/src/advent"),
    },
    { commit },
  );
  mkdirSync(outDir, { recursive: true });
  writeFileSync(weightsPath, JSON.stringify(weights, null, 1) + "\n");
  console.log(`weights written to ${weightsPath} (commit ${commit}, ${chunks.length} chunks)`);
  process.exit(0);
}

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
