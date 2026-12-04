import { describe, expect, it } from "vitest";
import { branchUnderName, slugify, taskTitle, uniqueTabTitle } from "../taskLabel";

describe("slugify (port of devSlugify / worktree/slug.rs)", () => {
  it("matches the spec charset on the same cases", () => {
    expect(slugify("Fix Login!")).toBe("fix-login");
    expect(slugify("--a--b--")).toBe("a-b");
    expect(slugify("ÉtÉ")).toBe("t");
    expect(slugify("!!!")).toBeNull();
    expect(slugify("")).toBeNull();
    expect(slugify("a".repeat(80))).toHaveLength(63);
    // A cut that lands on a dash never leaves it trailing.
    expect(slugify(`${"a".repeat(62)}-b`)).toBe("a".repeat(62));
    for (const s of ["Fix Login!", "--a--b--", "x".repeat(70)]) {
      const v = slugify(s)!;
      expect(v[0]).toMatch(/[a-z0-9]/);
      expect(v).toMatch(/^[a-z0-9-]+$/);
    }
  });
});

describe("taskTitle / branchUnderName", () => {
  const base = { branch: "task/fix-pdf-export", head: "abcdef0123", path: "/r.worktrees/fix-pdf-export" };

  it("is the name, else today's label", () => {
    expect(taskTitle({ ...base, name: "Fix PDF export" })).toBe("Fix PDF export");
    expect(taskTitle({ ...base, name: null })).toBe("task/fix-pdf-export");
  });

  it("shows the branch only when it is not what the name gives", () => {
    expect(branchUnderName({ ...base, name: null })).toBeNull();
    expect(branchUnderName({ ...base, name: "Fix PDF export" })).toBeNull();
    expect(branchUnderName({ ...base, branch: "fix-pdf-export", name: "Fix PDF export" })).toBeNull();
    expect(branchUnderName({ ...base, name: "Export to PDF" })).toBe("task/fix-pdf-export");
    expect(branchUnderName({ ...base, branch: "restore/fix-pdf-export", name: "Fix PDF export" })).toBe(
      "restore/fix-pdf-export",
    );
    // Detached: nothing to show under the name.
    expect(branchUnderName({ ...base, branch: "", name: "Fix PDF export" })).toBeNull();
  });
});

describe("uniqueTabTitle", () => {
  const tabs = [
    { id: 1, title: "Claude Code" },
    { id: 2, title: "shell" },
    { id: 3, title: "Claude Code" },
  ];
  it("is the title when no other tab shares it", () => {
    expect(uniqueTabTitle(tabs, 2)).toBe("shell");
  });
  it("adds its position among the tabs sharing the title", () => {
    expect(uniqueTabTitle(tabs, 1)).toBe("Claude Code (1)");
    expect(uniqueTabTitle(tabs, 3)).toBe("Claude Code (2)");
  });
  it("is empty for a tab that is gone", () => {
    expect(uniqueTabTitle(tabs, 9)).toBe("");
  });
  it("writes the position with the language's own parentheses", () => {
    expect(uniqueTabTitle(tabs, 3, (title, n) => `${title}（${n}）`)).toBe("Claude Code（2）");
  });
});
