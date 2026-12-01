/**
 * `foldWeights` on synthetic bundle stats: shares scaled to the emitted size,
 * module id classification, main versus lazy.
 */
import { describe, it, expect } from "vitest";

import { foldWeights, orphanChunks } from "../weights.mjs";

const SRC = "/repo/apps/desktop/src";
const roots = { desktopSrc: SRC, core: "/repo/packages/core/src", advent: "/repo/packages/cli/src/advent" };
const fileDomain = new Map<string, string>([
  ["components/Foo.vue", "merge"],
  ["composables/useBar.ts", "repository"],
]);
const KB = 1024;

describe("foldWeights", () => {
  it("scales each module's share to the emitted size of its chunk", () => {
    const w = foldWeights(
      [
        {
          file: "assets/index-a.js",
          isEntry: true,
          modules: { [`${SRC}/components/Foo.vue`]: 300, [`${SRC}/composables/useBar.ts`]: 100 },
        },
      ],
      { "assets/index-a.js": 200 * KB },
      fileDomain,
      roots,
      { commit: "abc1234" },
    );
    expect(w.measuredAt).toBe("abc1234");
    expect(w.unit).toBe("KB (raw, minified JS)");
    expect(w.domains.merge).toEqual({ main: 150, lazy: 0 });
    expect(w.domains.repository).toEqual({ main: 50, lazy: 0 });
    expect(w.chunks).toEqual([
      { file: "assets/index-a.js", kb: 200, entry: true, domains: { merge: 150, repository: 50 } },
    ]);
  });

  it("keeps per-chunk domain figures summing to the chunk size", () => {
    const modules: Record<string, number> = {};
    const ids = ["components/Foo.vue", "composables/useBar.ts", "x/unknown.ts"];
    ids.forEach((id, i) => (modules[`${SRC}/${id}`] = 37 + i * 91));
    modules["/repo/node_modules/vue/dist/vue.js"] = 555;
    const w = foldWeights(
      [{ file: "a.js", isEntry: false, modules }],
      { "a.js": 123_457 },
      fileDomain,
      roots,
      { commit: "c" },
    );
    const sum = Object.values(w.chunks[0].domains).reduce((a, b) => a + b, 0);
    expect(Math.abs(sum - w.chunks[0].kb)).toBeLessThanOrEqual(1);
  });

  it("folds ?vue&type=script and ?vue&type=style ids into the component", () => {
    const w = foldWeights(
      [
        {
          file: "a.js",
          isEntry: false,
          modules: {
            [`${SRC}/components/Foo.vue`]: 50,
            [`${SRC}/components/Foo.vue?vue&type=script&setup=true&lang.ts`]: 25,
            [`${SRC}/components/Foo.vue?vue&type=style&index=0&scoped=abc&lang.css`]: 25,
          },
        },
      ],
      { "a.js": 100 * KB },
      fileDomain,
      roots,
      { commit: "c" },
    );
    expect(w.domains.merge).toEqual({ main: 0, lazy: 100 });
    expect(Object.keys(w.domains)).toEqual(["merge"]);
  });

  it("classifies core, advent, vendor (plain, pnpm, scoped), \\0 ids and unknown frontend files", () => {
    const w = foldWeights(
      [
        {
          file: "a.js",
          isEntry: true,
          modules: {
            "/repo/packages/core/src/index.ts": 10,
            "/repo/packages/cli/src/advent/index.ts": 20,
            "/repo/apps/desktop/node_modules/vue/dist/vue.js": 30,
            "/repo/node_modules/.pnpm/@tauri-apps+api@2/node_modules/@tauri-apps/api/core.js": 40,
            "/repo/node_modules/.pnpm/lodash@4/node_modules/lodash/index.js": 50,
            "\0vite/preload-helper.js": 60,
            [`${SRC}/test-helper.ts`]: 70,
          },
        },
      ],
      { "a.js": 280 * KB },
      fileDomain,
      roots,
      { commit: "c" },
    );
    expect(w.domains.core.main).toBe(10);
    expect(w.domains.advent.main).toBe(20);
    expect(w.domains.vendor.main).toBe(120);
    expect(w.domains.other.main).toBe(130);
    expect(w.vendor).toEqual({ vue: 30, "@tauri-apps/api": 40, lodash: 50 });
  });

  it("puts the entry chunk in main and the others in lazy, summing across chunks", () => {
    const w = foldWeights(
      [
        { file: "e.js", isEntry: true, modules: { [`${SRC}/components/Foo.vue`]: 1 } },
        { file: "l.js", isEntry: false, modules: { [`${SRC}/components/Foo.vue`]: 1 } },
      ],
      { "e.js": 10 * KB, "l.js": 4 * KB },
      fileDomain,
      roots,
      { commit: "c" },
    );
    expect(w.domains.merge).toEqual({ main: 10, lazy: 4 });
    expect(w.chunks.map((c) => c.entry)).toEqual([true, false]);
  });

  it("counts a CSS-only module of length 0 as 0 and a chunk of only zeros as empty", () => {
    const w = foldWeights(
      [{ file: "s.js", isEntry: false, modules: { [`${SRC}/components/Foo.vue`]: 0 } }],
      { "s.js": 1 * KB },
      fileDomain,
      roots,
      { commit: "c" },
    );
    expect(w.chunks[0].domains).toEqual({});
    expect(w.domains).toEqual({});
  });

  it("lists chunks by size descending, then file name, whatever the input order", () => {
    const chunk = (file: string, isEntry = false) => ({
      file,
      isEntry,
      modules: { [`${SRC}/components/Foo.vue`]: 1 },
    });
    const w = foldWeights(
      [chunk("b.js"), chunk("small.js"), chunk("a.js"), chunk("big.js", true)],
      { "b.js": 10 * KB, "small.js": 2 * KB, "a.js": 10 * KB, "big.js": 50 * KB },
      fileDomain,
      roots,
      { commit: "c" },
    );
    expect(w.chunks.map((c) => c.file)).toEqual(["big.js", "a.js", "b.js", "small.js"]);
  });
});

describe("orphanChunks", () => {
  const chunk = (file: string) => ({ file, isEntry: false, modules: {} });

  it("lists the emitted .js files that have no stats, sorted", () => {
    expect(
      orphanChunks(
        [chunk("assets/a.js")],
        ["assets/z.js", "assets/a.js", "assets/m.js", "assets/style.css", "assets/logo.svg"],
      ),
    ).toEqual(["assets/m.js", "assets/z.js"]);
  });

  it("is empty when every emitted .js file has stats, or nothing was emitted", () => {
    expect(orphanChunks([chunk("assets/a.js")], ["assets/a.js"])).toEqual([]);
    expect(orphanChunks([chunk("assets/a.js")], [])).toEqual([]);
  });
});
