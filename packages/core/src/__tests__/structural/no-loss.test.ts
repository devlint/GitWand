/**
 * 3.15.3: the structural pass must not drop what one side added.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { resolveAsync } from "../../resolver/index.js";
import { tryStructuralMergeResolve } from "../../structural/index.js";
import { _resetCache } from "../../structural/parsers/loader.js";

const conflict = (ours: string, base: string | null, theirs: string) =>
  `<<<<<<< ours\n${ours}${base === null ? "" : `||||||| base\n${base}`}=======\n${theirs}>>>>>>> theirs\n`;

describe("structural merge", () => {
  beforeAll(() => _resetCache());

  const registry = (hunk: string) => `export const R = {\n  z: 0,\n${hunk}};\n`;

  it.each([["an empty base", ""], ["no base section", null]])("does not drop a side's additions with %s", async (_n, base) => {
    const r = await resolveAsync(registry(conflict("  b: 2,\n", base, "  c: 3,\n")), "r.ts");
    if (r.mergedContent !== null) {
      expect(r.mergedContent).toContain("b: 2");
      expect(r.mergedContent).toContain("c: 3");
    }
    expect(r.hunks[0].confidence.boosters).not.toContain("structural-merge");
  });

  it("still merges two functions added at the same place", async () => {
    const src = `export const z = 0;\n${conflict("export function a() {\n  return 1;\n}\n", "", "export function b() {\n  return 2;\n}\n")}`;
    const merged = await tryStructuralMergeResolve(src, "r.ts");
    expect(merged).toContain("function a()");
    expect(merged).toContain("function b()");
  });

  it("declines when two imports of one module cannot be told apart", async () => {
    const src = `import type { A } from "./m";\nimport { b } from "./m";\n${conflict("export const x = 1;\n", "", "export const y = 2;\n")}`;
    expect(await tryStructuralMergeResolve(src, "r.ts")).toBeNull();
  });

  it("keeps a comment only ours wrote", async () => {
    const src = `export const z = 0;\n${conflict("// why a is 1\nexport const a = 1;\n", "", "export const b = 2;\n")}`;
    expect((await resolveAsync(src, "r.ts")).mergedContent ?? src).toContain("// why a is 1");
  });

  it("does not drop an identical attribute both sides added above their function", async () => {
    const src = `fn z() {}\n${conflict("#[test]\nfn a() {}\n", "", "#[test]\nfn b() {}\n")}`;
    const out = (await resolveAsync(src, "a.rs")).mergedContent;
    if (out !== null) expect(out.split("#[test]")).toHaveLength(3);
  });

  it("keeps ours' additions before the code that follows them", async () => {
    const js = `const a = 1;\n${conflict("const b = 2;\nexport const last = a + b;\n", "export const last = a;\n", "const c = 2;\nexport const last = a;\n")}`;
    expect(await tryStructuralMergeResolve(js, "r.ts")).toBe(
      "const a = 1;\nconst b = 2;\nconst c = 2;\nexport const last = a + b;\n",
    );
    const main = `if __name__ == "__main__":\n    run()\n`;
    const py = `def z():\n    pass\n\n${conflict("def a():\n    return 1\n\n", "", "def b():\n    return 2\n\n")}${main}`;
    const out = await tryStructuralMergeResolve(py, "r.py");
    expect(out).not.toBeNull();
    expect(out!.endsWith(main)).toBe(true);
    expect(out).toContain("def a()");
  });

  it("keeps an addition ours made before everything else", async () => {
    const src = `${conflict("const first = 0;\n", "", "")}const a = 1;\nconst b = 2;\n`;
    expect(await tryStructuralMergeResolve(src, "r.ts")).toBe("const first = 0;\nconst a = 1;\nconst b = 2;\n");
  });
});
