import { describe, expect, it, vi } from "vitest";
import { computed, nextTick, ref, shallowRef } from "vue";
import { usePermissionUi } from "../usePermissionUi";
import type { PendingRequest } from "../usePermissionRequests";
import { taskGroup, type TaskGroup } from "../useTasks";

const req = (id: string, scope: string | null, tabId: number | null, receivedAt = 1): PendingRequest => ({
  requestId: id,
  sessionId: 1,
  toolName: "Bash",
  summary: { text: "ls", detail: null, lineCount: null, truncated: false },
  receivedAt,
  scope,
  tabId,
});
const task = (repoPath: string, path: string, branch: string) => ({
  repoPath,
  path,
  branch,
  head: "",
  isMain: path === repoPath,
  isLocked: false,
  error: null,
  id: null,
  name: null,
  owned: false,
  dismissedPr: null,
});

/** Two repositories; the worktree `/shared` is listed under both. */
const GROUPS: TaskGroup[] = [
  taskGroup("/r1", "r1", [task("/r1", "/r1", "main"), task("/r1", "/shared", "shared")]),
  taskGroup("/r2", "r2", [task("/r2", "/r2", "main"), task("/r2", "/shared", "shared")]),
];

function setup(initial: PendingRequest[]) {
  const listed = shallowRef<PendingRequest[]>(initial);
  const shown = ref<{ path: string; tabId: number } | null>({ path: "/r1", tabId: 1 });
  const selectedRepo = ref<string | null>("/r1");
  const select = vi.fn();
  const activate = vi.fn();
  let release: ((v: "answered" | "notPending" | "error") => void) | null = null;
  const answer = vi.fn(
    (_id: string, _d: string, _r?: string) =>
      new Promise<"answered" | "notPending" | "error">((r) => (release = r)),
  );
  const ui = usePermissionUi({
    store: {
      list: computed(() => listed.value),
      forTab: (scope, tabId) => listed.value.filter((r) => r.scope === scope && r.tabId === tabId),
      answer: answer as never,
    },
    groups: () => GROUPS,
    selectedRepo: () => selectedRepo.value,
    shownTab: () => shown.value,
    agentName: () => "Claude Code",
    select,
    activate,
    defaultReason: () => "Denied from GitWand.",
    onError: () => {},
  });
  return { ui, listed, shown, selectedRepo, select, activate, answer, release: (v: "answered" | "notPending" | "error") => release!(v) };
}

describe("usePermissionUi", () => {
  it("cards: only the requests of the selected task's active tab", () => {
    const { ui, shown } = setup([req("a", "/r1", 1), req("b", "/r1", 2), req("c", "/r2", 1)]);
    expect(ui.tabRequests.value.map((r) => r.requestId)).toEqual(["a"]);
    shown.value = { path: "/r1", tabId: 2 };
    expect(ui.tabRequests.value.map((r) => r.requestId)).toEqual(["b"]);
    shown.value = null;
    expect(ui.tabRequests.value).toEqual([]);
  });

  it("the count and the panel list every request", () => {
    const { ui } = setup([req("a", "/r1", 1), req("c", "/r2", 1), req("x", null, null)]);
    expect(ui.requestCount.value).toBe(3);
    expect(ui.panelRequests.value.map((r) => r.requestId)).toEqual(["a", "c", "x"]);
  });

  it("the panel closes when its list empties", async () => {
    const { ui, listed } = setup([req("a", "/r1", 1)]);
    ui.toggle();
    expect(ui.open.value).toBe(true);
    listed.value = [];
    await nextTick();
    expect(ui.open.value).toBe(false);
  });

  it("a card answered stale stays in the tab's list throughout (no remount)", async () => {
    const { ui, listed, release } = setup([req("a", "/r1", 1)]);
    const sent = ui.send(listed.value[0], "allow");
    listed.value = []; // the store's re-sync dropped it
    expect(ui.tabRequests.value.map((r) => r.requestId)).toEqual(["a"]);
    release("notPending");
    await sent;
    expect(ui.tabRequests.value.map((r) => r.requestId)).toEqual(["a"]);
    expect(ui.answers.stale.value.has("a")).toBe(true);
  });

  it("Go to tab selects the task in its repository, activates the tab, closes the panel", () => {
    const { ui, select, activate } = setup([req("a", "/r2", 4)]);
    ui.toggle();
    ui.goTo("/r2", 4);
    expect(select).toHaveBeenCalledWith("/r2", "/r2");
    expect(activate).toHaveBeenCalledWith("/r2", 4);
    expect(ui.open.value).toBe(false);
  });

  it("Go to tab on a worktree two repositories list prefers the selected repository's row", () => {
    const { ui, select, selectedRepo } = setup([req("a", "/shared", 1)]);
    selectedRepo.value = "/r2";
    ui.goTo("/shared", 1);
    expect(select).toHaveBeenLastCalledWith("/shared", "/r2");
    selectedRepo.value = "/elsewhere";
    ui.goTo("/shared", 1);
    expect(select).toHaveBeenLastCalledWith("/shared", "/r1");
  });

  it("labels a request with its task, repository and agent", () => {
    const { ui, selectedRepo } = setup([]);
    selectedRepo.value = "/r2";
    expect(ui.labelOf(req("a", "/shared", 1))).toEqual({ task: "shared", repo: "r2", agent: "Claude Code" });
    expect(ui.labelOf(req("b", null, null))).toEqual({ task: "", repo: "", agent: "Claude Code" });
  });

  it("an answer from the panel goes through the same tracker, with the default deny reason", () => {
    const { ui, answer } = setup([req("a", "/r1", 1)]);
    ui.answerById("a", "deny");
    expect(answer).toHaveBeenCalledWith("a", "deny", "Denied from GitWand.");
    ui.answerById("nope", "allow");
    expect(answer).toHaveBeenCalledTimes(1);
  });
});
