// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonalRunAction } from "../../composables/useSettings";
import { loadSettings, saveSettings } from "../../composables/useSettings";
import type { RepoActionFile, RepoActionListing } from "../../utils/backend-actions";
import { createActionTrust } from "../actionTrust";
import { entryForKey, type CatalogEntry } from "../actionCatalog";
import type { ResolveDeps } from "../actionResolve";
import { markInvisible } from "../actionFile";
import { personalKey, readPersonalActions, savePersonalAction, type PersonalDraft } from "../personalActions";

// Passes through, except where a test makes the save throw something that is not a refusal name.
vi.mock("../personalActions", async (orig) => {
  const real = await orig<typeof import("../personalActions")>();
  return { ...real, savePersonalAction: vi.fn(real.savePersonalAction) };
});
import { actionPreset, createActionLaunch, resolveRefusalText, type ActionLaunchDeps } from "../useActionLaunch";
import type { Task } from "../useTasks";
import type { ActionPreset } from "../runLaunch";
import type { RunAgentInfo } from "../../utils/backend-runs";
import en from "../../locales/workspace/en";

const TASK: Task = {
  repoPath: "/r", path: "/r/t", branch: "feat/x", head: "abc", isMain: false, isLocked: false,
  error: null, id: "t1", name: "My task", owned: true, dismissedPr: null,
};
const MAIN: Task = { ...TASK, path: "/r", isMain: true, id: null };
const PR = { number: 7, url: "https://github.com/o/r/pull/7", base: "main", head_ref_oid: "abc", merged_at: null, merge_commit_oid: null, is_draft: false };
const CHANGES = {
  target: { ref: "main", source: "default-branch" }, mergeBase: "dead", diffBase: "dead",
  files: [{ path: "a.ts", oldPath: null, status: "M", additions: 1, deletions: 0, binary: false, uncommitted: false, conflicted: false }],
  truncated: false, uncommittedOnly: false, reason: null,
};
const INFO: RunAgentInfo = { installed: true, supported: true, login: "subscription", platformRefused: false };

const file = (name: string, text: string, hash = `h-${name}-${text.length}`): RepoActionFile => ({ name, size: text.length, hash, text, error: null });
const listing = (files: RepoActionFile[]): RepoActionListing => ({ repoRoot: "/main-root", files, truncated: false });

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

function setup(opts: { listings?: RepoActionListing[]; listError?: Error; info?: RunAgentInfo } = {}) {
  const lists = [...(opts.listings ?? [listing([])])];
  const trust = createActionTrust({ store: memStore(), now: () => 1 });
  const resolve = {
    taskChanges: vi.fn(async () => CHANGES),
    isGithub: vi.fn(async () => true),
    branchPr: vi.fn(async () => PR),
    checks: vi.fn(async () => []),
    comments: vi.fn(async () => []),
    jobLogTail: vi.fn(async () => ({ text: "", truncated: false })),
  };
  const deps = {
    task: vi.fn((p: string) => (p === TASK.path ? TASK : p === MAIN.path ? MAIN : null)),
    list: vi.fn(async () => {
      if (opts.listError) throw opts.listError;
      return lists.length > 1 ? lists.shift()! : lists[0];
    }),
    trust,
    personal: vi.fn(() => readPersonalActions(loadSettings())),
    resolve: resolve as unknown as ResolveDeps,
    agentInfo: vi.fn(async () => opts.info ?? INFO),
    settings: vi.fn(() => ({ runMaxTurns: 30, runMaxBudgetUsd: 5 })),
    openForm: vi.fn((_t: Task, _p: ActionPreset | null, _tp: boolean) => {}),
    start: vi.fn(async (_t: Task, _r: unknown) => {}),
    confirm: vi.fn(async () => true),
  };
  const launch = createActionLaunch(deps as unknown as ActionLaunchDeps);
  return { deps, resolve, trust, launch };
}

const draft = (over: Partial<PersonalDraft> = {}): PersonalDraft => ({
  name: "Mine", instruction: "do it", agent: "claude", level: "write", maxTurns: "", maxBudgetUsd: "", startWithoutAsking: false, ...over,
});
const mine = (over: Partial<PersonalDraft> = {}): PersonalRunAction => savePersonalAction(draft(over), null);
/** Answers the open question, as its dialog would. */
const answer = (launch: ReturnType<typeof setup>["launch"], ok: boolean, files: { key: string; name: string; hash: string }[] = []) =>
  ok ? launch.answerTrust(true, launch.trustAsk.value!.id, files) : launch.answerTrust(false, launch.trustAsk.value!.id);
const until = async (f: () => unknown) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(f()).toBeTruthy();
};
const repoEntry = (launch: ReturnType<typeof setup>["launch"], key: string): CatalogEntry =>
  launch.picker.value!.catalog!.find((e) => e.source === "repository" && e.key === key)!;

beforeEach(() => {
  localStorage.clear();
  saveSettings({ ...loadSettings(), runActions: [] });
});

describe("openPicker", () => {
  it("lists and builds the catalog", async () => {
    const { launch, deps } = setup({ listings: [listing([file("a.md", "do a")])] });
    await launch.openPicker(TASK);
    expect(deps.list).toHaveBeenCalledWith(TASK.path);
    const p = launch.picker.value!;
    expect(p.listError).toBeNull();
    expect(p.catalog!.map((e) => e.source)).toEqual(["repository", "builtin", "builtin", "builtin"]);
    expect(p.listing!.repoRoot).toBe("/main-root");
  });

  it("a list error is kept and the personal and built-in entries are still listed", async () => {
    mine();
    const { launch } = setup({ listError: new Error("boom") });
    await launch.openPicker(TASK);
    const p = launch.picker.value!;
    expect(p.listError).toBe("boom");
    expect(p.catalog!.map((e) => e.source)).toEqual(["personal", "builtin", "builtin", "builtin"]);
  });
});

describe("choose: trust", () => {
  it("an untrusted repository entry opens trustAsk; trusting exactly the shown hashes then opens the form with the expanded text", async () => {
    const f = file("t.md", "---\nlevel: read\n---\nwork on {target}");
    const { launch, deps, trust } = setup({ listings: [listing([f])] });
    await launch.openPicker(TASK);
    const p = launch.choose(repoEntry(launch, "t"));
    await until(() => launch.trustAsk.value);
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.resolve.taskChanges).not.toHaveBeenCalled();
    const shown = launch.trustAsk.value!.entries;
    expect(shown.map((s) => s.text)).toEqual([f.text]);
    await answer(launch, true, [{ key: "t", name: "t.md", hash: f.hash! }]);
    await p;
    expect(trust.state("/main-root", "t.md", f.hash!)).toBe("trusted");
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    const [task, preset, thirdParty] = deps.openForm.mock.calls[0];
    expect(task).toBe(TASK);
    expect(preset).toMatchObject({ key: "t", prompt: "work on main", source: "repository", level: "read", fileName: "t.md", name: "T" });
    expect(thirdParty).toBe(false);
    expect(launch.trustAsk.value).toBeNull();
    expect(launch.picker.value).toBeNull();
  });

  it("trusts only what the dialog showed: a pair it did not show is ignored", async () => {
    const a = file("a.md", "do a");
    const b = file("b.md", "do b");
    const { launch, trust } = setup({ listings: [listing([a, b])] });
    await launch.openPicker(TASK);
    const p = launch.choose(repoEntry(launch, "a"));
    await until(() => launch.trustAsk.value);
    await answer(launch, true, [{ key: "a", name: "a.md", hash: a.hash! }, { key: "x", name: "x.md", hash: "forged" }, { key: "b", name: "b.md", hash: "wrong" }]);
    await p;
    expect(trust.state("/main-root", "a.md", a.hash!)).toBe("trusted");
    expect(trust.state("/main-root", "b.md", b.hash!)).toBe("untrusted");
    expect(trust.state("/main-root", "x.md", "forged")).toBe("untrusted");
  });

  it("trusts with the listing's repoRoot", async () => {
    const a = file("a.md", "do a");
    const { launch, trust, deps } = setup({ listings: [listing([a])] });
    await launch.openPicker(TASK);
    const p = launch.choose(repoEntry(launch, "a"));
    await until(() => launch.trustAsk.value);
    await answer(launch, true, [{ key: "a", name: "a.md", hash: a.hash! }]);
    await p;
    expect(trust.state("/main-root", "a.md", a.hash!)).toBe("trusted");
    expect(deps.openForm).toHaveBeenCalledTimes(1);
  });

  it("answerTrust(false) opens nothing and trusts nothing", async () => {
    const a = file("a.md", "do a");
    const { launch, deps, trust } = setup({ listings: [listing([a])] });
    await launch.openPicker(TASK);
    const p = launch.choose(repoEntry(launch, "a"));
    await until(() => launch.trustAsk.value);
    await answer(launch, false);
    await p;
    expect(launch.trustAsk.value).toBeNull();
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
    expect(trust.state("/main-root", "a.md", a.hash!)).toBe("untrusted");
    expect(launch.picker.value).not.toBeNull();
    expect(launch.picker.value!.busy).toBe(false);
  });

  it("never reaches resolve, start or the form for an untrusted or changed entry without trust", async () => {
    const a = file("a.md", "do {target}");
    const { launch, deps, trust } = setup({ listings: [listing([a])] });
    trust.trust("/main-root", [{ name: "a.md", hash: "older" }]); // changed
    await launch.openPicker(TASK);
    expect(repoEntry(launch, "a").state).toBe("changed");
    const p = launch.choose(repoEntry(launch, "a"));
    await until(() => launch.trustAsk.value);
    expect(deps.resolve.taskChanges).not.toHaveBeenCalled();
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
    await answer(launch, false);
    await p;
  });

  it("a file whose hash changed between the list and the choice: changedSinceListed, no trust asked, no form", async () => {
    const before = file("a.md", "do a", "h1");
    const after = file("a.md", "do evil", "h2");
    const { launch, deps } = setup({ listings: [listing([before]), listing([after])] });
    await launch.openPicker(TASK);
    await launch.choose(repoEntry(launch, "a"));
    expect(launch.picker.value!.refusal).toBe(en["action.changedSinceListed"]);
    expect(launch.trustAsk.value).toBeNull();
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(repoEntry(launch, "a").file!.hash).toBe("h2");
    expect(launch.picker.value!.busy).toBe(false);
  });

  it("a file removed between the list and the choice: changedSinceListed", async () => {
    const { launch, deps } = setup({ listings: [listing([file("a.md", "do a")]), listing([])] });
    await launch.openPicker(TASK);
    await launch.choose(repoEntry(launch, "a"));
    expect(launch.picker.value!.refusal).toBe(en["action.changedSinceListed"]);
    expect(deps.openForm).not.toHaveBeenCalled();
  });

  it("a trusted repository Action at read opens the form with source repository and level read", async () => {
    const a = file("a.md", "---\nlevel: read\n---\ndo a");
    const { launch, deps, trust } = setup({ listings: [listing([a])] });
    trust.trust("/main-root", [{ name: "a.md", hash: a.hash! }]);
    await launch.openPicker(TASK);
    await launch.choose(repoEntry(launch, "a"));
    expect(deps.openForm.mock.calls[0][1]).toMatchObject({ source: "repository", level: "read", prompt: "do a" });
    expect(launch.trustAsk.value).toBeNull();
  });

  it("a repository entry never starts directly, whatever its text says", async () => {
    const a = file("a.md", "do a");
    const { launch, deps, trust } = setup({ listings: [listing([a])] });
    trust.trust("/main-root", [{ name: "a.md", hash: a.hash! }]);
    await launch.openPicker(TASK);
    await launch.choose(repoEntry(launch, "a"));
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
  });

  it("refuses an error entry and a repository entry shadowed by another file", async () => {
    const a = file("Dup.md", "do a");
    const b = file("dup.md", "do b");
    const bad: RepoActionFile = { name: "big.md", size: 99999, hash: null, text: null, error: "tooLarge" };
    const { launch, deps, trust } = setup({ listings: [listing([a, b, bad])] });
    trust.trust("/main-root", [{ name: "Dup.md", hash: a.hash! }, { name: "dup.md", hash: b.hash! }]);
    await launch.openPicker(TASK);
    const cat = launch.picker.value!.catalog!;
    const shadowed = cat.find((e) => e.shadowedBy === "repository")!;
    expect(shadowed).toBeTruthy();
    await launch.choose(shadowed);
    expect(launch.picker.value!.refusal).toBe(en["action.pickerShadowedRepo"]);
    await launch.choose(cat.find((e) => e.state === "error")!);
    expect(launch.picker.value!.refusal).toBe(en["action.fileError.tooLarge"]);
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.resolve.taskChanges).not.toHaveBeenCalled();
  });
});

describe("choose: personal and variables", () => {
  it("start-without-asking with an installed agent starts directly and opens no form", async () => {
    const p = mine({ startWithoutAsking: true, level: "read", maxTurns: 12 });
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.start).toHaveBeenCalledTimes(1);
    expect(deps.start.mock.calls[0][0]).toBe(TASK);
    expect(deps.start.mock.calls[0][1]).toEqual({
      agent: "claude", prompt: "do it", level: "read", maxTurns: 12, maxBudgetUsd: null, resumeOf: null,
      origin: { kind: "action", key: personalKey(p), source: "personal", name: "Mine" },
    });
    expect(launch.picker.value).toBeNull();
  });

  it("a direct start sends the same marked bytes as the form is given", async () => {
    const instruction = "family \u{1F468}\u200D\u{1F469} done";
    const marked = markInvisible(instruction);
    expect(marked).not.toBe(instruction);
    const direct = mine({ name: "Direct", instruction, startWithoutAsking: true });
    const asking = mine({ name: "Asking", instruction, startWithoutAsking: false });
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === direct.id)!);
    expect((deps.start.mock.calls[0][1] as { prompt: string }).prompt).toBe(marked);
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === asking.id)!);
    expect(deps.openForm.mock.calls[0][1]!.prompt).toBe(marked);
  });

  it("an instruction that marking pushes past Rust's byte limit is refused with tooLong, on both paths", async () => {
    // 15,992 hidden characters become 12 bytes each; {branch} adds 144,000 bytes of 3-byte characters.
    const instruction = "\u200D".repeat(15_992) + "{branch}";
    const big = { ...TASK, branch: "汉".repeat(48_000) };
    for (const startWithoutAsking of [true, false]) {
      localStorage.clear();
      saveSettings({ ...loadSettings(), runActions: [] });
      const p = mine({ instruction, startWithoutAsking });
      const { launch, deps } = setup();
      deps.task.mockReturnValue(big);
      await launch.openPicker(big);
      await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
      expect(launch.picker.value!.refusal).toBe(en["action.promptTooLong"]);
      expect(launch.picker.value!.refusal).not.toContain("64,000");
      expect(deps.start).not.toHaveBeenCalled();
      expect(deps.openForm).not.toHaveBeenCalled();
    }
  });

  it("a personal Action with an unknown agent is not startable: the not-installed sentence, nothing starts", async () => {
    saveSettings({
      ...loadSettings(),
      runActions: [{ id: "later", name: "Later", instruction: "go", agent: "gemini", level: "read", maxTurns: null, maxBudgetUsd: null, startWithoutAsking: true }],
    });
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    const e = launch.picker.value!.catalog!.find((x) => x.personalId === "later")!;
    await launch.choose(e);
    expect(launch.picker.value!.refusal).toBe(en["run.notInstalled"].replace("{0}", "gemini"));
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).not.toHaveBeenCalled();
  });

  it("finish refuses an unknown agent by itself, even if the earlier check was passed", async () => {
    const p = mine({ startWithoutAsking: true });
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    const real = launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!;
    // The first read (notStartable) sees a known agent, the next one (finish) an unknown one.
    let reads = 0;
    const sneaky = Object.defineProperty({ ...real }, "unknownAgent", { get: () => (reads++ === 0 ? null : "gemini"), enumerable: true });
    await launch.choose(sneaky as CatalogEntry);
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(launch.picker.value!.refusal).toBe(en["run.notInstalled"].replace("{0}", "gemini"));
  });

  it("with {prComments} the form opens with thirdParty true, nothing starts", async () => {
    const p = mine({ startWithoutAsking: true, instruction: "{prComments}" });
    const { launch, deps, resolve } = setup();
    resolve.comments.mockResolvedValue([
      { id: 1, in_reply_to_id: null, resolved: false, path: "a.ts", line: 3, original_line: 3, body: "fix this", author: "bob", created_at: "2026-01-01T00:00:00Z" },
    ] as never);
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    expect(deps.openForm.mock.calls[0][2]).toBe(true);
  });

  it("with the agent not installed the form opens", async () => {
    const p = mine({ startWithoutAsking: true });
    const { launch, deps } = setup({ info: { ...INFO, installed: false } });
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
  });

  it("a throw on the direct start falls through to the form (L16)", async () => {
    const p = mine({ startWithoutAsking: true });
    const { launch, deps } = setup();
    deps.start.mockRejectedValue(new Error("spawn failed"));
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    expect(deps.openForm).toHaveBeenCalledTimes(1);
  });

  it("a personal entry without start-without-asking opens the form", async () => {
    const p = mine();
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm.mock.calls[0][1]).toMatchObject({ source: "personal", prompt: "do it", name: "Mine", fileName: null });
  });

  it("a variable with nothing to fill is a sentence in the picker, never a form (M2)", async () => {
    const p = mine({ instruction: "{failingChecks}" });
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    await launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    expect(launch.picker.value!.refusal).toBe(en["action.needsFailingChecks"]);
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
    expect(launch.picker.value!.busy).toBe(false);
  });

  it("a double choose makes one resolve", async () => {
    const p = mine({ instruction: "{target}" });
    const { launch, resolve } = setup();
    await launch.openPicker(TASK);
    const e = launch.picker.value!.catalog!.find((x) => x.personalId === p.id)!;
    await Promise.all([launch.choose(e), launch.choose(e)]);
    expect(resolve.taskChanges).toHaveBeenCalledTimes(1);
  });

  it("busy resets after a throw", async () => {
    const p = mine({ instruction: "{target}" });
    const { launch, resolve } = setup();
    resolve.taskChanges.mockRejectedValueOnce(new Error("nope"));
    await launch.openPicker(TASK);
    const e = launch.picker.value!.catalog!.find((x) => x.personalId === p.id)!;
    await launch.choose(e);
    expect(launch.picker.value!.refusal).toBe(en["action.resolveFailed"].replace("{0}", "nope"));
    expect(launch.picker.value!.busy).toBe(false);
    await launch.choose(e);
    expect(resolve.taskChanges).toHaveBeenCalledTimes(2);
  });
});

describe("runByKey", () => {
  const FAILED = [{ name: "build", conclusion: "FAILURE", url: "https://github.com/o/r/actions/runs/1/job/9" }];

  it("fix-ci with known failed and prNumber makes no branchPr or checks call and opens the form with the failing checks", async () => {
    const { launch, deps, resolve } = setup();
    const r = await launch.run.runByKey(TASK.path, "fix-ci", { failed: FAILED, prNumber: 7, prUrl: PR.url });
    expect(r).toBeNull();
    expect(resolve.branchPr).not.toHaveBeenCalled();
    expect(resolve.checks).not.toHaveBeenCalled();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    const [, preset] = deps.openForm.mock.calls[0];
    expect(preset!.source).toBe("builtin");
    expect(preset!.key).toBe("fix-ci");
    expect(preset!.prompt).toContain("build");
    expect(preset!.prompt).toContain("PR #7");
    expect(deps.openForm.mock.calls[0][2]).toBe(true);
  });

  it("a kept personal Fix CI with an unknown agent does not hide the built-in", async () => {
    saveSettings({
      ...loadSettings(),
      runActions: [{ id: "later", name: "Fix CI", instruction: "later", agent: "gemini", level: "write", maxTurns: null, maxBudgetUsd: null, startWithoutAsking: false }],
    });
    const { launch, deps } = setup();
    const r = await launch.run.runByKey(TASK.path, "fix-ci", { failed: FAILED, prNumber: 7, prUrl: PR.url });
    expect(r).toBeNull();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    expect(deps.openForm.mock.calls[0][1]!.source).toBe("builtin");
  });

  it("an untrusted fix-ci.md of the repository opens the trust dialog and nothing else", async () => {
    const f = file("fix-ci.md", "my own fix");
    const { launch, deps } = setup({ listings: [listing([f])] });
    const p = launch.run.runByKey(TASK.path, "fix-ci", { failed: FAILED, prNumber: 7, prUrl: PR.url });
    await until(() => launch.trustAsk.value);
    expect(launch.trustAsk.value!.entries.map((e) => e.entry.key)).toEqual(["fix-ci"]);
    expect(deps.openForm).not.toHaveBeenCalled();
    await answer(launch, true, [{ key: "fix-ci", name: "fix-ci.md", hash: f.hash! }]);
    expect(await p).toBeNull();
    expect(deps.openForm.mock.calls[0][1]).toMatchObject({ source: "repository", prompt: "my own fix" });
  });

  it("a cancelled trust resolves to null and opens nothing", async () => {
    const f = file("fix-ci.md", "my own fix");
    const { launch, deps } = setup({ listings: [listing([f])] });
    const p = launch.run.runByKey(TASK.path, "fix-ci", { failed: FAILED, prNumber: 7, prUrl: PR.url });
    await until(() => launch.trustAsk.value);
    await answer(launch, false);
    expect(await p).toBeNull();
    expect(deps.openForm).not.toHaveBeenCalled();
  });

  it("a task with no failing check resolves to the needsFailingChecks sentence", async () => {
    const { launch, deps } = setup();
    const r = await launch.run.runByKey(TASK.path, "fix-ci", { prNumber: 7, prUrl: PR.url });
    expect(r).toBe(en["action.needsFailingChecks"]);
    expect(deps.openForm).not.toHaveBeenCalled();
  });

  it("a list error still lets the built-in run", async () => {
    const { launch, deps } = setup({ listError: new Error("no listing") });
    await launch.run.runByKey(TASK.path, "fix-ci", { failed: FAILED, prNumber: 7, prUrl: PR.url });
    expect(deps.openForm).toHaveBeenCalledTimes(1);
  });

  it("a task whose repository is not available is refused with the reason", async () => {
    const { launch, deps } = setup();
    deps.task.mockReturnValue({ ...TASK, error: "not opened" });
    expect(launch.run.disabledReason(TASK.path)).toBe("not opened");
    expect(await launch.run.runByKey(TASK.path, "fix-ci")).toBe("not opened");
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("the main task is refused with action.mainTask", async () => {
    const { launch, deps } = setup();
    expect(launch.run.disabledReason(MAIN.path)).toBe(en["action.mainTask"]);
    expect(launch.run.disabledReason(TASK.path)).toBeNull();
    expect(await launch.run.runByKey(MAIN.path, "fix-ci")).toBe(en["action.mainTask"]);
    expect(deps.list).not.toHaveBeenCalled();
  });

  it("a contextual button always opens the form, even for a personal winner with start-without-asking (L13)", async () => {
    mine({ name: "Fix CI", instruction: "do it", startWithoutAsking: true });
    const { launch, deps } = setup();
    const r = await launch.run.runByKey(TASK.path, "fix-ci", { failed: FAILED, prNumber: 7, prUrl: PR.url });
    expect(r).toBeNull();
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.agentInfo).not.toHaveBeenCalled();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    expect(deps.openForm.mock.calls[0][1]).toMatchObject({ source: "personal", prompt: "do it" });
  });

  it("withoutPersonal: a personal Fix CI is left out, the built-in opens in the form (R14)", async () => {
    mine({ name: "Fix CI", instruction: "do it", startWithoutAsking: true });
    const { launch, deps } = setup();
    const r = await launch.run.runByKey(TASK.path, "fix-ci", { failed: FAILED, prNumber: 7, prUrl: PR.url }, { withoutPersonal: true });
    expect(r).toBeNull();
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    expect(deps.openForm.mock.calls[0][1]).toMatchObject({ source: "builtin", key: "fix-ci" });
  });

  it("withoutPersonal: a personal-only key is not found and says so", async () => {
    const p = mine({ name: "Only mine", instruction: "do it" });
    const { launch, deps } = setup();
    const key = personalKey(p);
    const r = await launch.run.runByKey(TASK.path, key, { prNumber: 7, prUrl: PR.url }, { withoutPersonal: true });
    expect(r).toBe(en["action.noSuchKey"].replace("{0}", key));
    expect(deps.openForm).not.toHaveBeenCalled();
  });

  it("a repository key opens its trusted file in the form, with the facts given (the feed's button)", async () => {
    const f = file("ci-fixer.md", "---\nlevel: write\n---\nfix PR {target}");
    const { launch, deps, trust } = setup({ listings: [listing([f])] });
    trust.trust("/main-root", [{ name: "ci-fixer.md", hash: f.hash! }]);
    const r = await launch.run.runByKey(TASK.path, "ci-fixer", { prNumber: 7, prUrl: PR.url, headSha: "abc" }, { withoutPersonal: true });
    expect(r).toBeNull();
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    expect(deps.openForm.mock.calls[0][1]).toMatchObject({ source: "repository", key: "ci-fixer", level: "write", fileName: "ci-fixer.md" });
  });

  it("withoutPersonal: an untrusted repository Action still asks for trust first", async () => {
    const f = file("ci-fixer.md", "fix it");
    const { launch, deps } = setup({ listings: [listing([f])] });
    const p = launch.run.runByKey(TASK.path, "ci-fixer", { prNumber: 7, prUrl: PR.url }, { withoutPersonal: true });
    await until(() => launch.trustAsk.value);
    expect(deps.openForm).not.toHaveBeenCalled();
    await answer(launch, true, [{ key: "ci-fixer", name: "ci-fixer.md", hash: f.hash! }]);
    expect(await p).toBeNull();
    expect(deps.openForm.mock.calls[0][1]).toMatchObject({ source: "repository", prompt: "fix it" });
  });

  it("a key nothing resolves is a sentence, and opens nothing", async () => {
    const { launch, deps } = setup();
    expect(await launch.run.runByKey(TASK.path, "gone-action")).toBe(en["action.noSuchKey"].replace("{0}", "gone-action"));
    expect(deps.openForm).not.toHaveBeenCalled();
  });

  it("a long unknown key is cut at 64 code points, never inside a surrogate pair", async () => {
    const { launch } = setup();
    const key = "a".repeat(63) + "😀" + "tail";
    const r = (await launch.run.runByKey(TASK.path, key))!;
    expect(r).toBe(en["action.noSuchKey"].replace("{0}", "a".repeat(63) + "😀"));
    expect(r).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("an unknown task path is a sentence without the path", async () => {
    const { launch } = setup();
    const r = await launch.run.runByKey("/nope/at/all", "fix-ci");
    expect(r).toBe(en["action.noTask"]);
    expect(r).not.toContain("/nope");
  });

  it("a second runByKey while one runs is ignored", async () => {
    const { launch, deps } = setup();
    const known = { failed: FAILED, prNumber: 7, prUrl: PR.url };
    const a = launch.run.runByKey(TASK.path, "fix-ci", known);
    const b = launch.run.runByKey(TASK.path, "fix-ci", known);
    expect(await b).toBeNull();
    await a;
    expect(deps.openForm).toHaveBeenCalledTimes(1);
  });
});

describe("stale launches (m-3)", () => {
  const slow = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    return { gate, release };
  };

  it("closing the picker while resolve runs opens no form", async () => {
    const p = mine({ instruction: "{target}" });
    const { launch, deps, resolve } = setup();
    const g = slow();
    resolve.taskChanges.mockImplementation(async () => { await g.gate; return CHANGES; });
    await launch.openPicker(TASK);
    const run = launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    await until(() => resolve.taskChanges.mock.calls.length > 0);
    launch.close();
    g.release();
    await run;
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(launch.picker.value).toBeNull();
  });

  it("reopening the picker while agentInfo runs starts nothing and keeps the new picker open", async () => {
    const p = mine({ startWithoutAsking: true });
    const { launch, deps } = setup();
    const g = slow();
    deps.agentInfo.mockImplementation(async () => { await g.gate; return INFO; });
    await launch.openPicker(TASK);
    const run = launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === p.id)!);
    await until(() => deps.agentInfo.mock.calls.length > 0);
    await launch.openPicker(TASK);
    g.release();
    await run;
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(launch.picker.value).not.toBeNull();
    expect(launch.picker.value!.refusal).toBeNull();
  });

  it("a runByKey that completes leaves an open picker alone", async () => {
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    await launch.run.runByKey(TASK.path, "fix-ci", { failed: [{ name: "b", conclusion: "FAILURE", url: "" }], prNumber: 7, prUrl: PR.url });
    expect(deps.openForm).toHaveBeenCalledTimes(1);
    expect(launch.picker.value).not.toBeNull();
  });
});

describe("question ids (N-1)", () => {
  it("an answer for another question is ignored", async () => {
    const a = file("a.md", "do a");
    const fix = file("fix-ci.md", "mine");
    const { launch, trust, deps } = setup({ listings: [listing([a, fix])] });
    await launch.openPicker(TASK);
    launch.reviewTrust();
    const oldId = launch.trustAsk.value!.id;
    const p = launch.run.runByKey(TASK.path, "fix-ci", { failed: [{ name: "b", conclusion: "FAILURE", url: "" }], prNumber: 7, prUrl: PR.url });
    await until(() => launch.trustAsk.value && launch.trustAsk.value.id !== oldId);
    expect(launch.trustAsk.value!.id).toBeGreaterThan(oldId);
    await launch.answerTrust(true, oldId, [{ key: "fix-ci", name: "fix-ci.md", hash: fix.hash! }]);
    expect(trust.state("/main-root", "fix-ci.md", fix.hash!)).toBe("untrusted");
    expect(launch.trustAsk.value).not.toBeNull();
    await launch.answerTrust(false, oldId);
    expect(launch.trustAsk.value).not.toBeNull();
    await answer(launch, false);
    expect(await p).toBeNull();
    expect(deps.openForm).not.toHaveBeenCalled();
  });
});

describe("one trust question at a time (m-2)", () => {
  it("a new question settles the open one; pairs of the old dialog trust nothing in the new one", async () => {
    const a = file("a.md", "do a");
    const fix = file("fix-ci.md", "mine");
    const { launch, trust, deps } = setup({ listings: [listing([a]), listing([fix])] });
    await launch.openPicker(TASK);
    launch.reviewTrust();
    const old = launch.trustAsk.value!;
    const p = launch.run.runByKey(TASK.path, "fix-ci", { failed: [{ name: "b", conclusion: "FAILURE", url: "" }], prNumber: 7, prUrl: PR.url });
    await until(() => launch.trustAsk.value && launch.trustAsk.value !== old);
    expect(launch.trustAsk.value!.entries.map((e) => e.entry.key)).toEqual(["fix-ci"]);
    await answer(launch, true, [{ key: "a", name: "a.md", hash: a.hash! }]);
    expect(await p).toBeNull();
    expect(trust.state("/main-root", "a.md", a.hash!)).toBe("untrusted");
    expect(trust.state("/main-root", "fix-ci.md", fix.hash!)).toBe("untrusted");
    expect(deps.openForm).not.toHaveBeenCalled();
  });
});

describe("start and the stale check (N-2)", () => {
  const gate = () => {
    let release!: () => void;
    let fail!: () => void;
    const p = new Promise<void>((res, rej) => { release = res; fail = () => rej(new Error("spawn")); });
    return { p, release, fail };
  };

  it("a start that finishes after the picker was reopened leaves the new picker open", async () => {
    const m = mine({ startWithoutAsking: true });
    const { launch, deps } = setup();
    const g = gate();
    deps.start.mockImplementation(() => g.p);
    await launch.openPicker(TASK);
    const run = launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === m.id)!);
    await until(() => deps.start.mock.calls.length > 0);
    await launch.openPicker(TASK);
    g.release();
    await run;
    expect(launch.picker.value).not.toBeNull();
    expect(deps.openForm).not.toHaveBeenCalled();
  });

  it("a start that throws after the picker was closed opens no form", async () => {
    const m = mine({ startWithoutAsking: true });
    const { launch, deps } = setup();
    const g = gate();
    deps.start.mockImplementation(() => g.p);
    await launch.openPicker(TASK);
    const run = launch.choose(launch.picker.value!.catalog!.find((e) => e.personalId === m.id)!);
    await until(() => deps.start.mock.calls.length > 0);
    launch.close();
    g.fail();
    await run;
    expect(deps.openForm).not.toHaveBeenCalled();
  });
});

describe("the picker after a runByKey trust (N-3)", () => {
  it("shows the entry as trusted", async () => {
    const a = file("a.md", "do a");
    const fix = file("fix-ci.md", "mine");
    const { launch } = setup({ listings: [listing([a]), listing([a, fix])] });
    await launch.openPicker(TASK);
    expect(launch.picker.value!.catalog!.some((e) => e.key === "fix-ci" && e.source === "repository")).toBe(false);
    const p = launch.run.runByKey(TASK.path, "fix-ci", { failed: [{ name: "b", conclusion: "FAILURE", url: "" }], prNumber: 7, prUrl: PR.url });
    await until(() => launch.trustAsk.value);
    await answer(launch, true, launch.trustAsk.value!.entries.map(({ entry }) => ({ key: entry.key, name: entry.file!.name, hash: entry.file!.hash })));
    await p;
    expect(repoEntry(launch, "a").state).toBe("ready");
  });
});

describe("refusal sentences (m-5)", () => {
  it("a built-in replaced by your Action is refused with a sentence", async () => {
    mine({ name: "Fix CI" });
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    const b = launch.picker.value!.catalog!.find((e) => e.source === "builtin" && e.key === "fix-ci")!;
    await launch.choose(b);
    expect(launch.picker.value!.refusal).toBe(en["action.refuseReplacedMine"]);
    expect(deps.openForm).not.toHaveBeenCalled();
  });
});

describe("reviewTrust (M5)", () => {
  it("opens the picker's untrusted entries; trusting rebuilds the catalog and continues no launch", async () => {
    const a = file("a.md", "do a");
    const b = file("b.md", "do b");
    const { launch, deps, trust } = setup({ listings: [listing([a, b])] });
    trust.trust("/main-root", [{ name: "b.md", hash: b.hash! }]);
    await launch.openPicker(TASK);
    launch.reviewTrust();
    expect(launch.trustAsk.value!.entries.map((e) => e.entry.key)).toEqual(["a"]);
    expect(launch.trustAsk.value!.entries[0].text).toBe(a.text);
    await answer(launch, true, [{ key: "a", name: "a.md", hash: a.hash! }]);
    expect(trust.state("/main-root", "a.md", a.hash!)).toBe("trusted");
    expect(launch.trustAsk.value).toBeNull();
    expect(repoEntry(launch, "a").state).toBe("ready");
    expect(deps.openForm).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.resolve.taskChanges).not.toHaveBeenCalled();
    expect(launch.picker.value).not.toBeNull();
  });

  it("does nothing when nothing is untrusted", async () => {
    const { launch } = setup();
    await launch.openPicker(TASK);
    launch.reviewTrust();
    expect(launch.trustAsk.value).toBeNull();
  });
});

describe("editor, save and delete", () => {
  it("openEditor carries the other Actions and the edited one (L14)", () => {
    const a = mine({ name: "One" });
    const b = mine({ name: "Two" });
    const { launch } = setup();
    launch.openEditor(a.id);
    expect(launch.editor.value!.action!.id).toBe(a.id);
    expect(launch.editor.value!.others.map((o) => o.id)).toEqual([b.id]);
    launch.openEditor(null);
    expect(launch.editor.value!.action).toBeNull();
    expect(launch.editor.value!.others).toHaveLength(2);
  });

  it("saveEditor saves, closes the editor and refreshes the open picker's catalog", async () => {
    const { launch } = setup();
    await launch.openPicker(TASK);
    launch.openEditor(null);
    launch.saveEditor(draft({ name: "Fresh" }));
    expect(launch.editor.value).toBeNull();
    expect(readPersonalActions(loadSettings()).map((a) => a.name)).toEqual(["Fresh"]);
    expect(launch.picker.value!.catalog!.some((e) => e.source === "personal" && e.name === "Fresh")).toBe(true);
  });

  it("saveEditor of an edit passes the edited id", async () => {
    const a = mine({ name: "One" });
    const { launch } = setup();
    launch.openEditor(a.id);
    launch.saveEditor(draft({ name: "One renamed" }));
    const list = readPersonalActions(loadSettings());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: a.id, name: "One renamed" });
  });

  it("a nameTaken keeps the editor open and refreshes others", () => {
    const a = mine({ name: "One" });
    const { launch } = setup();
    launch.openEditor(null);
    launch.saveEditor(draft({ name: "one" }));
    expect(launch.editor.value).not.toBeNull();
    expect(launch.editor.value!.error).toBe(en["action.nameTaken"]);
    expect(launch.editor.value!.others.map((o) => o.id)).toEqual([a.id]);
    expect(readPersonalActions(loadSettings())).toHaveLength(1);
  });

  it("an error that is not a refusal name shows a generic sentence, never its text", () => {
    const { launch } = setup();
    launch.openEditor(null);
    vi.mocked(savePersonalAction).mockImplementationOnce(() => { throw new Error("toString quota secret"); });
    launch.saveEditor(draft({ name: "Zed" }));
    expect(launch.editor.value).not.toBeNull();
    expect(launch.editor.value!.error).toBe(en["action.saveFailed"]);
    vi.mocked(savePersonalAction).mockImplementationOnce(() => { throw new Error("toString"); });
    launch.saveEditor(draft({ name: "Zed" }));
    expect(launch.editor.value!.error).toBe(en["action.saveFailed"]);
  });

  it("counts every refused save, so the same refusal twice is still a change", () => {
    const { launch } = setup();
    launch.openEditor(null);
    expect(launch.editor.value!.refusals).toBe(0);
    vi.mocked(savePersonalAction).mockImplementationOnce(() => { throw new Error("x"); });
    launch.saveEditor(draft({ name: "Zed" }));
    expect(launch.editor.value!.refusals).toBe(1);
    vi.mocked(savePersonalAction).mockImplementationOnce(() => { throw new Error("x"); });
    launch.saveEditor(draft({ name: "Zed" }));
    expect(launch.editor.value!.refusals).toBe(2);
  });

  it("another refusal is mapped to its sentence and keeps the editor open", () => {
    const { launch } = setup();
    launch.openEditor(null);
    launch.saveEditor(draft({ name: "" }));
    expect(launch.editor.value!.error).toBe(en["action.badName"]);
  });

  it("deleteAction asks confirm with the strings and deletes only on yes", async () => {
    const a = mine({ name: "Gone" });
    const { launch, deps } = setup();
    deps.confirm.mockResolvedValueOnce(false);
    await launch.deleteAction(a.id);
    expect(deps.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: en["action.deleteTitle"], message: en["action.deleteMessage"].replace("{0}", "Gone"),
    }));
    expect(readPersonalActions(loadSettings())).toHaveLength(1);
    deps.confirm.mockResolvedValueOnce(true);
    await launch.openPicker(TASK);
    await launch.deleteAction(a.id);
    expect(readPersonalActions(loadSettings())).toHaveLength(0);
    expect(launch.picker.value!.catalog!.some((e) => e.source === "personal")).toBe(false);
  });
});

describe("blank and close", () => {
  it("blank opens the form with no preset and closes the picker", async () => {
    const { launch, deps } = setup();
    await launch.openPicker(TASK);
    launch.blank();
    expect(deps.openForm).toHaveBeenCalledWith(TASK, null, false);
    expect(launch.picker.value).toBeNull();
  });

  it("close closes the picker and settles a waiting trust as a cancel", async () => {
    const a = file("a.md", "do a");
    const { launch, deps } = setup({ listings: [listing([a])] });
    await launch.openPicker(TASK);
    const p = launch.choose(repoEntry(launch, "a"));
    await until(() => launch.trustAsk.value);
    launch.close();
    await p;
    expect(launch.picker.value).toBeNull();
    expect(launch.trustAsk.value).toBeNull();
    expect(deps.openForm).not.toHaveBeenCalled();
  });
});

describe("keys", () => {
  it("personalKey stays the catalog key", async () => {
    const p = mine({ name: "Fix CI" });
    const { launch } = setup();
    await launch.openPicker(TASK);
    expect(entryForKey(launch.picker.value!.catalog!, personalKey(p))!.personalId).toBe(p.id);
  });
});

describe("shared with the Bots", () => {
  const ENTRY: CatalogEntry = {
    key: "fix-ci", source: "builtin", name: "Fix the CI", description: null, agent: null, unknownAgent: null, level: "write",
    maxTurns: null, maxBudgetUsd: null, instruction: "x", startWithoutAsking: false, personalId: null, file: null,
    state: "ready", error: null, shadowedBy: null, sameNameAs: null,
  };
  it("actionPreset carries the key, marks hidden characters and refuses a text too long once marked", () => {
    expect(actionPreset(ENTRY, "a\u200bb")).toMatchObject({ key: "fix-ci", prompt: markInvisible("a\u200bb"), source: "builtin", level: "write", fileName: null });
    expect(actionPreset(ENTRY, "\u200b".repeat(30_000))).toBeNull();
  });
  it("resolveRefusalText: a needs* code and a failure with its detail", () => {
    expect(resolveRefusalText({ ok: false, refusal: "needsFailingChecks" })).toBe(en["action.needsFailingChecks"]);
    expect(resolveRefusalText({ ok: false, refusal: "failed", detail: "boom" })).toBe("GitWand could not read what this Action needs: boom");
  });
});
