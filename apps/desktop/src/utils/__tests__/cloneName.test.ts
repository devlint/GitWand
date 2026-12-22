import { describe, expect, it } from "vitest";
import { isGitFolderName, repoNameFromUrl } from "../cloneName";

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

// Same cases as `repo_name_from_url_cases` in git/parse.rs.
describe("repoNameFromUrl", () => {
  it.each([
    ["https://github.com/org/repo.git", "repo"],
    ["https://github.com/org/repo/", "repo"],
    ["git@github.com:org/repo.git", "repo"],
    ["git@host:repo", "repo"],
    ["C:\\src\\repo", "repo"],
    ["https://h/x/foo.git.git", "foo.git"],
    ["https://h/x/.github", ".github"],
    ["https://h/x/.git.git", ".git"],
    ["https://h/x/..\\.vscode\\extensions\\evil", "evil"],
    ["https://h/x\\.GIT", ".GIT"],
    ["https://h/x/..", ""],
    ["https://h/x/. .", ""],
    ["https://h/x/.git", ""],
    ["  ", ""],
  ])("%j gives %j", (url, name) => expect(repoNameFromUrl(url)).toBe(name));
});
