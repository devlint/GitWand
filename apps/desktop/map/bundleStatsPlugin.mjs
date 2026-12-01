/**
 * Vite plugin: records, per emitted chunk, the rendered length of every module,
 * into `dist/.vite/modules.json`, for `pnpm app-map --weights`.
 *
 * Off unless `GITWAND_BUNDLE_STATS=1`: `bundleStats()` then returns `false`, so
 * the build output is what it is without this file. The worker pass is a
 * separate Rollup run that is generated but may not be written: its chunks are
 * kept in memory and flushed by the next `writeBundle`, which reads the file if
 * present, merges by chunk file name and writes it back.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Chunks seen by `generateBundle` and not yet written (shared by every pass in this process). */
const pending = new Map();

/** @returns {import("vite").Plugin | false} */
export function bundleStats() {
  if (process.env.GITWAND_BUNDLE_STATS !== "1") return false;

  let isWorker = false;
  let target = "";

  return {
    name: "gitwand:bundle-stats",
    apply: "build",
    configResolved(config) {
      isWorker = !!config.isWorker;
      target = resolve(config.root, config.build.outDir, ".vite", "modules.json");
    },
    buildStart() {
      // A stale file from a previous build must not leak into this one.
      if (!isWorker) {
        pending.clear();
        rmSync(target, { force: true });
      }
    },
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") continue;
        const modules = {};
        for (const [id, info] of Object.entries(item.modules)) modules[id] = info.renderedLength;
        // The worker's own entry is not the page's entry: it loads on demand, so it counts as lazy.
        pending.set(item.fileName, { file: item.fileName, isEntry: item.isEntry && !isWorker, modules });
      }
    },
    writeBundle() {
      let chunks = [];
      if (existsSync(target)) {
        // A corrupt file (a build killed mid-write) is treated as absent: it must not abort the build.
        try {
          const parsed = JSON.parse(readFileSync(target, "utf8"));
          if (Array.isArray(parsed)) chunks = parsed.filter((c) => c && typeof c.file === "string");
        } catch {
          chunks = [];
        }
      }
      const byFile = new Map(chunks.map((c) => [c.file, c]));
      for (const [file, c] of pending) byFile.set(file, c);
      pending.clear();
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify([...byFile.values()]) + "\n");
    },
  };
}
