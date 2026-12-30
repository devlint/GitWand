// @vitest-environment jsdom
/** What goes with a project's tab: the terminals of one that is blocked, and what closing it stops and loses. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref, type EffectScope } from "vue";
import type { FileTab } from "../useFileExplorer";

const backend = vi.hoisted(() => ({ terminalClose: vi.fn(async (_id: number) => {}), terminalOpen: vi.fn() }));
vi.mock("../../utils/backend", async (original) => ({ ...(await original<object>()), ...backend }));

let scope: EffectScope;
let m: typeof import("../useProjectSessions") & typeof import("../useRepoTabs") & typeof import("../useTerminalSessions") &
  typeof import("../useFileExplorer") & typeof import("../useI18n") & typeof import("../../utils/unsavedWork");
let merging: string | null = null;
let nextSession = 0;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  backend.terminalClose.mockClear();
  nextSession = 100;
  backend.terminalOpen.mockReset().mockImplementation(async () => nextSession++);
  m = {
    ...(await import("../useProjectSessions")), ...(await import("../useRepoTabs")), ...(await import("../useTerminalSessions")),
    ...(await import("../useFileExplorer")), ...(await import("../useI18n")),
    ...(await import("../../utils/unsavedWork")),
  };
  merging = null;
  scope = effectScope();
});
afterEach(() => scope.stop());

function project() {
  const tabs = m.useRepoTabs();
  const loaded = ref<string | null>(null);
  const blocked = ref<string | null>(null);
  const showTerminal = ref(false);
  const s = scope.run(() => m.useProjectSessions({ loaded, blocked, showTerminal }))!;
  // As the classic screen tells it.
  const files = m.useFileExplorer();
  m.offerUnsavedWork({
    folders: () => files.unsavedRepos(),
    what: (folders = files.unsavedRepos()) => ({ files: folders.flatMap(files.unsavedPaths), merge: merging !== null && folders.includes(merging), prText: false }),
    mayForget: async () => null,
  });
  const run = (path: string) => m.useTerminalSessions().openTab(path, path, () => {});
  const edit = (path: string, file: string) =>
    m.useFileExplorer().tabsFor(path).push({ id: file.length, path: file, content: "b", originalContent: "a" } as FileTab);
  return { tabs, loaded, blocked, showTerminal, run, edit, ...s };
}

describe("the terminals of a blocked tab", () => {
  it("those it has stay reachable, one that has none shows no panel", async () => {
    const p = project();
    p.tabs.openTab("/a");
    p.loaded.value = "/a";
    expect([p.termScope.value, p.sessionsHere.value]).toEqual(["/a", []]);
    const tab = await p.run("/a");
    p.loaded.value = null;
    expect(p.termScope.value).toBeNull();
    p.blocked.value = "not-opened";
    expect(p.termScope.value).toBe("/a");
    expect(p.sessionsHere.value).toEqual([{ path: "/a", live: true }]);
    await m.useTerminalSessions().closeTab("/a", tab.id);
    expect([p.termScope.value, p.sessionsHere.value]).toEqual([null, []]);
  });

  it("those of the project's other worktrees too, each by its own button", async () => {
    const p = project();
    const { id } = p.tabs.openTab("/a")!;
    p.tabs.selectWorktree(id, "/a-wt");
    await p.run("/a-wt");
    await p.run("/a");
    p.tabs.selectWorktree(id, "/a");
    p.blocked.value = "not-opened";
    expect(p.sessionsHere.value.map((s) => s.path)).toEqual(["/a", "/a-wt"]);
    expect(p.termScope.value).toBe("/a");
    p.toggleTerminalsOf("/a-wt");
    expect([p.termScope.value, p.showTerminal.value]).toEqual(["/a-wt", true]);
    // From one to the other, then away.
    p.toggleTerminalsOf("/a");
    expect([p.termScope.value, p.showTerminal.value]).toEqual(["/a", true]);
    p.toggleTerminalsOf("/a");
    expect(p.showTerminal.value).toBe(false);
  });
});

describe("closing a project", () => {
  it("names the unsaved files and says that what runs is stopped, its worktrees included", async () => {
    const p = project();
    const { id } = p.tabs.openTab("/a")!;
    p.tabs.selectWorktree(id, "/a-wt");
    p.edit("/a", "x.ts");
    p.edit("/a-wt", "long.ts");
    await p.run("/a-wt");
    p.askClose(id);
    expect(p.closing.value).toEqual({
      tabId: id,
      lines: [m.t("project.closeBody", "a"), m.t("project.closeUnsaved", "x.ts, long.ts"), m.t("project.closeSessions")],
    });
    expect(backend.terminalClose).not.toHaveBeenCalled();
    p.confirmClose();
    await vi.waitFor(() => expect(backend.terminalClose.mock.calls).toEqual([[100]]));
    expect(m.useFileExplorer().unsavedCount()).toBe(0);
    expect(p.tabs.tabs.value).toEqual([]);
    expect(p.closing.value).toBeNull();
  });

  it("after the window came back, what runs in a worktree the tab showed before is still its own", async () => {
    const p = project();
    const { id } = p.tabs.openTab("/a")!;
    p.tabs.selectWorktree(id, "/a-wt");
    p.tabs.selectWorktree(id, "/a");
    p.run("/a-wt");
    const reopened = p.tabs.tabs.value;
    // What a reload forgets: the tab's id, and which worktrees it showed.
    p.tabs.closeTab(id);
    const again = p.tabs.openTab("/a")!.id;
    expect(reopened).toHaveLength(1);
    p.askClose(again);
    expect(p.closing.value!.lines).toContain(m.t("project.closeSessions"));
    p.confirmClose();
    await vi.waitFor(() => expect(backend.terminalClose).toHaveBeenCalledTimes(1));
  });

  it("the merge being edited in it is named, not one of another project", () => {
    const p = project();
    const { id } = p.tabs.openTab("/a")!;
    const other = p.tabs.openTab("/b")!.id;
    merging = "/a";
    p.askClose(id);
    expect(p.closing.value!.lines).toEqual([m.t("project.closeBody", "a"), m.t("project.loseMerge", "a")]);
    p.askClose(other);
    expect(p.closing.value!.lines).toHaveLength(1);
  });

  it("nothing at stake: the question alone", () => {
    const p = project();
    p.askClose(p.tabs.openTab("/a")!.id);
    expect(p.closing.value!.lines).toEqual([m.t("project.closeBody", "a")]);
  });

  it("a worktree that has a tab of its own keeps what is in it", async () => {
    const p = project();
    const a = p.tabs.openTab("/a")!.id;
    p.tabs.selectWorktree(a, "/a-wt");
    p.tabs.openTab("/a-wt");
    p.edit("/a-wt", "y.ts");
    await p.run("/a-wt");
    p.askClose(a);
    expect(p.closing.value!.lines).toHaveLength(1);
    p.confirmClose();
    expect(m.useFileExplorer().unsavedPaths("/a-wt")).toEqual(["y.ts"]);
    expect(backend.terminalClose).not.toHaveBeenCalled();
  });
});
