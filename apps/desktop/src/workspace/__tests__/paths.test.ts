import { describe, it, expect } from "vitest";
import { joinTaskPath, pathKey, samePath, shortenPath } from "../paths";

describe("samePath", () => {
  it("backslashes and forward slashes are the same separator", () => {
    expect(samePath("C:\\repo\\wt", "C:/repo/wt/")).toBe(true);
    expect(samePath("C:\\repo\\wt\\", "C:/repo/wt")).toBe(true);
  });

  it("drive-letter paths compare without case", () => {
    expect(samePath("c:/Repo/WT", "C:\\repo\\wt")).toBe(true);
  });

  it("POSIX paths differing in case are not the same", () => {
    expect(samePath("/Users/a/Repo", "/users/a/repo")).toBe(false);
    // Only one side has a drive letter: compared with case.
    expect(samePath("C:/Repo", "/c/repo")).toBe(false);
  });

  it("trailing separators are ignored", () => {
    expect(samePath("/r/", "/r")).toBe(true);
    expect(samePath("/r//", "/r")).toBe(true);
    expect(samePath("/", "/")).toBe(true);
  });

  it("different paths are different", () => {
    expect(samePath("/r1", "/r2")).toBe(false);
    expect(samePath("/r1", "/r1/x")).toBe(false);
    expect(samePath("C:/a", "D:/a")).toBe(false);
    expect(samePath("C:/a", "C:/b")).toBe(false);
  });
});

describe("joinTaskPath", () => {
  it("POSIX bases join with a slash, trailing separators ignored", () => {
    expect(joinTaskPath("/r/wt", "src/a.ts")).toBe("/r/wt/src/a.ts");
    expect(joinTaskPath("/r/wt/", "a.ts")).toBe("/r/wt/a.ts");
  });
  it("a backslash base keeps backslashes all the way", () => {
    expect(joinTaskPath("C:\\Users\\x\\repo", "src/a.ts")).toBe("C:\\Users\\x\\repo\\src\\a.ts");
    expect(joinTaskPath("C:\\Users\\x\\repo\\", "a.ts")).toBe("C:\\Users\\x\\repo\\a.ts");
  });
  it("a forward-slash drive path stays forward", () => {
    expect(joinTaskPath("C:/Users/x/repo", "src/a.ts")).toBe("C:/Users/x/repo/src/a.ts");
  });
});

describe("pathKey", () => {
  it("one key exactly for the paths samePath holds for", () => {
    const paths = ["C:\\repo\\wt", "c:/Repo/WT/", "/Users/a/Repo", "/users/a/repo", "/Users/a/Repo/", "C:/Repo", "/c/repo", "/"];
    for (const a of paths) for (const b of paths) expect(pathKey(a) === pathKey(b)).toBe(samePath(a, b));
  });
});

describe("shortenPath", () => {
  it("a short path is unchanged", () => {
    expect(shortenPath("/Users/a/repo")).toBe("/Users/a/repo");
  });
  it("keeps the first two folders and the last three", () => {
    expect(shortenPath("/private/tmp/claude-501/s/841604617050/scratchpad/qa/meet")).toBe("/private/tmp/…/scratchpad/qa/meet");
    expect(shortenPath("C:\\Users\\someone\\Documents\\Projects\\Clients\\meet\\wt")).toBe("C:\\Users\\…\\Clients\\meet\\wt");
    expect(shortenPath("\\\\server\\share\\someone\\Documents\\Projects\\Clients\\meet")).toBe("\\\\server\\share\\…\\Projects\\Clients\\meet");
  });
  it("long but with nothing to leave out: unchanged", () => {
    const p = "/a-very-long-folder-name-here/another-long-folder-name/repo";
    expect(shortenPath(p)).toBe(p);
  });
});
