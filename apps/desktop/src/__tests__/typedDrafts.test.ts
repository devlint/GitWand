// @vitest-environment jsdom
/**
 * Which typed texts quitting would lose. Each test types, then reads the one
 * count the quit report sends (`typedDrafts`).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, effectScope, h, nextTick, reactive, ref, type Component, type EffectScope } from "vue";

const be = vi.hoisted(() => ({
  gitCommit: vi.fn(async () => "abc"),
  ghIssueAddComment: vi.fn(async () => ({ id: 1 })),
}));
vi.mock("../utils/backend", async (actual) => ({
  ...(await actual<typeof import("../utils/backend")>()),
  gitCommit: be.gitCommit,
  ghIssueAddComment: be.ghIssueAddComment,
  gitStashList: async () => [],
  gitListTags: async () => [{ name: "v1", hash: "a", date: "2026-01-01", message: "First", isAnnotated: true }],
  gitRemoteInfo: async () => null,
  gitHookList: async () => [],
  gitHookReadPreCommit: async () => null,
  getGitShow: async () => [],
  getGitBranches: async () => [{ name: "main", isRemote: false, isCurrent: false, lastCommitDate: "" }],
  gitRepoState: async () => ({ state: "clean" }),
  gitExec: async () => ({ stdout: "abc\tabcdef\tfix\tann\tnow\n", stderr: "", exitCode: 0 }),
  readGitwandrc: async () => null,
}));
const ai = vi.hoisted(() => ({ pr: vi.fn() }));
vi.mock("../composables/usePrDescription", async (actual) => {
  const m = await actual<typeof import("../composables/usePrDescription")>();
  return { ...m, usePrDescription: () => ({ ...m.usePrDescription(), generate: ai.pr }) };
});
vi.mock("../composables/useAIProvider", async (actual) => {
  const m = await actual<typeof import("../composables/useAIProvider")>();
  return { ...m, useAIProvider: () => ({ ...m.useAIProvider(), isAvailable: { value: true } }) };
});
vi.mock("../composables/useStashMessage", async () => {
  const { ref } = await import("vue");
  return { useStashMessage: () => ({ isGenerating: ref(false), lastError: ref(null), generate: async () => "AI stash" }) };
});
vi.mock("../composables/useTagSuggestion", () => ({
  useTagSuggestion: () => ({ isGenerating: { value: false }, suggest: async () => ({ name: "v2", message: "AI tag" }) }),
}));
vi.mock("../utils/backend-runs", () => ({
  runAgentInfo: async () => ({ installed: true, supported: true, login: "subscription", platformRefused: false }),
  runStart: vi.fn(),
  runSend: vi.fn(async () => {}),
  runStop: vi.fn(),
}));

import { typedDrafts } from "../utils/unsavedWork";
import { COMMIT_SIGNATURE, isTypedMessage } from "../utils/commitSignature";
import { t } from "../composables/useI18n";
import { useGitRepo } from "../composables/useGitRepo";
import { useCreateIssue } from "../composables/useCreateIssue";
import { useCommitActions } from "../composables/useCommitActions";
import { useIssuePanel } from "../composables/useIssuePanel";
import { PR_PANEL_KEY, usePrPanel } from "../composables/usePrPanel";
import { usePrDescription } from "../composables/usePrDescription";
import { getAiExtraContext, setAiExtraContext, useAiExtraContext } from "../composables/useAiExtraContext";
import { getReleaseNotesDraft, setReleaseNotes } from "../composables/releaseNotesState";
import { forgetTaskDraft, resetTaskCommitDrafts, setTaskDraftMessage, useTaskCommit } from "../workspace/useTaskCommit";
import type { TerminalTab } from "../composables/useTerminalSessions";

let scope: EffectScope;
let unmounts: (() => void)[] = [];
const flush = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
};
beforeEach(() => {
  localStorage.clear();
  scope = effectScope();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  scope.stop();
  for (const u of unmounts) u();
  unmounts = [];
  document.body.innerHTML = "";
  resetTaskCommitDrafts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(typedDrafts()).toBe(0);
});

async function mount(component: Component, props: Record<string, unknown> = {}, provided: Record<symbol, unknown> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const state = reactive({ ...props });
  const app = createApp({ render: () => h(component, state) });
  app.directive("tooltip", {});
  for (const key of Object.getOwnPropertySymbols(provided)) app.provide(key, provided[key]);
  app.mount(host);
  let gone = false;
  const unmount = () => { if (!gone) app.unmount(); gone = true; };
  unmounts.push(unmount);
  await flush();
  return { state, unmount };
}
const $ = <T extends HTMLElement>(sel: string, at = 0) => document.querySelectorAll<T>(sel)[at];
const button = (text: string | RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (typeof text === "string" ? b.textContent?.trim() === text : text.test(b.textContent ?? "")))!;
async function type(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}
async function click(el: HTMLElement) {
  el.click();
  await flush();
}

describe("a commit message", () => {
  const templates = [{ id: "1", name: "fix", subject: "fix: ${cursor}", body: "Why:" }];
  it.each([
    ["", "", false],
    [" ", " \n", false],
    ["", COMMIT_SIGNATURE, false],
    ["", `\n${COMMIT_SIGNATURE}\n`, false],
    ["feat: ", COMMIT_SIGNATURE, false],
    ["fix: ", "Why:", false],
    ["fix: ", `Why:\n\n${COMMIT_SIGNATURE}`, false],
    ["fix: x", "Why:", true],
    ["fix: ", "Why: this", true],
    ["a", COMMIT_SIGNATURE, true],
    ["", `Because\n\n${COMMIT_SIGNATURE}`, true],
  ])("%j + %j counts: %s", (summary, description, typed) => {
    expect(isTypedMessage(summary, description, templates)).toBe(typed);
  });

  it("classic: typed counts, the signature alone does not", () => {
    const repo = scope.run(() => useGitRepo())!;
    expect(typedDrafts()).toBe(0);
    repo.commitSummary.value = "wip";
    expect(typedDrafts()).toBe(1);
    repo.commitSummary.value = "";
    repo.commitDescription.value = "";
    expect(typedDrafts()).toBe(0);
  });

  it("workspace: one per task, until it is committed; it outlives its panel", async () => {
    const deps = { refresh: () => {}, confirm: async () => true, onError: () => {} };
    const a = scope.run(() => useTaskCommit(ref("/a"), deps))!;
    const b = scope.run(() => useTaskCommit(ref("/b"), deps))!;
    expect([a.description.value, typedDrafts()]).toEqual([COMMIT_SIGNATURE, 0]);
    a.summary.value = "one";
    b.description.value = "two";
    scope.stop();
    expect(typedDrafts()).toBe(2);
    await a.commit("");
    expect(typedDrafts()).toBe(1);
    be.gitCommit.mockRejectedValueOnce(new Error("hook"));
    b.summary.value = "again";
    await b.commit("");
    expect(typedDrafts()).toBe(1);
    // Its worktree was removed: there is nothing left to commit.
    forgetTaskDraft("/b");
    expect(typedDrafts()).toBe(0);
  });
});

describe("what the AI wrote", () => {
  it("a commit message, classic: untouched does not count, edited does; the user's own words translated do", () => {
    const repo = scope.run(() => useGitRepo())!;
    repo.setGeneratedMessage("feat: x", `Body\n\n${COMMIT_SIGNATURE}`);
    expect([repo.commitSummary.value, typedDrafts()]).toEqual(["feat: x", 0]);
    repo.commitSummary.value = "feat: x and y";
    expect(typedDrafts()).toBe(1);
    repo.setGeneratedMessage("fonction : x et y", "", true);
    expect(typedDrafts()).toBe(1);
    repo.setGeneratedMessage("feat: x", "");
    repo.setGeneratedMessage("fonction : x", "", true);
    expect(typedDrafts()).toBe(0);
  });

  it("a commit message, workspace", () => {
    const a = scope.run(() => useTaskCommit(ref("/a"), { refresh: () => {}, confirm: async () => true, onError: () => {} }))!;
    setTaskDraftMessage("/a", "feat: x", `Body\n\n${COMMIT_SIGNATURE}`);
    expect(typedDrafts()).toBe(0);
    a.description.value = "Body, mine";
    expect(typedDrafts()).toBe(1);
  });

  it("the message of a stash", async () => {
    const { default: Stash } = await import("../components/StashManager.vue");
    await mount(Stash, { cwd: "/r" });
    await click($(".sm-new-btn") ?? button(/stash/i));
    await click($(".sm-btn--ai"));
    expect($<HTMLInputElement>("input[type=text]").value).toBe("AI stash");
    expect(typedDrafts()).toBe(0);
    await type($("input[type=text]"), "AI stash, mine");
    expect(typedDrafts()).toBe(1);
  });

  it("the message of a tag", async () => {
    const no = async () => {};
    const actions = scope.run(() => useCommitActions({
      repoFolderPath: ref("/r"), repoError: ref(null), loadBranches: no, repoRefresh: no, cherryPick: no,
      deleteBranch: no, deleteRemoteBranch: no, deleteTag: no, deleteRemoteTag: no,
    } as never))!;
    actions.handleTagCommit({ hash: "abc" } as never);
    await actions.suggestTagWithAI();
    expect([actions.commitActionModal.value.tagMessage, typedDrafts()]).toEqual(["AI tag", 0]);
    actions.commitActionModal.value.tagMessage = "Mine";
    expect(typedDrafts()).toBe(1);
  });
});

describe("texts kept by a store", () => {
  it("an issue: what was written over its prefill, while the form is open", async () => {
    const issue = scope.run(() =>
      useCreateIssue({ cwd: ref("/r"), provider: ref(null), onCreated: () => {}, commitOnOrigin: async () => false }),
    )!;
    await issue.open({ title: "fix: x", body: "Commit" });
    expect(typedDrafts()).toBe(0);
    issue.body.value = "Commit \n";
    issue.labels.value = ["bug"];
    expect(typedDrafts()).toBe(0);
    issue.body.value = "Commit, and more";
    issue.title.value = "other";
    expect(typedDrafts()).toBe(1);
    issue.close();
    expect(typedDrafts()).toBe(0);
  });

  it("an issue comment, until it is sent; a failure keeps it", async () => {
    const panel = scope.run(() => useIssuePanel(ref("/r")))!;
    panel.selectedNumber.value = 7;
    panel.newComment.value = "hello";
    expect(typedDrafts()).toBe(1);
    be.ghIssueAddComment.mockRejectedValueOnce(new Error("offline"));
    await panel.addComment();
    expect(typedDrafts()).toBe(1);
    await panel.addComment();
    expect(typedDrafts()).toBe(0);
  });

  it("a pull request in the classic interface, its form closed too; not its suggested title or template", () => {
    const p = scope.run(() => usePrPanel(ref("")))!;
    p.newPrPrefill.value = { title: "Feat: x", body: "## Why" };
    p.newPrTitle.value = "Feat: x";
    p.newPrBody.value = "## Why";
    expect(typedDrafts()).toBe(0);
    p.newPrBody.value = "## Why\nBecause";
    p.showCreateForm.value = false;
    expect(typedDrafts()).toBe(1);
    p.newPrBody.value = p.newPrTitle.value = "";
  });

  it("a pull request: opening its form and applying a template are not typing", async () => {
    const { default: Create } = await import("../components/PrCreateView.vue");
    const p = scope.run(() => usePrPanel(ref("")))!;
    await mount(Create, { currentBranch: "feat/new-thing", branches: [], cwd: "" }, { [PR_PANEL_KEY as symbol]: p });
    expect(p.newPrTitle.value).toBe("Feat: new thing");
    const template = button(t("pr.create.templateFeat"));
    await click(template);
    expect(p.newPrBody.value).toBe(t("pr.create.templateFeatBody"));
    expect(typedDrafts()).toBe(0);
    await type($("textarea"), "Because");
    expect(typedDrafts()).toBe(1);
  });

  it("a pull request: what the AI wrote does not count until edited; created, its context for the AI goes", async () => {
    const { default: Create } = await import("../components/PrCreateView.vue");
    const p = scope.run(() => usePrPanel(ref("/r")))!;
    ai.pr.mockResolvedValue({ title: "AI title", body: "AI body" });
    vi.stubGlobal("confirm", () => true);
    await mount(Create, { currentBranch: "feat/x", branches: [{ name: "feat/x", isRemote: false, upstream: "origin/feat/x" }], cwd: "/r" }, { [PR_PANEL_KEY as symbol]: p });
    await click($(".pcv-ai-btn"));
    expect([p.newPrTitle.value, p.newPrBody.value, typedDrafts()]).toEqual(["AI title", "AI body", 0]);
    await type($("textarea"), "AI body, mine");
    expect(typedDrafts()).toBe(1);
    setAiExtraContext("pr-create", "/r", "closes #12");
    p.newPrBase.value = "main";
    const createPr = vi.fn(async () => false);
    p.createPr = createPr as never;
    const submit = () => $("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    submit();
    await flush();
    expect([createPr.mock.calls.length, getAiExtraContext("pr-create", "/r")]).toEqual([1, "closes #12"]);
    createPr.mockResolvedValue(true);
    submit();
    await flush();
    expect(getAiExtraContext("pr-create", "/r")).toBe("");
  });

  it("review comments do not: usePrCache keeps them on disk", () => {
    const p = scope.run(() => usePrPanel(ref("/r")))!;
    p.selectedPr.value = { number: 1 } as never;
    p.handleAddToReview({ path: "a", line: 1, side: "RIGHT", body: "nit" });
    expect(p.draftReviewComments.value).toHaveLength(1);
    expect(typedDrafts()).toBe(0);
  });

  it("context for an AI prompt, until a prompt has used it", () => {
    const ctx = useAiExtraContext(() => "pr-create", () => "/r");
    ctx.setContext("closes #12");
    expect(ctx.context.value).toBe("closes #12");
    expect(typedDrafts()).toBe(1);
    expect(getAiExtraContext("pr-create", "/r")).toBe("closes #12");
    expect([ctx.context.value, typedDrafts()]).toEqual(["closes #12", 0]);
    ctx.setContext("other");
    expect(typedDrafts()).toBe(1);
    setAiExtraContext("pr-create", "/r", "");
    expect(typedDrafts()).toBe(0);
  });

  it("release notes: edited, not as generated", () => {
    setReleaseNotes("/r", "## v1");
    expect(typedDrafts()).toBe(0);
    getReleaseNotesDraft("/r").markdown = "## v1\n- mine";
    expect(typedDrafts()).toBe(1);
    // Copied out: kept elsewhere.
    setReleaseNotes("/r", "## v1\n- mine");
    expect(typedDrafts()).toBe(0);
  });

  it("an AI description of a pull request: edited, not as generated", () => {
    const d = usePrDescription();
    d.offerUpdate("/r", 3, "generated");
    expect(typedDrafts()).toBe(0);
    d.setPendingBody("/r", 3, "generated, edited");
    expect(typedDrafts()).toBe(1);
    d.clearPendingUpdate("/r", 3);
    expect(typedDrafts()).toBe(0);
  });
});

describe("texts of a form, until it closes", () => {
  const task = { repoPath: "/r", path: "/r", branch: "x", head: "abc", isMain: false, isLocked: false, error: null, id: "1", name: null, owned: true, dismissedPr: null };

  it("the instruction of a run, not the one its Action came with", async () => {
    const { default: Form } = await import("../workspace/RunLaunchForm.vue");
    const blank = await mount(Form, { task });
    expect(typedDrafts()).toBe(0);
    await type($("textarea"), "Do it");
    expect(typedDrafts()).toBe(1);
    blank.unmount();
    expect(typedDrafts()).toBe(0);
    const preset = { name: "Tidy", source: "personal", prompt: "Tidy up", agent: "claude", level: "read" };
    await mount(Form, { task, preset });
    expect($<HTMLTextAreaElement>("textarea").value).toBe("Tidy up");
    expect(typedDrafts()).toBe(0);
  });

  it("a personal Action being edited", async () => {
    const { default: Dialog } = await import("../workspace/ActionEditDialog.vue");
    const action = { id: "a", name: "Tidy", instruction: "Tidy", agent: "claude", level: "read", maxTurns: null, maxBudgetUsd: null, startWithoutAsking: false };
    await mount(Dialog, { action, others: [] });
    expect(typedDrafts()).toBe(0);
    await type($("textarea"), "Tidy more");
    expect(typedDrafts()).toBe(1);
  });

  it("the follow-up of a run, until the run ends", async () => {
    const { default: View } = await import("../workspace/RunView.vue");
    const tab = reactive({
      id: 1, sessionId: 501, title: "run", titleManual: false, alive: true, exitCode: null, type: "run", hasUnread: false,
      cwd: "/r", readOnly: true, status: "yourTurn", statusSource: "run", statusSince: 1, agentSeen: "claude", hooked: false,
    }) as unknown as TerminalTab;
    await mount(View, { scope: "/r", tab, shown: true });
    await type($("textarea"), "and the tests");
    expect(typedDrafts()).toBe(1);
    tab.alive = false;
    expect(typedDrafts()).toBe(0);
  });

  it("the reason of a refusal", async () => {
    const { default: Card } = await import("../workspace/PermissionCard.vue");
    const request = { requestId: "1".repeat(32), sessionId: 3, toolName: "Bash", summary: { text: "rm", detail: null, lineCount: null, truncated: false }, receivedAt: 1, scope: "/r", tabId: 7 };
    const card = await mount(Card, { request, agentName: "Claude" });
    await click($("button"));
    await type($("input"), "not this one");
    expect(typedDrafts()).toBe(1);
    card.state.stale = true;
    await nextTick();
    expect(typedDrafts()).toBe(0);
  });

  it("the reply to a review comment, and its edit", async () => {
    const { default: Thread } = await import("../components/PrCommentThread.vue");
    const comment = { id: 1, author: "ann", body: "Nit", created_at: "2026-01-01T00:00:00Z", line: 1, start_line: null };
    await mount(Thread, { comments: [comment], currentUser: "ann", autoFocus: true, canEdit: true });
    await click($(".pct-action-btn"));
    expect(typedDrafts()).toBe(0);
    await type($("textarea", 0), "Nit, really");
    await type($("textarea", 1), "Done");
    expect(typedDrafts()).toBe(2);
    await click($(".pct-submit-btn", 0));
    await click($(".pct-submit-btn", 0));
    expect(typedDrafts()).toBe(0);
  });

  it("a comment and a suggestion on a line of a pull request", async () => {
    const { default: Diff } = await import("../components/PrInlineDiff.vue");
    const diff = { path: "a.ts", hunks: [{ header: "@@ -1 +1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [{ type: "context", content: "old", oldLineNo: 1, newLineNo: 1 }] }] };
    const view = await mount(Diff, { diff, filePath: "a.ts", comments: [] });
    await click($(".pid-suggest-btn"));
    expect(typedDrafts()).toBe(0);
    // Indentation is part of a line.
    await type($("textarea"), "  old");
    expect(typedDrafts()).toBe(1);
    await click($(".pid-cancel-btn"));
    expect(typedDrafts()).toBe(0);
    await click($(".pid-lno--clickable"));
    await type($("textarea"), "Why?");
    expect(typedDrafts()).toBe(1);
    (view.state as Record<string, unknown>).filePath = "b.ts";
    await flush();
    expect(typedDrafts()).toBe(0);
  });

  it("the summary of a review", async () => {
    const { default: Modal } = await import("../components/PrReviewModal.vue");
    await mount(Modal, { prNumber: 1, draftComments: [] });
    await type($("textarea"), "Looks good");
    expect(typedDrafts()).toBe(1);
  });

  it("the message of a commit being amended, not as it was", async () => {
    const { default: Overlay } = await import("../components/EditCommitOverlay.vue");
    await mount(Overlay, { entry: { hash: "abc", message: "fix", body: "Why" } });
    expect(typedDrafts()).toBe(0);
    await type($("textarea", 1), "Why not");
    expect(typedDrafts()).toBe(1);
  });

  it("the message of a stash, until its box closes", async () => {
    const { default: Stash } = await import("../components/StashManager.vue");
    await mount(Stash, { cwd: "/r" });
    await click($(".sm-new-btn") ?? button(/stash/i));
    await type($("input[type=text]"), "before the rebase");
    expect(typedDrafts()).toBe(1);
  });

  it("the message of a tag being moved, not as it was", async () => {
    const { default: Tags } = await import("../components/TagsPanel.vue");
    await mount(Tags, { cwd: "/r" });
    for (const b of document.querySelectorAll<HTMLButtonElement>("button")) if (!$("textarea")) await click(b);
    expect($<HTMLTextAreaElement>("textarea").value).toBe("First");
    expect(typedDrafts()).toBe(0);
    await type($("textarea"), "First, again");
    expect(typedDrafts()).toBe(1);
  });

  it("the messages of a commit being split", async () => {
    const { useSplitCommit } = await import("../composables/useSplitCommit");
    const { default: Split } = await import("../components/SplitCommitModal.vue");
    await useSplitCommit().openFor("/r", { hash: "abc", message: "both" });
    await mount(Split);
    expect(typedDrafts()).toBe(0);
    await type($("textarea"), "first half");
    expect(typedDrafts()).toBe(1);
    useSplitCommit().cancel();
  });

  it("a message rewritten in a rebase not started, while written and once confirmed", async () => {
    const { default: Rebase } = await import("../components/RebaseEditor.vue");
    await mount(Rebase, { cwd: "/r", currentBranch: "x" });
    await click($(".rb-base-item"));
    await click($(".rb-action-badge"));
    await click([...document.querySelectorAll<HTMLElement>(".rb-action-menu-item")].find((e) => /reword/.test(e.textContent!))!);
    expect(typedDrafts()).toBe(0);
    await type($(".rb-reword-input"), "fix: it");
    expect(typedDrafts()).toBe(1);
    await click($(".rb-reword-ok"));
    expect(typedDrafts()).toBe(1);
    // Another action: the message will not be used.
    await click($(".rb-action-badge"));
    await click([...document.querySelectorAll<HTMLElement>(".rb-action-menu-item")].find((e) => /pick/.test(e.textContent!))!);
    expect(typedDrafts()).toBe(0);
  });

  it("templates being written in Settings", async () => {
    const { default: Settings } = await import("../components/SettingsPanel.vue");
    const git = await mount(Settings, { cwd: "/r", initialTab: "git" });
    for (const b of document.querySelectorAll<HTMLButtonElement>(".sp-group__action")) if (!$("textarea")) await click(b);
    expect(typedDrafts()).toBe(0);
    await type($("textarea"), "Why:");
    expect(typedDrafts()).toBe(1);
    git.unmount();
    await mount(Settings, { cwd: "/r", initialTab: "aiTemplates" });
    await click($(".sp-ait-add"));
    expect(typedDrafts()).toBe(0);
    await type($(".sp-ait-prompt") as HTMLTextAreaElement, "You write");
    expect(typedDrafts()).toBe(1);
  });

  it("an address or a package to install as an MCP server, not a search", async () => {
    const { default: Mcp } = await import("../components/SettingsMcpTab.vue");
    await mount(Mcp, { cwd: "/r" });
    for (const [text, counts] of [
      ["two words", 0],
      ["github", 0],
      ["@scope", 0],
      ["@scope/", 0],
      ["https://example.org/mcp", 1],
      ["@scope/name", 1],
      ["a/b", 1],
    ] as const) {
      await type($(".sm-search"), text);
      expect(typedDrafts(), text).toBe(counts);
    }
  });

  it("a hook's script, and an automation", async () => {
    const { default: Hooks } = await import("../components/HooksPanel.vue");
    const hooks = await mount(Hooks, { cwd: "/r" });
    await click(button(/new hook/i));
    await type($("textarea"), "#!/bin/sh");
    expect(typedDrafts()).toBe(1);
    hooks.unmount();
    const { default: Automations } = await import("../components/AutomationsPanel.vue");
    await mount(Automations);
    await click(button(/add|new/i));
    await type($(".aup-form-input", 2), "pnpm lint --fix");
    expect(typedDrafts()).toBe(1);
  });

  it("context being written for an AI prompt", async () => {
    const { default: Ctx } = await import("../components/AiContextButton.vue");
    await mount(Ctx, { scope: "s", cwd: "/r" });
    await click($(".aic-btn"));
    await type($("textarea"), "skip refactors");
    expect(typedDrafts()).toBe(1);
  });
});

/**
 * A new text area is counted, or listed here with what keeps its text. One-line
 * fields (names, paths, addresses, filters) are read by eye. A code editor is
 * a text area too.
 */
describe("every text area", () => {
  const KEPT_ELSEWHERE: Record<string, string> = {
    "components/PrCreateView.vue": "usePrPanel",
    "components/CreateIssueModal.vue": "useCreateIssue",
    "components/IssueDetailView.vue": "useIssuePanel",
    "components/RepoSidebar.vue": "useGitRepo",
    "components/ReleaseNotesModal.vue": "releaseNotesState",
    "workspace/TaskCommitPanel.vue": "useTaskCommit",
    "workspace/IntegrationPublish.vue": "useIntegrationFlow, as `prText`",
    "components/PullRequestPanel.vue": "mounted nowhere",
    "components/MergeEditor.vue": "`typed`, read as `merge` (App.vue) or `files` (IntegrationMode)",
  };
  const src = join(__dirname, "..");
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".vue"));

  it("tells the quit report", () => {
    const silent = files
      .map((f) => [relative(src, join(src, f)).replaceAll("\\", "/"), readFileSync(join(src, f), "utf-8")] as const)
      .filter(([, text]) => /<(textarea|CodeEditor)\b/.test(text) && !text.includes("useTypedDraft("))
      .map(([f]) => f);
    expect(silent.sort()).toEqual(Object.keys(KEPT_ELSEWHERE).sort());
  });
});
