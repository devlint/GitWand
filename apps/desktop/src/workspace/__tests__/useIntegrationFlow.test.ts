/**
 * useIntegrationFlow — what the Integration mode's steps 2 and 3 do with a click:
 * refusals, the merge confirmation (and what must still hold after it), outcomes
 * and their sentences, the form's prefill and Generate. The actions, the forge
 * and git are injected fakes (the actions have their own tests over real git).
 */
import { describe, expect, it, vi } from "vitest";
import { nextTick, ref, shallowRef } from "vue";
import { createIntegrationFlow, type IntegrationFlowDeps } from "../useIntegrationFlow";
import type { IntegrationSnapshot } from "../useIntegrationState";
import type { PrStanding } from "../usePrStanding";
import type { ActionOutcome, IntegrationActions } from "../useIntegrationActions";
import type { AgentState } from "../integrationRefusal";
import { mergeConfirmMessage } from "../prDraft";
import { mergeBlockSentence } from "../mergeBlock";
import { tw } from "../../utils/workspaceStrings";

const STATUS = {
  branch: "feat", remote: "origin/feat" as string | null, pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true,
  staged: [], unstaged: [], untracked: [], conflicted: [],
};

function snapshot(status: Partial<typeof STATUS> = {}, state = "clean"): IntegrationSnapshot {
  return {
    target: { ref: "origin/main", source: "default-branch" },
    plan: { ref: "origin/main", fetchRemote: "origin" },
    standing: { oid: "o", headOid: "h", ahead: 1, behind: 0, localBranch: false, upstream: null, remote: "origin" },
    ownTarget: false,
    repoState: { state, hasConflict: false, operationHead: null } as never,
    status: { ...STATUS, ...status } as never,
  };
}

const OPEN: PrStanding = {
  kind: "pr", number: 412, url: "u", base: "main", headOid: "h", state: "open",
  ci: { kind: "passing", passing: 1 },
  merge: { headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true },
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(over: Partial<IntegrationFlowDeps> = {}) {
  const agent = ref<AgentState>(null);
  const label = ref("Task label");
  const snap = shallowRef<IntegrationSnapshot | null>(snapshot());
  const standing = shallowRef<PrStanding>(OPEN);
  const done: ActionOutcome = { kind: "done" };
  const actions = {
    busy: ref(null),
    push: vi.fn(async () => done),
    createPr: vi.fn(async () => done),
    ready: vi.fn(async () => done),
    merge: vi.fn(async () => done),
    dispose: vi.fn(),
  } as unknown as IntegrationActions & Record<"push" | "createPr" | "ready" | "merge", ReturnType<typeof vi.fn>>;
  const store = new Map<string, string>();
  const deps: IntegrationFlowDeps = {
    taskPath: () => "/task",
    repoPath: () => "/repo",
    branch: () => "feat",
    label: () => label.value,
    agentState: () => agent.value,
    snapshot: snap,
    standing,
    actions,
    ask: vi.fn(async () => true),
    generate: vi.fn(async () => ({ title: "Gen title", body: "Gen body" })),
    readSubjects: vi.fn(async () => ["one", "two"]),
    refresh: vi.fn(async () => {}),
    expectChecks: vi.fn(),
    checksStarting: vi.fn(() => false),
    storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    ...over,
  };
  const flow = createIntegrationFlow(deps);
  return { flow, deps, agent, label, snap, standing, actions, store };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
  }
};

describe("useIntegrationFlow — merge", () => {
  it("asks with the PR's number, base and method, merges pinned to the shown head, remembers the method", async () => {
    const t = setup();
    t.flow.method.value = "squash";
    await t.flow.onMerge(false);
    expect(t.deps.ask).toHaveBeenCalledWith(mergeConfirmMessage({ number: 412, base: "main", method: "squash" }));
    expect(t.actions.merge).toHaveBeenCalledWith({ number: 412, shownHead: "h", method: "squash", checksStarting: false });
    expect(t.store.get("gitwand.integration.mergeMethod:/repo")).toBe("squash");
    expect(t.deps.refresh).toHaveBeenCalled();
  });

  it("declined: nothing merged", async () => {
    const t = setup({ ask: vi.fn(async () => false) });
    await t.flow.onMerge(false);
    expect(t.actions.merge).not.toHaveBeenCalled();
  });

  it("an agent starts working while the question is open: refused, no merge", async () => {
    const answer = deferred<boolean>();
    const t = setup({ ask: vi.fn(() => answer.promise) });
    const merging = t.flow.onMerge(false);
    await settle();
    t.agent.value = "working";
    answer.resolve(true);
    await merging;
    expect(t.actions.merge).not.toHaveBeenCalled();
    expect(t.flow.mergeRefused.value).toEqual({ kind: "agent-working" });
  });

  it("the PR's head moves while the question is open: no merge, the sentence says so", async () => {
    const answer = deferred<boolean>();
    const t = setup({ ask: vi.fn(() => answer.promise) });
    const merging = t.flow.onMerge(false);
    await settle();
    t.standing.value = { ...OPEN, headOid: "h2" } as PrStanding;
    t.snap.value = { ...snapshot(), standing: { ...snapshot().standing!, headOid: "h2" } };
    answer.resolve(true);
    await merging;
    expect(t.actions.merge).not.toHaveBeenCalled();
    expect(t.flow.mergeError.value).toBe(tw("integration.stopped.changed"));
  });

  it("an agent unknown: refused before asking; Merge anyway asks and merges", async () => {
    const t = setup();
    t.agent.value = "unknown";
    await t.flow.onMerge(false);
    expect(t.flow.mergeRefused.value).toEqual({ kind: "agent-unknown" });
    expect(t.deps.ask).not.toHaveBeenCalled();
    await t.flow.onMerge(true);
    expect(t.actions.merge).toHaveBeenCalled();
  });

  it("a failed merge says so; the sentence goes once the PR it was about changes", async () => {
    const t = setup();
    t.actions.merge.mockResolvedValue({ kind: "failed", message: "not allowed" });
    await t.flow.onMerge(false);
    await settle();
    expect(t.flow.mergeError.value).toBe(tw("integration.mergeFailed", "not allowed"));
    t.standing.value = { ...OPEN, state: "merged" } as PrStanding;
    await nextTick();
    expect(t.flow.mergeError.value).toBe("");
  });

  it("a target branch other than the PR's base: the confirmation names the PR's base", async () => {
    const t = setup();
    t.snap.value = {
      ...snapshot(),
      target: { ref: "feat/x", source: "stack-parent" },
      plan: { ref: "feat/x", fetchRemote: null },
      standing: { ...snapshot().standing!, localBranch: true, remote: null },
    };
    expect(t.flow.mismatch.value).toEqual({ prBase: "main", target: "feat/x" });
    await t.flow.onMerge(false);
    expect(t.deps.ask).toHaveBeenCalledWith(mergeConfirmMessage({ number: 412, base: "main", method: "merge" }));
    expect((t.deps.ask as ReturnType<typeof vi.fn>).mock.calls[0][0].message).toContain("main");
    expect((t.deps.ask as ReturnType<typeof vi.fn>).mock.calls[0][0].message).not.toContain("feat/x");
  });

  it("the mismatch compares the task's exact base: origin/release/1.0 against a PR on release/2.0", () => {
    const t = setup();
    t.standing.value = { ...OPEN, base: "release/2.0" } as PrStanding;
    t.snap.value = { ...snapshot(), target: { ref: "origin/release/1.0", source: "upstream" }, plan: { ref: "origin/release/1.0", fetchRemote: "origin" } };
    expect(t.flow.mismatch.value).toEqual({ prBase: "release/2.0", target: "release/1.0" });
    t.standing.value = { ...OPEN, base: "release/1.0" } as PrStanding;
    expect(t.flow.mismatch.value).toBeNull();
  });

  it("local commits not pushed block the merge even without a target (no standing)", () => {
    const t = setup();
    t.snap.value = { ...snapshot({ ahead: 2 }), target: null, plan: null, standing: null, head: "h" };
    expect(t.flow.block.value).toEqual({ kind: "unpushed" });
    t.snap.value = { ...snapshot({ remote: null, remoteBranchExists: false }), target: null, plan: null, standing: null, head: "h" };
    expect(t.flow.block.value).toEqual({ kind: "unpushed" });
  });

  it("without a target the snapshot's HEAD is compared with the PR's", () => {
    const t = setup();
    t.snap.value = { ...snapshot(), target: null, plan: null, standing: null, head: "other" };
    expect(t.flow.block.value).toEqual({ kind: "pr-ahead" });
    t.snap.value = { ...snapshot(), target: null, plan: null, standing: null, head: "h" };
    expect(t.flow.block.value).toBeNull();
  });

  it("the PR ahead of a pushed task is pr-ahead, not unpushed", () => {
    const t = setup();
    t.standing.value = { ...OPEN, headOid: "theirs", merge: { ...(OPEN as { merge: object }).merge, headSha: "theirs" } } as PrStanding;
    expect(t.flow.block.value).toEqual({ kind: "pr-ahead" });
  });

  it("a merge the fresh read blocks says why, when the re-read standing does not already show it (D1)", async () => {
    const t = setup();
    t.actions.merge.mockResolvedValue({ kind: "blocked", block: { kind: "ci-running" } });
    await t.flow.onMerge(false);
    expect(t.deps.refresh).toHaveBeenCalled();
    expect(t.flow.mergeError.value).toBe(mergeBlockSentence({ kind: "ci-running" }, "main"));
    expect(t.deps.expectChecks).not.toHaveBeenCalled();
  });

  it("the block a merge said goes once a later read lands (m2)", async () => {
    const t = setup();
    t.actions.merge.mockResolvedValue({ kind: "blocked", block: { kind: "unknown" } });
    await t.flow.onMerge(false);
    expect(t.flow.mergeError.value).toBe(mergeBlockSentence({ kind: "unknown" }, "main"));
    // A poll reads the PR again: still no block, a new standing.
    t.standing.value = { ...OPEN } as PrStanding;
    await nextTick();
    expect(t.flow.mergeError.value).toBe("");
  });

  it("a failed merge's sentence is not cleared by a re-read of the same PR", async () => {
    const t = setup();
    t.actions.merge.mockResolvedValue({ kind: "failed", message: "nope" });
    await t.flow.onMerge(false);
    t.standing.value = { ...OPEN } as PrStanding;
    await nextTick();
    expect(t.flow.mergeError.value).toBe(tw("integration.mergeFailed", "nope"));
  });

  it("the merge passes whether checks are starting, read after the question (m6)", async () => {
    let starting = false;
    const answer = deferred<boolean>();
    const t = setup({ ask: vi.fn(() => answer.promise), checksStarting: () => starting });
    const merging = t.flow.onMerge(false);
    await settle();
    starting = true;
    answer.resolve(true);
    await merging;
    expect(t.actions.merge).toHaveBeenCalledWith(expect.objectContaining({ checksStarting: true }));
  });

  it("a merge the fresh read blocks says nothing more when the re-read standing shows the same block", async () => {
    const t = setup();
    t.actions.merge.mockResolvedValue({ kind: "blocked", block: { kind: "ci-running" } });
    (t.deps.refresh as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      t.standing.value = { ...OPEN, ci: { kind: "running", running: 1, passing: 0 } } as PrStanding;
    });
    await t.flow.onMerge(false);
    expect(t.flow.block.value).toEqual({ kind: "ci-running" });
    expect(t.flow.mergeError.value).toBe("");
  });

  it("a merge stopped on unpushed commits says to push first", async () => {
    const t = setup();
    t.actions.merge.mockResolvedValue({ kind: "stopped", reason: "unpushed" });
    await t.flow.onMerge(false);
    expect(t.flow.mergeError.value).toBe(tw("integration.block.unpushed"));
  });

  it("the mismatch names the target's branch, not its remote-tracking ref", () => {
    const t = setup();
    t.snap.value = { ...snapshot(), target: { ref: "origin/feat/x", source: "created-from" }, plan: { ref: "origin/feat/x", fetchRemote: "origin" } };
    expect(t.flow.mismatch.value).toEqual({ prBase: "main", target: "feat/x" });
  });
});

describe("useIntegrationFlow — push", () => {
  it("an agent working refuses; the refusal goes when the agent state changes", async () => {
    const t = setup();
    t.agent.value = "working";
    await t.flow.onPush(false);
    expect(t.actions.push).not.toHaveBeenCalled();
    expect(t.flow.pushRefused.value).toEqual({ kind: "agent-working" });
    t.agent.value = null;
    await nextTick();
    expect(t.flow.pushRefused.value).toBeNull();
  });

  it("a refusal for another operation goes when the operation is over", async () => {
    const t = setup();
    t.snap.value = snapshot({}, "rebase");
    await t.flow.onPush(false);
    expect(t.flow.pushRefused.value).toEqual({ kind: "operation", op: "rebase" });
    t.snap.value = snapshot();
    await nextTick();
    expect(t.flow.pushRefused.value).toBeNull();
  });

  it("nothing to push is a notice; a stop on divergence an error; both go when the push standing changes", async () => {
    const t = setup();
    t.snap.value = snapshot({ ahead: 1 });
    t.actions.push.mockResolvedValueOnce({ kind: "stopped", reason: "up-to-date" });
    await t.flow.onPush(false);
    expect(t.flow.publishNotice.value).toBe(tw("integration.stopped.upToDate"));
    t.actions.push.mockResolvedValueOnce({ kind: "stopped", reason: "diverged" });
    await t.flow.onPush(false);
    expect(t.flow.publishNotice.value).toBe("");
    expect(t.flow.publishError.value).toBe(tw("integration.stopped.diverged"));
    t.snap.value = snapshot({ ahead: 1, behind: 2 });
    await nextTick();
    expect(t.flow.publishError.value).toBe("");
  });

  it("uncommitted changes do not refuse a push: it runs", async () => {
    const t = setup();
    t.snap.value = snapshot({ ahead: 1, unstaged: [{ path: "a", status: "modified" }], staged: [{ path: "b", status: "added" }] } as never);
    await t.flow.onPush(false);
    expect(t.flow.pushRefused.value).toBeNull();
    expect(t.actions.push).toHaveBeenCalledTimes(1);
  });

  it("a first push stopped on another push remote says to push from a terminal", async () => {
    const t = setup();
    t.snap.value = snapshot({ remote: null, remoteBranchExists: false, ahead: 1 });
    t.actions.push.mockResolvedValueOnce({ kind: "stopped", reason: "push-remote" });
    await t.flow.onPush(false);
    expect(t.flow.publishError.value).toBe(tw("integration.stopped.pushRemote"));
  });

  it("a disposed action says nothing and refreshes nothing", async () => {
    const t = setup();
    t.actions.push.mockResolvedValue({ kind: "failed", message: "closed" });
    await t.flow.onPush(false);
    expect(t.flow.publishError.value).toBe("");
    expect(t.deps.refresh).not.toHaveBeenCalled();
  });
});

describe("useIntegrationFlow — the form", () => {
  const formSetup = (over: Partial<IntegrationFlowDeps> = {}) => {
    const t = setup(over);
    t.standing.value = { kind: "none", previous: null };
    return t;
  };

  it("prefilled from the branch's commits with the label as title", async () => {
    const t = formSetup();
    await settle();
    expect(t.deps.readSubjects).toHaveBeenCalledWith("/task", "origin/main");
    expect(t.flow.form.value).toEqual(expect.objectContaining({ title: "Task label", body: "- one\n- two", edited: false }));
  });

  it("a text typed or generated counts as being written; the prefill, an emptied form and one whose PR is open do not", async () => {
    const t = formSetup();
    await settle();
    expect(t.flow.writing.value).toBe(false);
    t.flow.setForm({ draft: true });
    expect(t.flow.writing.value).toBe(false);
    t.flow.setForm({ body: "why" });
    expect(t.flow.writing.value).toBe(true);
    t.standing.value = OPEN;
    expect(t.flow.writing.value).toBe(false);
    t.standing.value = { ...OPEN, state: "closed" } as PrStanding;
    expect(t.flow.writing.value).toBe(true);
    t.flow.setForm({ title: " ", body: "" });
    expect(t.flow.writing.value).toBe(false);
  });

  it("once the pull request is created, nothing is being written", async () => {
    const t = formSetup();
    await settle();
    t.flow.setForm({ title: "Mine" });
    expect(t.flow.writing.value).toBe(true);
    await t.flow.onCreate();
    expect(t.actions.createPr).toHaveBeenCalled();
    expect(t.flow.writing.value).toBe(false);
  });

  it("an unreadable log gives the label and an empty body", async () => {
    const t = formSetup({ readSubjects: vi.fn(async () => Promise.reject(new Error("bad"))) });
    await settle();
    expect(t.flow.form.value).toEqual(expect.objectContaining({ title: "Task label", body: "" }));
  });

  it("an older read answering last does not overwrite the newer one", async () => {
    const slow = deferred<string[]>();
    const reads = [slow.promise, Promise.resolve(["new"])];
    const t = setup({ readSubjects: vi.fn(() => reads.shift()!) });
    t.standing.value = { kind: "none", previous: null };
    await nextTick();
    t.snap.value = { ...snapshot(), standing: { ...snapshot().standing!, headOid: "h2" } };
    await settle();
    slow.resolve(["old"]);
    await settle();
    expect(t.flow.form.value.title).toBe("new");
  });

  it("a label arriving later prefills again, unless the user typed", async () => {
    const t = formSetup();
    await settle();
    t.label.value = "Better label";
    await settle();
    expect(t.flow.form.value.title).toBe("Better label");
    t.flow.setForm({ body: "mine" });
    t.label.value = "Third";
    await settle();
    expect(t.flow.form.value).toEqual(expect.objectContaining({ title: "Better label", body: "mine", edited: true }));
  });

  it("the draft box does not count as typing", async () => {
    const t = formSetup();
    await settle();
    t.flow.setForm({ draft: true });
    expect(t.flow.form.value).toEqual(expect.objectContaining({ draft: true, edited: false }));
  });

  it("Generate fills title and body; over an edited form it asks first", async () => {
    const t = formSetup();
    await settle();
    await t.flow.onGenerate();
    expect(t.deps.ask).not.toHaveBeenCalled();
    // Read in the repository (worktrees share its refs): its AI template and language apply.
    expect(t.deps.generate).toHaveBeenCalledWith("/repo", "feat", "origin/main");
    expect(t.flow.form.value).toEqual(expect.objectContaining({ title: "Gen title", body: "Gen body", edited: true }));
    await t.flow.onGenerate();
    expect(t.deps.ask).toHaveBeenCalledTimes(1);
  });

  it("typed: the user's words, not the prefill nor what Generate wrote", async () => {
    const t = setup({ standing: shallowRef<PrStanding>({ kind: "none" } as never) });
    await settle();
    expect(t.flow.typed.value).toBe(false);
    await t.flow.onGenerate();
    expect([t.flow.form.value.title, t.flow.writing.value, t.flow.typed.value]).toEqual(["Gen title", true, false]);
    t.flow.setForm({ body: "Gen body, mine" });
    expect(t.flow.typed.value).toBe(true);
    t.flow.setForm({ body: "Gen body" });
    expect(t.flow.typed.value).toBe(false);
  });

  it("text typed while Generate runs is kept", async () => {
    const answer = deferred<{ title: string; body: string }>();
    const t = formSetup({ generate: vi.fn(() => answer.promise) });
    await settle();
    const generating = t.flow.onGenerate();
    t.flow.setForm({ body: "typed meanwhile" });
    answer.resolve({ title: "Gen", body: "Gen body" });
    await generating;
    expect(t.flow.form.value.body).toBe("typed meanwhile");
  });

  it("Open the PR sends the form against the target's branch, then clears it", async () => {
    const t = formSetup();
    await settle();
    t.flow.setForm({ title: "  My PR  ", draft: true });
    await t.flow.onCreate();
    expect(t.actions.createPr).toHaveBeenCalledWith({ title: "My PR", body: "- one\n- two", base: "main", draft: true, branch: "feat" });
    expect(t.flow.form.value).toEqual(expect.objectContaining({ edited: false, draft: false }));
  });
});

describe("useIntegrationFlow — checks expected after an action that starts CI (D1)", () => {
  it("a PR opened: checks expected before the standings are read again", async () => {
    const order: string[] = [];
    const t = setup({ expectChecks: vi.fn(() => void order.push("expect")), refresh: vi.fn(async () => void order.push("refresh")) });
    t.standing.value = { kind: "none", previous: null };
    await settle();
    t.flow.setForm({ title: "T" });
    await t.flow.onCreate();
    expect(order).toEqual(["expect", "refresh"]);
  });

  it("marked ready, or pushed: checks expected", async () => {
    const t = setup();
    t.standing.value = { ...OPEN, state: "draft" } as PrStanding;
    await t.flow.onReady();
    expect(t.deps.expectChecks).toHaveBeenCalledTimes(1);
    t.snap.value = snapshot({ ahead: 1 });
    await t.flow.onPush(false);
    expect(t.deps.expectChecks).toHaveBeenCalledTimes(2);
  });

  it("an action that failed or stopped expects nothing", async () => {
    const t = setup();
    t.standing.value = { ...OPEN, state: "draft" } as PrStanding;
    t.actions.ready.mockResolvedValue({ kind: "failed", message: "x" });
    await t.flow.onReady();
    t.actions.push.mockResolvedValue({ kind: "stopped", reason: "diverged" });
    await t.flow.onPush(false);
    expect(t.deps.expectChecks).not.toHaveBeenCalled();
  });
});

describe("useIntegrationFlow — the pane's PR view is told of a successful action", () => {
  it("push, open and ready tell it once each, after the standings are read again", async () => {
    const order: string[] = [];
    const t = setup({ prChanged: vi.fn(() => void order.push("changed")), refresh: vi.fn(async () => void order.push("refresh")) });
    t.standing.value = { ...OPEN, state: "draft" } as PrStanding;
    await t.flow.onReady();
    expect(order).toEqual(["refresh", "changed"]);
    t.snap.value = snapshot({ ahead: 1 });
    await t.flow.onPush(false);
    expect(t.deps.prChanged).toHaveBeenCalledTimes(2);
  });

  it("a PR opened tells it", async () => {
    const t = setup({ prChanged: vi.fn() });
    t.standing.value = { kind: "none", previous: null };
    await settle();
    t.flow.setForm({ title: "T" });
    await t.flow.onCreate();
    expect(t.deps.prChanged).toHaveBeenCalledTimes(1);
  });

  it("a merge tells it", async () => {
    const t = setup({ prChanged: vi.fn() });
    await t.flow.onMerge(false);
    expect(t.actions.merge).toHaveBeenCalled();
    expect(t.deps.prChanged).toHaveBeenCalledTimes(1);
  });

  it("a failed or stopped action tells nothing", async () => {
    const t = setup({ prChanged: vi.fn() });
    t.standing.value = { ...OPEN, state: "draft" } as PrStanding;
    t.actions.ready.mockResolvedValue({ kind: "failed", message: "x" });
    await t.flow.onReady();
    t.actions.push.mockResolvedValue({ kind: "stopped", reason: "diverged" });
    await t.flow.onPush(false);
    expect(t.deps.prChanged).not.toHaveBeenCalled();
  });
});
