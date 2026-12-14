// @vitest-environment jsdom
/**
 * The Git Tree pane in the shell: the rail's toggle, one pane per task,
 * forgotten on archive, the WIP row's hand-over to Files mode, the grid, and
 * the refresh triggers. The harness is `workspaceShellHarness.ts` (mount, the
 * `/r1` + `X` world); the module mocks come from `workspaceShellMocks.ts`.
 * `useTreePaneRepo` is a stand-in recording what the shell shows and
 * refreshes (useTreePaneRepo.test.ts holds the real one); `GitTreePane.vue` is
 * a stand-in recording its props (GitTreePane.test.ts holds the real one).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const fakePane = vi.hoisted(() => ({
  /** Every `show` the shell asked, in order. */
  shows: [] as (string | null)[],
  refreshes: 0,
  /** The live stand-in instance, or null. */
  live: null as null | { path: string },
  mounts: [] as string[],
  props: null as null | { repo: unknown; cwd: string; openError: string | null },
}));

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>()),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../useTreePaneRepo", async () => {
  const { ref, shallowRef } = await import("vue");
  return {
    useTreePaneRepo() {
      const repo = shallowRef<{ path: string } | null>(null);
      const openError = ref<string | null>("cannot read");
      return {
        repo,
        openError,
        async show(path: string | null) {
          fakePane.shows.push(path);
          if (repo.value?.path === path) return;
          repo.value = path === null ? null : { path };
          fakePane.live = repo.value;
        },
        async refresh() {
          if (repo.value) fakePane.refreshes++;
        },
      };
    },
  };
});
vi.mock("../GitTreePane.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { repo: { type: Object, required: true }, cwd: { type: String, required: true }, openError: { type: String, default: null } },
      emits: ["close", "open-files"],
      setup(props, { emit }) {
        fakePane.mounts.push(props.cwd);
        fakePane.props = props as never;
        return () =>
          h("section", { class: "tp-stub", "data-cwd": props.cwd }, [
            h("button", { class: "tp-stub__wip", onClick: () => emit("open-files") }),
            h("button", { class: "tp-stub__close", onClick: () => emit("close") }),
          ]);
      },
    }),
  };
});

import { perm } from "./workspaceShellMocks";
import { X, container, entry, mountShell, radio, settle, task, useShellHarness, world } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { watchRepoStart } from "../../utils/backend";
import { __resetPaneViewsForTests, paneView } from "../usePaneView";
import { resetTreePaneWidthForTests, TREE_PANE_MIN, TREE_TASK_MIN } from "../useTreePaneWidth";
import { TREE_OUTPUT_DEBOUNCE_MS } from "../treePaneRefresh";
const isTreeOpen = (p: string) => paneView(p) === "tree";

useShellHarness();
beforeEach(() => {
  fakePane.shows = [];
  fakePane.refreshes = 0;
  fakePane.live = null;
  fakePane.mounts = [];
  fakePane.props = null;
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  // A centre wide enough for the pane beside the task's minimum (the harness answers 320 everywhere).
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const toggle = () => container.querySelector<HTMLButtonElement>(".ws-body__rail button[aria-pressed]")!;
const pane = () => container.querySelector<HTMLElement>(".tp-stub");
const body = () => container.querySelector<HTMLElement>(".ws-body")!;

async function openPane() {
  toggle().click();
  await settle();
  await vi.waitFor(() => expect(pane()).not.toBeNull(), { timeout: 5000 });
}

describe("WorkspaceShell — Git Tree pane", () => {
  it("the rail's Git Tree button opens the pane for the selected task and presses the button", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(fakePane.shows.filter((p) => p !== null)).toEqual([]);
    await openPane();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(fakePane.live).toEqual({ path: X });
    expect(pane()!.dataset.cwd).toBe(X);
    expect(fakePane.props!.repo).toEqual({ path: X });
    // The open error reaches the pane.
    expect(fakePane.props!.openError).toBe("cannot read");
    // Its separator, sized from what the task and the pane share: the 1200 px
    // centre less the pane's 10 px gap, 45 % of 1190.
    const sep = container.querySelector<HTMLElement>(".ws-tree-resizer")!;
    expect(sep.getAttribute("role")).toBe("separator");
    expect(sep.getAttribute("aria-orientation")).toBe("vertical");
    expect(sep.getAttribute("aria-valuenow")).toBe("536");
    expect(sep.getAttribute("aria-valuemin")).toBe(String(TREE_PANE_MIN));
    expect(sep.getAttribute("aria-valuemax")).toBe(String(1190 - TREE_TASK_MIN));
    // Its ✕ closes it and disposes the instance; the focus it held goes back to the rail's toggle.
    const close = container.querySelector<HTMLElement>(".tp-stub__close")!;
    close.focus();
    expect(document.activeElement).toBe(close);
    close.click();
    await settle();
    expect(document.activeElement).toBe(toggle());
    expect(pane()).toBeNull();
    expect(isTreeOpen(X)).toBe(false);
    expect(fakePane.live).toBeNull();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("switching to a task whose pane is closed hides it and back shows it again", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await openPane();
    useTasks().select("/r1");
    await settle();
    expect(pane()).toBeNull();
    expect(fakePane.live).toBeNull();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    useTasks().select(X);
    await settle();
    await vi.waitFor(() => expect(pane()).not.toBeNull(), { timeout: 5000 });
    expect(pane()!.dataset.cwd).toBe(X);
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("archiving the task whose pane is open forgets its state and disposes the instance", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await openPane();
    // The worktree goes, the task is archived.
    world.listings["/r1"] = [entry("/r1", "main", true)];
    world.registry = [task("t0", "/r1"), task("t1", X, { name: "Fix", state: "archived", archivedAt: 1, removed: true })];
    world.owned = [];
    await useTasks().refreshAll();
    await settle();
    expect(isTreeOpen(X)).toBe(false);
    expect(pane()).toBeNull();
    expect(fakePane.live).toBeNull();
    expect(fakePane.shows[fakePane.shows.length - 1]).toBeNull();
  });

  it("the WIP row's open-files switches the task to Files mode", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await openPane();
    container.querySelector<HTMLElement>(".tp-stub__wip")!.click();
    await settle();
    expect(radio("files").getAttribute("aria-checked")).toBe("true");
    // The pane stays beside Files mode.
    expect(pane()).not.toBeNull();
  });

  it("the grid has the pane column only while a pane is open; the Requests panel stays inside the centre", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    expect(body().classList.contains("ws-body--tree")).toBe(false);
    await openPane();
    expect(body().classList.contains("ws-body--tree")).toBe(true);
    expect(body().style.getPropertyValue("--ws-tree-width")).toBe("536px");
    // The pane is a column of the grid, between the centre and the rail.
    const kids = [...body().children];
    const centre = kids.findIndex((el) => el.classList.contains("ws-centre"));
    expect(kids[centre + 1].classList.contains("ws-tree-resizer")).toBe(true);
    expect(kids[centre + 2]).toBe(pane());
    expect(kids[centre + 3].classList.contains("ws-body__rail")).toBe(true);
    // A request of another task's tab: the Requests panel opens inside the centre.
    const sessions = useTerminalSessions();
    await sessions.openTab("/r1", "/r1", () => {}, { type: "claude" });
    await settle();
    const [asker] = sessions.tabsFor("/r1");
    await vi.waitFor(() => expect(perm.emit).not.toBeNull(), { timeout: 5000 });
    perm.emit!({
      kind: "added",
      request: {
        requestId: "c".repeat(32),
        sessionId: asker.sessionId,
        toolName: "Bash",
        summary: { text: "ls", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    container.querySelector<HTMLElement>(".ws-sidebar__requests")!.click();
    await settle();
    const panel = container.querySelector(".ws-requests");
    expect(panel).not.toBeNull();
    expect(panel!.closest(".ws-centre")).not.toBeNull();
    // Closed: the grid has no pane column again.
    toggle().click();
    await settle();
    expect(body().classList.contains("ws-body--tree")).toBe(false);
  });

  it("a clamped pane leaves the task exactly its minimum; the separator's range stays consistent", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ws-centre") ? 600 : 320;
    });
    await mountShell();
    useTasks().select(X);
    await settle();
    await openPane();
    // 600 px of centre: the gap resizer takes 10, the task keeps its minimum, the pane the rest.
    const width = 600 - 10 - TREE_TASK_MIN;
    expect(body().style.getPropertyValue("--ws-tree-width")).toBe(`${width}px`);
    expect(600 - 10 - width).toBe(TREE_TASK_MIN);
    // Narrower than the pane's own minimum: the range's low end follows, never above the value.
    const sep = container.querySelector<HTMLElement>(".ws-tree-resizer")!;
    const [now, min, max] = ["aria-valuenow", "aria-valuemin", "aria-valuemax"].map((a) => Number(sep.getAttribute(a)));
    expect(now).toBe(width);
    expect(min).toBe(width);
    expect(max).toBe(width);
    expect(min).toBeLessThanOrEqual(now);
    expect(now).toBeLessThanOrEqual(max);
  });

  it("a centre with no room beside the task's minimum (364 px, its resizer included): the pane is not rendered", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ws-centre") ? 364 : 320;
    });
    await mountShell();
    useTasks().select(X);
    await settle();
    toggle().click();
    await settle();
    expect(isTreeOpen(X)).toBe(true);
    expect(pane()).toBeNull();
    expect(body().classList.contains("ws-body--tree")).toBe(false);
  });

  it("a pane with no room is not refreshed; once there is room again, it refreshes once; the rail stays pressed", async () => {
    let centre = 364;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ws-centre") ? centre : 320;
    });
    const resized: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resized.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    await mountShell();
    useTasks().select(X);
    await settle();
    toggle().click();
    await settle();
    expect(pane()).toBeNull();
    // Open for the task, though it has no room: the rail says so.
    expect(isTreeOpen(X)).toBe(true);
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(fakePane.live).toEqual({ path: X });

    const last = <T,>(a: T[]) => a[a.length - 1];
    await vi.waitFor(() => expect(vi.mocked(watchRepoStart).mock.calls.length).toBeGreaterThan(0), { timeout: 5000 });
    const dispatch = last(vi.mocked(watchRepoStart).mock.calls)[1] as (ev: unknown) => void;
    fakePane.refreshes = 0;
    dispatch({ kinds: ["refs"], paths: [], truncated: false });
    window.dispatchEvent(new Event("focus"));
    const sessions = useTerminalSessions();
    vi.useFakeTimers();
    try {
      sessions.notifyOutput(X);
      vi.advanceTimersByTime(800 + TREE_OUTPUT_DEBOUNCE_MS * 2);
    } finally {
      vi.useRealTimers();
    }
    expect(fakePane.refreshes).toBe(0);

    // The window widens: the pane shows again and reads what it missed, once.
    centre = 1200;
    for (const cb of resized) cb();
    await settle();
    await vi.waitFor(() => expect(pane()).not.toBeNull(), { timeout: 5000 });
    expect(fakePane.refreshes).toBe(1);
    dispatch({ kinds: ["refs"], paths: [], truncated: false });
    expect(fakePane.refreshes).toBe(2);
  });

  it("refreshes on refs/head events, window focus and (debounced) output in its task's terminal", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await openPane();
    const last = <T,>(a: T[]) => a[a.length - 1];
    await vi.waitFor(() => expect(vi.mocked(watchRepoStart).mock.calls.length).toBeGreaterThan(0), { timeout: 5000 });
    const dispatch = last(vi.mocked(watchRepoStart).mock.calls)[1] as (ev: unknown) => void;
    fakePane.refreshes = 0;
    dispatch({ kinds: ["refs"], paths: [], truncated: false });
    expect(fakePane.refreshes).toBe(1);
    // Plain file changes do not reload it.
    dispatch({ kinds: ["worktree"], paths: ["a.ts"], truncated: false });
    expect(fakePane.refreshes).toBe(1);
    window.dispatchEvent(new Event("focus"));
    expect(fakePane.refreshes).toBe(2);

    // The session store already debounces output per scope (800 ms) before
    // calling the shell's handler; the pane waits TREE_OUTPUT_DEBOUNCE_MS more.
    const sessions = useTerminalSessions();
    vi.useFakeTimers();
    try {
      fakePane.refreshes = 0;
      sessions.notifyOutput(X);
      vi.advanceTimersByTime(800);
      sessions.notifyOutput(X);
      vi.advanceTimersByTime(800);
      vi.advanceTimersByTime(TREE_OUTPUT_DEBOUNCE_MS - 1);
      expect(fakePane.refreshes).toBe(0);
      vi.advanceTimersByTime(1);
      expect(fakePane.refreshes).toBe(1);
      // Another task's output reloads nothing.
      sessions.notifyOutput("/r1");
      vi.advanceTimersByTime(800 + TREE_OUTPUT_DEBOUNCE_MS * 2);
      expect(fakePane.refreshes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the rail stays unpressed for a task in error, even with its pane open", async () => {
    await mountShell();
    // The main checkout: a failed listing flags the repository's main task.
    useTasks().select("/r1");
    await settle();
    await openPane();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    // The repository now lists nothing: its main task is in error and the rail cannot act.
    world.listings["/r1"] = [];
    await useTasks().refreshAll();
    await settle();
    expect(useTasks().selected.value?.error).not.toBeNull();
    expect(isTreeOpen("/r1")).toBe(true);
    expect(toggle().classList.contains("btn--disabled")).toBe(true);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
  });
});
