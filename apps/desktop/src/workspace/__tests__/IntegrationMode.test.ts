// @vitest-environment jsdom
/**
 * IntegrationMode — the three steps wired together. The composables that reach
 * git (state, update, residual, the conflict session) are controllable fakes;
 * the PR standing is the real one over faked forge lookups, so its "shown only"
 * rule is what is tested. The backend is not reached.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import type { IntegrationSnapshot, Prediction } from "../useIntegrationState";
import type { UpdateResult } from "../useTaskUpdate";
import type { TaskEncounters } from "../taskPairs";

const fakes = vi.hoisted(() => ({
  state: null as null | {
    snapshot: { value: unknown };
    error: { value: string | null };
    prediction: { value: unknown };
    refresh: ReturnType<typeof import("vitest").vi.fn>;
    refreshSnapshot: ReturnType<typeof import("vitest").vi.fn>;
    catchUp: ReturnType<typeof import("vitest").vi.fn>;
  },
  stateOpts: null as null | { active: { value: boolean }; suspended: { value: boolean } },
  updater: null as null | {
    update: ReturnType<typeof import("vitest").vi.fn>;
    running: { value: boolean };
    stage: { value: "fetching" | "updating" | null };
    dispose: ReturnType<typeof import("vitest").vi.fn>;
  },
  residual: null as null | Record<string, unknown> & {
    sync: ReturnType<typeof import("vitest").vi.fn>;
    reload: ReturnType<typeof import("vitest").vi.fn>;
    busy: { value: boolean };
    error: { value: string | null };
    unreadable: { value: string | null };
    unsaved: { value: string[] };
  },
  residualHost: null as null | { refresh(): Promise<void>; refreshSnapshot(): Promise<void> },
  editorEmit: null as null | ((event: string, ...args: unknown[]) => void),
  editing: null as null | { value: boolean },
  sessionOpts: null as null | Record<string, unknown>,
  session: null as null | { files: { value: unknown[] }; selectFile: ReturnType<typeof import("vitest").vi.fn> },
  aiOn: false,
  generate: null as null | ReturnType<typeof import("vitest").vi.fn>,
}));

vi.mock("../useIntegrationState", async () => {
  const { shallowRef, ref } = await import("vue");
  return {
    useIntegrationState: (_path: unknown, _w: unknown, opts: NonNullable<typeof fakes.stateOpts>) => {
      fakes.stateOpts = opts;
      fakes.state = {
        snapshot: shallowRef(null),
        error: ref(null),
        prediction: shallowRef(null),
        refresh: vi.fn(async () => {}),
        refreshSnapshot: vi.fn(async () => {}),
        catchUp: vi.fn(),
      };
      return fakes.state;
    },
  };
});
vi.mock("../useTaskUpdate", async () => {
  const { ref } = await import("vue");
  return {
    createTaskUpdate: () => {
      fakes.updater = { update: vi.fn(), running: ref(false), stage: ref(null), dispose: vi.fn() };
      return fakes.updater;
    },
    backendTaskUpdateDeps: () => ({}),
  };
});
vi.mock("../useResidual", async () => {
  const { ref } = await import("vue");
  return {
    createResidual: () => {
      fakes.residual = {
        sync: vi.fn(async () => {}),
        reload: vi.fn(async () => {}),
        resolveHunk: vi.fn(),
        resolveHunkCustom: vi.fn(),
        acceptProposal: vi.fn(),
        resolveFileBulk: vi.fn(),
        applyMemory: vi.fn(),
        resolveTree: vi.fn(),
        keepWorkingTree: vi.fn(),
        reconstruct: vi.fn(),
        finish: vi.fn(),
        abort: vi.fn(),
        busy: ref(false),
        error: ref(null),
        unreadable: ref(null),
        unsaved: ref([]),
      };
      return fakes.residual;
    },
    backendResidualDeps: (_s: unknown, host: { refresh(): Promise<void>; refreshSnapshot(): Promise<void> }) => {
      fakes.residualHost = host;
      return {};
    },
  };
});
vi.mock("../../composables/useGitWand", async () => {
  const { ref, computed } = await import("vue");
  return {
    useGitWand: (opts: Record<string, unknown>) => {
      fakes.sessionOpts = opts;
      const files = ref<Array<{ path: string }>>([]);
      const selected = ref<string | null>(null);
      fakes.session = { files, selectFile: vi.fn((p: string) => void (selected.value = p)) };
      return {
        files,
        selectedFile: computed(() => files.value.find((f) => f.path === selected.value) ?? null),
        selectFile: fakes.session.selectFile,
      };
    },
  };
});
vi.mock("../../components/MergeEditor.vue", async () => {
  const { defineComponent, h, ref } = await import("vue");
  return {
    // A module namespace for defineAsyncComponent, which reads `__esModule` off it.
    __esModule: true,
    default: defineComponent({
      props: { file: Object, cwd: String },
      emits: ["applyFileMemory", "resolve", "openExternally"],
      setup: (p, { emit, expose }) => {
        const editing = ref(false);
        fakes.editing = editing;
        expose({ editing });
        return () => {
          fakes.editorEmit = emit as (event: string, ...args: unknown[]) => void;
          return h("div", { class: "stub-merge-editor", "data-path": (p.file as { path: string }).path });
        };
      },
    }),
  };
});
vi.mock("../../composables/usePrDescription", async () => {
  const { ref } = await import("vue");
  return {
    usePrDescription: () => {
      fakes.generate = vi.fn(async () => ({ title: "Gen", body: "Gen body" }));
      return { generate: fakes.generate, isGenerating: ref(false), lastError: ref(null) };
    },
  };
});
vi.mock("../../composables/useAIProvider", async () => {
  const { ref } = await import("vue");
  return { useAIProvider: () => ({ isAvailable: ref(fakes.aiOn) }) };
});
vi.mock("../../utils/backend-integration", () => ({
  gitAheadBehind: vi.fn(async () => ({ remote: "origin" })),
  identityCommits: vi.fn(async () => ({ count: 0, name: "", email: "", published: false, inRepo: false })),
  identityRewrite: vi.fn(),
  identityUseInRepo: vi.fn(),
}));
vi.mock("../../composables/useAiTemplates", () => ({ getTemplateLang: () => "en" }));
vi.mock("../../utils/backend-pr", () => ({
  ghCreatePr: vi.fn(),
  ghForkInfo: vi.fn(async () => ({ isFork: false, origin: "", parent: "" })),
  ghMergePr: vi.fn(),
  ghPrReady: vi.fn(),
  ghBranchPr: vi.fn(async () => null),
  ghPrChecks: vi.fn(async () => []),
  ghPrDetail: vi.fn(async () => ({ headSha: "", mergeable: "", mergeStateStatus: "", canMerge: null })),
  openExternalUrl: vi.fn(async () => {}),
}));
vi.mock("../../utils/backend", () => ({
  gitRemoteInfo: vi.fn(async () => ({ provider: "github" })),
  getGitStatus: vi.fn(),
  gitFetch: vi.fn(),
  gitPush: vi.fn(),
  gitExec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
}));

import IntegrationMode from "../IntegrationMode.vue";
import { tw, twCount } from "../../utils/workspaceStrings";
import { ghBranchPr, ghMergePr, ghPrChecks, ghPrDetail, ghPrReady, openExternalUrl } from "../../utils/backend-pr";
import { getGitStatus, gitExec, gitFetch, gitPush, gitRemoteInfo } from "../../utils/backend";
import { mergeConfirmMessage } from "../prDraft";
import type { AgentState } from "../integrationRefusal";
import { ACTION_RUN_KEY, type ActionRun } from "../actionRun";
import { AGENT_SEND_KEY, type AgentSend, type SendOutcome } from "../agentSend";
import { ciFailureText, openPrText } from "../agentWorkText";
import { ref, type Ref } from "vue";
import { RUN_ACTIVITY_KEY, type RunActivity } from "../runActivity";
import type { RunOrigin } from "../runRecords";

const PLAN = { ref: "origin/main", fetchRemote: "origin" };
const PR_URL = "https://github.com/o/r/pull/412";

function snapshot(over: Partial<IntegrationSnapshot> = {}, standing: Partial<IntegrationSnapshot["standing"] & object> = {}): IntegrationSnapshot {
  return {
    target: { ref: "origin/main", source: "default-branch" },
    plan: PLAN,
    standing: { oid: "o", headOid: "h", ahead: 4, behind: 12, localBranch: false, upstream: null, remote: "origin", ...standing },
    ownTarget: false,
    repoState: { state: "clean", hasConflict: false, operationHead: null } as IntegrationSnapshot["repoState"],
    status: { branch: "feat", staged: [], unstaged: [], untracked: [], conflicted: [] } as unknown as IntegrationSnapshot["status"],
    ...over,
  };
}

let app: App | null = null;
let host: HTMLElement;
let hostProps: { shown: boolean; encounters?: TaskEncounters | null; agentState: AgentState };
let emitted: Array<[string, ...unknown[]]> = [];

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
    else await new Promise((r) => setTimeout(r, 1));
  }
}

/** The send service WorkspaceBody provides; null: not provided (v3, or a mount without it). */
let agentSendFake: null | { reason: Ref<string | null>; busy: Ref<boolean>; send: Mock<(path: string, text: string) => Promise<SendOutcome>> } = null;

/** The Action service WorkspaceBody provides; null: not provided. */
let actionRunFake: null | { reason: string | null; runByKey: Mock<ActionRun["runByKey"]> } = null;

/** The run activity WorkspaceBody provides; null: not provided. */
let runActivityFake: null | { origin: Ref<RunOrigin | null>; asked: string[] } = null;

let confirmAnswer: boolean | null = null;
const confirmAsked: Array<{ title: string; message: string }> = [];

/** How often the mode said the PR moved: apart from `emitted`, which lists what the user asked. */
let prMoved = 0;
async function mount(over: Partial<typeof hostProps> = {}) {
  emitted = [];
  prMoved = 0;
  hostProps = reactive({ shown: true, agentState: null, ...over }) as typeof hostProps;
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(IntegrationMode, {
          taskPath: "/task",
          repoPath: "/repo",
          branch: "feat",
          shown: hostProps.shown,
          watcher: null,
          agentState: hostProps.agentState,
          encounters: hostProps.encounters,
          "onShow-task": (p: string) => emitted.push(["show-task", p]),
          "onShow-files": () => emitted.push(["show-files"]),
          "onOpen-in-editor": (p: string) => emitted.push(["open-in-editor", p]),
          onArchive: () => emitted.push(["archive"]),
          "onPr-moved": () => prMoved++,
        }),
    }),
  );
  if (agentSendFake) {
    const f = agentSendFake;
    app.provide(AGENT_SEND_KEY, {
      disabledReason: () => f.reason.value,
      busy: () => f.busy.value,
      send: (path: string, text: string) => f.send(path, text),
    } satisfies AgentSend);
  }
  if (actionRunFake) {
    const f = actionRunFake;
    app.provide(ACTION_RUN_KEY, { disabledReason: () => f.reason, runByKey: (p, k, known) => f.runByKey(p, k, known) } satisfies ActionRun);
  }
  if (runActivityFake) {
    const f = runActivityFake;
    app.provide(RUN_ACTIVITY_KEY, { activeOrigin: (p: string) => (f.asked.push(p), f.origin.value) } satisfies RunActivity);
  }
  if (confirmAnswer !== null) {
    const answer = confirmAnswer;
    app.provide("askConfirm", async (o: { title: string; message: string }) => (confirmAsked.push(o), answer));
  }
  app.mount(host);
  await settle();
}

async function setState(s: IntegrationSnapshot | null, prediction: Prediction | null = null) {
  fakes.state!.snapshot.value = s;
  fakes.state!.prediction.value = prediction;
  await settle();
}

const text = () => host.textContent ?? "";
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const updateButton = () => button(tw("integration.update", "origin/main"));

beforeEach(() => {
  vi.mocked(ghBranchPr).mockReset().mockResolvedValue(null);
  vi.mocked(ghPrChecks).mockReset().mockResolvedValue([]);
  vi.mocked(openExternalUrl).mockClear();
  vi.mocked(gitRemoteInfo).mockReset().mockResolvedValue({ provider: "github" } as never);
  vi.mocked(gitExec).mockReset().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 } as never);
});
afterEach(() => {
  agentSendFake = null;
  actionRunFake = null;
  runActivityFake = null;
  confirmAnswer = null;
  confirmAsked.length = 0;
  fakes.aiOn = false;
  vi.useRealTimers();
  app?.unmount();
  app = null;
  host?.remove();
});

describe("IntegrationMode — step 1", () => {
  it("no step grows to the pane's height: steps 2 and 3 follow step 1 (C1)", async () => {
    await mount();
    await setState(snapshot());
    expect(host.querySelectorAll(".im__step")).toHaveLength(3);
    expect(host.querySelector(".im__step--grow")).toBeNull();
  });

  it("no target: says so and offers no update", async () => {
    await mount();
    await setState(snapshot({ target: null, plan: null, standing: null }));
    expect(text()).toContain(tw("integration.noTarget"));
    expect(host.querySelector(".im__update")).toBeNull();
  });

  it("own target: says so and offers no update", async () => {
    await mount();
    await setState(snapshot({ ownTarget: true }));
    expect(text()).toContain(tw("integration.ownTarget"));
    expect(host.querySelector(".im__update")).toBeNull();
  });

  it("another operation: names it and offers no update", async () => {
    await mount();
    await setState(snapshot({ repoState: { state: "rebase_interactive", hasConflict: false, operationHead: null } as never }));
    expect(text()).toContain(tw("integration.otherOp", tw("integration.op.rebase")));
    expect(host.querySelector(".im__update")).toBeNull();
  });

  it("a merge in progress with no target: says so, and neither the residual nor Update", async () => {
    await mount();
    await setState(
      snapshot({
        target: null, plan: null, standing: null,
        repoState: { state: "merge", hasConflict: true, operationHead: "m" } as never,
        status: { branch: "feat", staged: [], unstaged: [], untracked: [], conflicted: ["a.ts"] } as never,
      }),
    );
    expect(text()).toContain(tw("integration.mergeElsewhere"));
    expect(text()).not.toContain(tw("integration.noTarget"));
    expect(host.querySelector(".ir")).toBeNull();
    expect(host.querySelector(".im__update")).toBeNull();
    expect(fakes.residual!.sync).not.toHaveBeenCalled();
  });

  it("a merge in progress on its own target (a conflicted pull): says so, never the residual", async () => {
    await mount();
    await setState(
      snapshot({
        ownTarget: true,
        repoState: { state: "merge", hasConflict: true, operationHead: "m" } as never,
        status: { branch: "main", staged: [], unstaged: [], untracked: [], conflicted: ["a.ts"] } as never,
      }),
    );
    expect(text()).toContain(tw("integration.mergeElsewhere"));
    expect(text()).not.toContain(tw("integration.ownTarget"));
    expect(host.querySelector(".ir")).toBeNull();
    expect(fakes.residual!.sync).not.toHaveBeenCalled();
  });

  it("a detached HEAD: the click shows the refusal, no update", async () => {
    await mount();
    await setState(snapshot({ status: { branch: "HEAD", staged: [], unstaged: [], untracked: [], conflicted: [] } as never }));
    updateButton()!.click();
    await settle();
    expect(text()).toContain(tw("integration.detached"));
    expect(fakes.updater!.update).not.toHaveBeenCalled();
  });

  it("clean and behind: the standing, the prediction with its parts, and Update", async () => {
    await mount();
    await setState(snapshot(), { kind: "conflicts", files: 3, auto: 2, manual: 1, estimate: 5 });
    expect(text()).toContain(tw("integration.behindAhead", 12, 4));
    expect(text()).toContain(twCount(3, "integration.predictConflictsOne", "integration.predictConflictsOther"));
    expect(text()).toContain(twCount(2, "integration.predictAutoOne", "integration.predictAutoOther"));
    expect(text()).toContain(twCount(1, "integration.predictManualOne", "integration.predictManualOther"));
    expect(text()).toContain(tw("integration.target", "origin/main"));
    expect(updateButton()!.disabled).toBe(false);
  });

  it("behind 0 with a remote plan: Update stays enabled and pressing it runs the updater (it fetches first)", async () => {
    await mount();
    await setState(snapshot({}, { behind: 0 }), { kind: "up-to-date" });
    expect(updateButton()!.disabled).toBe(false);
    fakes.updater!.update.mockResolvedValue({ kind: "up-to-date" } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    expect(fakes.updater!.update).toHaveBeenCalledWith(expect.objectContaining({ plan: PLAN }));
    expect(text()).toContain(tw("integration.alreadyUpToDate"));
  });

  it("behind 0 with a local plan: nothing can change by pressing, Update stays disabled", async () => {
    await mount();
    await setState(
      snapshot({ target: { ref: "develop", source: "default-branch" }, plan: { ref: "develop", fetchRemote: null } }, { behind: 0, localBranch: true }),
      { kind: "up-to-date" },
    );
    expect(text()).toContain(tw("integration.upToDate"));
    expect(button(tw("integration.update", "develop"))!.disabled).toBe(true);
  });

  it("the conflict session saves without its own snapshot", async () => {
    await mount();
    expect(fakes.sessionOpts).toEqual(expect.objectContaining({ rememberFolders: false, snapshotOnSave: false }));
  });

  it("an agent working: the click shows the refusal, no update", async () => {
    await mount({ agentState: "working" });
    await setState(snapshot());
    updateButton()!.click();
    await settle();
    expect(text()).toContain(tw("integration.agentWorking"));
    expect(fakes.updater!.update).not.toHaveBeenCalled();
  });

  it("an agent unknown: the refusal with Update anyway, which updates anyway", async () => {
    await mount({ agentState: "unknown" });
    await setState(snapshot(), { kind: "conflicts", files: 3, auto: 2, manual: 1, estimate: 5 });
    fakes.updater!.update.mockResolvedValue({ kind: "up-to-date" } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    expect(text()).toContain(tw("integration.agentUnknown"));
    expect(text()).not.toContain(tw("integration.agentWorking"));
    expect(fakes.updater!.update).not.toHaveBeenCalled();
    button(tw("integration.updateAnyway"))!.click();
    await settle();
    expect(fakes.updater!.update).toHaveBeenCalledWith({ plan: PLAN, agent: "unknown", anyway: true, estimate: 5 });
    expect(text()).toContain(tw("integration.alreadyUpToDate"));
  });

  it("uncommitted changes: the refusal, and Open Files emits show-files", async () => {
    await mount();
    await setState(snapshot({ status: { branch: "feat", staged: [], unstaged: [{ path: "a", status: "M" }], untracked: [], conflicted: [] } as never }));
    updateButton()!.click();
    await settle();
    expect(text()).toContain(tw("integration.dirty"));
    expect(fakes.updater!.update).not.toHaveBeenCalled();
    button(tw("integration.openFiles"))!.click();
    expect(emitted).toContainEqual(["show-files"]);
  });

  it("running: Update disabled, the fetch named with its remote", async () => {
    await mount();
    await setState(snapshot());
    let done!: (r: UpdateResult) => void;
    fakes.updater!.update.mockImplementation(() => {
      fakes.updater!.running.value = true;
      fakes.updater!.stage.value = "fetching";
      return new Promise<UpdateResult>((r) => (done = r));
    });
    updateButton()!.click();
    await settle();
    expect(updateButton()!.disabled).toBe(true);
    expect(text()).toContain(tw("integration.fetching", "origin"));
    expect(fakes.stateOpts!.suspended.value).toBe(true);
    fakes.updater!.stage.value = "updating";
    await settle();
    expect(text()).not.toContain(tw("integration.fetching", "origin"));
    expect(text()).toContain(tw("integration.updating"));
    fakes.updater!.running.value = false;
    fakes.updater!.stage.value = null;
    done({ kind: "updated", commits: 12, resolvedFiles: 0 });
    await settle();
    expect(text()).toContain(twCount(12, "integration.updatedOne", "integration.updatedOther"));
  });

  it("a failed fetch names the remote and git's message", async () => {
    await mount();
    await setState(snapshot());
    fakes.updater!.update.mockResolvedValue({ kind: "fetch-failed", remote: "origin", message: "no network" } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    expect(text()).toContain(tw("integration.fetchFailed", "origin", "no network"));
  });

  it("an update GitWand resolved files in says so", async () => {
    await mount();
    await setState(snapshot());
    fakes.updater!.update.mockResolvedValue({ kind: "updated", commits: 1, resolvedFiles: 2 } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    expect(text()).toContain(twCount(1, "integration.updatedOne", "integration.updatedOther"));
    expect(text()).toContain(twCount(2, "integration.resolvedOne", "integration.resolvedOther"));
  });
});

describe("IntegrationMode — step 1, follow-ups", () => {
  it("the prediction's parts follow its separator key", async () => {
    await mount();
    await setState(snapshot(), { kind: "conflicts", files: 3, auto: 2, manual: 1, estimate: 5 });
    const head = twCount(3, "integration.predictConflictsOne", "integration.predictConflictsOther");
    expect(text()).toContain(`${head}${tw("integration.sepDash")}`);
  });

  it("names the files predicted to conflict, those to decide first, five at most", async () => {
    await mount();
    const file = (path: string, toDecide: number) => ({ path, kind: "text" as const, passages: 1, toDecide });
    const list = [file("auto.ts", 0), ...["a", "b", "c", "d", "e"].map((p) => file(p, 1))];
    await setState(snapshot(), { kind: "conflicts", files: 6, auto: 1, manual: 5, estimate: 1, list });
    const lines = () => [...document.querySelectorAll(".im__predicted li")].map((e) => e.textContent!.trim());
    expect(lines()).toEqual([...["a", "b", "c", "d", "e"].map((p) => `${p} 1 passage to decide`), "and 1 more"]);
    await setState(snapshot(), { kind: "merge-driver" });
    expect(lines()).toEqual([]);
    expect(text()).toContain(tw("integration.predictDriver"));
  });

  it("names the other tasks it will conflict with, five files in all, and goes to one", async () => {
    const file = (path: string, toDecide = 1) => ({ path, kind: "text" as const, passages: 1, toDecide });
    const encounters = { left: 2, tasks: [
      { path: "/one", title: "Fix login", toDecide: 3, files: [file("auto", 0), file("a"), file("b"), file("c")] },
      { path: "/two", title: "Dark mode", toDecide: 2, files: [file("d"), file("e")] },
    ] };
    await mount({ encounters });
    await setState(snapshot(), { kind: "clean" });
    const items = [...host.querySelectorAll(".im__met > li")];
    expect(items.map((li) => [...li.querySelectorAll(".im__predicted li")].map((e) => e.textContent!.trim()))).toEqual([
      ["a 1 passage to decide", "b 1 passage to decide", "c 1 passage to decide", "auto resolved by GitWand"],
      ["d 1 passage to decide", "and 1 more"],
    ]);
    const labelled = host.querySelector(".im__met")!.getAttribute("aria-labelledby")!;
    expect(document.getElementById(labelled)!.textContent).toBe("With other tasks");
    expect(text()).toContain("2 tasks of this repository are not compared");
    host.querySelectorAll<HTMLButtonElement>(".im__met-task")[1]!.click();
    expect(emitted).toEqual([["show-task", "/two"]]);
    hostProps.encounters = null;
    await settle();
    expect(host.querySelector(".im__met")).toBeNull();
  });

  it("an Updated result goes when the standing moves afterwards", async () => {
    await mount();
    await setState(snapshot());
    fakes.updater!.update.mockResolvedValue({ kind: "updated", commits: 12, resolvedFiles: 0 } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    const line = twCount(12, "integration.updatedOne", "integration.updatedOther");
    expect(text()).toContain(line);
    await setState(snapshot({}, { behind: 12 }));
    expect(text()).toContain(line); // a stale read from before the update
    await setState(snapshot({}, { behind: 0 }), { kind: "up-to-date" });
    expect(text()).toContain(line); // the update itself brought the task to 0
    await setState(snapshot({}, { behind: 3 }));
    expect(text()).not.toContain(line); // the target moved on
  });

  it("a refused click that leaves the button in place does not pull the focus later", async () => {
    await mount();
    await setState(snapshot({ status: { branch: "feat", staged: [], unstaged: [{ path: "a", status: "M" }], untracked: [], conflicted: [] } as never }));
    const b = updateButton()!;
    b.focus();
    b.click();
    await settle();
    expect(text()).toContain(tw("integration.dirty"));
    expect(document.activeElement).toBe(b);
    b.blur();
    await setState(snapshot({ status: { branch: "feat", staged: [{ path: "a", status: "M" }], unstaged: [], untracked: [], conflicted: [] } as never }));
    expect(document.activeElement).toBe(document.body);
  });

  it("the focus moves to the status line when Update anyway leaves", async () => {
    await mount({ agentState: "unknown" });
    await setState(snapshot());
    fakes.updater!.update.mockResolvedValue({ kind: "up-to-date" } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    const anyway = button(tw("integration.updateAnyway"))!;
    anyway.focus();
    anyway.click();
    await settle();
    expect(button(tw("integration.updateAnyway"))).toBeUndefined();
    expect(document.activeElement).toBe(host.querySelector(".im__status"));
  });

  it("the focus moves to the merge view's heading when it replaces Update", async () => {
    await mount();
    await setState(snapshot());
    fakes.updater!.update.mockResolvedValue({ kind: "residual", files: ["a.ts"], hunks: 1 } satisfies UpdateResult);
    const b = updateButton()!;
    b.focus();
    b.click();
    await settle();
    await setState(
      snapshot({
        repoState: { state: "merge", hasConflict: true, operationHead: "m" } as never,
        status: { branch: "feat", staged: [], unstaged: [], untracked: [], conflicted: ["a.ts"] } as never,
      }),
    );
    expect(document.activeElement?.textContent).toBe(tw("integration.mergeInProgress"));
  });
});

describe("IntegrationMode — the residual", () => {
  const merging = (conflicted: string[]) =>
    snapshot({
      repoState: { state: "merge", hasConflict: conflicted.length > 0, operationHead: "m" } as never,
      status: { branch: "feat", staged: [], unstaged: [], untracked: [], conflicted } as never,
    });

  it("a merge in progress shows the residual view and syncs git's conflicted set", async () => {
    await mount();
    fakes.session!.files.value = [{ path: "a.ts", result: { stats: { totalConflicts: 1 } } }];
    await setState(merging(["a.ts"]));
    expect(text()).toContain(tw("integration.mergeInProgress"));
    expect(host.querySelector(".ir")).not.toBeNull();
    expect(host.querySelector(".im__update")).toBeNull();
    expect(fakes.residual!.sync).toHaveBeenLastCalledWith(["a.ts"]);
    expect(button(tw("integration.finish"))!.disabled).toBe(true);
  });

  it("Finish is enabled from git's empty conflicted set, not the session's list", async () => {
    await mount();
    fakes.session!.files.value = [{ path: "a.ts", result: { stats: { totalConflicts: 0 } } }];
    await setState(merging(["a.ts"]));
    expect(button(tw("integration.finish"))!.disabled).toBe(true);
    await setState(merging([]));
    expect(button(tw("integration.finish"))!.disabled).toBe(false);
    button(tw("integration.finish"))!.click();
    expect(fakes.residual!.finish).toHaveBeenCalled();
    fakes.residual!.busy.value = true;
    await settle();
    expect(button(tw("integration.finish"))!.disabled).toBe(true);
    expect(button(tw("integration.abort"))!.disabled).toBe(true);
  });

  it("names the files only the user can settle, until they are", async () => {
    await mount();
    const stats = { stats: { totalConflicts: 0 } };
    fakes.session!.files.value = [
      { path: "a.ts", result: { stats: { totalConflicts: 1 } } },
      { path: "logo.png", markerless: { reconstructed: null }, result: stats },
      { path: "gone.ts", tree: {}, result: stats },
    ];
    await setState(merging(["a.ts", "logo.png", "gone.ts"]));
    const line = () => host.querySelector(".im__choice")?.textContent;
    expect(line()).toContain("logo.png, gone.ts");
    expect(line()).not.toContain("a.ts");
    fakes.session!.files.value = [{ path: "a.ts", result: { stats: { totalConflicts: 1 } } }];
    await settle();
    expect(line()).toBeUndefined();
  });

  it("no sync while an update runs", async () => {
    await mount();
    fakes.updater!.running.value = true;
    await setState(merging(["a.ts"]));
    expect(fakes.residual!.sync).not.toHaveBeenCalled();
  });

  it("the residual's refreshes: a decision reads the snapshot only, Finish / Abort the whole state", async () => {
    await mount();
    await fakes.residualHost!.refreshSnapshot();
    expect(fakes.state!.refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(fakes.state!.refresh).not.toHaveBeenCalled();
    await fakes.residualHost!.refresh();
    expect(fakes.state!.refresh).toHaveBeenCalledTimes(1);
  });

  it("a failed update that leaves the merge in progress keeps its reason above the residual", async () => {
    await mount();
    await setState(snapshot());
    fakes.updater!.update.mockResolvedValue({ kind: "failed", message: "pre-commit hook rejected" } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    await setState(merging([]));
    const line = tw("integration.failed", "pre-commit hook rejected");
    expect(text()).toContain(line);
    expect(host.querySelector(".ir")).not.toBeNull();
    // Finished elsewhere: the merge is over, and so is what the update said.
    await setState(snapshot({}, { behind: 0 }));
    expect(text()).not.toContain(line);
  });

  it("an update result that is not a failure goes when a merge starts", async () => {
    await mount();
    await setState(snapshot());
    fakes.updater!.update.mockResolvedValue({ kind: "up-to-date" } satisfies UpdateResult);
    updateButton()!.click();
    await settle();
    expect(text()).toContain(tw("integration.alreadyUpToDate"));
    await setState(merging(["a.ts"]));
    await setState(snapshot());
    expect(text()).not.toContain(tw("integration.alreadyUpToDate"));
  });

  it("wires the editor's and the residual view's events to the residual", async () => {
    await mount();
    fakes.session!.files.value = [{ path: "a.ts", result: { stats: { totalConflicts: 1 } } }];
    await setState(merging([]));
    const entry = { id: "m" };
    fakes.editorEmit!("applyFileMemory", "a.ts", entry);
    expect(fakes.residual!.applyMemory).toHaveBeenCalledWith("a.ts", entry);
    fakes.editorEmit!("resolve", "a.ts");
    expect(fakes.residual!.acceptProposal).toHaveBeenCalledWith("a.ts");
    fakes.editorEmit!("openExternally", "a.ts");
    expect(emitted).toContainEqual(["open-in-editor", "a.ts"]);
    button(tw("integration.finish"))!.click();
    expect(fakes.residual!.finish).toHaveBeenCalled();
    button(tw("integration.abort"))!.click();
    expect(fakes.residual!.abort).toHaveBeenCalled();
  });

  it("shows the residual's error and its unreadable files", async () => {
    await mount();
    await setState(merging(["a.ts"]));
    fakes.residual!.error.value = "save failed";
    fakes.residual!.unreadable.value = "unreadable c.bin";
    await settle();
    const alerts = [...host.querySelectorAll("[role='alert']")].map((a) => a.textContent?.trim());
    expect(alerts).toEqual(expect.arrayContaining(["save failed", "unreadable c.bin"]));
  });
});

describe("IntegrationMode — steps 2 and 3", () => {
  it("not GitHub: no PR information", async () => {
    vi.mocked(gitRemoteInfo).mockResolvedValue({ provider: "gitlab" } as never);
    await mount();
    await setState(snapshot());
    expect(text()).toContain(tw("integration.noPrInfo"));
  });

  it("no PR for the branch", async () => {
    await mount();
    await setState(snapshot());
    expect(ghBranchPr).toHaveBeenCalledWith("/repo", "feat", "open");
    expect(text()).toContain(tw("integration.noPr"));
  });

  it("an open PR with failing CI: the lines and their links", async () => {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, state) =>
      state === "open" ? ({ number: 412, url: PR_URL } as never) : null,
    );
    vi.mocked(ghPrChecks).mockResolvedValue([
      { name: "a", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "" },
      ...Array.from({ length: 7 }, (_, i) => ({ name: `p${i}`, state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" })),
    ]);
    await mount();
    await setState(snapshot());
    expect(text()).toContain(tw("integration.prOpen", 412));
    const ci = `${twCount(1, "integration.ciFailingOne", "integration.ciFailingOther")}${tw("integration.sepDot")}${twCount(7, "integration.ciPassingOne", "integration.ciPassingOther")}`;
    expect(text()).toContain(ci);
    expect(text()).toContain("1 failing · 7 passing");
    const prLink = host.querySelector(`button[aria-label="${tw("integration.openOnForge")}"]`) as HTMLButtonElement;
    const ciLink = host.querySelector(`button[aria-label="${tw("integration.openChecks")}"]`) as HTMLButtonElement;
    expect(host.querySelectorAll(`button[aria-label="${tw("integration.openOnForge")}"]`)).toHaveLength(1);
    prLink.click();
    ciLink.click();
    expect(openExternalUrl).toHaveBeenNthCalledWith(1, PR_URL);
    expect(openExternalUrl).toHaveBeenNthCalledWith(2, `${PR_URL}/checks`);
  });

  it("unmount stops the PR poll", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await mount();
    await setState(snapshot());
    expect(ghBranchPr).toHaveBeenCalledTimes(3); // open, merged, then closed
    app!.unmount();
    app = null;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(ghBranchPr).toHaveBeenCalledTimes(3);
  });

  it("hidden with the focus inside, it gives the focus up; a focus elsewhere is left alone", async () => {
    await mount();
    const root = document.querySelector<HTMLElement>(".im")!;
    const field = root.appendChild(document.createElement("input"));
    field.focus();
    expect(document.activeElement).toBe(field);
    hostProps.shown = false;
    await nextTick();
    expect(root.contains(document.activeElement)).toBe(false);
    hostProps.shown = true;
    await nextTick();
    const outside = document.body.appendChild(document.createElement("input"));
    outside.focus();
    hostProps.shown = false;
    await nextTick();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("hidden stops the poll; shown again reads at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await mount();
    await setState(snapshot());
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(ghBranchPr).toHaveBeenCalledTimes(6); // the 60 s poll ran once
    hostProps.shown = false;
    await settle();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(ghBranchPr).toHaveBeenCalledTimes(6);
    hostProps.shown = true;
    await settle();
    expect(ghBranchPr).toHaveBeenCalledTimes(9);
  });

  it("before the state is read the PR is not looked up: an old merged PR never shows as the task's", async () => {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, st) =>
      st === "merged" ? ({ number: 9, url: PR_URL, base: "main", head_ref_oid: "old", merged_at: "x", merge_commit_oid: "m", is_draft: false } as never) : null,
    );
    await mount();
    expect(ghBranchPr).not.toHaveBeenCalled();
    expect(button(tw("integration.archive"))).toBeUndefined();
    await setState(snapshot());
    expect(ghBranchPr).toHaveBeenCalledWith("/repo", "feat", "merged");
    expect(button(tw("integration.archive"))).toBeUndefined();
  });

  it("an upstream whose remote branch is gone still looks up the closed PR (\"#N was closed\" stays)", async () => {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, st) =>
      st === "closed" ? ({ number: 5, url: PR_URL, base: "main", head_ref_oid: "old", merged_at: null, merge_commit_oid: null, is_draft: false } as never) : null,
    );
    vi.mocked(gitExec).mockImplementation(async (_c, args) =>
      ({ stdout: args.join(" ") === "config --get branch.feat.remote" ? "origin\n" : "", stderr: "", exitCode: 0 }) as never);
    await mount();
    await setState(snapshot({
      status: { branch: "feat", remote: null, pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: false, staged: [], unstaged: [], untracked: [], conflicted: [] } as never,
    }));
    expect(ghBranchPr).toHaveBeenCalledWith("/repo", "feat", "closed");
    expect(gitExec).toHaveBeenCalledWith("/task", ["config", "--get", "branch.feat.remote"]);
    expect(text()).toContain(tw("integration.prevClosed", 5));
  });

  it("Generate reads in the repository, whose AI template applies", async () => {
    fakes.aiOn = true;
    await mount();
    await setState(snapshot({
      status: { branch: "feat", remote: "origin/feat", pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true, staged: [], unstaged: [], untracked: [], conflicted: [] } as never,
    }));
    button(tw("integration.generate"))!.click();
    await settle();
    expect(fakes.generate).toHaveBeenCalledWith("/repo", "feat", "origin/main", { locale: "en" });
  });

  it("hidden: no PR lookup", async () => {
    await mount({ shown: false });
    expect(gitRemoteInfo).not.toHaveBeenCalled();
    expect(ghBranchPr).not.toHaveBeenCalled();
  });
});

describe("IntegrationMode — push, PR and merge wired", () => {
  const OPEN_PR = { number: 412, url: PR_URL, base: "main", head_ref_oid: "h", merged_at: null, merge_commit_oid: null, is_draft: false };
  const GIT_STATUS = { branch: "feat", remote: "origin/feat", pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true, staged: [], unstaged: [], untracked: [], conflicted: [] };

  function openPr(state: "open" | "merged" = "open") {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === state ? (OPEN_PR as never) : null));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: false, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
  }

  it("Merge asks first, then merges pinned to the shown head and remembers the method", async () => {
    openPr();
    vi.mocked(ghMergePr).mockReset().mockResolvedValue(undefined as never);
    // The merge re-reads the task: pushed, at the shown head.
    vi.mocked(getGitStatus).mockReset().mockResolvedValue(GIT_STATUS as never);
    vi.mocked(gitExec).mockImplementation(async (_c, args) =>
      ({ stdout: args[0] === "rev-parse" ? "h\n" : "", stderr: "", exitCode: 0 }) as never);
    confirmAnswer = true;
    localStorage.clear();
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    const select = host.querySelector("select") as HTMLSelectElement;
    select.value = "squash";
    select.dispatchEvent(new Event("change"));
    await settle();
    button(tw("integration.merge"))!.click();
    await settle();
    const confirm = mergeConfirmMessage({ number: 412, base: "main", method: "squash" });
    expect(confirmAsked).toEqual([expect.objectContaining({ title: confirm.title, message: confirm.message })]);
    expect(ghMergePr).toHaveBeenCalledWith("/repo", 412, "squash", { matchHeadSha: "h", keepBranch: true });
    expect(getGitStatus).toHaveBeenCalledWith("/task");
    expect(gitExec).toHaveBeenCalledWith("/task", ["rev-parse", "--verify", "-q", "HEAD"]);
    expect(localStorage.getItem("gitwand.integration.mergeMethod:/repo")).toBe("squash");
    expect(fakes.state!.refresh).toHaveBeenCalled();
  });

  it("Merge declined: nothing merged", async () => {
    openPr();
    vi.mocked(ghMergePr).mockReset();
    confirmAnswer = false;
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    button(tw("integration.merge"))!.click();
    await settle();
    expect(confirmAsked).toHaveLength(1);
    expect(ghMergePr).not.toHaveBeenCalled();
  });

  it("an agent working refuses the merge before asking", async () => {
    openPr();
    vi.mocked(ghMergePr).mockReset();
    confirmAnswer = true;
    await mount({ agentState: "working" });
    await setState(snapshot({ status: GIT_STATUS as never }));
    button(tw("integration.merge"))!.click();
    await settle();
    expect(text()).toContain(tw("integration.mergeAgentWorking"));
    expect(confirmAsked).toHaveLength(0);
    expect(ghMergePr).not.toHaveBeenCalled();
  });

  it("Push with nothing to push after the fetch: says so", async () => {
    const ahead = { ...GIT_STATUS, ahead: 1 };
    vi.mocked(getGitStatus).mockReset().mockResolvedValueOnce(ahead as never).mockResolvedValue(GIT_STATUS as never);
    vi.mocked(gitFetch).mockReset().mockResolvedValue({ success: true, message: "" } as never);
    vi.mocked(gitExec).mockImplementation(async (_c, args) =>
      ({ stdout: args.join(" ") === "remote" ? "origin\n" : "", stderr: "", exitCode: 0 }) as never);
    vi.mocked(gitPush).mockReset();
    await mount();
    await setState(snapshot({ status: ahead as never }));
    button(tw("integration.push"))!.click();
    await settle();
    expect(gitFetch).toHaveBeenCalledWith("/task", undefined, "origin");
    expect(gitPush).not.toHaveBeenCalled();
    expect(text()).toContain(tw("integration.stopped.upToDate"));
  });

  it("no checks read while GitHub says UNSTABLE: no Merge, GitHub's report said with the checks link (D1, I1)", async () => {
    openPr();
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: false, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", canMerge: true } as never);
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    expect(text()).toContain(tw("integration.block.githubUnstable"));
    expect(button(tw("integration.merge"))).toBeUndefined();
  });

  it("CI registered after the mode's read: the merge re-reads the checks and refuses (D1)", async () => {
    openPr();
    vi.mocked(ghMergePr).mockReset();
    vi.mocked(getGitStatus).mockReset().mockResolvedValue(GIT_STATUS as never);
    vi.mocked(gitExec).mockImplementation(async (_c, args) =>
      ({ stdout: args[0] === "rev-parse" ? "h\n" : "", stderr: "", exitCode: 0 }) as never);
    confirmAnswer = true;
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    expect(button(tw("integration.merge"))).toBeDefined();
    vi.mocked(ghPrChecks).mockResolvedValue([{ name: "ci", state: "IN_PROGRESS", conclusion: "", detailsUrl: "" }]);
    button(tw("integration.merge"))!.click();
    await settle();
    expect(ghMergePr).not.toHaveBeenCalled();
    expect(text()).toContain(tw("integration.block.ciRunning"));
    expect(button(tw("integration.merge"))).toBeUndefined();
  });

  it("marked ready: no checks yet holds Merge for 20 s, then it shows by itself (m6)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let draft = true;
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? ({ ...OPEN_PR, is_draft: draft } as never) : null));
    vi.mocked(ghPrDetail).mockImplementation(async () => ({ state: "OPEN", draft, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true }) as never);
    vi.mocked(ghPrReady).mockReset().mockImplementation(async () => void (draft = false));
    vi.mocked(getGitStatus).mockReset().mockResolvedValue(GIT_STATUS as never);
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    button(tw("integration.ready"))!.click();
    await settle();
    expect(text()).toContain(tw("integration.block.checksStarting"));
    expect(button(tw("integration.merge"))).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(text()).not.toContain(tw("integration.block.checksStarting"));
    expect(button(tw("integration.merge"))).toBeDefined();
  });

  it("marked ready: the PR is read again at the live interval, no checks showing (D1)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? ({ ...OPEN_PR, is_draft: true } as never) : null));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: true, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
    vi.mocked(ghPrReady).mockReset().mockResolvedValue(undefined as never);
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    button(tw("integration.ready"))!.click();
    await settle();
    expect(ghPrReady).toHaveBeenCalledWith("/repo", 412);
    const before = vi.mocked(ghPrChecks).mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(vi.mocked(ghPrChecks).mock.calls.length).toBeGreaterThan(before);
  });

  it("checks unreadable: said so with the checks link, no Merge; Retry reads again and recovers (D2)", async () => {
    openPr();
    vi.mocked(ghPrChecks).mockRejectedValue(new Error("HTTP 403"));
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    expect(text()).toContain(tw("integration.ciUnreadable"));
    expect(text()).toContain(tw("integration.block.ciUnreadable"));
    expect(text()).not.toContain(tw("integration.block.unknown"));
    expect(button(tw("integration.merge"))).toBeUndefined();
    expect(host.querySelector(`button[aria-label="${tw("integration.openChecks")}"]`)).toBeTruthy();
    vi.mocked(ghPrChecks).mockResolvedValue([{ name: "ci", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" }]);
    button(tw("integration.retry"))!.click();
    await settle();
    expect(text()).not.toContain(tw("integration.ciUnreadable"));
    expect(button(tw("integration.merge"))).toBeDefined();
  });

  it("merged: Archive the task goes up", async () => {
    openPr("merged");
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    button(tw("integration.archive"))!.click();
    expect(emitted).toEqual([["archive"]]);
  });
});

describe("IntegrationMode — the PR follows the local HEAD", () => {
  const MERGED = { number: 412, url: PR_URL, base: "main", head_ref_oid: "h", merged_at: "2026-12-07T10:00:00Z", merge_commit_oid: "m", is_draft: false };
  const GIT_STATUS = { branch: "feat", remote: "origin/feat", pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true, staged: [], unstaged: [], untracked: [], conflicted: [] };

  it("a new local commit after the merge reads the PR again: the standing is none, with the merged one as previous", async () => {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "merged" ? (MERGED as never) : null));
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    expect(button(tw("integration.archive"))).toBeTruthy();
    const before = vi.mocked(ghBranchPr).mock.calls.length;
    await setState(snapshot({ status: GIT_STATUS as never }, { headOid: "h2" }));
    expect(vi.mocked(ghBranchPr).mock.calls.length).toBeGreaterThan(before);
    expect(button(tw("integration.archive"))).toBeUndefined();
  });

  it("the first read is not news; one that differs says the PR moved, once", async () => {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "merged" ? (MERGED as never) : null));
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }));
    expect(prMoved).toBe(0);
    await setState(snapshot({ status: GIT_STATUS as never }, { headOid: "h2" }));
    expect(prMoved).toBe(1);
  });

  it("a local HEAD change while hidden reads nothing; shown again, the PR is read against the new head", async () => {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "merged" ? (MERGED as never) : null));
    await mount({ shown: false });
    await setState(snapshot({ status: GIT_STATUS as never }, { headOid: "h" }));
    await setState(snapshot({ status: GIT_STATUS as never }, { headOid: "h2" }));
    expect(ghBranchPr).not.toHaveBeenCalled();
    hostProps.shown = true;
    await settle();
    expect(ghBranchPr).toHaveBeenCalledWith("/repo", "feat", "merged");
    // Read against h2: the PR merged at h is no longer the task's.
    expect(button(tw("integration.archive"))).toBeUndefined();
    expect(text()).toContain(tw("integration.prevMerged", 412));
  });
});

describe("IntegrationMode — lifecycle", () => {
  it("catchUp forwards to the state, unsavedFiles names the files decided on screen only; unmount disposes the update", async () => {
    let inst: { catchUp(): void; unsavedFiles(): string[]; lost(): { files: string[]; prText: boolean } } | null = null;
    hostProps = reactive({ shown: true, agentState: null }) as typeof hostProps;
    host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp(
      defineComponent({
        setup: () => () =>
          h(IntegrationMode, {
            ref: (r: unknown) => void (inst = r as typeof inst),
            taskPath: "/task", repoPath: "/repo", branch: "feat", shown: true, watcher: null, agentState: null,
          }),
      }),
    );
    app.mount(host);
    await settle();
    inst!.catchUp();
    expect(fakes.state!.catchUp).toHaveBeenCalled();
    expect(inst!.unsavedFiles()).toEqual([]);
    fakes.residual!.unsaved.value = ["a.txt", "b.txt"];
    expect(inst!.unsavedFiles()).toEqual(["a.txt", "b.txt"]);
    expect(inst!.lost()).toEqual({ files: ["a.txt", "b.txt"], prText: false });
    const updater = fakes.updater!;
    app.unmount();
    app = null;
    expect(updater.dispose).toHaveBeenCalled();
  });
});

describe("IntegrationMode — send work to the agent", () => {
  const OPEN_PR = { number: 412, url: PR_URL, base: "main", head_ref_oid: "h", merged_at: null, merge_commit_oid: null, is_draft: false };
  const PUBLISHED = { branch: "feat", remote: "origin/feat", pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true, staged: [], unstaged: [], untracked: [], conflicted: [] };
  const UNPUBLISHED = { ...PUBLISHED, remote: null, remoteBranchExists: false };
  const FAILED = [
    { name: "test", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/test" },
    { name: "lint", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "" },
    { name: "build", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" },
  ];
  const ciSend = () => button(tw("integration.ciSend"));
  const ask = () => button(tw("integration.askAgentPr"));
  const step = (n: 2 | 3) => host.querySelector(`[aria-labelledby="im-step${n}"]`) as HTMLElement;

  function failingPr() {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? (OPEN_PR as never) : null));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: false, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
    vi.mocked(ghPrChecks).mockResolvedValue(FAILED as never);
  }
  function provideAgent(outcomes: SendOutcome[] = ["pasted"]) {
    agentSendFake = { reason: ref<string | null>(null), busy: ref(false), send: vi.fn(async (_p: string, _t: string): Promise<SendOutcome> => outcomes.shift() ?? "pasted") };
    return agentSendFake;
  }

  it("not provided: neither button, even with failing CI or the form", async () => {
    failingPr();
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    expect(text()).toContain(twCount(2, "integration.ciFailingOne", "integration.ciFailingOther"));
    expect(ciSend()).toBeUndefined();
    vi.mocked(ghBranchPr).mockReset().mockResolvedValue(null);
    await setState(snapshot({ status: { ...PUBLISHED } as never }, { headOid: "h2" }));
    expect(host.querySelector("form")).not.toBeNull();
    expect(ask()).toBeUndefined();
  });

  it("failing CI: Send to agent pastes the failing checks into the task's agent", async () => {
    failingPr();
    const a = provideAgent();
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    ciSend()!.click();
    await settle();
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(a.send).toHaveBeenCalledWith(
      "/task",
      ciFailureText({
        number: 412,
        branch: "feat",
        failed: [
          { name: "lint", conclusion: "FAILURE", url: "" },
          { name: "test", conclusion: "FAILURE", url: "https://ci/test" },
        ],
      }),
    );
    expect(text()).not.toContain(tw("pr.send.failed"));
  });

  it("the disabled reason follows the agent tabs (read inside a computed)", async () => {
    failingPr();
    const a = provideAgent();
    a.reason.value = tw("pr.send.noAgent");
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    expect(ciSend()!.disabled).toBe(true);
    expect(ciSend()!.title).toBe(tw("pr.send.noAgent"));
    a.reason.value = null;
    await settle();
    expect(ciSend()!.disabled).toBe(false);
    expect(ciSend()!.title).toBe(tw("integration.ciSendTitle"));
  });

  it("a failed CI send shows the failure line in step 3; a click while a send runs leaves it; the next send clears it", async () => {
    failingPr();
    const a = provideAgent(["failed", "pasted"]);
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    ciSend()!.click();
    await settle();
    expect(step(3).textContent).toContain(tw("pr.send.failed"));
    expect(step(2).textContent).not.toContain(tw("pr.send.failed"));
    // A send running elsewhere: the click is ignored, the line stays.
    a.busy.value = true;
    ciSend()!.click();
    await settle();
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(step(3).textContent).toContain(tw("pr.send.failed"));
    a.busy.value = false;
    ciSend()!.click(); // pasted
    await settle();
    expect(text()).not.toContain(tw("pr.send.failed"));
  });

  it("an ignored outcome shows nothing", async () => {
    failingPr();
    provideAgent(["ignored"]);
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    ciSend()!.click();
    await settle();
    expect(text()).not.toContain(tw("pr.send.failed"));
  });

  it("a late failure never brings back a line once its context went (the offer changed, the CI passed)", async () => {
    failingPr();
    vi.mocked(ghBranchPr).mockResolvedValue(null);
    const a = provideAgent();
    let finish!: (o: SendOutcome) => void;
    a.send.mockImplementation(() => new Promise<SendOutcome>((r) => (finish = r)));
    await mount();
    await setState(snapshot({ status: UNPUBLISHED as never }));
    ask()!.click();
    await settle();
    await setState(snapshot({ status: PUBLISHED as never })); // pushed meanwhile: the offer is now the form
    finish("failed");
    await settle();
    expect(text()).not.toContain(tw("pr.send.failed"));

    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? (OPEN_PR as never) : null));
    await setState(snapshot({ status: PUBLISHED as never }, { headOid: "h2" }));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: false, headSha: "h2", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
    ciSend()!.click();
    await settle();
    vi.mocked(ghPrChecks).mockResolvedValue([{ name: "test", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" }] as never);
    await setState(snapshot({ status: PUBLISHED as never }, { headOid: "h3" }));
    expect(ciSend()).toBeUndefined();
    finish("failed");
    await settle();
    expect(text()).not.toContain(tw("pr.send.failed"));
  });

  it("the form shown: Ask the agent pastes the instruction, as a draft when the box is ticked", async () => {
    const a = provideAgent();
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    ask()!.click();
    await settle();
    expect(a.send).toHaveBeenLastCalledWith("/task", openPrText({ branch: "feat", base: "main", draft: false }));
    const box = host.querySelector("form input[type='checkbox']") as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    await settle();
    ask()!.click();
    await settle();
    expect(a.send).toHaveBeenLastCalledWith("/task", openPrText({ branch: "feat", base: "main", draft: true }));
  });

  it("a base equal to the branch: Ask is disabled with its reason and sends nothing", async () => {
    const a = provideAgent();
    await mount();
    await setState(snapshot({ status: PUBLISHED as never, plan: { ref: "origin/feat", fetchRemote: "origin" } as never }));
    const b = ask();
    expect(b).toBeDefined();
    expect(b!.disabled).toBe(true);
    expect(b!.title).toBe(tw("integration.askAgentSameBase"));
    b!.click();
    await settle();
    expect(a.send).not.toHaveBeenCalled();
  });

  it("push first: never as a draft, even with the (hidden) box ticked", async () => {
    const a = provideAgent();
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    const box = host.querySelector("form input[type='checkbox']") as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    await settle();
    await setState(snapshot({ status: UNPUBLISHED as never }));
    expect(host.querySelector("form")).toBeNull();
    ask()!.click();
    await settle();
    expect(a.send).toHaveBeenLastCalledWith("/task", openPrText({ branch: "feat", base: "main", draft: false }));
  });

  it("a failed ask shows the failure line in step 2 only; pasted clears it", async () => {
    provideAgent(["failed", "pasted"]);
    await mount();
    await setState(snapshot({ status: UNPUBLISHED as never }));
    ask()!.click();
    await settle();
    expect(step(2).textContent).toContain(tw("pr.send.failed"));
    expect(step(3)?.textContent ?? "").not.toContain(tw("pr.send.failed"));
    ask()!.click();
    await settle();
    expect(text()).not.toContain(tw("pr.send.failed"));
  });

  it("a failure line goes with what it was about: the PR opened, the CI no longer failing", async () => {
    failingPr();
    vi.mocked(ghBranchPr).mockResolvedValue(null);
    provideAgent(["failed", "failed"]);
    await mount();
    await setState(snapshot({ status: UNPUBLISHED as never }));
    ask()!.click();
    await settle();
    expect(step(2).textContent).toContain(tw("pr.send.failed"));
    // The agent opened the PR (failing CI): the ask's line goes, and the CI send fails in step 3.
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? (OPEN_PR as never) : null));
    await setState(snapshot({ status: PUBLISHED as never }, { headOid: "h2" }));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: false, headSha: "h2", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
    expect(step(2).textContent).not.toContain(tw("pr.send.failed"));
    ciSend()!.click();
    await settle();
    expect(step(3).textContent).toContain(tw("pr.send.failed"));
    vi.mocked(ghPrChecks).mockResolvedValue([{ name: "test", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" }] as never);
    await setState(snapshot({ status: PUBLISHED as never }, { headOid: "h3" }));
    expect(text()).not.toContain(tw("pr.send.failed"));
  });
});

describe("IntegrationMode — the steps as cards on a rail", () => {
  const PR = { number: 412, url: PR_URL, base: "main", head_ref_oid: "h", merged_at: null, merge_commit_oid: null, is_draft: false };
  const GIT_STATUS = { branch: "feat", remote: "origin/feat", pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true, staged: [], unstaged: [], untracked: [], conflicted: [] };
  const steps = () => [...host.querySelectorAll<HTMLElement>(".im__step")];

  it("each step has a rail dot and a card", async () => {
    await mount();
    await setState(snapshot());
    expect(host.querySelectorAll(".im__step > .im__rail .im__dot")).toHaveLength(3);
    expect(host.querySelectorAll(".im__step > .im__card")).toHaveLength(3);
    expect(host.querySelector(".im__num")).toBeNull();
    // The steps sit in the body's step column; the rail line joins steps 1–2 and 2–3 only.
    expect(host.querySelectorAll(".im > .im__body > .im__steps > .im__step")).toHaveLength(3);
    expect(host.querySelectorAll(".im__rail-line")).toHaveLength(2);
    expect(steps()[2].querySelector(".im__rail-line")).toBeNull();
    for (const r of host.querySelectorAll(".im__rail")) expect(r.getAttribute("aria-hidden")).toBe("true");
  });

  it("step states follow the snapshot and the PR", async () => {
    await mount();
    await setState(snapshot({}, { behind: 3 }));
    let [s1, s2, s3] = steps();
    expect(s1.dataset.state).toBe("current");
    expect(s1.getAttribute("aria-current")).toBe("step");
    expect(s2.getAttribute("aria-current")).toBeNull();
    expect(s3.dataset.state).toBe("later");
    expect(s3.querySelector(".im__later")?.textContent).toBe(tw("integration.step3Later"));
    expect(s1.querySelector(".im__dot svg")).toBeNull();
    expect(s1.querySelector(".im__dot")!.textContent).toBe("1");
    app!.unmount();
    host.remove();

    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? (PR as never) : null));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: false, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }, { behind: 0 }));
    [s1, s2, s3] = steps();
    expect(s1.dataset.state).toBe("done");
    expect(s1.querySelector(".im__dot svg")).not.toBeNull();
    expect(s1.querySelector("h2")!.textContent!.endsWith(tw("integration.stepDone"))).toBe(true);
    expect(s2.dataset.state).toBe("done");
    expect(s3.dataset.state).toBe("current");
    expect(s3.getAttribute("aria-current")).toBe("step");
    expect(host.querySelector(".im__later")).toBeNull();
  });

  it("a merge outside this task, or a standing not read, never reads as up to date", async () => {
    await mount();
    await setState(
      snapshot({
        ownTarget: true,
        repoState: { state: "merge", hasConflict: true, operationHead: "m" } as never,
        status: { branch: "main", staged: [], unstaged: [], untracked: [], conflicted: ["a.ts"] } as never,
      }),
    );
    expect(steps()[0].dataset.state).toBe("open");
    await setState(snapshot({ standing: null }));
    expect(steps()[0].dataset.state).toBe("open");
    expect(steps()[0].querySelector(".im__dot svg")).toBeNull();
  });

  it("no step 3 later line on a draft: the draft line alone", async () => {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? ({ ...PR, is_draft: true } as never) : null));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: true, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }, { behind: 0 }));
    const s3 = steps()[2];
    expect(s3.dataset.state).toBe("later");
    expect(s3.querySelector(".im__later")).toBeNull();
    expect(text()).not.toContain(tw("integration.step3Later"));
    const lines = [...s3.querySelectorAll(".im__step-body p")].map((p) => p.textContent?.trim());
    expect(lines).toEqual([tw("integration.draftNoMerge")]);
  });
});

describe("IntegrationMode — step 1's blocked fact", () => {
  it("a merge with no target is blocked: step 1 open, never current", async () => {
    await mount();
    await setState(
      snapshot({
        target: null, plan: null, standing: null,
        repoState: { state: "merge", hasConflict: true, operationHead: "m" } as never,
        status: { branch: "feat", staged: [], unstaged: [], untracked: [], conflicted: ["a.ts"] } as never,
      }),
    );
    const s1 = host.querySelector<HTMLElement>(".im__step")!;
    expect(s1.dataset.state).toBe("open");
    expect(s1.getAttribute("aria-current")).toBeNull();
    expect(s1.querySelector(".im__dot svg")).toBeNull();
  });

  it("only step 2's status box carries the hide-when-empty modifier", async () => {
    await mount();
    await setState(snapshot());
    const boxes = [...host.querySelectorAll(".im__status")];
    expect(boxes.filter((b) => b.classList.contains("im__status--publish"))).toHaveLength(1);
    expect(host.querySelectorAll(".im__step")[1].querySelector(".im__status--publish")).not.toBeNull();
  });
});

describe("IntegrationMode — buttons by level", () => {
  const PR = { number: 412, url: PR_URL, base: "main", head_ref_oid: "h", merged_at: null, merge_commit_oid: null, is_draft: false };
  const GIT_STATUS = { branch: "feat", remote: "origin/feat", pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true, staged: [], unstaged: [], untracked: [], conflicted: [] };
  const DETAIL = { state: "OPEN", draft: false, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true };
  function prAs(state: "open" | "merged") {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) =>
      s === state ? ({ ...PR, ...(state === "merged" ? { merged_at: "2026-12-07T10:00:00Z", merge_commit_oid: "m" } : {}) } as never) : null,
    );
    vi.mocked(ghPrDetail).mockResolvedValue(DETAIL as never);
  }

  it("one primary at most, in the current card", async () => {
    const setups: Array<[string, () => void, IntegrationSnapshot]> = [
      ["behind, no PR", () => {}, snapshot()],
      ["up to date, push ahead", () => {}, snapshot({ status: { ...GIT_STATUS, ahead: 2 } as never }, { behind: 0 })],
      ["PR open", () => prAs("open"), snapshot({ status: GIT_STATUS as never }, { behind: 0 })],
      ["PR merged", () => prAs("merged"), snapshot({ status: GIT_STATUS as never }, { behind: 0 })],
      ["draft PR, push ahead", () => {
        vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? ({ ...PR, is_draft: true } as never) : null));
        vi.mocked(ghPrDetail).mockResolvedValue({ ...DETAIL, draft: true } as never);
      }, snapshot({ status: { ...GIT_STATUS, ahead: 1 } as never }, { behind: 0 })],
    ];
    for (const [name, arrange, snap] of setups) {
      arrange();
      await mount();
      await setState(snap);
      const primaries = [...host.querySelectorAll<HTMLElement>(".ws-btn--primary")];
      expect(primaries.length, name).toBeLessThanOrEqual(1);
      for (const p of primaries) expect(p.closest<HTMLElement>(".im__step")!.dataset.state, name).toBe("current");
      // A current step's lead action is the primary one in each of these set-ups.
      expect(primaries, name).toHaveLength(1);
      expect(host.querySelectorAll(".btn--primary, .btn--ghost"), name).toHaveLength(0);
      app!.unmount();
      app = null;
      host.remove();
      vi.mocked(ghBranchPr).mockReset().mockResolvedValue(null);
      vi.mocked(ghPrDetail).mockReset().mockResolvedValue({ headSha: "", mergeable: "", mergeStateStatus: "", canMerge: null } as never);
    }
  });

  it("a merge in progress on a merged-PR task: one primary, Finish, and one current card", async () => {
    prAs("merged");
    await mount();
    await setState(
      snapshot(
        {
          repoState: { state: "merge", hasConflict: false, operationHead: "m" } as never,
          status: { ...GIT_STATUS, conflicted: [] } as never,
        },
        { behind: 0 },
      ),
    );
    await settle();
    // The PR was read as merged (Archive is shown), yet the merge is what is finished first.
    expect(button(tw("integration.archive"))).not.toBeNull();
    const primaries = [...host.querySelectorAll<HTMLElement>(".ws-btn--primary")];
    expect(primaries).toHaveLength(1);
    expect(primaries[0].textContent?.trim()).toBe(tw("integration.finish"));
    expect(host.querySelectorAll('[data-state="current"]')).toHaveLength(1);
    expect(host.querySelectorAll<HTMLElement>(".im__step")[0].dataset.state).toBe("current");
  });

  it("forge unreadable, pushed and up to date: step 2 is not checked, step 3 is a plain card", async () => {
    vi.mocked(gitRemoteInfo).mockResolvedValue({ provider: "gitlab" } as never);
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }, { behind: 0 }));
    const [s1, s2, s3] = [...host.querySelectorAll<HTMLElement>(".im__step")];
    expect(s1.dataset.state).toBe("done");
    expect(s2.dataset.state).toBe("current");
    expect(s2.querySelector(".im__dot svg")).toBeNull();
    expect(s2.querySelector(".im__dot")!.textContent).toBe("2");
    expect(s3.dataset.state).toBe("open");
    expect(s3.querySelector(".im__later")).toBeNull();
    expect(text()).toContain(tw("integration.noPrInfo"));
    // A current step with nothing to do here: no primary is invented.
    expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(0);
  });

  it("Update is primary when step 1 is current", async () => {
    await mount();
    await setState(snapshot());
    expect([...host.querySelector(".im__update")!.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--primary", "ws-btn--sm", "im__update"]));
  });

  it("Update is secondary when step 1 is not current", async () => {
    prAs("open");
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }, { behind: 0 }), { kind: "up-to-date" });
    const u = host.querySelector<HTMLButtonElement>(".im__update")!;
    expect(host.querySelectorAll<HTMLElement>(".im__step")[0].dataset.state).not.toBe("current");
    expect([...u.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--secondary", "ws-btn--sm"]));
    expect(u.classList.contains("ws-btn--primary")).toBe(false);
    expect(u.disabled).toBe(false);
    fakes.updater!.update.mockResolvedValue({ kind: "up-to-date" } satisfies UpdateResult);
    u.click();
    await settle();
    expect(fakes.updater!.update).toHaveBeenCalledWith(expect.objectContaining({ plan: PLAN }));
  });

  it("step 1's Update anyway and Open Files are secondary and link", async () => {
    await mount({ agentState: "unknown" });
    await setState(snapshot());
    updateButton()!.click();
    await settle();
    expect([...button(tw("integration.updateAnyway"))!.classList]).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm"]);
    app!.unmount();
    app = null;
    host.remove();
    await mount();
    await setState(snapshot({ status: { branch: "feat", staged: [], unstaged: [{ path: "a", status: "M" }], untracked: [], conflicted: [] } as never }));
    updateButton()!.click();
    await settle();
    expect([...button(tw("integration.openFiles"))!.classList]).toEqual(["btn", "ws-btn--link", "ws-btn--sm"]);
  });

  it("no guardrails box", async () => {
    prAs("open");
    await mount();
    await setState(snapshot({ status: GIT_STATUS as never }, { behind: 0 }));
    expect(text()).not.toMatch(/Guardrails|Garde-fous/);
    expect(host.querySelector(".im__guard")).toBeNull();
  });
});

describe("IntegrationMode — where the branch stands", () => {
  it("shown with a standing, beside the steps", async () => {
    await mount();
    await setState(snapshot({}, { behind: 12, ahead: 4 }));
    const ist = host.querySelector(".im__body > .ist");
    expect(ist).not.toBeNull();
    expect(ist!.previousElementSibling?.classList.contains("im__steps")).toBe(true);
    const rows = [...ist!.querySelectorAll(".ist__rows li")].map((li) => li.textContent?.replace(/\s+/g, " ").trim());
    expect(rows).toEqual([
      `feat ${twCount(4, "integration.where.aheadOne", "integration.where.aheadOther")}`,
      `origin/main ${twCount(12, "integration.where.behindOne", "integration.where.behindOther")}`,
      tw("integration.where.base"),
    ]);
    // Step 1 keeps its own "behind · ahead" line (decision 5).
    expect(host.querySelector(".im__value")!.textContent).toBe(tw("integration.behindAhead", 12, 4));
  });

  it("not shown without a standing", async () => {
    await mount();
    await setState(snapshot({ standing: null }));
    expect(host.querySelector(".ist")).toBeNull();
  });

  it("not shown during a merge (the residual is)", async () => {
    await mount();
    fakes.session!.files.value = [{ path: "a.ts", result: { stats: { totalConflicts: 1 } } }];
    await setState(
      snapshot({
        repoState: { state: "merge", hasConflict: true, operationHead: "m" } as never,
        status: { branch: "feat", staged: [], unstaged: [], untracked: [], conflicted: ["a.ts"] } as never,
      }),
    );
    expect(host.querySelector(".ir")).not.toBeNull();
    expect(host.querySelector(".ist")).toBeNull();
  });

  it("not shown on its own target", async () => {
    await mount();
    await setState(snapshot({ ownTarget: true }));
    expect(host.querySelector(".ist")).toBeNull();
  });

  it("not shown during another operation", async () => {
    await mount();
    await setState(snapshot({ repoState: { state: "rebase_interactive", hasConflict: false, operationHead: null } as never }));
    expect(host.querySelector(".ist")).toBeNull();
  });

  it("not shown without a plan", async () => {
    await mount();
    await setState(snapshot({ target: null, plan: null, standing: null }));
    expect(host.querySelector(".ist")).toBeNull();
  });
});

describe("IntegrationMode — Fix the CI in the background", () => {
  const OPEN_PR = { number: 412, url: PR_URL, base: "main", head_ref_oid: "h", merged_at: null, merge_commit_oid: null, is_draft: false };
  const PUBLISHED = { branch: "feat", remote: "origin/feat", pushRemote: null, ahead: 0, behind: 0, aheadPush: 0, remoteBranchExists: true, staged: [], unstaged: [], untracked: [], conflicted: [] };
  const FAILED = [
    { name: "test", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/test" },
    { name: "lint", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "" },
    { name: "build", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" },
  ];
  const fix = () => button(tw("action.fixCiButton"));
  function failingPr() {
    vi.mocked(ghBranchPr).mockImplementation(async (_c, _b, s) => (s === "open" ? (OPEN_PR as never) : null));
    vi.mocked(ghPrDetail).mockResolvedValue({ state: "OPEN", draft: false, headSha: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true } as never);
    vi.mocked(ghPrChecks).mockResolvedValue(FAILED as never);
  }
  function provideRun(result: string | null = null) {
    actionRunFake = { reason: null, runByKey: vi.fn(async () => result) };
    return actionRunFake;
  }

  it("not provided: no button", async () => {
    failingPr();
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    expect(fix()).toBeUndefined();
  });

  it("a click runs fix-ci with the PR number, its URL and the failed checks", async () => {
    failingPr();
    const a = provideRun();
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    fix()!.click();
    await settle();
    expect(a.runByKey).toHaveBeenCalledTimes(1);
    expect(a.runByKey).toHaveBeenCalledWith("/task", "fix-ci", {
      prNumber: 412,
      prUrl: PR_URL,
      failed: [
        { name: "lint", conclusion: "FAILURE", url: "" },
        { name: "test", conclusion: "FAILURE", url: "https://ci/test" },
      ],
    });
  });

  it("a refusal shows in step 3's alert line; a null result shows nothing", async () => {
    failingPr();
    const a = provideRun("No can do.");
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    fix()!.click();
    await settle();
    expect(host.querySelector('[aria-labelledby="im-step3"]')!.textContent).toContain("No can do.");
    a.runByKey.mockResolvedValue(null);
    fix()!.click();
    await settle();
    expect(text()).not.toContain("No can do.");
  });

  it("a double click makes one call; the button re-enables afterwards", async () => {
    failingPr();
    const a = provideRun();
    let finish!: (v: string | null) => void;
    a.runByKey.mockImplementation(() => new Promise((r) => (finish = r)));
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    fix()!.click();
    fix()!.click();
    await settle();
    expect(a.runByKey).toHaveBeenCalledTimes(1);
    expect(fix()!.disabled).toBe(true);
    finish(null);
    await settle();
    expect(fix()!.disabled).toBe(false);
  });

  it("the main task: disabled with the reason, and never calls", async () => {
    failingPr();
    const a = provideRun();
    a.reason = "Main task";
    await mount();
    await setState(snapshot({ status: PUBLISHED as never }));
    expect(fix()!.disabled).toBe(true);
    expect(fix()!.title).toBe("Main task");
    fix()!.click();
    await settle();
    expect(a.runByKey).not.toHaveBeenCalled();
  });
});

describe("IntegrationMode — give the rest to the agent, and the residual lock", () => {
  const RESOLVE: RunOrigin = { kind: "action", key: "resolve-conflicts", source: "builtin", name: "Resolve the remaining conflicts" };
  const FIX_CI: RunOrigin = { kind: "action", key: "fix-ci", source: "builtin", name: "Fix the CI" };
  const merging = (conflicted: string[]) =>
    snapshot({
      repoState: { state: "merge", hasConflict: conflicted.length > 0, operationHead: "m" } as never,
      status: { branch: "feat", staged: [], unstaged: [], untracked: [], conflicted } as never,
    });
  const give = () => button(tw("integration.giveToAgent"));
  const locked = () => text().includes(tw("integration.residualLocked"));
  function provide(result: string | null = null) {
    actionRunFake = { reason: null, runByKey: vi.fn(async () => result) };
    runActivityFake = { origin: ref(null), asked: [] };
    return { run: actionRunFake, activity: runActivityFake };
  }
  async function mountMerging() {
    await mount();
    fakes.session!.files.value = [{ path: "a.txt", result: { stats: { totalConflicts: 1 } } }];
    await setState(merging(["a.txt"]));
  }

  it("no Action service: no button", async () => {
    await mountMerging();
    expect(host.querySelector(".ir")).not.toBeNull();
    expect(give()).toBeUndefined();
  });

  it("the click runs resolve-conflicts with git's conflicted files as known facts", async () => {
    const { run } = provide();
    await mountMerging();
    give()!.click();
    await settle();
    expect(run.runByKey).toHaveBeenCalledTimes(1);
    expect(run.runByKey).toHaveBeenCalledWith("/task", "resolve-conflicts", { conflicted: ["a.txt"] });
  });

  it("decisions held in memory only (conflicts left or a failed save): asked first; no is nothing launched, yes launches", async () => {
    const { run } = provide();
    confirmAnswer = false;
    await mountMerging();
    fakes.residual!.unsaved.value = ["a.txt", "b.txt"];
    give()!.click();
    await settle();
    expect(confirmAsked).toEqual([expect.objectContaining({
      title: tw("integration.giveUnsavedTitle"), message: tw("integration.giveUnsavedOther", 2),
    })]);
    expect(run.runByKey).not.toHaveBeenCalled();
    expect(give()!.disabled).toBe(false);
    app!.unmount();
    host.remove();
    confirmAnswer = true;
    confirmAsked.length = 0;
    await mountMerging();
    fakes.residual!.unsaved.value = ["a.txt"];
    give()!.click();
    await settle();
    expect(confirmAsked).toEqual([expect.objectContaining({ message: tw("integration.giveUnsavedOne") })]);
    expect(run.runByKey).toHaveBeenCalledTimes(1);
  });

  it("text typed in an open conflict counts as a decision, once for a file that has one already", async () => {
    const { run } = provide();
    confirmAnswer = false;
    await mountMerging();
    fakes.editing!.value = true;
    give()!.click();
    await settle();
    fakes.residual!.unsaved.value = ["a.txt", "b.txt"];
    give()!.click();
    await settle();
    expect(confirmAsked.map((q) => (q as { message: string }).message)).toEqual([
      tw("integration.giveUnsavedOne"),
      tw("integration.giveUnsavedOther", 2),
    ]);
    expect(run.runByKey).not.toHaveBeenCalled();
  });

  it("unsaved decisions but no way to ask: nothing launched, and the refusal line says why", async () => {
    const { run } = provide();
    // No askConfirm provided (confirmAnswer null): the question cannot be shown.
    await mountMerging();
    fakes.residual!.unsaved.value = ["a.txt"];
    give()!.click();
    await settle();
    expect(run.runByKey).not.toHaveBeenCalled();
    const alert = [...host.querySelectorAll("[role='alert']")].find((a) => a.textContent?.includes(tw("integration.giveCannotAsk")));
    expect(alert).toBeDefined();
  });

  it("a declined question says nothing", async () => {
    provide();
    confirmAnswer = false;
    await mountMerging();
    fakes.residual!.unsaved.value = ["a.txt"];
    give()!.click();
    await settle();
    expect(text()).not.toContain(tw("integration.giveCannotAsk"));
  });

  it("no unsaved decision: no question", async () => {
    const { run } = provide();
    confirmAnswer = false;
    await mountMerging();
    give()!.click();
    await settle();
    expect(confirmAsked).toEqual([]);
    expect(run.runByKey).toHaveBeenCalledTimes(1);
  });

  it("a refusal shows in an alert line; the next click clears it", async () => {
    const { run } = provide("No can do.");
    await mountMerging();
    give()!.click();
    await settle();
    const alert = [...host.querySelectorAll("[role='alert']")].find((a) => a.textContent?.includes("No can do."));
    expect(alert).toBeDefined();
    run.runByKey.mockResolvedValue(null);
    give()!.click();
    await settle();
    expect(text()).not.toContain("No can do.");
  });

  it("a double click makes one call; the button is disabled meanwhile", async () => {
    const { run } = provide();
    let finish!: (v: string | null) => void;
    run.runByKey.mockImplementation(() => new Promise((r) => (finish = r)));
    await mountMerging();
    give()!.click();
    give()!.click();
    await settle();
    expect(run.runByKey).toHaveBeenCalledTimes(1);
    expect(give()!.disabled).toBe(true);
    finish(null);
    await settle();
    expect(give()!.disabled).toBe(false);
  });

  it("the main task: disabled with the reason, and never calls", async () => {
    const { run } = provide();
    run.reason = "Main task";
    await mountMerging();
    expect(give()!.disabled).toBe(true);
    expect(give()!.title).toBe("Main task");
    give()!.click();
    await settle();
    expect(run.runByKey).not.toHaveBeenCalled();
  });

  it("an active resolve-conflicts run locks the residual; a fix-ci run does not", async () => {
    const { activity } = provide();
    await mountMerging();
    expect(activity.asked).toContain("/task");
    expect(locked()).toBe(false);
    activity.origin.value = FIX_CI;
    await settle();
    expect(locked()).toBe(false);
    expect(button(tw("integration.abort"))!.disabled).toBe(false);
    activity.origin.value = RESOLVE;
    await settle();
    expect(locked()).toBe(true);
    expect(button(tw("integration.abort"))!.disabled).toBe(true);
    expect(give()!.disabled).toBe(true);
    fakes.editorEmit!("resolve", "a.txt");
    expect(fakes.residual!.acceptProposal).not.toHaveBeenCalled();
  });

  // Stopped, crashed, tab closed: each reaches Integration as "no active run any more" (the
  // origin goes null); runActivity.test.ts covers how each one reads (dead, removed, yourTurn).
  it("the lock lifts when the run ends: unlocked, reload once, then the state read again", async () => {
    const { activity } = provide();
    await mountMerging();
    activity.origin.value = RESOLVE;
    await settle();
    expect(locked()).toBe(true);
    const calls: string[] = [];
    fakes.residual!.reload.mockImplementation(async () => void calls.push("reload"));
    fakes.state!.refresh.mockImplementation(async () => void calls.push("refresh"));
    activity.origin.value = null;
    await settle();
    expect(locked()).toBe(false);
    expect(fakes.residual!.reload).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["reload", "refresh"]);
  });

  it("hidden when the lock lifts: nothing read until the mode shows again, then reload once", async () => {
    const { activity } = provide();
    await mountMerging();
    activity.origin.value = RESOLVE;
    await settle();
    hostProps.shown = false;
    await settle();
    fakes.state!.refresh.mockClear();
    activity.origin.value = null;
    await settle();
    expect(fakes.residual!.reload).not.toHaveBeenCalled();
    expect(fakes.state!.refresh).not.toHaveBeenCalled();
    hostProps.shown = true;
    await settle();
    expect(fakes.residual!.reload).toHaveBeenCalledTimes(1);
    expect(fakes.state!.refresh).toHaveBeenCalledTimes(1);
    hostProps.shown = false;
    await settle();
    hostProps.shown = true;
    await settle();
    expect(fakes.residual!.reload).toHaveBeenCalledTimes(1);
  });

  it("hidden, lifted then locked again: the show reloads nothing while it is locked", async () => {
    const { activity } = provide();
    await mountMerging();
    activity.origin.value = RESOLVE;
    await settle();
    hostProps.shown = false;
    await settle();
    activity.origin.value = null;
    await settle();
    activity.origin.value = RESOLVE;
    await settle();
    hostProps.shown = true;
    await settle();
    expect(fakes.residual!.reload).not.toHaveBeenCalled();
    activity.origin.value = null;
    await settle();
    expect(fakes.residual!.reload).toHaveBeenCalledTimes(1);
    // The hidden lift's flag was spent by this one: the next hide / show reloads nothing more.
    hostProps.shown = false;
    await settle();
    hostProps.shown = true;
    await settle();
    expect(fakes.residual!.reload).toHaveBeenCalledTimes(1);
  });

  it("a lock that never held reloads nothing", async () => {
    const { activity } = provide();
    await mountMerging();
    activity.origin.value = FIX_CI;
    await settle();
    activity.origin.value = null;
    await settle();
    expect(fakes.residual!.reload).not.toHaveBeenCalled();
  });
});
