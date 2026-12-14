// @vitest-environment jsdom
/** The sidebar's +/− and the header's ahead count, end to end in the shell (reads faked at the backend wrappers). */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
  }),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../../utils/backend-task-changes", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendTaskChangesMock(
    await importOriginal<typeof import("../../utils/backend-task-changes")>(),
    (cwd: string) => ({
      target: { ref: "main", source: "default-branch" },
      mergeBase: "m",
      diffBase: "m",
      files: cwd === "/r1.worktrees/fix"
        ? [{ path: "a.ts", oldPath: null, status: "M", additions: 5, deletions: 1, binary: false, uncommitted: false, conflicted: false }]
        : [],
      truncated: false,
      uncommittedOnly: false,
      reason: null,
    }),
  ),
);
vi.mock("../../utils/backend-integration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-integration")>()),
  gitAheadBehind: vi.fn(async () => ({ oid: "o", headOid: "h", ahead: 3, behind: 0, localBranch: true, upstream: null, remote: null })),
}));
vi.mock("../FilesMode.vue", async () => {
  const { defineComponent, h, onMounted } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { taskPath: { type: String, required: true }, shown: Boolean, watcher: { type: Object, default: null }, agentWorking: Boolean },
      emits: ["request-close-tab", "open-in-editor", "changes"],
      setup(props, { emit, expose }) {
        // As the real one: the read it made goes up once it lands.
        // Distinguishable from the sweep's answer (+5/−1): the row must show this one.
        onMounted(() =>
          emit("changes", {
            target: { ref: "main", source: "default-branch" },
            mergeBase: "m",
            diffBase: "m",
            files: [{ path: "b.ts", oldPath: null, status: "M", additions: 7, deletions: 2, binary: false, uncommitted: false, conflicted: false }],
            truncated: false,
            uncommittedOnly: false,
            reason: null,
          }),
        );
        expose({ closeActiveTab: () => false, forceCloseTab() {}, tabPath: () => null, catchUp() {}, dirtyCount: () => 0 });
        return () => h("div", { class: "fm fm-stub" });
      },
    }),
  };
});
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { X, choose, container, mountShell, row, settle, useShellHarness, world } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { taskChanges } from "../../utils/backend-task-changes";

useShellHarness();
beforeEach(() => vi.mocked(taskChanges).mockClear());

const calls = (path: string) => vi.mocked(taskChanges).mock.calls.filter((c) => c[0] === path).length;

describe("WorkspaceShell — task stats", () => {
  it("a listed task shows its +/− once listed", async () => {
    await mountShell();
    await vi.waitFor(() => expect(row(X)!.querySelector(".ws-row__add")?.textContent).toBe("+5"));
    expect(row(X)!.querySelector(".ws-row__del")?.textContent).toBe("−1");
  });

  it("the selected task's header subtitle says how many commits ahead", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".ws-centre__subtitle")?.textContent).toContain("3 commits ahead"));
  });

  it("Files mode's read is reused", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("files");
    await settle();
    expect(calls(X)).toBe(1);
    expect(row(X)!.querySelector(".ws-row__add")?.textContent).toBe("+7");
    expect(row(X)!.querySelector(".ws-row__del")?.textContent).toBe("\u22122");
    // The main checkout's row keeps its own (empty) answer.
    expect(row("/r1")!.querySelector(".ws-row__stat")).toBeNull();
  });

  it("an errored task is never read", async () => {
    // An empty listing leaves the main task as the fallback, with an error.
    world.listings["/r1"] = [];
    await mountShell();
    await settle();
    expect(useTasks().groups.value[0]?.tasks[0]?.error).toBeTruthy();
    expect(calls("/r1")).toBe(0);
  });
});
