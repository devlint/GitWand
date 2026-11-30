import { describe, it, expect } from "vitest";
import { previewOperation } from "../commands/preview.js";
import { parseArgs } from "../cli.js";

describe("previewOperation", () => {
  it("reads --onto=, --commit= and --branch=", () => {
    expect(previewOperation(parseArgs(["preview", "--onto=main"]).flags)).toEqual({ operation: "rebase", ref: "main" });
    expect(previewOperation(parseArgs(["preview", "--commit=a1b2c3d"]).flags)).toEqual({ operation: "cherry-pick", ref: "a1b2c3d" });
    expect(previewOperation(parseArgs(["preview", "--branch=feature/x"]).flags)).toEqual({ operation: "merge", ref: "feature/x" });
  });

  it("names the = form when the value follows a space (it used to look for a ref called 'true')", () => {
    const chosen = previewOperation(parseArgs(["preview", "--onto", "main"]).flags);
    expect(chosen).toEqual({ error: expect.stringContaining("--onto=<ref>") });
  });

  it("an option with a value wins over an empty or bare one", () => {
    expect(previewOperation(parseArgs(["preview", "--onto=", "--branch=feature/x"]).flags)).toEqual({ operation: "merge", ref: "feature/x" });
    expect(previewOperation(parseArgs(["preview", "--onto="]).flags)).toEqual({ error: expect.stringContaining("--onto= is empty") });
  });

  it("asks for an operation when none is given", () => {
    expect(previewOperation(parseArgs(["preview", "--json"]).flags)).toEqual({ error: expect.stringContaining("specify") });
  });
});
