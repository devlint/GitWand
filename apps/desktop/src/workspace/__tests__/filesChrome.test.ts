import { describe, expect, it } from "vitest";
import { badgeKind, changedCount, dirOf, nameOf, splitAround } from "../filesChrome";
import type { TaskChangedFile } from "../../utils/backend-task-changes";

const file = (path: string, over: Partial<TaskChangedFile> = {}): TaskChangedFile => ({
  path,
  oldPath: null,
  status: "M",
  additions: 1,
  deletions: 0,
  binary: false,
  uncommitted: false,
  conflicted: false,
  ...over,
});

describe("changedCount", () => {
  it("is null while the changes are unknown", () => {
    expect(changedCount(null)).toBeNull();
    expect(changedCount(undefined)).toBeNull();
  });

  it("is null at 0 files", () => {
    expect(changedCount({ files: [], truncated: false })).toBeNull();
  });

  it("is null when the list is truncated", () => {
    expect(changedCount({ files: [file("a"), file("b"), file("c")], truncated: true })).toBeNull();
  });

  it("counts the files of a complete list", () => {
    expect(changedCount({ files: [file("a"), file("b"), file("c")], truncated: false })).toBe(3);
  });

  it("counts a binary file with no lines", () => {
    expect(changedCount({ files: [file("a.png", { binary: true, additions: 0, deletions: 0 })], truncated: false })).toBe(1);
  });
});

describe("badgeKind", () => {
  it("maps each status to its colour family, T as M", () => {
    expect(badgeKind("M")).toBe("m");
    expect(badgeKind("T")).toBe("m");
    expect(badgeKind("A")).toBe("a");
    expect(badgeKind("D")).toBe("d");
    expect(badgeKind("R")).toBe("r");
  });
});

describe("splitAround", () => {
  it("splits a sentence that ends on its placeholder", () => {
    expect(splitAround((r) => `Compared with ${r}`)).toEqual(["Compared with ", ""]);
  });

  it("keeps the translator's word order", () => {
    expect(splitAround((r) => `与 ${r} 比较`)).toEqual(["与 ", " 比较"]);
  });

  it("gives the whole text when the translation drops the placeholder", () => {
    expect(splitAround(() => "Compared")).toEqual(["Compared", ""]);
  });
});

describe("nameOf / dirOf", () => {
  it("split a nested path", () => {
    expect(nameOf("a/b/c.ts")).toBe("c.ts");
    expect(dirOf("a/b/c.ts")).toBe("a/b");
  });

  it("give a top-level file no folder", () => {
    expect(nameOf("c.ts")).toBe("c.ts");
    expect(dirOf("c.ts")).toBe("");
  });
});
