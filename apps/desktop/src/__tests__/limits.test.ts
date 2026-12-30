/**
 * The code does not grow back while v4 takes it apart: no file past its
 * ceiling, no new import from one domain of the app map into another. What is
 * there today is in `map/limits.json`, which only shrinks. The rules, and what
 * they leave out: `map/limits.mjs`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";

import { DOMAINS, FATES } from "../../map/domains.mjs";
import { fsTree } from "../../map/fsTree.mjs";
// @ts-expect-error — plain JS module, no types
import { importsAcross, isLimited, lineCount, sizeProblems } from "../../map/limits.mjs";
import listed from "../../map/limits.json";
import { resolve } from "../../map/resolve.mjs";
import { scan } from "../../map/scan.mjs";
import { COMMAND_REGISTRY } from "../utils/commandRegistry";
import { findRegisteredCommands, stripRustCommentsAndStrings } from "../utils/commandRegistryParse";

const root = resolvePath(__dirname, "../..");

describe("the tree", () => {
  it("has no file past its ceiling", () => {
    const paths = [
      ...readdirSync(root),
      ...["src", "src-tauri/src"].flatMap((dir) =>
        readdirSync(resolvePath(root, dir), { recursive: true }).map((f) => `${dir}/${String(f).replaceAll("\\", "/")}`),
      ),
    ].filter((p) => isLimited(p));
    expect(paths.length).toBeGreaterThan(400);
    const lines = Object.fromEntries(paths.map((p) => [p, lineCount(p, readFileSync(resolvePath(root, p), "utf8"))]));
    expect(sizeProblems(lines, listed.lines)).toEqual([]);
  });

  it("has no new import from one domain into another", () => {
    const sources = scan(fsTree(root), COMMAND_REGISTRY, { findRegisteredCommands, stripRustCommentsAndStrings });
    const found = flat(importsAcross(sources.sources, resolve({ DOMAINS, FATES }, sources).fileDomain));
    const known = flat(listed.imports);
    expect(found.length).toBeGreaterThan(0);
    expect(
      found.filter((l) => !known.includes(l)),
      "new: pass the value in, or move what both need to `shared`",
    ).toEqual([]);
    expect(known.filter((l) => !found.includes(l)), "gone: remove it from map/limits.json").toEqual([]);
  });
});

const flat = (lists: Record<string, string[]>) =>
  Object.entries(lists).flatMap(([pair, files]) => files.map((f) => `${pair}: ${f}`));

describe("the rules", () => {
  it("a file nobody listed stays under 1,500 lines", () => {
    expect(sizeProblems({ "src/a.ts": 1500 }, {})).toEqual([]);
    expect(sizeProblems({ "src/a.ts": 1501 }, {})).toHaveLength(1);
  });

  it("a listed file stays under its ceiling, and the ceiling follows it down", () => {
    const of = (n: number) => sizeProblems({ "src/a.ts": n }, { "src/a.ts": 2000 });
    expect(of(2000)).toEqual([]);
    expect(of(1750)).toEqual([]);
    expect(of(2001)[0]).toContain("its ceiling is 2000");
    expect(of(1700)[0]).toContain("Lower its ceiling to 1800");
    expect(of(1400)[0]).toContain("Remove it");
    expect(sizeProblems({}, { "src/a.ts": 2000 })[0]).toContain("gone");
  });

  it("the tests of a Rust file are free, and only them", () => {
    const rust = [
      "fn a() {}",
      "#[cfg(test)]",
      "fn helper() {}",
      "#[cfg(test)]",
      "#[allow(dead_code)]",
      "mod tests {",
      "    #[test]",
      "    fn t() {}",
      "}",
      "fn b() {}",
      "",
    ].join("\n");
    expect(lineCount("src-tauri/src/x.rs", rust)).toBe(4);
    expect(lineCount("src/x.ts", rust)).toBe(10);
    expect(lineCount("src-tauri/src/x.rs", rust.replaceAll("\n", "\r\n"))).toBe(4);
  });

  it("no limit on tests and dictionaries", () => {
    for (const p of ["src/locales/fr.ts", "src/locales/workspace/fr.ts", "src/__tests__/a.test.ts", "src-tauri/src/ipc_guard_tests.rs", "src/x.d.ts", "package.json"]) {
      expect(isLimited(p), p).toBe(false);
    }
    for (const p of ["dev-server.mjs", "src/App.vue", "src/assets/main.css", "src-tauri/src/lib.rs"]) {
      expect(isLimited(p), p).toBe(true);
    }
  });

  it("an import across domains counts, except to shared and from shell", () => {
    const domain = new Map(Object.entries({ m: "merge", m2: "merge", d: "diff", s: "shared", w: "shell" }));
    const file = (path: string, eager: string[], lazy: string[] = []) => ({ path, eager, lazy });
    expect(importsAcross([file("m", ["d", "m2", "w"], ["s", "d"]), file("s", ["d"]), file("w", ["m"])], domain)).toEqual({
      "diff > merge": ["d"],
      "merge > shell": ["m"],
      "shared > merge": ["s"],
    });
  });
});
