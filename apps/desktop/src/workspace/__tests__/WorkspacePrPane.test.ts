// @vitest-environment jsdom
/**
 * The pull request view of the split pane in the shell (v4, slice 14): the
 * rail's PR button, the tree ↔ PR switch (one pane, one separator, the view
 * left disposed), a task switch, Integration's signal while the view shows
 * "no PR yet", window focus, the tree's own refresh triggers, and the view's events. The harness is
 * `workspaceShellHarness.ts`; the module mocks come from `workspaceShellMocks.ts`.
 *
 * Stand-ins: `useTreePaneRepo` and `GitTreePane.vue` (as WorkspaceTreePane.test.ts),
 * `usePrPaneStanding` (a standing per instance, answering `fakeStanding.next[path]`
 * on each refresh while shown, and listening to the real `onPrChanged`),
 * `usePrPaneRepo` (records show / open / refresh) and `PrPane.vue` (records its
 * props, buttons for its events). The real ones are tested in their own files.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PrStanding } from "../usePrStanding";

const fakeTree = vi.hoisted(() => ({
  shows: [] as (string | null)[],
  refreshes: 0,
  live: null as null | { path: string },
  props: null as null | { cwd: string },
}));

const fakeStanding = vi.hoisted(() => ({
  /** What a refresh answers, per task path (default: no PR). */
  next: {} as Record<string, unknown>,
  instances: [] as { path: string; stopped: boolean; refreshes: number; refresh: () => Promise<boolean>; pending: (() => void)[] }[],
  /** Each read waits until the test releases it (`pending`), the latest read winning. */
  deferred: false,
}));

const fakePr = vi.hoisted(() => ({
  shows: [] as (string | null)[],
  opens: [] as { path: string | null; number: number }[],
  refreshes: 0,
  /** Set to make the next open fail. */
  failNext: false,
  props: null as null | { standing: { kind: string }; panel: unknown; error: string | null },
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
      return {
        repo,
        openError: ref<string | null>(null),
        async show(path: string | null) {
          fakeTree.shows.push(path);
          if (repo.value?.path === path) return;
          repo.value = path === null ? null : { path };
          fakeTree.live = repo.value;
        },
        async refresh() {
          if (repo.value) fakeTree.refreshes++;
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
      props: {
        repo: { type: Object, required: true },
        cwd: { type: String, required: true },
        openError: { type: String, default: null },
      },
      emits: ["close", "open-files"],
      setup(props) {
        fakeTree.props = props as never;
        return () => h("section", { class: "tp-stub", "data-cwd": props.cwd });
      },
    }),
  };
});
vi.mock("../usePrPaneStanding", async () => {
  const { shallowRef, watch } = await import("vue");
  const { onPrChanged } = await import("../prPaneSignal");
  return {
    usePrPaneStanding(o: { taskPath: () => string; shown: { value: boolean } }) {
      const standing = shallowRef<unknown>({ kind: "loading" });
      let generation = 0;
      async function refresh(): Promise<boolean> {
        if (rec.stopped || !o.shown.value) return false;
        rec.refreshes++;
        const mine = ++generation;
        if (fakeStanding.deferred) await new Promise<void>((r) => rec.pending.push(r));
        // Superseded by a newer read: it answers, not this one (as the real one).
        if (mine !== generation || rec.stopped) return false;
        standing.value = fakeStanding.next[rec.path] ?? { kind: "none", previous: null };
        return true;
      }
      const rec = { path: o.taskPath(), stopped: false, refreshes: 0, refresh, pending: [] as (() => void)[] };
      fakeStanding.instances.push(rec);
      const unwatch = watch(() => o.shown.value, (on) => on && void refresh(), { immediate: true });
      const off = onPrChanged((p) => p === rec.path && void refresh());
      return {
        standing,
        refresh,
        stop() {
          rec.stopped = true;
          unwatch();
          off();
        },
      };
    },
  };
});
vi.mock("../usePrPaneRepo", async () => {
  const { ref, shallowRef } = await import("vue");
  return {
    usePrPaneRepo() {
      const panel = shallowRef<{ path: string; number: number } | null>(null);
      const error = ref<string | null>(null);
      let shown: string | null = null;
      return {
        panel,
        error,
        show(path: string | null) {
          fakePr.shows.push(path);
          if (path === shown) return;
          shown = path;
          panel.value = null;
          error.value = null;
        },
        async open(number: number) {
          fakePr.opens.push({ path: shown, number });
          if (shown === null) return;
          if (fakePr.failNext) {
            fakePr.failNext = false;
            error.value = "boom";
            return;
          }
          error.value = null;
          panel.value = { path: shown, number };
        },
        async refresh() {
          if (panel.value) fakePr.refreshes++;
        },
      };
    },
  };
});
vi.mock("../PrPane.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { standing: { type: Object, required: true }, panel: { type: Object, default: null }, error: { type: String, default: null } },
      emits: ["close", "open-integration", "retry"],
      setup(props, { emit }) {
        fakePr.props = props as never;
        return () =>
          h("section", {
            class: "prp-stub",
            "data-kind": (props.standing as { kind: string }).kind,
            "data-panel": props.panel ? String((props.panel as { number: number }).number) : "",
          }, [
            h("button", { class: "prp-stub__close", onClick: () => emit("close") }),
            h("button", { class: "prp-stub__integration", onClick: () => emit("open-integration") }),
            h("button", { class: "prp-stub__retry", onClick: () => emit("retry") }),
          ]);
      },
    }),
  };
});

import { X, blockRepo, container, mountShell, radio, settle, useShellHarness } from "./workspaceShellHarness";
import { watchRepoStart } from "../../utils/backend";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { TREE_OUTPUT_DEBOUNCE_MS } from "../treePaneRefresh";
import { useTasks } from "../useTasks";
import { __resetPaneViewsForTests, paneView, setPaneView } from "../usePaneView";
import { resetTreePaneWidthForTests } from "../useTreePaneWidth";
import { notifyPrChanged } from "../prPaneSignal";

useShellHarness();
beforeEach(() => {
  fakeTree.shows = [];
  fakeTree.refreshes = 0;
  fakeTree.live = null;
  fakeTree.props = null;
  fakeStanding.next = {};
  fakeStanding.instances = [];
  fakeStanding.deferred = false;
  fakePr.shows = [];
  fakePr.opens = [];
  fakePr.refreshes = 0;
  fakePr.failNext = false;
  fakePr.props = null;
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const PR_7: PrStanding = {
  kind: "pr", number: 7, url: "u", base: "main", headOid: "h", state: "open", ci: null, merge: null,
};
const views = () => [...container.querySelectorAll<HTMLButtonElement>(".ws-body__rail button[aria-pressed]")];
const treeButton = () => views()[0];
const prButton = () => views()[1];
const prPane = () => container.querySelector<HTMLElement>(".prp-stub");
const treePane = () => container.querySelector<HTMLElement>(".tp-stub");
const last = <T,>(a: T[]) => a[a.length - 1];
const live = () => fakeStanding.instances.filter((i) => !i.stopped);

async function selectX() {
  await mountShell();
  useTasks().select(X);
  await settle();
}
async function openPr() {
  prButton().click();
  await settle();
  await vi.waitFor(() => expect(prPane()).not.toBeNull(), { timeout: 3000 });
}

describe("WorkspaceShell — pull request pane", () => {
  it("the PR button opens the PR view, opens the task's PR, and presses only its button", async () => {
    fakeStanding.next[X] = PR_7;
    await selectX();
    expect(prButton().getAttribute("aria-pressed")).toBe("false");
    await openPr();
    expect(prButton().getAttribute("aria-pressed")).toBe("true");
    expect(treeButton().getAttribute("aria-pressed")).toBe("false");
    expect(paneView(X)).toBe("pr");
    // One standing, for X, shown; one open of its PR on X; the panel reaches the view.
    expect(live().map((i) => i.path)).toEqual([X]);
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }]);
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    expect(prPane()!.dataset.kind).toBe("pr");
    // The tree's instance was never made; one separator, beside the PR view.
    expect(fakeTree.live).toBeNull();
    expect(container.querySelectorAll(".ws-tree-resizer").length).toBe(1);
    expect(treePane()).toBeNull();
  });

  it("tree → PR → tree: one view at a time, the one left disposed, the buttons follow", async () => {
    fakeStanding.next[X] = PR_7;
    await selectX();
    treeButton().click();
    await settle();
    await vi.waitFor(() => expect(treePane()).not.toBeNull(), { timeout: 3000 });
    expect(fakeTree.live).toEqual({ path: X });

    // The PR button replaces the tree.
    await openPr();
    expect(treePane()).toBeNull();
    expect(fakeTree.live).toBeNull();
    expect(last(fakeTree.shows)).toBeNull();
    expect(treeButton().getAttribute("aria-pressed")).toBe("false");
    expect(prButton().getAttribute("aria-pressed")).toBe("true");
    expect(last(fakePr.shows)).toBe(X);
    expect(container.querySelectorAll(".ws-tree-resizer").length).toBe(1);
    expect(container.querySelectorAll(".ws-tree-pane").length).toBe(1);

    // And back: the PR instance and its standing go.
    treeButton().click();
    await settle();
    await vi.waitFor(() => expect(treePane()).not.toBeNull(), { timeout: 3000 });
    expect(prPane()).toBeNull();
    expect(last(fakePr.shows)).toBeNull();
    expect(live()).toEqual([]);
    expect(fakeTree.live).toEqual({ path: X });
    expect(treeButton().getAttribute("aria-pressed")).toBe("true");
    expect(prButton().getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelectorAll(".ws-tree-resizer").length).toBe(1);

    // Again to the PR view: a fresh standing, and the PR opened again.
    await openPr();
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }, { path: X, number: 7 }]);
    // The PR button again: closed.
    prButton().click();
    await settle();
    expect(prPane()).toBeNull();
    expect(paneView(X)).toBeNull();
    expect(last(fakePr.shows)).toBeNull();
    expect(live()).toEqual([]);
  });

  it("a task switch disposes the previous task's PR instance; the next task's view starts from its own standing", async () => {
    fakeStanding.next[X] = PR_7;
    fakeStanding.next["/r1"] = { kind: "none", previous: null };
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    // /r1 has its PR view open too.
    setPaneView("/r1", "pr");
    useTasks().select("/r1");
    await settle();
    await vi.waitFor(() => expect(prPane()!.dataset.kind).toBe("none"), { timeout: 3000 });
    expect(fakeStanding.instances.find((i) => i.path === X)!.stopped).toBe(true);
    expect(live().map((i) => i.path)).toEqual(["/r1"]);
    expect(last(fakePr.shows)).toBe("/r1");
    expect(prPane()!.dataset.panel).toBe("");
    // No open on /r1 (X's number never carried over).
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }]);
    // A task with its pane closed: nothing shown, nothing alive.
    setPaneView("/r1", null);
    await settle();
    expect(prPane()).toBeNull();
    expect(last(fakePr.shows)).toBeNull();
    expect(live()).toEqual([]);
  });

  it("Integration opens the PR while the view says 'no PR yet': the view shows it after the signal, without reopening", async () => {
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(prPane()!.dataset.kind).toBe("none"), { timeout: 3000 });
    expect(fakePr.opens).toEqual([]);
    const standing = fakeStanding.instances[0];
    fakeStanding.next[X] = PR_7;
    notifyPrChanged(X);
    await settle();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    expect(prPane()!.dataset.kind).toBe("pr");
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }]);
    // The same standing and the same view throughout.
    expect(live()).toEqual([standing]);
    // Another signal with the same PR: the panel's detail revalidates, no second open.
    notifyPrChanged(X);
    await settle();
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }]);
    expect(fakePr.refreshes).toBe(1);
  });

  it("the task's branch loses its PR (the agent switched branch): the panel goes; a PR again opens again", async () => {
    fakeStanding.next[X] = PR_7;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    fakePr.shows = [];
    fakeStanding.next[X] = { kind: "none", previous: null };
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(prPane()!.dataset.kind).toBe("none");
    expect(prPane()!.dataset.panel).toBe("");
    expect(fakePr.shows).toEqual([null, X]);
    fakeStanding.next[X] = PR_7;
    window.dispatchEvent(new Event("focus"));
    await settle();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }, { path: X, number: 7 }]);
  });

  it("the repository refused meanwhile: focus reads no standing, and it is read again once opened", async () => {
    fakeStanding.next[X] = PR_7;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    const standing = fakeStanding.instances[0];
    await blockRepo("/r1", true);
    const before = standing.refreshes;
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(standing.refreshes).toBe(before);
    // What was read stays: a review being typed is not taken from under the user.
    expect(standing.stopped).toBe(false);
    expect(prPane()!.dataset.panel).toBe("7");
    await blockRepo("/r1", false);
    expect(standing.refreshes).toBeGreaterThan(before);
  });

  it("window focus refreshes the standing and the panel only while the PR view is on screen", async () => {
    fakeStanding.next[X] = PR_7;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    const standing = fakeStanding.instances[0];
    const before = standing.refreshes;
    fakeTree.refreshes = 0;
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(standing.refreshes).toBe(before + 1);
    expect(fakePr.refreshes).toBe(1);
    // The tree is not refreshed by it (it has no instance).
    expect(fakeTree.refreshes).toBe(0);
    // On the tree view: the PR's are gone, focus refreshes the tree only.
    treeButton().click();
    await settle();
    await vi.waitFor(() => expect(treePane()).not.toBeNull(), { timeout: 3000 });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(fakePr.refreshes).toBe(1);
    expect(fakeTree.refreshes).toBe(1);
  });

  it("open-integration switches the task to Integration mode; close closes the pane", async () => {
    await selectX();
    await openPr();
    container.querySelector<HTMLElement>(".prp-stub__integration")!.click();
    await settle();
    expect(radio("integration").getAttribute("aria-checked")).toBe("true");
    // The pane stays beside Integration.
    expect(prPane()).not.toBeNull();
    container.querySelector<HTMLElement>(".prp-stub__close")!.click();
    await settle();
    expect(prPane()).toBeNull();
    expect(paneView(X)).toBeNull();
    expect(live()).toEqual([]);
  });

  it("retry refreshes the standing, and reopens the PR after a failed open", async () => {
    fakeStanding.next[X] = PR_7;
    fakePr.failNext = true;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(fakePr.props!.error).toBe("boom"), { timeout: 3000 });
    const standing = fakeStanding.instances[0];
    const before = standing.refreshes;
    container.querySelector<HTMLElement>(".prp-stub__retry")!.click();
    await settle();
    expect(standing.refreshes).toBe(before + 1);
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }, { path: X, number: 7 }]);
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    // With the PR open, retry revalidates the panel instead.
    container.querySelector<HTMLElement>(".prp-stub__retry")!.click();
    await settle();
    expect(fakePr.opens.length).toBe(2);
    expect(fakePr.refreshes).toBe(1);
  });

  it("the PR view's ✕ gives the focus it held back to the PR button", async () => {
    await selectX();
    await openPr();
    const close = container.querySelector<HTMLElement>(".prp-stub__close")!;
    close.focus();
    close.click();
    await settle();
    expect(prPane()).toBeNull();
    expect(document.activeElement).toBe(prButton());
  });

  it("refs-watcher events and terminal output refresh neither the PR panel nor the standing", async () => {
    fakeStanding.next[X] = PR_7;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    const standing = fakeStanding.instances[0];
    const before = standing.refreshes;
    await vi.waitFor(() => expect(vi.mocked(watchRepoStart).mock.calls.length).toBeGreaterThan(0), { timeout: 3000 });
    const dispatch = last(vi.mocked(watchRepoStart).mock.calls)[1] as (ev: unknown) => void;
    dispatch({ kinds: ["refs"], paths: [], truncated: false });
    dispatch({ kinds: ["head"], paths: [], truncated: false });
    const sessions = useTerminalSessions();
    vi.useFakeTimers();
    try {
      sessions.notifyOutput(X);
      vi.advanceTimersByTime(800 + TREE_OUTPUT_DEBOUNCE_MS * 2);
    } finally {
      vi.useRealTimers();
    }
    await settle();
    expect(standing.refreshes).toBe(before);
    expect(fakePr.refreshes).toBe(0);
    expect(fakePr.opens.length).toBe(1);
  });

  it("window focus after a failed open opens the PR again", async () => {
    fakeStanding.next[X] = PR_7;
    fakePr.failNext = true;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(fakePr.props!.error).toBe("boom"), { timeout: 3000 });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }, { path: X, number: 7 }]);
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
  });

  it("Retry after a failed open waits for the standing: a PR now another number is opened once, the old one not again", async () => {
    fakeStanding.next[X] = PR_7;
    fakePr.failNext = true;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(fakePr.props!.error).toBe("boom"), { timeout: 3000 });
    fakeStanding.next[X] = { ...PR_7, number: 8 };
    container.querySelector<HTMLElement>(".prp-stub__retry")!.click();
    await settle();
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }, { path: X, number: 8 }]);
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("8"), { timeout: 3000 });
  });

  it("Retry superseded by a newer read (a return to visible): the old number is not reopened, the newer read's PR is", async () => {
    fakeStanding.next[X] = PR_7;
    fakePr.failNext = true;
    await selectX();
    await openPr();
    await vi.waitFor(() => expect(fakePr.props!.error).toBe("boom"), { timeout: 3000 });
    const standing = fakeStanding.instances[0];
    fakeStanding.deferred = true;
    fakeStanding.next[X] = { ...PR_7, number: 8 };
    container.querySelector<HTMLElement>(".prp-stub__retry")!.click();
    await settle();
    // The standing's own read on a return to visible, started after Retry's.
    void standing.refresh();
    expect(standing.pending.length).toBe(2);
    // Retry's read ends first, superseded: the standing still says 7, the error stands.
    standing.pending[0]();
    await settle();
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }]);
    // The newer read answers: its PR is opened, once.
    standing.pending[1]();
    await settle();
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }, { path: X, number: 8 }]);
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("8"), { timeout: 3000 });
  });

  it("an open PR view without room has no panel instance (nothing polls) and reads nothing; with room again it opens afresh", async () => {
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
    fakeStanding.next[X] = PR_7;
    await selectX();
    prButton().click();
    await settle();
    expect(paneView(X)).toBe("pr");
    expect(prButton().getAttribute("aria-pressed")).toBe("true");
    expect(prPane()).toBeNull();
    // Open for the task, not on screen: no panel, no open, the standing idle.
    expect(fakePr.shows.filter((p) => p !== null)).toEqual([]);
    expect(fakePr.opens).toEqual([]);
    expect(fakeStanding.instances.map((i) => i.refreshes)).toEqual([0]);
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(fakePr.opens).toEqual([]);
    expect(fakeStanding.instances[0].refreshes).toBe(0);
    // Room again: the standing reads, the panel is created and the PR opened.
    centre = 1200;
    for (const cb of resized) cb();
    await settle();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    expect(last(fakePr.shows)).toBe(X);
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }]);
    // No room once more (the centre measured beside the shown pane is what is left of it):
    // the panel goes, the standing stays (the view is still open).
    centre = 0;
    // Each measurement re-sizes the pane from what it last had: it shrinks, then goes.
    for (let i = 0; i < 2; i++) {
      for (const cb of resized) cb();
      await settle();
    }
    expect(prPane()).toBeNull();
    expect(last(fakePr.shows)).toBeNull();
    expect(fakeStanding.instances[0].stopped).toBe(false);
    // And back: the same PR opened again on a fresh panel.
    centre = 1200;
    for (const cb of resized) cb();
    await settle();
    await vi.waitFor(() => expect(prPane()!.dataset.panel).toBe("7"), { timeout: 3000 });
    expect(fakePr.opens).toEqual([{ path: X, number: 7 }, { path: X, number: 7 }]);
  });
});
