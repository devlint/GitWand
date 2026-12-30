import { describe, expect, it } from "vitest";
import en from "../../locales/workspace/en";
import type { RepoActionFile } from "../../utils/backend-actions";
import { parseBotFile } from "../botFile";
import { botActionChoices, newBotFileName, newBotRefusal, newBotText } from "../botNew";

const file = (name: string, text: string): RepoActionFile => ({ name, size: text.length, hash: `h-${name}`, text, error: null });
const choicesOf = (files: RepoActionFile[] = []) =>
  botActionChoices({
    listing: { repoRoot: "/r", files, truncated: false },
    trust: { state: () => "untrusted" },
    builtinText: (k) => en[k],
  });

describe("botActionChoices", () => {
  it("offers only the built-ins a failing CI can start", () => {
    expect(choicesOf().map((c) => c.key)).toEqual(["fix-ci"]);
  });

  it("adds the repository's Actions, the ones reading the CI output first, without those a Bot cannot run", () => {
    const got = choicesOf([
      file("lint.md", "Fix the lint errors."),
      file("ours.md", "{failingChecks}\nFix."),
      file("review.md", "{prComments}\nFix."),
      file("broken.md", "---\nnope\n---\nx"),
    ]);
    expect(got.map((c) => [c.key, c.source])).toEqual([["ours", "repository"], ["fix-ci", "builtin"], ["lint", "repository"]]);
  });

  it("a repository Action of the same key replaces the built-in", () => {
    expect(choicesOf([file("fix-ci.md", "---\nname: Ours\n---\nx")]).map((c) => c.name)).toEqual(["Ours"]);
  });
});

describe("newBotFileName", () => {
  const name = (n: string, taken: string[] = []) => newBotFileName({ name: n, action: "fix-ci" }, taken);
  it("makes a plain name, without accents", () => {
    expect(name("Réparer la CI !")).toBe("reparer-la-ci.md");
    expect(name("../../etc")).toBe("etc.md");
  });
  it("falls back to the Action's key for a name with no Latin letter", () => {
    expect(name("修复")).toBe("fix-ci.md");
  });
  it("goes past the names taken, letter case aside", () => {
    expect(name("Fix", ["FIX.md", "fix-2.md"])).toBe("fix-3.md");
  });
  it("always fits the listing's name rule", () => {
    for (const n of ["a".repeat(120), `${"a".repeat(59)} b`]) expect(name(n, [name(n)])).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}\.md$/);
  });
});

describe("newBotText and newBotRefusal", () => {
  const choices = choicesOf();
  const d = (over = {}) => ({ name: "CI", action: "fix-ci", perDay: 3 as number | string, ...over });

  it("reads back as asked, whatever the name starts with", () => {
    for (const name of ["Fix the CI", "[ci] fix", '"quoted"', "'q'", "a: b", "# hash", "*star", "> x", "---", " padded "]) {
      expect(newBotRefusal(d({ name }), choices), name).toBeNull();
      expect(parseBotFile("x.md", newBotText(d({ name }))), name).toMatchObject({
        ok: true, bot: { name: name.trim(), on: "ci-failed", action: "fix-ci", perDay: 3 },
      });
    }
  });
  it("refuses a bad name, an Action not offered and a bad limit", () => {
    for (const name of ["", "  ", "x".repeat(61), "a\u200Bb", "a\u202Eb", "a\naction: other"]) expect(newBotRefusal(d({ name }), choices), JSON.stringify(name)).toBe("badName");
    expect(newBotRefusal(d({ action: "resolve-conflicts" }), choices)).toBe("badAction");
    for (const perDay of ["", 0, 11, 1.5, "x"]) expect(newBotRefusal(d({ perDay }), choices), String(perDay)).toBe("badPerDay");
  });
});
