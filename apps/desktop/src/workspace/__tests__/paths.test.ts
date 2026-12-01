import { describe, it, expect } from "vitest";
import { samePath } from "../paths";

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
