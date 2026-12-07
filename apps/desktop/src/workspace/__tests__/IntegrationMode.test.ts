// @vitest-environment jsdom
/**
 * IntegrationMode — the three steps wired together. The composables that reach
 * git (state, update, residual, the conflict session) are controllable fakes;
 * the PR standing is the real one over faked forge lookups, so its "shown only"
 * rule is what is tested. The backend is not reached.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import type { IntegrationSnapshot, Prediction } from "../useIntegrationState";
import type { UpdateResult } from "../useTaskUpdate";

const fakes = vi.hoisted(() => ({
  state: null as null | {
    snapshot: { value: unknown };
    error: { value: string | null };
    prediction: { value: unknown };
    refresh: ReturnType<typeof import("vitest").vi.fn>;
    catchUp: ReturnType<typeof import("vitest").vi.fn>;
  },
  stateOpts: null as null | { active: { value: boolean }; suspended: { value: boolean } },
  updater: null as null | {
    update: ReturnType<typeof import("vitest").vi.fn>;
    running: { value: boolean };
    dispose: ReturnType<typeof import("vitest").vi.fn>;
  },
  residual: null as null | Record<string, unknown> & {
    sync: ReturnType<typeof import("vitest").vi.fn>;
    busy: { value: boolean };
    error: { value: string | null };
    unreadable: { value: string | null };
  },
  residualHost: null as null | { refresh(): Promise<void> },
  session: null as null | { files: { value: unknown[] }; selectFile: ReturnType<typeof import("vitest").vi.fn> },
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
      fakes.updater = { update: vi.fn(), running: ref(false), dispose: vi.fn() };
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
      };
      return fakes.residual;
    },
    backendResidualDeps: (_s: unknown, host: { refresh(): Promise<void> }) => {
      fakes.residualHost = host;
      return {};
    },
  };
});
vi.mock("../../composables/useGitWand", async () => {
  const { ref, computed } = await import("vue");
  return {
    useGitWand: () => {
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
  const { defineComponent, h } = await import("vue");
  return {
    // A module namespace for defineAsyncComponent, which reads `__esModule` off it.
    __esModule: true,
    default: defineComponent({
      props: { file: Object, cwd: String },
      setup: (p) => () => h("div", { class: "stub-merge-editor", "data-path": (p.file as { path: string }).path }),
    }),
  };
});
vi.mock("../../utils/backend-pr", () => ({
  ghBranchPr: vi.fn(async () => null),
  ghPrChecks: vi.fn(async () => []),
  openExternalUrl: vi.fn(async () => {}),
}));
vi.mock("../../utils/backend", () => ({
  gitRemoteInfo: vi.fn(async () => ({ provider: "github" })),
}));

import IntegrationMode from "../IntegrationMode.vue";
import { tw, twCount } from "../../utils/workspaceStrings";
import { ghBranchPr, ghPrChecks, openExternalUrl } from "../../utils/backend-pr";
import { gitRemoteInfo } from "../../utils/backend";
import type { AgentState } from "../integrationRefusal";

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
let hostProps: { shown: boolean; agentState: AgentState };
let emitted: Array<[string, ...unknown[]]> = [];

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r, 1));
  }
}

async function mount(over: Partial<typeof hostProps> = {}) {
  emitted = [];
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
          "onShow-files": () => emitted.push(["show-files"]),
          "onOpen-in-editor": (p: string) => emitted.push(["open-in-editor", p]),
        }),
    }),
  );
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
});
afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

describe("IntegrationMode — step 1", () => {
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

  it("up to date disables Update", async () => {
    await mount();
    await setState(snapshot({}, { behind: 0 }), { kind: "up-to-date" });
    expect(text()).toContain(tw("integration.upToDate"));
    expect(updateButton()!.disabled).toBe(true);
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
    expect(text()).toContain(tw("integration.agentWorking"));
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
      return new Promise<UpdateResult>((r) => (done = r));
    });
    updateButton()!.click();
    await settle();
    expect(updateButton()!.disabled).toBe(true);
    expect(text()).toContain(tw("integration.fetching", "origin"));
    expect(fakes.stateOpts!.suspended.value).toBe(true);
    fakes.updater!.running.value = false;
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

  it("no sync while an update runs", async () => {
    await mount();
    fakes.updater!.running.value = true;
    await setState(merging(["a.ts"]));
    expect(fakes.residual!.sync).not.toHaveBeenCalled();
  });

  it("the residual's refresh is the state's", async () => {
    await mount();
    await fakes.residualHost!.refresh();
    expect(fakes.state!.refresh).toHaveBeenCalled();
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
    expect(text()).toContain(tw("integration.noPrInfo"));
  });

  it("no PR for the branch", async () => {
    await mount();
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
    expect(text()).toContain(tw("integration.prOpen", 412));
    const ci = `${twCount(1, "integration.ciFailingOne", "integration.ciFailingOther")} · ${twCount(7, "integration.ciPassingOne", "integration.ciPassingOther")}`;
    expect(text()).toContain(ci);
    const links = [...host.querySelectorAll(`button[aria-label="${tw("integration.openOnForge")}"]`)] as HTMLButtonElement[];
    expect(links).toHaveLength(2);
    links[0].click();
    links[1].click();
    expect(openExternalUrl).toHaveBeenNthCalledWith(1, PR_URL);
    expect(openExternalUrl).toHaveBeenNthCalledWith(2, `${PR_URL}/checks`);
  });

  it("hidden: no PR lookup", async () => {
    await mount({ shown: false });
    expect(gitRemoteInfo).not.toHaveBeenCalled();
    expect(ghBranchPr).not.toHaveBeenCalled();
  });
});

describe("IntegrationMode — lifecycle", () => {
  it("catchUp forwards to the state; unmount disposes the update", async () => {
    let inst: { catchUp(): void } | null = null;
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
    const updater = fakes.updater!;
    app.unmount();
    app = null;
    expect(updater.dispose).toHaveBeenCalled();
  });
});
