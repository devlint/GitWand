// @vitest-environment jsdom
/**
 * Session's status bar and branch freshness in the shell: the bar shows with only
 * freshness to say, the poller fetches only while Session shows the task, and the
 * target chip opens Integration. The git readers are mocked backend wrappers.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    getGitStatus: vi.fn(async () => ({
      branch: "task/fix",
      remote: "origin/task/fix",
      remoteBranchExists: true,
      ahead: 0,
      behind: 2,
      mainCommitCount: 0,
      pushRemote: null,
      aheadPush: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
    })),
    gitRepoState: vi.fn(async () => ({ state: "clean", hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 })),
    gitFetch: vi.fn(async () => ({ success: true, message: "" })),
    gitFastForwardToUpstream: vi.fn(async () => ({ fastForwarded: true })),
    gitExec: vi.fn(async (_cwd: string, args: string[]) =>
      args[0] === "remote" ? { stdout: "origin\n", stderr: "", exitCode: 0 } : { stdout: "", stderr: "", exitCode: 0 },
    ),
  }),
);
vi.mock("../../utils/backend-integration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-integration")>()),
  gitAheadBehind: vi.fn(async () => ({ oid: "t", headOid: "h", ahead: 0, behind: 5, localBranch: false, upstream: null, remote: "origin" })),
}));
vi.mock("../../utils/backend-task-changes", async (importOriginal) => {
  const m = await import("./workspaceShellMocks");
  return m.backendTaskChangesMock(await importOriginal<typeof import("../../utils/backend-task-changes")>(), () => ({
    ...m.emptyTaskChanges(),
    target: { ref: "origin/main", source: "upstream" },
  }));
});
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../IntegrationMode.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return { __esModule: true, default: defineComponent({ props: { taskPath: String }, setup: () => () => h("div", { class: "im-stub" }) }) };
});
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { X, choose, container, mountShell, radio, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { gitFastForwardToUpstream, gitFetch, type FastForwardResult } from "../../utils/backend";
import { setMode } from "../useTaskMode";
import { _resetRepoFetch } from "../useRepoFetchPoller";

useShellHarness();
beforeEach(() => {
  _resetRepoFetch();
});

const bar = () => container.querySelector<HTMLElement>(".ws-statusbar");

describe("WorkspaceBody — branch freshness in Session's status bar", () => {
  it("with Session shown, the bar appears with a shell tab alone (no agent chip)", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await vi.waitFor(() => expect(bar()?.querySelector(".ws-statusbar__remote")?.textContent).toContain("2 commits to pull"));
    expect(bar()!.querySelector(".ws-statusbar__agent")).toBeNull();
    expect(container.querySelector(".ws-surfaces")!.classList.contains("ws-surfaces--bar")).toBe(true);
    expect(bar()!.querySelector(".ws-statusbar__pull")).not.toBeNull();
    expect(vi.mocked(gitFetch)).toHaveBeenCalledWith("/r1", undefined, "origin");
  });

  it("with no tab, the bar shows under the task launcher, with Pull", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await vi.waitFor(() => expect(bar()?.querySelector(".ws-statusbar__remote")?.textContent).toContain("2 commits to pull"));
    expect(container.querySelectorAll(".ws-statusbar")).toHaveLength(1);
    expect(bar()!.closest(".ws-launch")).not.toBeNull();
    expect(container.querySelector(".ws-launch .ws-launcher")).not.toBeNull();
    expect(bar()!.querySelector(".ws-statusbar__pull")).not.toBeNull();
    // A tab opens: the one bar moves into the terminal frame.
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await settle();
    expect(container.querySelectorAll(".ws-statusbar")).toHaveLength(1);
    expect(bar()!.closest(".ws-surfaces")).not.toBeNull();
    expect(container.querySelector(".ws-launch")).toBeNull();
  });

  it("a pull in flight stays shown as busy while the bar moves, both ways", async () => {
    let finish!: (r: FastForwardResult) => void;
    vi.mocked(gitFastForwardToUpstream).mockImplementationOnce(() => new Promise((res) => (finish = res)));
    await mountShell();
    useTasks().select(X);
    await settle();
    const pull = () => bar()!.querySelector<HTMLButtonElement>(".ws-statusbar__pull")!;
    await vi.waitFor(() => expect(bar()?.querySelector(".ws-statusbar__pull")).not.toBeNull());
    const busyLabel = (await import("../../locales/workspace/en")).default["freshness.pulling"];
    pull().click();
    await vi.waitFor(() => expect(vi.mocked(gitFastForwardToUpstream)).toHaveBeenCalled());
    expect(pull().getAttribute("aria-disabled")).toBe("true");
    expect(pull().textContent!.trim()).toBe(busyLabel);
    // Into the terminal frame: still busy.
    const tab = await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await settle();
    expect(bar()!.closest(".ws-surfaces")).not.toBeNull();
    expect(pull().getAttribute("aria-disabled")).toBe("true");
    expect(pull().textContent!.trim()).toBe(busyLabel);
    // The last tab closes: back under the launcher, still busy.
    await useTerminalSessions().closeTab(X, tab.id);
    await settle();
    expect(bar()!.closest(".ws-launch")).not.toBeNull();
    expect(pull().getAttribute("aria-disabled")).toBe("true");
    expect(pull().textContent!.trim()).toBe(busyLabel);
    finish({ fastForwarded: true } as FastForwardResult);
    await vi.waitFor(() => expect(bar()?.querySelector(".ws-statusbar__pull")?.getAttribute("aria-disabled")).toBeNull());
  });

  it("in Files mode the poller does not fetch; back in Session it does", async () => {
    // Both tasks in Files before the shell opens: the main task, selected at open, would be
    // fetched at once in Session (the first test), so no call at all proves the gate. (Starting
    // from a fetched main task would prove nothing: X shares its repository, and the poller does
    // not fetch again for the same repository.)
    setMode("/r1", "files");
    setMode(X, "files");
    await mountShell();
    useTasks().select(X);
    await settle();
    await settle();
    expect(vi.mocked(gitFetch)).not.toHaveBeenCalled();
    await choose("session");
    await vi.waitFor(() => expect(vi.mocked(gitFetch)).toHaveBeenCalledWith("/r1", undefined, "origin"));
  });

  it("a click on the target chip switches the task to Integration", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    const chip = await vi.waitFor(() => {
      const c = bar()?.querySelector<HTMLButtonElement>(".ws-statusbar__target");
      expect(c).toBeTruthy();
      return c!;
    });
    // The short name: the known remote `origin` dropped.
    expect(chip.textContent!.trim()).toBe("main +5");
    chip.click();
    await settle();
    expect(radio("integration").getAttribute("aria-checked")).toBe("true");
  });
});
