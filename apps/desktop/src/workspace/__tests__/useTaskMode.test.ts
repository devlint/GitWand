import { beforeEach, describe, expect, it } from "vitest";
import { __resetTaskModesForTests, forgetTaskModesExcept, modeOf, setMode, watchedFolderFor } from "../useTaskMode";

beforeEach(() => __resetTaskModesForTests());

describe("useTaskMode", () => {
  it("a task opens in Session", () => {
    expect(modeOf("/a")).toBe("session");
    setMode("/a", "files");
    expect(modeOf("/a")).toBe("files");
  });

  it("forgets the modes of paths that are no longer listed", () => {
    setMode("/a", "files");
    setMode("/b", "files");
    forgetTaskModesExcept(["/b"]);
    expect(modeOf("/a")).toBe("session");
    expect(modeOf("/b")).toBe("files");
  });
});

describe("watchedFolderFor", () => {
  it("is nothing when the live watcher is off, in either mode", () => {
    expect(watchedFolderFor(false, "files", "/r/wt", "/r")).toBeNull();
    expect(watchedFolderFor(false, "session", "/r/wt", "/r")).toBeNull();
  });
  it("Session watches the repository, Files the task's folder", () => {
    expect(watchedFolderFor(true, "session", "/r/wt", "/r")).toBe("/r");
    expect(watchedFolderFor(true, "files", "/r/wt", "/r")).toBe("/r/wt");
  });
  it("the main task is the repository whatever its spelling: the same string, so the watch is not restarted", () => {
    expect(watchedFolderFor(true, "integration", "/r-wt", "/r")).toBe("/r-wt");
    expect(watchedFolderFor(true, "integration", "/r", "/r")).toBe("/r");
    expect(watchedFolderFor(false, "integration", "/r-wt", "/r")).toBeNull();
    expect(watchedFolderFor(true, "files", "C:\\r\\", "C:/r")).toBe("C:/r");
    expect(watchedFolderFor(true, "files", "/r/", "/r")).toBe("/r");
  });
  it("no selection falls back to the repository", () => {
    expect(watchedFolderFor(true, "files", null, "/r")).toBe("/r");
    expect(watchedFolderFor(true, "files", null, null)).toBeNull();
  });
});
