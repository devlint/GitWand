// @vitest-environment jsdom
/**
 * TaskCommitPanel — the Files-mode commit section wired to the shared commit
 * pipeline. `utils/backend` is replaced as in FilesMode.test.ts (the git
 * commands are the existing ones, covered by the Rust and parity tests); the
 * pipeline, the secrets scanner and Commit Review run for real on top of it.
 * The AI message composable is a stand-in (no provider in tests).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import en from "../../locales/en";
import type { RepoFileEntry } from "../../composables/useGitRepo";
import type { ReviewFinding } from "../../composables/usePrPreReview";
import type { CommitReviewResult } from "../../composables/useCommitReview";
import { COMMIT_SIGNATURE } from "../../utils/commitSignature";

const hoisted = vi.hoisted(() => ({
  secrets: [] as unknown[],
  review: null as unknown,
  ai: null as unknown as {
    isGenerating: { value: boolean };
    generatingCwd: { value: string | null };
    lastError: { value: string | null };
    generate: (cwd: string, o: unknown) => Promise<string>;
  },
}));

vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  isTauri: () => false,
  gitStage: vi.fn(async () => {}),
  gitUnstage: vi.fn(async () => {}),
  gitDiscard: vi.fn(async () => null),
  gitCommit: vi.fn(async () => "abc123"),
  gitCommitterIdent: vi.fn(async () => ({ name: "Jo", email: "jo@work" })),
  gitExec: vi.fn(async (_cwd: string, args: string[]) => ({
    exitCode: 0,
    stdout: args[0] === "rev-parse" ? "h1\n" : "",
    stderr: "",
  })),
  scanSecrets: vi.fn(async () => hoisted.secrets),
  readGitwandrc: vi.fn(async () => ""),
  writeGitwandrc: vi.fn(async () => {}),
}));
vi.mock("../../composables/useIdentity", () => ({
  commitIdentityFor: () => null,
}));
vi.mock("../../composables/useCommitReview", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../composables/useCommitReview")>();
  return {
    ...real,
    useCommitReview: () => {
      const r = real.useCommitReview();
      hoisted.review = r;
      return r;
    },
  };
});
vi.mock("../../composables/useCommitMessage", async () => {
  const { ref } = await import("vue");
  hoisted.ai = {
    isGenerating: ref(false),
    generatingCwd: ref<string | null>(null),
    lastError: ref<string | null>(null),
    generate: vi.fn(async () => "feat: generated\n\nThe body."),
  };
  return { useCommitMessage: () => hoisted.ai };
});

import TaskCommitPanel from "../TaskCommitPanel.vue";
import { gitCommit, gitCommitterIdent, gitDiscard, gitExec, gitStage, gitUnstage, readGitwandrc, scanSecrets } from "../../utils/backend";
import { useLogs } from "../../composables/useLogs";
import { resetTaskCommitDrafts } from "../useTaskCommit";
import { useSettings } from "../../composables/useSettings";
import { tw, twCount } from "../../utils/workspaceStrings";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";
import { AGENT_SEND_KEY, type AgentSend, type SendOutcome } from "../agentSend";
import { secretsFixText } from "../agentWorkText";
import { buildReviewFixPrompt } from "../../utils/reviewFixPrompt";
import type { SecretFinding } from "@gitwand/core";

const TASK = "/task";

let app: App | null = null;
let host: HTMLElement;
let asked: Array<{ title: string; message: string }> = [];
let answers: boolean[] = [];
let events: { refresh: number; open: string[] };
let hostProps: { entries: RepoFileEntry[]; agentWorking: boolean };

const e = (path: string, section: RepoFileEntry["section"], status: RepoFileEntry["status"] = "modified"): RepoFileEntry => ({
  path,
  section,
  status,
});

async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r, 1));
  }
}

async function mount(entries: RepoFileEntry[], agentWorking = false, agentSend: AgentSend | null = null) {
  hostProps = reactive({ entries, agentWorking }) as typeof hostProps;
  events = { refresh: 0, open: [] };
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(TaskCommitPanel, {
          collapsed: false,
          taskPath: TASK,
          entries: hostProps.entries,
          agentWorking: hostProps.agentWorking,
          onRefresh: () => events.refresh++,
          "onOpen-file": (p: string) => events.open.push(p),
        }),
    }),
  );
  app.provide("askConfirm", async (o: { title: string; message: string }) => {
    asked.push(o);
    return answers.length ? answers.shift()! : true;
  });
  if (agentSend) app.provide(AGENT_SEND_KEY, agentSend);
  // The tooltip's text, readable as `data-tip`.
  const tip = (el: HTMLElement, b: { value: unknown }) => void (el.dataset.tip = String(b.value));
  app.directive("tooltip", { mounted: tip, updated: tip });
  app.mount(host);
  await settle();
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const btn = (action: string, root: ParentNode = host) => root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
const commitBtn = () => btn("commit")!;
const summary = () => q<HTMLInputElement>(".tcp__summary")!;
const description = () => q<HTMLTextAreaElement>(".tcp__description")!;
async function type(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  el.value = text;
  el.dispatchEvent(new Event("input"));
  await settle(2);
}
/** An element of a lazy modal: its chunk loads on first open. */
function lazyEl(sel: string): Promise<HTMLButtonElement> {
  return vi.waitFor(
    () => {
      const el = document.querySelector<HTMLButtonElement>(sel);
      if (!el) throw new Error(`${sel} not rendered yet`);
      return el;
    },
    { timeout: 5000 },
  );
}
function commitMessage(): string {
  return vi.mocked(gitCommit).mock.calls[0]?.[1] as string;
}

const { settings } = useSettings();

beforeEach(() => {
  localStorage.clear();
  resetTaskCommitDrafts();
  settings.value.commitReviewEnabled = false;
  settings.value.secretsScannerEnabled = true;
  settings.value.commitSignature = false;
  hoisted.secrets = [];
  asked = [];
  answers = [];
  vi.mocked(gitCommit).mockClear();
  vi.mocked(gitStage).mockClear();
  vi.mocked(gitUnstage).mockClear();
  vi.mocked(gitDiscard).mockClear();
  vi.mocked(readGitwandrc).mockClear();
  vi.mocked(scanSecrets).mockClear();
  hoisted.ai.isGenerating.value = false;
  hoisted.ai.generatingCwd.value = null;
  hoisted.ai.lastError.value = null;
  vi.mocked(hoisted.ai.generate).mockClear();
});

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
  document.body.innerHTML = "";
});

describe("TaskCommitPanel", () => {
  it("lists_staged_and_changes_with_their_counts_and_the_file_count", async () => {
    await mount([e("src/a.ts", "staged"), e("b.ts", "unstaged"), e("new.ts", "untracked", "added")]);
    const sections = [...host.querySelectorAll<HTMLElement>(".tcp__section")];
    expect(sections.map((s) => s.dataset.section)).toEqual(["staged", "changes"]);
    expect(sections[0].querySelector(".tcp__section-count")!.textContent).toBe("1");
    expect(sections[1].querySelector(".tcp__section-count")!.textContent).toBe("2");
    expect([...sections[1].querySelectorAll<HTMLElement>(".tcp__row")].map((r) => r.dataset.path)).toEqual(["b.ts", "new.ts"]);
    expect(sections[0].querySelector(".tcp__name")!.textContent).toBe("a.ts");
    expect(sections[0].querySelector(".tcp__folder")!.textContent).toBe("src");
    expect(q(".tcp__count")!.textContent).toBe(tw("filesModeCountOther", 3));
    // An untracked file reads A, coloured like an added one (as in the list and the tree).
    expect(sections[1].querySelector<HTMLElement>('[data-path="new.ts"] .tcp__status')!.dataset.status).toBe("A");
  });

  it("stage_and_unstage_call_git_then_ask_for_a_refresh", async () => {
    await mount([e("a.ts", "staged"), e("b.ts", "unstaged")]);
    btn("stage", q("[data-path='b.ts']")!)!.click();
    await settle();
    expect(gitStage).toHaveBeenCalledWith(TASK, ["b.ts"]);
    expect(events.refresh).toBe(1);
    btn("unstage", q("[data-path='a.ts']")!)!.click();
    await settle();
    expect(gitUnstage).toHaveBeenCalledWith(TASK, ["a.ts"]);
    expect(events.refresh).toBe(2);
  });

  it("stage_all_and_unstage_all_pass_every_path_of_the_section", async () => {
    await mount([e("a.ts", "staged"), e("c.ts", "staged"), e("b.ts", "unstaged"), e("n.ts", "untracked", "added")]);
    btn("stage-all")!.click();
    await settle();
    expect(gitStage).toHaveBeenCalledWith(TASK, ["b.ts", "n.ts"]);
    btn("unstage-all")!.click();
    await settle();
    expect(gitUnstage).toHaveBeenCalledWith(TASK, ["a.ts", "c.ts"]);
  });

  it("discard_asks_first_and_does_nothing_on_cancel", async () => {
    await mount([e("b.ts", "unstaged")]);
    answers = [false];
    btn("discard", q("[data-path='b.ts']")!)!.click();
    await settle();
    expect(asked).toHaveLength(1);
    expect(gitDiscard).not.toHaveBeenCalled();
    btn("discard-all")!.click();
    await settle();
    expect(gitDiscard).toHaveBeenCalledWith(TASK, ["b.ts"], false, expect.any(Boolean));
  });

  it("a_row_opens_the_file_from_a_real_button_and_its_actions_are_buttons_too", async () => {
    await mount([e("src/a.ts", "unstaged")]);
    const open = q<HTMLButtonElement>(".tcp__row .tcp__open")!;
    // A native button: focusable, and Enter / Space activate it (a click event).
    expect(open.tagName).toBe("BUTTON");
    open.focus();
    expect(document.activeElement).toBe(open);
    open.click();
    expect(events.open).toEqual(["src/a.ts"]);
    // The row's actions are buttons outside the open button, in the tab order
    // (hidden by opacity only), and do not open the file.
    const stage = btn("stage", q(".tcp__row")!)!;
    expect(open.contains(stage)).toBe(false);
    expect(stage.tabIndex).toBe(0);
    stage.click();
    await settle();
    expect(events.open).toEqual(["src/a.ts"]);
  });

  it("commit_is_disabled_with_each_reason_as_its_title", async () => {
    await mount([e("b.ts", "unstaged")]);
    expect(commitBtn().disabled).toBe(true);
    expect(commitBtn().title).toBe(tw("filesCommitBlockedNothingStaged"));

    hostProps.entries = [e("a.ts", "staged")];
    await settle();
    expect(commitBtn().title).toBe(tw("filesCommitBlockedNoSummary"));

    await type(summary(), "fix");
    expect(commitBtn().disabled).toBe(false);
    expect(commitBtn().title).toBe("");

    hostProps.entries = [e("a.ts", "staged"), e("c.ts", "conflicted")];
    await settle();
    expect(commitBtn().disabled).toBe(true);
    expect(commitBtn().title).toBe(tw("filesCommitBlockedConflicts"));
  });

  it("is_committing_while_the_commit_runs_and_the_message_is_readonly", async () => {
    let release!: () => void;
    vi.mocked(gitCommit).mockImplementationOnce(() => new Promise((r) => (release = () => r("h2"))));
    await mount([e("a.ts", "staged")]);
    await type(summary(), "fix");
    commitBtn().click();
    await settle();
    expect(commitBtn().disabled).toBe(true);
    expect(commitBtn().title).toBe(tw("filesCommitBlockedCommitting"));
    expect(summary().readOnly).toBe(true);
    expect(description().readOnly).toBe(true);
    release();
    await settle();
    expect(summary().readOnly).toBe(false);
    expect(summary().value).toBe("");
  });

  it("cmd_or_ctrl_enter_commits_and_plain_enter_does_not", async () => {
    await mount([e("a.ts", "staged")]);
    await type(summary(), "fix");
    summary().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(gitCommit).not.toHaveBeenCalled();

    const outer = vi.fn();
    host.addEventListener("keydown", outer);
    summary().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    await settle();
    expect(gitCommit).toHaveBeenCalledTimes(1);
    expect(commitMessage()).toBe("fix");
    // Not seen by Files mode's keydown (the editor's shortcuts).
    expect(outer).not.toHaveBeenCalled();

    await type(summary(), "second");
    description().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    await settle();
    expect(gitCommit).toHaveBeenCalledTimes(2);
  });

  it("asks_first_when_an_agent_is_working_and_a_no_commits_nothing", async () => {
    await mount([e("a.ts", "staged")], true);
    await type(summary(), "fix");
    answers = [false];
    commitBtn().click();
    await settle();
    expect(asked.map((a) => a.message)).toEqual([tw("filesCommitAgentWorking")]);
    expect(gitCommit).not.toHaveBeenCalled();

    commitBtn().click();
    await settle();
    expect(gitCommit).toHaveBeenCalledTimes(1);
  });

  it("a_secret_in_the_staged_diff_asks_and_cancel_commits_nothing", async () => {
    hoisted.secrets = [{ file: "a.ts", line: 1, patternId: "aws", severity: "high", redactedExcerpt: "AKIA…" }];
    await mount([e("a.ts", "staged")]);
    await type(summary(), "fix");
    answers = [false];
    commitBtn().click();
    await settle();
    expect(scanSecrets).toHaveBeenCalledWith(TASK, expect.anything());
    expect(asked.map((a) => a.title)).toEqual([en.secrets.confirmTitle]);
    expect(gitCommit).not.toHaveBeenCalled();
    // The findings stay reachable from the panel.
    expect(btn("secrets")).not.toBeNull();
  });

  it("commit_anyway_from_the_findings_modal_refuses_what_the_button_refuses", async () => {
    settings.value.commitSignature = true;
    hoisted.secrets = [{ file: "a.ts", line: 1, patternId: "aws", severity: "high", redactedExcerpt: "AKIA…" }];
    await mount([e("a.ts", "staged")]);
    // The summary is empty: the button is off, but the badge's modal is reachable.
    expect(commitBtn().disabled).toBe(true);
    const badge = await vi.waitFor(() => {
      const b = btn("secrets");
      if (!b) throw new Error("no badge yet");
      return b;
    }, { timeout: 3000 });
    badge.click();
    (await lazyEl(".sfm-footer-commit")).click();
    await settle();
    expect(gitCommit).not.toHaveBeenCalled();
    const logs = useLogs().entries.value;
    expect(logs[logs.length - 1]).toMatchObject({ level: "error", message: tw("filesCommitBlockedNoSummary") });
    // And said in the panel, not only in the log.
    expect(q(".tcp__notice--error")!.textContent).toBe(tw("filesCommitBlockedNoSummary"));
  });

  it("commit_anyway_asks_the_agent_question_first", async () => {
    hoisted.secrets = [{ file: "a.ts", line: 1, patternId: "aws", severity: "high", redactedExcerpt: "AKIA…" }];
    await mount([e("a.ts", "staged")], true);
    await type(summary(), "fix");
    const badge = await vi.waitFor(() => {
      const b = btn("secrets");
      if (!b) throw new Error("no badge yet");
      return b;
    }, { timeout: 3000 });
    badge.click();
    answers = [false];
    (await lazyEl(".sfm-footer-commit")).click();
    await settle();
    expect(asked.map((a) => a.message)).toEqual([tw("filesCommitAgentWorking")]);
    expect(gitCommit).not.toHaveBeenCalled();
    // Declined: the modal stays; accepted, the commit goes.
    document.querySelector<HTMLButtonElement>(".sfm-footer-commit")!.click();
    await settle();
    expect(asked).toHaveLength(2);
    expect(gitCommit).toHaveBeenCalledTimes(1);
  });

  it("commit_stays_off_while_a_vouch_commit_is_in_the_gate", async () => {
    settings.value.commitReviewEnabled = true;
    await mount([e("a.ts", "staged")]);
    await type(summary(), "fix");
    commitBtn().click();
    const vouch = await lazyEl(".crdm-vouch");
    // The vouch pass reads HEAD again (reconcile): hold that read.
    let release!: () => void;
    vi.mocked(gitExec).mockImplementationOnce(
      () => new Promise((r) => (release = () => r({ exitCode: 0, stdout: "h1\n", stderr: "" }))),
    );
    vouch.click();
    await settle();
    expect(gitCommit).not.toHaveBeenCalled();
    expect(commitBtn().disabled).toBe(true);
    expect(commitBtn().title).toBe(tw("filesCommitBlockedCommitting"));
    release();
    await settle();
    expect(gitCommit).toHaveBeenCalledTimes(1);
    expect(commitBtn().disabled).toBe(true); // the draft was cleared: no summary now
    expect(commitBtn().title).toBe(tw("filesCommitBlockedNoSummary"));
  });

  it("a_failed_commit_says_why_in_the_panel_and_the_next_action_clears_it", async () => {
    vi.mocked(gitCommit).mockRejectedValueOnce(new Error("pre-commit hook rejected the commit"));
    await mount([e("a.ts", "staged"), e("b.ts", "unstaged")]);
    await type(summary(), "fix");
    commitBtn().click();
    await settle();
    const line = q(".tcp__notice--error")!;
    expect(line.textContent).toBe("pre-commit hook rejected the commit");
    expect(line.getAttribute("role")).toBe("alert");
    const logs = useLogs().entries.value;
    expect(logs[logs.length - 1]).toMatchObject({ level: "error", message: "pre-commit hook rejected the commit" });
    // The draft stays for the retry.
    expect(summary().value).toBe("fix");
    btn("stage", q("[data-path='b.ts']")!)!.click();
    await settle();
    expect(q(".tcp__notice")).toBeNull();
  });

  it("a_failed_stage_says_why_in_the_panel", async () => {
    vi.mocked(gitStage).mockRejectedValueOnce(new Error("index.lock exists"));
    await mount([e("b.ts", "unstaged")]);
    btn("stage", q("[data-path='b.ts']")!)!.click();
    await settle();
    expect(q(".tcp__notice--error")!.textContent).toBe("index.lock exists");
  });

  it("review_now_without_an_ai_provider_says_so_in_the_panel", async () => {
    settings.value.commitReviewEnabled = true;
    await mount([e("a.ts", "staged")]);
    await type(summary(), "fix");
    commitBtn().click();
    (await lazyEl(".crdm-review-now")).click();
    await settle();
    expect(document.querySelector(".crdm-review-now")).toBeNull();
    expect(q(".tcp__notice--error")!.textContent).toBe(en.errors.noAiProviderShort);
    expect(gitCommit).not.toHaveBeenCalled();
  });

  it("a_clean_review_is_said_in_the_panel_and_goes_by_itself", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      settings.value.commitReviewEnabled = true;
      await mount([e("a.ts", "staged")]);
      // A run that completed with no finding (the AI itself is not under test).
      (hoisted.review as CommitReviewResult).run = async () => true;
      btn("review")!.click();
      await settle();
      const line = q(".tcp__notice--info")!;
      expect(line.textContent).toBe(en.commitReview.summaryClean);
      expect(line.getAttribute("role")).toBe("status");
      vi.advanceTimersByTime(9000);
      await settle(2);
      expect(q(".tcp__notice")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stage_unstage_and_discard_are_off_while_a_commit_runs", async () => {
    let release!: () => void;
    vi.mocked(gitCommit).mockImplementationOnce(() => new Promise((r) => (release = () => r("h2"))));
    await mount([e("a.ts", "staged"), e("b.ts", "unstaged")]);
    await type(summary(), "fix");
    const actions = () =>
      ["stage", "unstage", "discard", "stage-all", "unstage-all", "discard-all"].flatMap((a) => [
        ...host.querySelectorAll<HTMLButtonElement>(`[data-action="${a}"]`),
      ]);
    expect(actions().length).toBe(8);
    expect(actions().every((b) => !b.disabled)).toBe(true);
    commitBtn().click();
    await settle();
    expect(actions().every((b) => b.disabled)).toBe(true);
    btn("stage", q("[data-path='b.ts']")!)!.click();
    await settle();
    expect(gitStage).not.toHaveBeenCalled();
    release();
    await settle();
    expect(actions().every((b) => !b.disabled)).toBe(true);
  });

  it("resolves_the_review_gate_for_the_task_path_and_vouch_adds_the_trailer", async () => {
    settings.value.commitReviewEnabled = true;
    await mount([e("a.ts", "staged")]);
    await type(summary(), "fix");
    commitBtn().click();
    await settle();
    expect(readGitwandrc).toHaveBeenCalledWith(TASK);
    expect(gitCommit).not.toHaveBeenCalled();
    const vouch = await lazyEl(".crdm-vouch");
    vouch.click();
    await settle();
    expect(gitCommit).toHaveBeenCalledTimes(1);
    expect(commitMessage()).toMatch(/\n\nGitWand-Review: vouched$/);
  });

  it("jump_to_opens_the_finding_file_and_fix_with_agent_is_hidden", async () => {
    settings.value.commitReviewEnabled = true;
    await mount([e("src/a.ts", "staged")]);
    const finding: ReviewFinding = {
      id: "f1",
      path: "src/a.ts",
      line: 3,
      side: "RIGHT",
      severity: "risk",
      confidence: 100,
      title: "t",
      detail: "d",
    };
    (hoisted.review as CommitReviewResult).rawFindings.value = [finding];
    await settle();
    btn("review-findings")!.click();
    const jump = await lazyEl(".crm-item__jump");
    expect(document.querySelector(".crm-footer-close")).not.toBeNull();
    expect(document.querySelector(".crm-fix-btn")).toBeNull();
    expect(document.querySelector(".crm-fix-tool")).toBeNull();
    jump.click();
    await settle();
    expect(events.open).toEqual(["src/a.ts"]);
    expect(document.querySelector(".crm-item__jump")).toBeNull();
  });

  it("generate_fills_the_draft_for_the_task_with_the_signature_per_setting", async () => {
    settings.value.commitSignature = true;
    await mount([e("a.ts", "staged")]);
    btn("generate")!.click();
    await settle();
    expect(hoisted.ai.generate).toHaveBeenCalledWith(TASK, expect.objectContaining({ locale: expect.any(String) }));
    expect(summary().value).toBe("feat: generated");
    expect(description().value).toBe(`The body.\n\n${COMMIT_SIGNATURE}`);
  });

  it("generate_without_the_signature_setting_leaves_it_out", async () => {
    await mount([e("a.ts", "staged")]);
    btn("generate")!.click();
    await settle();
    expect(description().value).toBe("The body.");
  });

  it("generate_is_disabled_only_while_this_task_generates", async () => {
    await mount([e("a.ts", "staged")]);
    hoisted.ai.isGenerating.value = true;
    hoisted.ai.generatingCwd.value = "/other";
    await settle(2);
    expect(btn("generate")!.disabled).toBe(false);
    hoisted.ai.generatingCwd.value = TASK;
    await settle(2);
    expect(btn("generate")!.disabled).toBe(true);
  });

  it("shows_the_generation_error_inline", async () => {
    vi.mocked(hoisted.ai.generate).mockImplementationOnce(async () => {
      hoisted.ai.lastError.value = "no provider";
      throw new Error("no provider");
    });
    await mount([e("a.ts", "staged")]);
    btn("generate")!.click();
    await settle();
    expect(q(".tcp__notice--error")!.textContent).toBe("no provider");
  });
  describe("send to agent", () => {
    const SECRETS: SecretFinding[] = [
      { file: "a.ts", line: 1, patternId: "aws", severity: "high", redactedExcerpt: "AKIA…" },
      { file: "b.ts", line: 7, patternId: "github_token", severity: "high", redactedExcerpt: "ghp…" },
    ];
    const FINDINGS: ReviewFinding[] = [
      { id: "f1", path: "src/a.ts", line: 3, side: "RIGHT", severity: "risk", confidence: 100, title: "t1", detail: "d1" },
      { id: "f2", path: "src/b.ts", line: 9, side: "RIGHT", severity: "suggestion", confidence: 90, title: "t2", detail: "d2" },
    ];

    function fakeSend(outcome: SendOutcome = "pasted") {
      const state = reactive({ reason: null as string | null, busy: false });
      const send = vi.fn(async (_path: string, _text: string): Promise<SendOutcome> => outcome);
      const api: AgentSend = { disabledReason: () => state.reason, busy: () => state.busy, send };
      return { api, send, state };
    }

    async function openReview(agentSend: AgentSend | null) {
      settings.value.commitReviewEnabled = true;
      await mount([e("src/a.ts", "staged")], false, agentSend);
      (hoisted.review as CommitReviewResult).rawFindings.value = FINDINGS;
      await settle();
      btn("review-findings")!.click();
      await lazyEl(".crm-item__jump");
    }

    async function openSecrets(agentSend: AgentSend | null) {
      hoisted.secrets = SECRETS;
      await mount([e("a.ts", "staged")], false, agentSend);
      const badge = await vi.waitFor(() => {
        const b = btn("secrets");
        if (!b) throw new Error("no badge yet");
        return b;
      }, { timeout: 3000 });
      badge.click();
      await lazyEl(".sfm-footer-commit");
    }

    const sendBtns = (which: "one" | "all") => [...document.querySelectorAll<HTMLButtonElement>(`[data-agent-send="${which}"]`)];

    it("without_the_service_the_modals_have_no_send_buttons", async () => {
      await openReview(null);
      expect(document.querySelector("[data-agent-send]")).toBeNull();
      app!.unmount();
      app = null;
      document.body.innerHTML = "";
      await openSecrets(null);
      expect(document.querySelector("[data-agent-send]")).toBeNull();
    });

    it("review_send_all_pastes_the_v3_prompt_then_closes_and_arms_the_re_review", async () => {
      const f = fakeSend();
      await openReview(f.api);
      const arm = vi.spyOn(hoisted.review as CommitReviewResult, "armReReview");
      expect(sendBtns("all")[0].textContent!.trim()).toBe(tw("commit.send.all"));
      expect(sendBtns("one")[0].textContent!.trim()).toBe(tw("commit.send.one"));
      sendBtns("all")[0].click();
      await settle();
      expect(f.send).toHaveBeenCalledWith(TASK, buildReviewFixPrompt(FINDINGS));
      expect(document.querySelector(".crm-item")).toBeNull();
      expect(arm).toHaveBeenCalledTimes(1);
    });

    it("a_paste_arms_the_re_review_even_when_the_modal_was_closed_meanwhile", async () => {
      const f = fakeSend();
      let release!: (o: SendOutcome) => void;
      f.send.mockImplementationOnce(() => new Promise<SendOutcome>((r) => (release = r)));
      await openReview(f.api);
      const arm = vi.spyOn(hoisted.review as CommitReviewResult, "armReReview");
      sendBtns("all")[0].click();
      await settle(2);
      document.querySelector<HTMLButtonElement>(".crm-footer-close")!.click();
      await settle(2);
      expect(document.querySelector(".crm-item")).toBeNull();
      release("pasted");
      await settle();
      expect(arm).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".crm-send-error")).toBeNull();
    });

    it("review_send_one_pastes_the_prompt_for_that_finding", async () => {
      const f = fakeSend();
      await openReview(f.api);
      // Sorted: f1 (risk) then f2 (suggestion).
      sendBtns("one")[1].click();
      await settle();
      expect(f.send).toHaveBeenCalledWith(TASK, buildReviewFixPrompt([FINDINGS[1]]));
    });

    it("review_failed_send_keeps_the_modal_open_with_the_failure_line_and_does_not_arm", async () => {
      const f = fakeSend("failed");
      await openReview(f.api);
      const arm = vi.spyOn(hoisted.review as CommitReviewResult, "armReReview");
      sendBtns("all")[0].click();
      await settle();
      expect(document.querySelector(".crm-item")).not.toBeNull();
      expect(document.querySelector(".crm-send-error")!.textContent).toBe(tw("pr.send.failed"));
      expect(arm).not.toHaveBeenCalled();
    });

    it("the_service_reason_disables_the_buttons_and_follows_it", async () => {
      const f = fakeSend();
      f.state.reason = tw("pr.send.noAgent");
      await openReview(f.api);
      expect(sendBtns("all")[0].disabled).toBe(true);
      expect(sendBtns("all")[0].title).toBe(tw("pr.send.noAgent"));
      f.state.reason = null;
      await settle(2);
      expect(sendBtns("all")[0].disabled).toBe(false);
    });

    it("a_click_while_a_send_runs_is_ignored_and_leaves_the_line", async () => {
      const f = fakeSend("failed");
      await openReview(f.api);
      sendBtns("all")[0].click();
      await settle();
      expect(document.querySelector(".crm-send-error")).not.toBeNull();
      f.state.busy = true;
      sendBtns("one")[0].click();
      await settle();
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".crm-send-error")!.textContent).toBe(tw("pr.send.failed"));
    });

    it("secrets_send_all_pastes_file_line_pattern_then_closes_and_commits_nothing", async () => {
      const f = fakeSend();
      await openSecrets(f.api);
      expect(sendBtns("all")[0].textContent!.trim()).toBe(tw("commit.send.all"));
      sendBtns("all")[0].click();
      await settle();
      expect(f.send).toHaveBeenCalledWith(TASK, secretsFixText(SECRETS));
      expect(f.send.mock.calls[0][1]).not.toContain("AKIA");
      expect(document.querySelector(".sfm-item")).toBeNull();
      expect(gitCommit).not.toHaveBeenCalled();
    });

    it("secrets_send_one_pastes_that_finding", async () => {
      const f = fakeSend();
      await openSecrets(f.api);
      sendBtns("one")[1].click();
      await settle();
      expect(f.send).toHaveBeenCalledWith(TASK, secretsFixText([SECRETS[1]]));
    });

    it("secrets_failed_send_keeps_the_modal_open_with_the_failure_line", async () => {
      const f = fakeSend("failed");
      await openSecrets(f.api);
      sendBtns("all")[0].click();
      await settle();
      expect(document.querySelector(".sfm-item")).not.toBeNull();
      expect(document.querySelector(".sfm-send-error")!.textContent).toBe(tw("pr.send.failed"));
      // Closed and opened again: the line went with the modal.
      document.querySelector<HTMLButtonElement>(".sfm-footer-cancel")!.click();
      await settle();
      btn("secrets")!.click();
      await lazyEl(".sfm-footer-commit");
      expect(document.querySelector(".sfm-send-error")).toBeNull();
    });
  });
});

describe("TaskCommitPanel look", () => {
  it("levels: Commit primary, Generate secondary, both small", async () => {
    await mount([e("a.ts", "staged")]);
    const c = commitBtn();
    expect([...c.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--primary", "ws-btn--sm"]));
    expect(c.className).not.toContain("tcp__btn");
    expect([...btn("generate")!.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--secondary", "ws-btn--sm"]));
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
  });

  it("the section actions are icons that say what they do", async () => {
    await mount([e("a.ts", "staged"), e("b.ts", "unstaged")]);
    const cases = [
      ["stage-all", "filesCommitStageAll", "tcp__tool--accent"],
      ["unstage-all", "filesCommitUnstageAll", null],
      ["discard-all", "filesCommitDiscardAll", "tcp__tool--danger"],
    ] as const;
    for (const [action, key, modifier] of cases) {
      const b = host.querySelector<HTMLButtonElement>(`.tcp__section-actions [data-action="${action}"]`)!;
      expect(b, action).not.toBeNull();
      expect(b.getAttribute("aria-label")).toBe(tw(key));
      expect(b.dataset.tip).toBe(tw(key));
      expect(b.textContent!.trim()).toBe("");
      expect(b.querySelector("svg")).not.toBeNull();
      if (modifier) expect(b.classList.contains(modifier), action).toBe(true);
    }
  });

  it("the label counts the staged files", async () => {
    await mount([e("a.ts", "staged"), e("b.ts", "staged"), e("c.ts", "unstaged")]);
    expect(commitBtn().textContent!.trim()).toBe(twCount(2, "filesCommitButtonOne", "filesCommitButtonOther"));
    app?.unmount();
    host.remove();
    await mount([e("a.ts", "staged")]);
    expect(commitBtn().textContent!.trim()).toBe(twCount(1, "filesCommitButtonOne", "filesCommitButtonOther"));
    app?.unmount();
    host.remove();
    await mount([e("c.ts", "unstaged")]);
    expect(commitBtn().textContent!.trim()).toBe(tw("filesCommitButton"));
    expect(commitBtn().disabled).toBe(true);
    expect(commitBtn().title).not.toBe("");
  });

  it("Generate keeps its rule", async () => {
    await mount([e("c.ts", "unstaged")]);
    expect(btn("generate")!.disabled).toBe(true);
    app?.unmount();
    host.remove();
    await mount([e("a.ts", "staged")]);
    expect(btn("generate")!.disabled).toBe(false);
  });

  it("the agent-working question still says Commit", async () => {
    await mount([e("a.ts", "staged")], true);
    await type(summary(), "fix");
    // askConfirm is provided by mount(); read the label it received.
    const first = asked.length;
    commitBtn().click();
    await settle();
    expect(asked.length).toBeGreaterThan(first);
    expect((asked[first] as { confirmLabel?: string }).confirmLabel).toBe(tw("filesCommitButton"));
  });

  describe("source", () => {
    const sfc = readFileSync(resolve(__dirname, "../TaskCommitPanel.vue"), "utf8");
    const css = strip(/<style scoped>([\s\S]*?)<\/style>/.exec(sfc)?.[1] ?? "");
    const has = (sel: string, decl: string) => ruleBodies(css, sel).replace(/\s+/g, " ").includes(decl);
    it("fields use the field variables", () => {
      expect(has(".tcp__summary", "var(--ws-field-bg)")).toBe(true);
      expect(has(".tcp__summary", "1px solid var(--ws-field-border)")).toBe(true);
      expect(has(".tcp__summary", "var(--ws-radius-btn)")).toBe(true);
    });
    it("the section heads fit the default list width: one line, no sideways scroll", () => {
      expect(has(".tcp__section-title", "white-space: nowrap")).toBe(true);
      expect(has(".tcp__section-title", "text-overflow: ellipsis")).toBe(true);
      expect(has(".tcp__section-head", "flex-wrap")).toBe(false);
      expect(has(".tcp__section-actions", "flex: none")).toBe(true);
      expect(has(".tcp__lists", "overflow-x: hidden")).toBe(true);
      expect(has(".tcp__name", "text-overflow: ellipsis")).toBe(true);
      expect(has(".tcp__folder", "text-overflow: ellipsis")).toBe(true);
    });
    it("Commit anyway's warning colour wins by specificity, not load order", () => {
      // `.btn.ws-btn--secondary` is (0,2,0); the scoped `.tcp__actions .tcp__warn[data-v]` is (0,3,0).
      expect(has(".tcp__actions .tcp__warn", "color: var(--ws-waiting-text)")).toBe(true);
      expect(ruleBodies(css, ".tcp__warn")).toBe("");
    });
    it("every status letter the panel shows has its badge colour, untracked as A", () => {
      // The panel maps git status to A/M/D/R only: a type change arrives as
      // "modified" (M) and an untracked file as "added" (A), so no T or ? exists here.
      for (const k of ["M", "A", "D", "R"]) {
        expect(has(`.tcp__status[data-status="${k}"]`, `color: var(--ws-badge-${k.toLowerCase()}-text)`), k).toBe(true);
      }
    });
    it("no tcp__btn rule, no --color- token, no pill", () => {
      expect(css).not.toContain(".tcp__btn");
      expect(css).not.toContain("--color-");
      expect(css).not.toContain("9999px");
      expect(css).not.toContain("--radius-pill");
      expect(css).not.toMatch(/border-radius:\s*(999|50%)/);
    });
  });
});

describe("who commits", () => {
  const line = () => q(".tcp__committer")?.textContent;

  it("names the committer git would write, and reads it again when the window comes back", async () => {
    await mount([e("a.ts", "staged")]);
    expect(line()).toBe(tw("filesCommitAs", "Jo", "jo@work"));
    vi.mocked(gitCommitterIdent).mockResolvedValueOnce({ name: "Release Bot", email: "bot@work" });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(line()).toBe(tw("filesCommitAs", "Release Bot", "bot@work"));
  });

  it("says that git has nobody to name, and nothing when it could not be read", async () => {
    vi.mocked(gitCommitterIdent).mockResolvedValueOnce(null);
    await mount([e("a.ts", "staged")]);
    expect(line()).toBe(tw("filesCommitNobody"));
    vi.mocked(gitCommitterIdent).mockRejectedValueOnce(new Error("gone"));
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(line()).toBeUndefined();
  });
});
