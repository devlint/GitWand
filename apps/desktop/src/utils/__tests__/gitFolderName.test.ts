import { describe, expect, it } from "vitest";
import { isGitFolderName } from "../gitFolderName";

// Same cases as `git_folder_names` in commands/ops.rs.
describe("isGitFolderName", () => {
  it.each([
    ".git", ".GIT", ".Git", ".git.", ".git ", ".git. .", "git~1", "GIT~1",
    ".git::$INDEX_ALLOCATION", ".git:x", ".g\u200cit", "\ufeff.git",
  ])("refuses %j", (name) => expect(isGitFolderName(name)).toBe(true));

  it.each(["git", ".github", ".gitignore", "repo.git", "git~2", "my.git", ".gitwand", "", "."])(
    "accepts %j",
    (name) => expect(isGitFolderName(name)).toBe(false),
  );
});
