import { describe, it, expect } from "vitest";
import { REPO_AVATAR_HUES, repoInitials, repoAvatarHue } from "../repoAvatar";

describe("repoInitials", () => {
  it.each([
    ["gitwant-git-tests", "GT"],
    ["dendreo", "DE"],
    ["my_repo.js", "MJ"],
    ["x", "X"],
    ["", "?"],
    ["  ", "?"],
    ["été-projet", "ÉP"],
    ["日本語", "日本"],
    ["🙂repo", "🙂R"],
    ["straße", "ST"],
    ["groß-ﬁle", "GF"],
    ["ßx", "SX"],
  ])("%j -> %j", (name, expected) => {
    expect(repoInitials(name)).toBe(expected);
  });
});

describe("repoAvatarHue", () => {
  it("is stable for a name", () => {
    expect(repoAvatarHue("gitwand")).toBe(repoAvatarHue("gitwand"));
  });
  it("ignores case and outer spaces", () => {
    expect(repoAvatarHue(" gitwand ")).toBe(repoAvatarHue("GitWand"));
  });
  it("is always one of the hues", () => {
    for (const n of ["a", "", "日本語", "🙂", "gitwand"]) expect(REPO_AVATAR_HUES).toContain(repoAvatarHue(n));
  });
  it("eight different names use at least four hues", () => {
    const names = ["gitwand", "dendreo", "gitwant-git-tests", "api", "web", "docs", "infra", "mobile"];
    expect(new Set(names.map(repoAvatarHue)).size).toBeGreaterThanOrEqual(4);
  });
});
