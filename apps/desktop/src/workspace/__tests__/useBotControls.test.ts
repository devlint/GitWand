import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createBotControls } from "../useBotControls";
import { createActionTrust, type ActionTrust } from "../actionTrust";
import { createBotStore } from "../botStore";
import type { RepoActionFile, RepoActionListing } from "../../utils/backend-actions";
import type { Task } from "../useTasks";
import en from "../../locales/workspace/en";

const ROOT = "/main-root";
const BOT = "fix-ci-bot.md";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const file = (name: string, text: string): RepoActionFile => ({ name, size: Buffer.byteLength(text), hash: sha(text), text, error: null });
const task = { path: "/w/t1", repoPath: "/main-root", name: "t1", branch: "t1", isMain: false } as unknown as Task;

const BUILTIN_BOT = "---\nname: CI fixer\non: ci-failed\naction: fix-ci\n---\n";
const REPO_BOT = "---\nname: Lint fixer\non: ci-failed\naction: lint\nperDay: 2\n---\n";
const LINT = "---\nname: Lint\nlevel: read\n---\nFix the lint errors.\n";
const UNKNOWN_BOT = "---\non: ci-failed\naction: nope\n---\n";

function memory(): Pick<Storage, "getItem" | "setItem"> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

function setup(bots: RepoActionFile[], actions: RepoActionFile[] = []) {
  const fs = { bots, actions };
  const listing = (files: RepoActionFile[]): RepoActionListing => ({ repoRoot: ROOT, files, truncated: false });
  const list = vi.fn(async () => listing(fs.bots));
  const listActions = vi.fn(async () => listing(fs.actions));
  const realTrust = createActionTrust({ store: memory(), now: () => 1 });
  const trusted: Array<{ name: string; hash: string }[]> = [];
  const trust: ActionTrust = {
    state: realTrust.state,
    trust: (root, files) => {
      trusted.push([...files]);
      realTrust.trust(root, files);
    },
  };
  const store = createBotStore({ store: memory(), now: () => Date.UTC(2026, 11, 21, 12) });
  const onEnabled = vi.fn();
  const create = vi.fn(async (_path: string, name: string, text: string) => {
    if (fs.bots.some((f) => f.name === name)) return false;
    fs.bots = [...fs.bots, file(name, text)];
    return true;
  });
  const controls = createBotControls({ list, create, listActions, trust, store, builtinText: (k) => en[k], onEnabled });
  return { fs, create, list, listActions, trusted, store, onEnabled, controls };
}

describe("useBotControls", () => {
  it("load builds the entries with the listing's root", async () => {
    const { controls } = setup([file(BOT, BUILTIN_BOT)]);
    const p = controls.load(task);
    expect(controls.state.value).toMatchObject({ task, entries: null, error: null, busy: false });
    await p;
    expect(controls.state.value).toMatchObject({ repoRoot: ROOT, error: null, truncated: false, enabled: [] });
    expect(controls.state.value!.entries!.map((e) => [e.file, e.state, e.actionId])).toEqual([[BOT, "off", "builtin:fix-ci"]]);
  });

  it("a listing that fails is the list's error", async () => {
    const { controls, list } = setup([]);
    list.mockRejectedValueOnce(new Error("boom"));
    await controls.load(task);
    expect(controls.state.value).toMatchObject({ entries: null, error: "boom" });
  });

  it("askEnable on an unknownAction Bot does not open", async () => {
    const { controls } = setup([file("u.md", UNKNOWN_BOT)]);
    await controls.load(task);
    expect(controls.state.value!.entries![0].state).toBe("unknownAction");
    await controls.askEnable("u.md");
    expect(controls.enableAsk.value).toBeNull();
  });

  it("askEnable opens with the Bot's text and a built-in Action's instruction, write suggested", async () => {
    const { controls } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    const ask = controls.enableAsk.value!;
    expect(ask).toMatchObject({ botText: BUILTIN_BOT, suggested: "write", current: null, busy: false, error: null });
    expect(ask.actionText).toContain("{failingChecks}");
    expect(ask.actionLabel).toBe(`Its Action: ${en["action.builtin.fixCi"]} (built in)`);
  });

  it("answerEnable('read') on a built-in: trusts only the Bot file, stores the record, kicks once", async () => {
    const { controls, trusted, store, onEnabled } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    await controls.answerEnable("read");
    expect(trusted).toEqual([[{ name: `bots/${BOT}`, hash: sha(BUILTIN_BOT) }]]);
    expect(store.enabled(ROOT, BOT)).toMatchObject({
      level: "read", botHash: sha(BUILTIN_BOT), actionId: "builtin:fix-ci", trigger: "ci-failed", name: "CI fixer",
    });
    expect(onEnabled).toHaveBeenCalledTimes(1);
    expect(controls.enableAsk.value).toBeNull();
    expect(controls.state.value!.entries![0]).toMatchObject({ state: "on", level: "read" });
    expect(controls.state.value!.enabled).toEqual([BOT]);
  });

  it("answerEnable on a repository Action: trusts the Bot and the Action file, by the shown hashes", async () => {
    const { controls, trusted, store } = setup([file("lint-bot.md", REPO_BOT)], [file("lint.md", LINT)]);
    await controls.load(task);
    await controls.askEnable("lint-bot.md");
    const ask = controls.enableAsk.value!;
    expect(ask).toMatchObject({ actionText: LINT, actionLabel: "Its Action: .gitwand/actions/lint.md", suggested: "read" });
    await controls.answerEnable("write");
    expect(trusted).toEqual([[{ name: "bots/lint-bot.md", hash: sha(REPO_BOT) }, { name: "lint.md", hash: sha(LINT) }]]);
    expect(store.enabled(ROOT, "lint-bot.md")).toMatchObject({ level: "write", actionId: `file:lint.md:${sha(LINT)}`, name: "Lint fixer" });
  });

  it("a Bot file edited between askEnable and answerEnable: refused, nothing trusted or stored", async () => {
    const { controls, fs, trusted, store, onEnabled } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    fs.bots = [file(BOT, BUILTIN_BOT.replace("fix-ci", "fix-ci\nperDay: 9"))];
    await controls.answerEnable("read");
    expect(controls.enableAsk.value).toMatchObject({ busy: false, error: "This Bot or its Action changed since the dialog opened. Look at it again." });
    expect(trusted).toEqual([]);
    expect(store.enabled(ROOT, BOT)).toBeNull();
    expect(onEnabled).not.toHaveBeenCalled();
  });

  it("an Action file edited between askEnable and answerEnable: refused", async () => {
    const { controls, fs, trusted, store } = setup([file("lint-bot.md", REPO_BOT)], [file("lint.md", LINT)]);
    await controls.load(task);
    await controls.askEnable("lint-bot.md");
    fs.actions = [file("lint.md", LINT + "And push.\n")];
    await controls.answerEnable("read");
    expect(controls.enableAsk.value!.error).toBe(en["bot.changedSinceShown"]);
    expect(trusted).toEqual([]);
    expect(store.enabled(ROOT, "lint-bot.md")).toBeNull();
  });

  it("Change… opens with the stored level as current", async () => {
    const { controls } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    await controls.answerEnable("read");
    await controls.askEnable(BOT);
    expect(controls.enableAsk.value).toMatchObject({ current: "read", suggested: "write" });
  });

  it("disable turns the Bot off", async () => {
    const { controls, store } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    await controls.answerEnable("write");
    controls.disable(BOT);
    expect(store.enabled(ROOT, BOT)).toBeNull();
    expect(controls.state.value!.entries![0].state).toBe("off");
    expect(controls.state.value!.enabled).toEqual([]);
  });

  it("answerEnable(null) closes and stores nothing", async () => {
    const { controls, store, trusted } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    await controls.answerEnable(null);
    expect(controls.enableAsk.value).toBeNull();
    expect(store.enabled(ROOT, BOT)).toBeNull();
    expect(trusted).toEqual([]);
  });

  it("Cancel while Turn on reads the folders: the dialog closes, the answer in flight trusts and stores nothing", async () => {
    const { controls, list, trusted, store, onEnabled } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const real = list.getMockImplementation()!;
    list.mockImplementationOnce(async () => {
      await held;
      return real();
    });
    const answer = controls.answerEnable("write");
    expect(controls.enableAsk.value!.busy).toBe(true);
    await controls.answerEnable(null);
    expect(controls.enableAsk.value).toBeNull();
    expect(controls.state.value!.busy).toBe(false);
    release();
    await answer;
    expect(controls.enableAsk.value).toBeNull();
    expect(trusted).toEqual([]);
    expect(store.enabled(ROOT, BOT)).toBeNull();
    expect(onEnabled).not.toHaveBeenCalled();
  });

  it("an old answer whose read fails after Cancel and a new Turn on leaves the new answer busy", async () => {
    const { controls, list, store } = setup([file(BOT, BUILTIN_BOT)]);
    await controls.load(task);
    await controls.askEnable(BOT);
    const real = list.getMockImplementation()!;
    let failOld!: (e: Error) => void;
    list.mockImplementationOnce(() => new Promise((_, rej) => (failOld = rej)));
    const old = controls.answerEnable("write");
    await controls.answerEnable(null);
    await controls.askEnable(BOT);
    let releaseNew!: () => void;
    const held = new Promise<void>((r) => (releaseNew = r));
    list.mockImplementationOnce(async () => {
      await held;
      return real();
    });
    const fresh = controls.answerEnable("read");
    failOld(new Error("gone"));
    await old;
    expect(controls.state.value!.busy).toBe(true);
    expect(controls.enableAsk.value).toMatchObject({ busy: true, error: null });
    releaseNew();
    await fresh;
    expect(controls.state.value!.busy).toBe(false);
    expect(store.enabled(ROOT, BOT)).toMatchObject({ level: "read" });
  });

  it("close drops the list and the question; a load still in flight lands nowhere", async () => {
    const { controls } = setup([file(BOT, BUILTIN_BOT)]);
    const p = controls.load(task);
    controls.close();
    await p;
    expect(controls.state.value).toBeNull();
    expect(controls.enableAsk.value).toBeNull();
  });
});

describe("useBotControls: creating a Bot", () => {
  const draft = { name: "Fix the CI", action: "fix-ci", perDay: 2 };

  it("writes the file in the task's worktree, lists it off, and trusts nothing", async () => {
    const { controls, create, trusted, store, onEnabled } = setup([]);
    await controls.load(task);
    await controls.askCreate();
    expect(controls.createAsk.value).toMatchObject({ taken: [], busy: false, error: null });
    await controls.answerCreate(draft);
    expect(create).toHaveBeenCalledExactlyOnceWith("/w/t1", "fix-the-ci.md", "---\nname: Fix the CI\non: ci-failed\naction: fix-ci\nperDay: 2\n---\n");
    expect(controls.createAsk.value).toBeNull();
    expect(controls.state.value).toMatchObject({ created: "fix-the-ci.md", busy: false });
    expect(controls.state.value!.entries!.map((e) => [e.file, e.state, e.perDay])).toEqual([["fix-the-ci.md", "off", 2]]);
    expect(trusted).toEqual([]);
    expect(store.enabledIn(ROOT).size).toBe(0);
    expect(onEnabled).not.toHaveBeenCalled();
    // The new Bot is turned on through the usual dialog, which clears the message.
    await controls.askEnable("fix-the-ci.md");
    expect(controls.enableAsk.value).not.toBeNull();
    expect(controls.state.value!.created).toBeNull();
  });

  it("a file made meanwhile is left alone: the form stays, with the next name free", async () => {
    const { fs, controls, create } = setup([]);
    await controls.load(task);
    await controls.askCreate();
    const theirs = file("fix-the-ci.md", BUILTIN_BOT);
    fs.bots = [theirs];
    await controls.answerCreate(draft);
    expect(fs.bots).toEqual([theirs]);
    expect(controls.createAsk.value).toMatchObject({ busy: false });
    expect(controls.createAsk.value!.error).toContain("fix-the-ci.md");
    await controls.answerCreate(draft);
    expect(create.mock.calls[1][1]).toBe("fix-the-ci-2.md");
    expect(controls.createAsk.value).toBeNull();
  });

  it("a write that fails keeps the form with the reason; Cancel writes nothing", async () => {
    const { controls, create } = setup([]);
    await controls.load(task);
    await controls.askCreate();
    create.mockRejectedValueOnce(new Error("disk full"));
    await controls.answerCreate(draft);
    expect(controls.createAsk.value).toMatchObject({ busy: false });
    expect(controls.createAsk.value!.error).toContain("disk full");
    await controls.answerCreate(null);
    expect(controls.createAsk.value).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("an answer that lands after the picker closed changes nothing", async () => {
    const { controls, create } = setup([]);
    await controls.load(task);
    await controls.askCreate();
    let done!: (v: boolean) => void;
    create.mockReturnValueOnce(new Promise<boolean>((r) => (done = r)));
    const p = controls.answerCreate(draft);
    controls.close();
    done(true);
    await p;
    expect(controls.state.value).toBeNull();
    expect(controls.createAsk.value).toBeNull();
  });
});
