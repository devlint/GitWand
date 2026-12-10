// @vitest-environment jsdom
/**
 * RestorePane (v4 restore points): the restore points of the task beside it.
 * The backend's snapshot calls are fakes; the confirmation is the one the
 * workspace provides ("askConfirm"), here a spy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import type { SnapshotCompare, SnapshotMeta } from "../../utils/backend";

const fakes = vi.hoisted(() => ({
  list: vi.fn(),
  compare: vi.fn(),
  compareMany: vi.fn(),
  restore: vi.fn(),
}));

vi.mock("../../utils/backend", async (orig) => ({
  ...(await orig<typeof import("../../utils/backend")>()),
  snapshotList: fakes.list,
  snapshotCompare: fakes.compare,
  snapshotCompareMany: fakes.compareMany,
  snapshotRestore: fakes.restore,
}));

import RestorePane from "../RestorePane.vue";
import { __resetRestoreMemoryForTests } from "../useRestorePoints";

const WT = "/repo/wt";

function turn(id: string, ts: number, n: number, key = "k", agent = "claude"): SnapshotMeta {
  return {
    id, commit: "c" + id, kind: "agent-turn", label: `turn ${n}`, timestampMs: ts, headSha: "h", headRef: "main", mergeHead: null,
    worktree: { path: WT, branch: "main", name: "wt" },
    session: { key, ptySession: 1, agent, startedAtMs: 100, turn: n },
  };
}

const PRE: SnapshotMeta = { ...turn("pre", 900, 0), kind: "pre-restore", session: undefined, worktree: undefined };

function cmp(files: number, commits: number, more: Partial<SnapshotCompare> = {}): SnapshotCompare {
  return {
    files: Array.from({ length: files }, (_, i) => `file${i}.ts`),
    fileCount: files,
    commits: Array.from({ length: Math.min(commits, 20) }, (_, i) => ({ sha: "s" + i, subject: "commit subject " + i })),
    commitCount: commits,
    branchChange: null,
    ...more,
  };
}

let app: App | null = null;
let host: HTMLElement;
const askConfirm = vi.fn(async (_o: { title: string; message: string }) => true);
const onOpenSettings = vi.fn();
let captured: ((path: string) => void) | null = null;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}

const live = reactive({ busyReason: null as string | null });

async function mount(p: { enabled?: boolean; busyReason?: string | null } = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  live.busyReason = p.busyReason ?? null;
  app = createApp({
    render: () =>
      h(RestorePane, {
        cwd: WT,
        enabled: p.enabled ?? true,
        busyReason: live.busyReason,
        agentName: (a: string) => (a === "claude" ? "Claude Code" : a),
        onCaptured: (cb: (path: string) => void) => {
          captured = cb;
          return () => (captured = null);
        },
        "onOpen-settings": onOpenSettings,
      }),
  });
  app.provide("askConfirm", askConfirm);
  app.mount(host);
  await settle();
}

const rows = () => [...host.querySelectorAll(".ws-restore__point")];
const goBack = (i: number) => rows()[i].querySelector<HTMLButtonElement>(".ws-restore__go")!;

beforeEach(() => {
  // PRE listed too (not a row): a remembered undo is kept only while its pre-restore is listed.
  fakes.list.mockResolvedValue([PRE, turn("t2", 300, 2), turn("t1", 200, 1), turn("t0", 100, 0)]);
  const cmpOf = (id: string) => (id === "t2" ? cmp(2, 1) : id === "t1" ? cmp(7, 1) : cmp(9, 2));
  fakes.compare.mockImplementation(async (_cwd: string, id: string) => cmpOf(id));
  fakes.compareMany.mockImplementation(async (_cwd: string, ids: string[]) => ids.map((id) => ({ id, compare: cmpOf(id), error: null })));
  fakes.restore.mockResolvedValue(PRE);
});

afterEach(() => {
  __resetRestoreMemoryForTests();
  app?.unmount();
  host?.remove();
  app = null;
  captured = null;
  vi.clearAllMocks();
});

describe("RestorePane", () => {
  it("rows 'Before turn N' and 'Before the session', under the agent's session", async () => {
    await mount();
    expect(host.textContent).toContain("Claude Code");
    expect(rows().map((r) => r.querySelector(".ws-restore__name")!.textContent!.trim())).toEqual([
      expect.stringContaining("Before turn 2"),
      expect.stringContaining("Before turn 1"),
      expect.stringContaining("Before the session"),
    ]);
  });

  it("each row's summary: what going back would undo", async () => {
    await mount();
    expect(rows()[0].textContent).toContain("undoes 2 files, 1 commit");
    expect(rows()[1].textContent).toContain("undoes 7 files, 1 commit");
    expect(rows()[2].textContent).toContain("undoes 9 files, 2 commits");
  });

  it("one compare call per listing for all rows, none per row", async () => {
    await mount();
    expect(fakes.compareMany).toHaveBeenCalledTimes(1);
    expect(fakes.compareMany).toHaveBeenCalledWith(WT, ["t2", "t1", "t0"]);
    expect(fakes.compare).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(fakes.compareMany).toHaveBeenCalledTimes(2);
    expect(fakes.compare).not.toHaveBeenCalled();
  });

  it("closed and shown again after a restore: the done line and the undo are still there", async () => {
    await mount();
    goBack(1).click();
    await settle();
    expect(host.querySelector(".ws-restore__done")).not.toBeNull();
    app!.unmount();
    host.remove();
    await mount();
    expect(host.querySelector(".ws-restore__done")!.textContent).toContain("Restored to before turn 1");
    host.querySelector<HTMLButtonElement>(".ws-restore__undo-last")!.click();
    await settle();
    expect(fakes.restore).toHaveBeenLastCalledWith(WT, "pre");
  });

  it("a restore refused for another worktree's branch: the error line, no undo", async () => {
    fakes.restore.mockRejectedValueOnce(new Error("branch main is checked out in another worktree (/repo/main)"));
    await mount();
    goBack(0).click();
    await settle();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("checked out in another worktree");
    expect(host.querySelector(".ws-restore__undo-last")).toBeNull();
    expect(host.querySelector(".ws-restore__done")).toBeNull();
  });

  it("Go back disabled with the busy reason as its tooltip", async () => {
    await mount({ busyReason: "An agent of this task is working" });
    const b = goBack(0);
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(b.title).toBe("An agent of this task is working");
    b.click();
    await settle();
    expect(askConfirm).not.toHaveBeenCalled();
    expect(fakes.restore).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("An agent of this task is working");
  });

  it("Time Machine off: the disabled state with the way to the setting, no listing", async () => {
    await mount({ enabled: false });
    expect(host.textContent).toMatch(/Time Machine is off/);
    expect(rows()).toHaveLength(0);
    expect(fakes.list).not.toHaveBeenCalled();
    host.querySelector<HTMLButtonElement>(".ws-restore__settings")!.click();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("no restore point yet: the empty state", async () => {
    fakes.list.mockResolvedValue([]);
    await mount();
    expect(host.textContent).toContain("taken when an agent starts working");
  });

  it("the confirmation lists files, commit subjects (at most 20, 'and N more') and the branch", async () => {
    fakes.compare.mockResolvedValue(cmp(3, 23, { branchChange: { from: "feat", to: "main" } }));
    askConfirm.mockResolvedValueOnce(false);
    await mount();
    goBack(1).click();
    await settle();
    const { message } = askConfirm.mock.calls[0][0];
    expect(message).toContain("file0.ts");
    expect(message).toContain("commit subject 0");
    expect(message).toContain("commit subject 19");
    expect(message).not.toContain("commit subject 20");
    expect(message).toContain("and 3 more");
    expect(message).toContain("main");
    expect(fakes.restore).not.toHaveBeenCalled();
  });

  it("after a restore: the done line with Undo, and the undo at the bottom", async () => {
    await mount();
    goBack(1).click();
    await settle();
    expect(fakes.restore).toHaveBeenCalledWith(WT, "t1");
    expect(host.querySelector(".ws-restore__done")!.textContent).toContain("Restored to before turn 1");
    expect(host.querySelector(".ws-restore__undo-last")).not.toBeNull();
    host.querySelector<HTMLButtonElement>(".ws-restore__done .ws-restore__undo")!.click();
    await settle();
    expect(fakes.restore).toHaveBeenLastCalledWith(WT, "pre");
    expect(host.querySelector(".ws-restore__undo-last")).toBeNull();
  });

  it("a capture in its worktree reads the list again; another worktree's does not", async () => {
    await mount();
    expect(fakes.list).toHaveBeenCalledTimes(1);
    captured!("/repo/other");
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(1);
    captured!(WT + "/");
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
  });

  it("the agents no longer busy: the list is read again and the refusal leaves", async () => {
    await mount({ busyReason: "An agent of this task is working" });
    goBack(0).click();
    await settle();
    expect(host.querySelector("[role=alert]")).not.toBeNull();
    live.busyReason = null;
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("a failed listing: the error with Retry, which reads again", async () => {
    fakes.list.mockRejectedValueOnce(new Error("boom"));
    await mount();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("boom");
    host.querySelector<HTMLButtonElement>(".ws-restore__retry")!.click();
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  it("the done line can be dismissed; the bottom undo stays", async () => {
    await mount();
    goBack(0).click();
    await settle();
    host.querySelector<HTMLButtonElement>(".ws-restore__dismiss")!.click();
    await settle();
    expect(host.querySelector(".ws-restore__done")).toBeNull();
    expect(host.querySelector(".ws-restore__undo-last")).not.toBeNull();
  });

  it("an action's error line can be dismissed", async () => {
    fakes.restore.mockRejectedValueOnce(new Error("locked"));
    await mount();
    goBack(0).click();
    await settle();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("locked");
    expect(host.querySelector(".ws-restore__retry")).toBeNull();
    host.querySelector<HTMLButtonElement>(".ws-restore__error-dismiss")!.click();
    await settle();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("window focus reads the list again", async () => {
    await mount();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
  });
});
