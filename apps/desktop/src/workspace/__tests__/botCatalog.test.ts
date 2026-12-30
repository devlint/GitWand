import { describe, expect, it } from "vitest";
import { actionIdOf, botErrorText, botTrustName, buildBots } from "../botCatalog";
import { buildCatalog, entryForKey } from "../actionCatalog";
import { createBotStore, type BotEnable } from "../botStore";
import type { RepoActionFile, RepoActionListing } from "../../utils/backend-actions";
import type { TrustState } from "../actionTrust";
import type { PersonalRunAction } from "../../composables/useSettings";
import type { WorkspaceKey } from "../../locales/workspace/en";
import en from "../../locales/workspace/en";
import fr from "../../locales/workspace/fr";
import es from "../../locales/workspace/es";
import ptBR from "../../locales/workspace/pt-BR";
import zhCN from "../../locales/workspace/zh-CN";

const ROOT = "/r";
const file = (name: string, text: string | null, over: Partial<RepoActionFile> = {}): RepoActionFile => ({
  name, size: text?.length ?? 0, hash: text === null ? null : `h-${name}:${text}`, text, error: null, ...over,
});
const listing = (files: RepoActionFile[]): RepoActionListing => ({ repoRoot: ROOT, files, truncated: false });
const BOT = "---\non: ci-failed\naction: fix-ci\n---\n";
const bt = (k: string) => `T:${k}`;
const personal = (id: string, name: string): PersonalRunAction => ({
  id, name, instruction: "do " + name, agent: "claude", level: "write", maxTurns: null, maxBudgetUsd: null, startWithoutAsking: false,
});

/** Trust by (name, hash): anything not listed is untrusted. */
function trustOf(trusted: Array<[string, string]>) {
  return {
    state: (root: string, name: string, hash: string): TrustState =>
      root === ROOT && trusted.some(([n, h]) => n === name && h === hash) ? "trusted" : "untrusted",
  };
}
function storeOf(enabled: Record<string, BotEnable>, runs: Record<string, number> = {}) {
  return {
    enabled: (root: string, f: string) => (root === ROOT ? enabled[f] ?? null : null),
    runsToday: (root: string, f: string) => (root === ROOT ? runs[f] ?? 0 : 0),
  };
}
const enable = (botFile: RepoActionFile, actionId: string, level: "read" | "write" = "write"): BotEnable => ({
  level, botHash: botFile.hash!, actionId, trigger: "ci-failed", name: "x", at: 1,
});

function bots(i: {
  bots: RepoActionFile[];
  actions?: RepoActionFile[] | null;
  trusted?: Array<[string, string]>;
  enabled?: Record<string, BotEnable>;
  runs?: Record<string, number>;
}) {
  return buildBots({
    repoRoot: ROOT,
    bots: listing(i.bots),
    actions: i.actions === null ? null : listing(i.actions ?? []),
    trust: trustOf(i.trusted ?? []),
    store: storeOf(i.enabled ?? {}, i.runs),
    builtinText: bt,
  });
}

describe("buildBots", () => {
  it("a new Bot is off, 3 a day, no run today", () => {
    const b = file("fix.md", BOT);
    const [e] = bots({ bots: [b] });
    expect(e).toMatchObject({
      file: "fix.md", hash: b.hash, text: BOT, name: "Fix", on: "ci-failed", actionKey: "fix-ci",
      perDay: 3, state: "off", level: null, error: null, runsToday: 0, actionId: "builtin:fix-ci",
    });
    expect(e.action!.source).toBe("builtin");
  });

  it("reads the runs of today from the store", () => {
    const b = file("fix.md", BOT);
    expect(bots({ bots: [b], runs: { "fix.md": 2 } })[0].runsToday).toBe(2);
  });

  it("an empty or missing listing gives no Bots", () => {
    expect(buildBots({ repoRoot: ROOT, bots: null, actions: null, trust: trustOf([]), store: storeOf({}), builtinText: bt })).toEqual([]);
    expect(bots({ bots: [] })).toEqual([]);
  });

  it("a Bot whose Action passes PR comments (built-in address-review-comments) is unsupported, enabled or not", () => {
    const b = file("rev.md", "---\non: ci-failed\naction: address-review-comments\n---\n");
    const [off] = bots({ bots: [b] });
    expect(off).toMatchObject({ state: "unsupported", blockedVariable: "prComments", level: null });
    const [was] = bots({ bots: [b], trusted: [[botTrustName("rev.md"), b.hash!]], enabled: { "rev.md": enable(b, "builtin:address-review-comments") } });
    expect(was).toMatchObject({ state: "unsupported", blockedVariable: "prComments", level: null });
  });

  it("a repository Action using {prComments} makes its Bot unsupported; {failingChecks} alone does not", () => {
    const b = file("fix.md", "---\non: ci-failed\naction: mine\n---\n");
    const comments = file("mine.md", "fix {failingChecks} then {prComments}");
    const [e] = bots({ bots: [b], actions: [comments], trusted: [["mine.md", comments.hash!]] });
    expect(e).toMatchObject({ state: "unsupported", blockedVariable: "prComments" });
    const checks = file("mine.md", "fix {failingChecks}");
    const [ok] = bots({ bots: [b], actions: [checks], trusted: [["mine.md", checks.hash!]] });
    expect(ok).toMatchObject({ state: "off", blockedVariable: null });
  });

  it("on: review-comment is unsupported", () => {
    const [e] = bots({ bots: [file("rc.md", "---\non: review-comment\naction: address-review-comments\n---\n")] });
    expect(e.state).toBe("unsupported");
    expect(e.on).toBe("review-comment");
  });

  it("action: nope is an unknown Action", () => {
    const [e] = bots({ bots: [file("x.md", "---\non: ci-failed\naction: nope\n---\n")] });
    expect(e).toMatchObject({ state: "unknownAction", actionKey: "nope", action: null, actionId: null });
  });

  it("the Actions catalog has no personal Actions: a personal key changes nothing, a personal-only key is unknown", () => {
    // A personal Action keyed fix-ci would win over the built-in in the Actions list; Bots never see it.
    const withPersonal = buildCatalog({
      listing: null,
      personal: [personal("p1", "Fix CI"), personal("p2", "Mine")],
      trust: trustOf([]), builtinText: bt,
    });
    expect(entryForKey(withPersonal, "fix-ci")!.source).toBe("personal");
    expect(entryForKey(withPersonal, "mine")!.source).toBe("personal");
    const [e] = bots({ bots: [file("fix.md", BOT)] });
    expect(e.action!.source).toBe("builtin");
    const [p] = bots({ bots: [file("mine.md", "---\non: ci-failed\naction: mine\n---\n")] });
    expect(p.state).toBe("unknownAction");
  });

  it("enabled with matching hashes and trust is on, with the level", () => {
    const b = file("fix.md", BOT);
    const [e] = bots({
      bots: [b], trusted: [[botTrustName("fix.md"), b.hash!]], enabled: { "fix.md": enable(b, "builtin:fix-ci", "read") },
    });
    expect(e).toMatchObject({ state: "on", level: "read" });
  });

  it("enabled against a trusted repository Action is on", () => {
    const b = file("t.md", "---\non: ci-failed\naction: tests\n---\n");
    const a = file("tests.md", "run the tests");
    const id = `file:tests.md:${a.hash}`;
    const [e] = bots({
      bots: [b], actions: [a], trusted: [[botTrustName("t.md"), b.hash!], ["tests.md", a.hash!]],
      enabled: { "t.md": enable(b, id) },
    });
    expect(e).toMatchObject({ state: "on", level: "write", actionId: id });
    expect(e.action!.source).toBe("repository");
  });

  it("the Bot file edited makes it changed", () => {
    const b = file("fix.md", BOT);
    const edited = file("fix.md", BOT + "a note\n");
    const [e] = bots({
      bots: [edited], trusted: [[botTrustName("fix.md"), b.hash!]], enabled: { "fix.md": enable(b, "builtin:fix-ci") },
    });
    expect(e.state).toBe("changed");
    expect(e.level).toBeNull();
  });

  it("a same-length edit of the Bot file or of the Action file reads changed", () => {
    const b = file("t.md", "---\non: ci-failed\naction: tests\n---\nnote A\n");
    const a = file("tests.md", "run the tests");
    const sameBot = file("t.md", "---\non: ci-failed\naction: tests\n---\nnote B\n");
    const sameAction = file("tests.md", "run the TESTS");
    expect(sameBot.text!.length).toBe(b.text!.length);
    expect(sameAction.text!.length).toBe(a.text!.length);
    const enabled = { "t.md": enable(b, `file:tests.md:${a.hash}`) };
    const trusted: Array<[string, string]> = [
      [botTrustName("t.md"), b.hash!], [botTrustName("t.md"), sameBot.hash!], ["tests.md", a.hash!], ["tests.md", sameAction.hash!],
    ];
    expect(bots({ bots: [b], actions: [a], trusted, enabled })[0].state).toBe("on");
    expect(bots({ bots: [sameBot], actions: [a], trusted, enabled })[0].state).toBe("changed");
    expect(bots({ bots: [b], actions: [sameAction], trusted, enabled })[0].state).toBe("changed");
  });

  it("an edited Action file makes the Bot changed", () => {
    const b = file("t.md", "---\non: ci-failed\naction: tests\n---\n");
    const a = file("tests.md", "run the tests");
    const edited = file("tests.md", "run the tests, then push");
    // Even trusted (someone trusted the edit from the Actions list), the id differs.
    const [e] = bots({
      bots: [b], actions: [edited],
      trusted: [[botTrustName("t.md"), b.hash!], ["tests.md", a.hash!], ["tests.md", edited.hash!]],
      enabled: { "t.md": enable(b, `file:tests.md:${a.hash}`) },
    });
    expect(e.state).toBe("changed");
    // And untrusted, it is changed as well.
    const [u] = bots({
      bots: [b], actions: [edited], trusted: [[botTrustName("t.md"), b.hash!], ["tests.md", a.hash!]],
      enabled: { "t.md": enable(b, `file:tests.md:${a.hash}`) },
    });
    expect(u.state).toBe("changed");
  });

  it("a repository fix-ci.md added after enabling against the built-in makes the Bot changed", () => {
    const b = file("fix.md", BOT);
    const a = file("fix-ci.md", "my own fix");
    const [e] = bots({
      bots: [b], actions: [a], trusted: [[botTrustName("fix.md"), b.hash!], ["fix-ci.md", a.hash!]],
      enabled: { "fix.md": enable(b, "builtin:fix-ci") },
    });
    expect(e.action!.source).toBe("repository");
    expect(e.state).toBe("changed");
  });

  it("a repository Action that is no longer trusted makes the Bot changed", () => {
    const b = file("t.md", "---\non: ci-failed\naction: tests\n---\n");
    const a = file("tests.md", "run the tests");
    const [e] = bots({
      bots: [b], actions: [a], trusted: [[botTrustName("t.md"), b.hash!]],
      enabled: { "t.md": enable(b, `file:tests.md:${a.hash}`) },
    });
    expect(e.state).toBe("changed");
  });

  it("the trust store lost makes the Bot changed", () => {
    const b = file("fix.md", BOT);
    const [e] = bots({ bots: [b], trusted: [], enabled: { "fix.md": enable(b, "builtin:fix-ci") } });
    expect(e.state).toBe("changed");
  });

  it("a stored Action id that is not one the catalog makes reads changed", () => {
    const b = file("fix.md", BOT);
    const [e] = bots({ bots: [b], trusted: [[botTrustName("fix.md"), b.hash!]], enabled: { "fix.md": enable(b, "fix-ci") } });
    expect(e.state).toBe("changed");
  });

  it("an enabled Bot whose Action is gone is unknownAction, one whose file now errors is error", () => {
    const b = file("t.md", "---\non: ci-failed\naction: tests\n---\n");
    const a = file("tests.md", "run the tests");
    const en1 = { "t.md": enable(b, `file:tests.md:${a.hash}`) };
    const tr: Array<[string, string]> = [[botTrustName("t.md"), b.hash!], ["tests.md", a.hash!]];
    expect(bots({ bots: [b], actions: [], trusted: tr, enabled: en1 })[0].state).toBe("unknownAction");
    // An Action file in error no longer resolves either.
    expect(bots({ bots: [b], actions: [file("tests.md", "---\nbogus: 1\n---\nx")], trusted: tr, enabled: en1 })[0].state).toBe("unknownAction");
    const broken = file("t.md", "---\non: ci-failed\n---\n");
    const [e] = bots({ bots: [broken], actions: [a], trusted: tr, enabled: { "t.md": enable(b, `file:tests.md:${a.hash}`) } });
    expect(e).toMatchObject({ state: "error", error: { code: "missingAction" }, level: null });
  });

  it("tooLarge and symlink files are errors with those codes", () => {
    const list = bots({
      bots: [file("big.md", null, { error: "tooLarge" }), file("link.md", null, { error: "symlink" }), file("gone.md", null)],
    });
    expect(list.map((e) => [e.state, e.error])).toEqual([
      ["error", { code: "tooLarge" }],
      ["error", { code: "symlink" }],
      ["error", { code: "unreadable" }],
    ]);
    expect(list[0]).toMatchObject({ name: "big", on: null, actionKey: null, action: null, actionId: null, hash: null, text: null, perDay: 3 });
  });

  it("a parse error is an error with its code and line", () => {
    const [e] = bots({ bots: [file("p.md", "---\non: ci-failed\naction: fix-ci\nperDay: 11\n---\n")] });
    expect(e).toMatchObject({ state: "error", error: { code: "badPerDay", line: 4 } });
  });

  it("works with the real Bot store", () => {
    const m = new Map<string, string>();
    const store = createBotStore({ store: { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) }, now: () => Date.now() });
    const text = BOT;
    const hash = "a".repeat(64);
    const b = file("fix.md", text, { hash });
    store.enable(ROOT, "fix.md", { level: "write", botHash: hash, actionId: "builtin:fix-ci", trigger: "ci-failed", name: "fix" });
    store.countRun(ROOT, "fix.md");
    const [e] = buildBots({
      repoRoot: ROOT, bots: listing([b]), actions: null, trust: trustOf([[botTrustName("fix.md"), hash]]), store, builtinText: bt,
    });
    expect(e).toMatchObject({ state: "on", level: "write", runsToday: 1 });
  });
});

describe("actionIdOf", () => {
  it("is file:<name>:<hash> for a repository entry, builtin:<key> for a built-in, null otherwise", () => {
    const cat = buildCatalog({
      listing: listing([file("tests.md", "x")]),
      personal: [personal("p1", "P")],
      trust: trustOf([]), builtinText: bt,
    });
    expect(actionIdOf(cat.find((e) => e.source === "repository")!)).toBe(`file:tests.md:${file("tests.md", "x").hash}`);
    expect(actionIdOf(cat.find((e) => e.key === "fix-ci")!)).toBe("builtin:fix-ci");
    expect(actionIdOf(cat.find((e) => e.source === "personal")!)).toBeNull();
  });
});

describe("botTrustName", () => {
  it("puts the file under bots/", () => {
    expect(botTrustName("fix.md")).toBe("bots/fix.md");
  });
});

describe("botErrorText", () => {
  const t = (key: WorkspaceKey, ...args: Array<string | number>) =>
    (en[key] as string).replace(/\{(\d)\}/g, (_, n) => String(args[Number(n)]));

  it("gives the Bot sentence with its line", () => {
    expect(botErrorText({ code: "badPerDay", line: 4 }, t)).toBe("Line 4: perDay must be a whole number from 1 to 10.");
    expect(botErrorText({ code: "badOn", line: 2 }, t)).toBe("Line 2: on must be ci-failed (review-comment is not supported yet).");
  });

  it("passes the line only to the keys that have one", () => {
    const calls: unknown[][] = [];
    const spy = (key: WorkspaceKey, ...args: Array<string | number>) => { calls.push([key, ...args]); return ""; };
    botErrorText({ code: "missingOn" }, spy);
    botErrorText({ code: "badPerDay", line: 4 }, spy);
    expect(calls).toEqual([["bot.fileError.missingOn"], ["bot.fileError.badPerDay", 4]]);
  });

  it("uses the Action sentences for the shared codes and the listing errors", () => {
    expect(botErrorText({ code: "unknownKey", line: 3, key: "agent" }, t)).toBe("Line 3: unknown key agent.");
    expect(botErrorText({ code: "tooLarge" }, t)).toBe(en["action.fileError.tooLarge"]);
    expect(botErrorText({ code: "invisibleChars", line: 2, key: "name" }, t)).toBe(en["action.fileError.invisibleChars.name"].replace("{0}", "2"));
  });

  it("every Bot key is in the five dictionaries, with the same placeholders", () => {
    const keys = Object.keys(en).filter((k) => /^bot\.(fileError|state|trigger)\./.test(k));
    expect(keys.length).toBe(15);
    expect(keys).not.toContain("bot.enableMissingAction");
    for (const d of [fr, es, ptBR, zhCN] as Array<Record<string, string>>) {
      for (const k of keys) {
        expect(d[k], k).toBeTruthy();
        expect(d[k].match(/\{\d\}/g) ?? [], k).toEqual((en as Record<string, string>)[k].match(/\{\d\}/g) ?? []);
      }
    }
  });
});
