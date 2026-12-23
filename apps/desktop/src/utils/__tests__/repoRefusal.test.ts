import { describe, it, expect } from "vitest";
import { repoNotOpenedPath } from "../repoRefusal";

describe("repoNotOpenedPath", () => {
  it.each([
    ["the bare string of a Rust command", "repo-not-opened: /a/my repo", "/a/my repo"],
    ["an Error", new Error("repo-not-opened: /a/b"), "/a/b"],
    ["an object with a message", { message: "repo-not-opened: /a/b" }, "/a/b"],
    ["a wrapped message", new Error("Failed to read: repo-not-opened: C:\\w\\r"), "C:\\w\\r"],
    ["a message followed by a stack", "Error: repo-not-opened: /a/b\n    at f (x.js:1)", "/a/b"],
    ["a path that holds the marker itself", "repo-not-opened: /a/repo-not-opened: x", "/a/repo-not-opened: x"],
  ])("reads the path from %s", (_name, err, path) => {
    expect(repoNotOpenedPath(err)).toBe(path);
  });

  it.each([
    ["a missing folder", "cwd does not resolve: No such file or directory"],
    ["another error", new Error("not a git repository: /a/b")],
    ["a longer word that ends the same", "my-repo-not-opened: /a/b"],
    ["no path", "repo-not-opened: "],
    ["null", null],
    ["undefined", undefined],
    ["a number", 3],
  ])("is null for %s", (_name, err) => {
    expect(repoNotOpenedPath(err)).toBeNull();
  });
});
