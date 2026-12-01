/**
 * The hooks of `bundleStats()` are plain functions: called here with a fake
 * resolved config and a fake Rollup bundle, writing in a temp directory.
 */
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bundleStats } from "../bundleStatsPlugin.mjs";

type Hooks = {
  configResolved(config: unknown): void;
  buildStart(): void;
  generateBundle(options: unknown, bundle: unknown): void;
  writeBundle(): void;
};

let root: string;
let saved: string | undefined;
const target = () => join(root, "dist", ".vite", "modules.json");
const read = () => JSON.parse(readFileSync(target(), "utf8"));

const config = (isWorker: boolean) => ({ root, isWorker, build: { outDir: "dist" } });
const chunk = (fileName: string, isEntry: boolean, lengths: Record<string, number>) => ({
  type: "chunk",
  fileName,
  isEntry,
  modules: Object.fromEntries(Object.entries(lengths).map(([id, renderedLength]) => [id, { renderedLength }])),
});

/** A fresh plugin instance for a pass, configured. */
function pass(isWorker: boolean): Hooks {
  const plugin = bundleStats() as unknown as Hooks;
  plugin.configResolved(config(isWorker));
  return plugin;
}

beforeEach(() => {
  saved = process.env.GITWAND_BUNDLE_STATS;
  root = mkdtempSync(join(tmpdir(), "bundle-stats-"));
});

afterEach(() => {
  if (saved === undefined) delete process.env.GITWAND_BUNDLE_STATS;
  else process.env.GITWAND_BUNDLE_STATS = saved;
  rmSync(root, { recursive: true, force: true });
});

describe("bundleStats", () => {
  it("returns false when GITWAND_BUNDLE_STATS is not set", () => {
    delete process.env.GITWAND_BUNDLE_STATS;
    expect(bundleStats()).toBe(false);
    process.env.GITWAND_BUNDLE_STATS = "0";
    expect(bundleStats()).toBe(false);
  });

  it("writes each chunk's modules and rendered lengths to dist/.vite/modules.json", () => {
    process.env.GITWAND_BUNDLE_STATS = "1";
    const main = pass(false);
    main.buildStart();
    main.generateBundle({}, {
      "assets/index.js": chunk("assets/index.js", true, { "/s/a.ts": 10, "/s/b.ts": 20 }),
      "assets/lazy.js": chunk("assets/lazy.js", false, { "/s/c.ts": 5 }),
      "assets/style.css": { type: "asset", fileName: "assets/style.css" },
    });
    main.writeBundle();
    expect(read()).toEqual([
      { file: "assets/index.js", isEntry: true, modules: { "/s/a.ts": 10, "/s/b.ts": 20 } },
      { file: "assets/lazy.js", isEntry: false, modules: { "/s/c.ts": 5 } },
    ]);
  });

  it("flushes a worker-pass chunk recorded before the main writeBundle, as not an entry", () => {
    process.env.GITWAND_BUNDLE_STATS = "1";
    const main = pass(false);
    main.buildStart();
    const worker = pass(true);
    worker.buildStart(); // a worker pass must not clear the main pass's state
    worker.generateBundle({}, { "assets/w.js": chunk("assets/w.js", true, { "/s/w.ts": 7 }) });
    main.generateBundle({}, { "assets/index.js": chunk("assets/index.js", true, { "/s/a.ts": 1 }) });
    main.writeBundle();
    expect(read()).toEqual([
      { file: "assets/w.js", isEntry: false, modules: { "/s/w.ts": 7 } },
      { file: "assets/index.js", isEntry: true, modules: { "/s/a.ts": 1 } },
    ]);
  });

  it("removes a stale file at the main buildStart", () => {
    process.env.GITWAND_BUNDLE_STATS = "1";
    mkdirSync(join(root, "dist", ".vite"), { recursive: true });
    writeFileSync(target(), JSON.stringify([{ file: "assets/old.js", isEntry: true, modules: {} }]));
    pass(false).buildStart();
    expect(existsSync(target())).toBe(false);
  });

  it("treats a corrupt existing modules.json as absent", () => {
    process.env.GITWAND_BUNDLE_STATS = "1";
    const main = pass(false);
    main.buildStart();
    mkdirSync(join(root, "dist", ".vite"), { recursive: true });
    writeFileSync(target(), '[{"file": "assets/x.js", "isEn');
    main.generateBundle({}, { "assets/index.js": chunk("assets/index.js", true, { "/s/a.ts": 3 }) });
    expect(() => main.writeBundle()).not.toThrow();
    expect(read()).toEqual([{ file: "assets/index.js", isEntry: true, modules: { "/s/a.ts": 3 } }]);

    // Valid JSON that is not an array is absent too.
    const again = pass(false);
    writeFileSync(target(), '{"not": "an array"}');
    again.generateBundle({}, { "assets/index.js": chunk("assets/index.js", true, { "/s/a.ts": 4 }) });
    again.writeBundle();
    expect(read()).toEqual([{ file: "assets/index.js", isEntry: true, modules: { "/s/a.ts": 4 } }]);
  });
});
