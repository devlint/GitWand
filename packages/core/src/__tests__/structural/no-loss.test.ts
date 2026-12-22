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

  it("declines a statement both sides changed, or one changed and the other deleted", async () => {
    const py = (ours: string, theirs: string) =>
      `import os\n${conflict(ours, "TIMEOUT = 10\n", theirs)}def z():\n    pass\n`;
    expect(await tryStructuralMergeResolve(py("TIMEOUT = 20\n", "TIMEOUT = 30\n"), "a.py")).toBeNull();
    expect(await tryStructuralMergeResolve(py("TIMEOUT = 20\n", ""), "a.py")).toBeNull();
    const js = `const z = 0;\n${conflict("module.exports = { a, b };\n", "module.exports = { a };\n", "module.exports = { a, c };\n")}`;
    expect(await tryStructuralMergeResolve(js, "a.js")).toBeNull();
  });

  it("does not put an addition before the statement it follows, when theirs changed it", async () => {
    const src = conflict("b = 1\nclass C:\n    x = b\n", "b = 1\n", "b = 2\n");
    const out = await tryStructuralMergeResolve(src, "a.py");
    if (out !== null) expect(out.indexOf("b = 2")).toBeLessThan(out.indexOf("class C"));
  });

  it("does not move an attribute or a comment onto another declaration", async () => {
    const rs = conflict("struct A;\n#[test]\nfn z() {}\n", "struct A;\nfn z() {}\n", "struct A;\nfn y() {}\nfn z() {}\n");
    const out = await tryStructuralMergeResolve(rs, "a.rs");
    if (out !== null) expect(out).toContain("#[test]\nfn z()");
  });

  it("declines one name declared by both sides in two forms", async () => {
    const ts = (ours: string, theirs: string) => `const q = 0;\n${conflict(ours, "", theirs)}`;
    expect(await tryStructuralMergeResolve(ts("export function foo() {}\n", "export const foo = 1;\n"), "a.ts")).toBeNull();
    expect(await tryStructuralMergeResolve(ts("app.port = 1;\n", "app.port = 2;\n"), "a.ts")).toBeNull();
    const py = `import os\n${conflict("def foo():\n    return 1\n", "", "@cache\ndef foo():\n    return 2\n")}`;
    expect(await tryStructuralMergeResolve(py, "a.py")).toBeNull();
  });

  it.each([
    ["a.ts", "const a = 1, b = 2;\n", "const b = 3;\n"],
    ["a.ts", "const { foo } = lib;\n", "const { foo, bar } = lib;\n"],
    ["a.ts", "let a = 1, b, c;\n", "let b = 3;\n"],
    ["a.ts", "export const foo = () => {\n  function helper() {}\n};\n", "export function foo() {}\n"],
    ["a.ts", 'import { foo } from "./x";\n', 'import { foo } from "./y";\n'],
    ["a.ts", 'import { foo } from "./x";\n', "function foo() {}\n"],
    ["a.ts", "export { q };\n", "export { q, q as r };\n"],
    ["a.ts", "export default 1;\n", "export default 2;\n"],
    ["a.js", 'q["a"] = 1;\n', 'q["a"] = 2;\n'],
    ["a.py", "from x import foo\n", "from y import foo\n"],
    ["a.py", "def foo():\n    return 1\n", '@app.route(\n    "/",\n)\n# note\ndef foo():\n    return 2\n'],
    ["a.py", "a, b = 1, 2\n", "b = 3\n"],
    ["a.rs", "use a::Foo;\n", "use b::Foo;\n"],
    ["a.rs", "pub(crate) const fn foo() -> i32 { 1 }\n", "const foo: i32 = 2;\n"],
  ])("declines a name both sides bind: %s %j / %j", async (file, ours, theirs) => {
    const first = file.endsWith(".py") ? "z = 0\n" : file.endsWith(".rs") ? "struct Z;\n" : "const z = 0;\n";
    expect(await tryStructuralMergeResolve(`${first}${conflict(ours, "", theirs)}`, file)).toBeNull();
  });

  it.each([
    ["a.ts", 'import { a } from "./x";\n', 'import { b } from "./y";\n'],
    ["a.py", "from x import a\n", "from y import b\n"],
    ["a.rs", "use m::Foo;\n", "use m::Bar;\n"],
    ["a.ts", "export const a = f(1);\n", "export const b = f(2);\n"],
    ["a.ts", "const a: React.FC = () => {\n  const x = 1, y = 2;\n};\n", "const b: React.FC = () => {\n  const x = 3, y = 4;\n};\n"],
    ["a.rs", "const A: i32 = 1;\n", "const B: i32 = 2;\n"],
  ])("still merges different names: %s %j / %j", async (file, ours, theirs) => {
    const first = file.endsWith(".py") ? "z = 0\n" : file.endsWith(".rs") ? "struct Z;\n" : "const z = 0;\n";
    const out = await tryStructuralMergeResolve(`${first}${conflict(ours, "", theirs)}`, file);
    expect(out).toContain(ours);
    expect(out).toContain(theirs);
  });
});
