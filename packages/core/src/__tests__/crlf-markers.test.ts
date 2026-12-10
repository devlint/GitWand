import { describe, it, expect } from "vitest";
import { resolve } from "../resolver.js";
import { parseConflictMarkers } from "../parser.js";

/**
 * In a CRLF working tree (core.autocrlf=true), Git writes every conflict
 * marker line with a trailing `\r`, the `=======` separator included.
 */
const crlf = (lines: string[]) => lines.join("\r\n");

const WHITESPACE_DIFF3 = crlf([
  "function main() {",
  "<<<<<<< ours",
  "    return 1;",
  "||||||| base",
  "  return 1;",
  "=======",
  "\treturn 1;",
  ">>>>>>> theirs",
  "}",
  "",
]);

const ONE_SIDE_DIFF2 = crlf([
  "const a = 1;",
  "<<<<<<< ours",
  "const b = 2;",
  "=======",
  "const b = 3;",
  ">>>>>>> theirs",
  "",
]);

describe("CRLF conflict markers", () => {
  it("splits ours and theirs at a CRLF `=======` separator (diff3)", () => {
    const { segments } = parseConflictMarkers(WHITESPACE_DIFF3);
    const conflict = segments.find((s) => s.type === "conflict");
    expect(conflict?.type).toBe("conflict");
    if (conflict?.type !== "conflict") return;
    expect(conflict.conflict.oursLines).toEqual(["    return 1;\r"]);
    expect(conflict.conflict.baseLines).toEqual(["  return 1;\r"]);
    expect(conflict.conflict.theirsLines).toEqual(["\treturn 1;\r"]);
  });

  it("splits ours and theirs at a CRLF `=======` separator (diff2)", () => {
    const { segments } = parseConflictMarkers(ONE_SIDE_DIFF2);
    const conflict = segments.find((s) => s.type === "conflict");
    if (conflict?.type !== "conflict") throw new Error("no conflict parsed");
    expect(conflict.conflict.oursLines).toEqual(["const b = 2;\r"]);
    expect(conflict.conflict.theirsLines).toEqual(["const b = 3;\r"]);
  });

  it("auto-resolves a whitespace-only conflict as it does with LF", () => {
    const lf = resolve(WHITESPACE_DIFF3.replace(/\r\n/g, "\n"), "main.ts");
    const result = resolve(WHITESPACE_DIFF3, "main.ts");
    expect(lf.stats.autoResolved).toBe(1);
    expect(result.stats.totalConflicts).toBe(1);
    expect(result.stats.autoResolved).toBe(1);
    expect(result.hunks[0].type).toBe(lf.hunks[0].type);
    expect(result.mergedContent).not.toContain("=======");
    expect(result.mergedContent).not.toContain("<<<<<<<");
  });

  it("keeps CRLF line endings in the resolved content", () => {
    const result = resolve(WHITESPACE_DIFF3, "main.ts");
    const content = result.mergedContent ?? "";
    expect(content).toContain("\r\n");
    expect(content.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("does not take a longer `========` line for the separator", () => {
    const content = crlf([
      "<<<<<<< ours",
      "========",
      "=======",
      "x",
      ">>>>>>> theirs",
    ]);
    const { segments } = parseConflictMarkers(content);
    const conflict = segments.find((s) => s.type === "conflict");
    if (conflict?.type !== "conflict") throw new Error("no conflict parsed");
    expect(conflict.conflict.oursLines).toEqual(["========\r"]);
    expect(conflict.conflict.theirsLines).toEqual(["x\r"]);
  });
});
