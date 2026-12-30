// @vitest-environment jsdom
/**
 * The PR store as the shell wires it: the real poll, gate, log and feed sink,
 * with only the forge faked. Harness: `workspaceShellHarness.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  forge: "gitlab",
  fail: false,
  polls: 0,
  /** What the read by branch answers; null: `gh` cannot. */
  byBranch: null as object[] | null,
  branches: [] as string[][],
  stores: [] as import("../useWorkspacePrs").WorkspacePrs[],
}));

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>()),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
// Not GitHub: the targeted read stays out of it.
vi.mock("../../composables/forge/useForge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../composables/forge/useForge")>()),
  forgeForRepo: vi.fn(async () => ({
    name: h.forge,
    listPRs: async () => {
      h.polls++;
      if (h.fail) throw new Error("no network");
      return h.rows;
    },
  })),
  isForgeConnected: () => true,
}));
vi.mock("../../utils/backend-my-prs", () => ({
  ghMyPrs: async (repos: string[]) =>
    repos.map((repoPath) => ({ repoPath, authored: [], reviewRequested: [], assigned: [], detailed: false, error: h.byBranch ? null : "gh is not logged in" })),
  ghTaskPrs: async (_cwd: string, branches: string[]) => {
    h.branches.push(branches);
    if (!h.byBranch) throw new Error("gh is not logged in");
    return h.byBranch;
  },
}));
vi.mock("../useWorkspacePrs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../useWorkspacePrs")>();
  return {
    ...real,
    createWorkspacePrs: (deps: import("../useWorkspacePrs").WorkspacePrsDeps) => {
      const store = real.createWorkspacePrs(deps);
      h.stores.push(store);
      return store;
    },
  };
});

import { container, mountShell, row, settle, useShellHarness, X } from "./workspaceShellHarness";
import { notifyPrChanged } from "../prPaneSignal";
import { __resetPaneViewsForTests, paneView } from "../usePaneView";
import { READ_SOON_MS } from "../useWorkspacePrs";
import { useTasks } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";
import { __resetActivityFeedForTests, useActivityFeed } from "../activityFeed";
import { _resetPinsForTesting, LAUNCHPAD_PINS_STORAGE_KEY } from "../../composables/useLaunchpadPins";
import { useLogs } from "../../composables/useLogs";
import { useSettings, type AppSettings } from "../../composables/useSettings";

useShellHarness();

const pr = (number: number) => ({
  number,
  title: `PR ${number}`,
  url: `https://x/pr/${number}`,
  author: "bob",
  branch: `b${number}`,
  createdAt: "2026-01-01T00:00:00Z",
  reviewRequested: [],
  assignees: [],
});

const { settings } = useSettings();
let level: AppSettings["notificationLevel"];

beforeEach(() => {
  level = settings.value.notificationLevel;
  h.rows = [pr(1)];
  h.stores.length = 0;
  h.forge = "gitlab";
  h.fail = false;
  h.byBranch = null;
  h.branches = [];
  __resetPaneViewsForTests();
  __resetActivityFeedForTests();
  _resetPinsForTesting();
  useLogs().clear();
});
afterEach(() => {
  settings.value.notificationLevel = level;
  localStorage.clear();
  _resetPinsForTesting();
});

/** Mounted, with the launch read done (it seeds the diff and the sink). */
async function seeded(notificationLevel: AppSettings["notificationLevel"]) {
  settings.value.notificationLevel = notificationLevel;
  await mountShell();
  const store = h.stores[0]!;
  await store.refresh();
  expect(store.prs.value.map((p) => p.number)).toEqual([1]);
  return store;
}

const logged = () => useLogs().entries.value.filter((e) => e.context === "notifications").map((e) => e.message);
const fed = () => useActivityFeed().entries.value.map((e) => e.prNumber);

describe("WorkspaceShell — PR store wiring", () => {
  it("logs and feeds an event the notification level allows", async () => {
    const store = await seeded("all");
    h.rows = [pr(2), pr(1)];
    await store.refresh();
    expect(fed()).toEqual([2]);
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain("PR 2");
  });

  it("neither logs nor feeds one the level does not allow", async () => {
    const store = await seeded("ci");
    h.rows = [pr(2), pr(1)];
    await store.refresh();
    expect(store.prs.value.map((p) => p.number)).toEqual([2, 1]);
    expect(fed()).toEqual([]);
    expect(logged()).toEqual([]);
  });

  it("mutes a snoozed PR, keeps it in the list, and unsnoozing is not a new PR", async () => {
    localStorage.setItem(
      LAUNCHPAD_PINS_STORAGE_KEY,
      JSON.stringify({ pins: [], snoozes: [{ url: pr(2).url, type: "pr", snoozedUntil: "2999-01-01T00:00:00Z" }] }),
    );
    _resetPinsForTesting();
    const store = await seeded("all");
    h.rows = [pr(3), pr(2), pr(1)];
    await store.refresh();
    expect(store.prs.value.map((p) => p.number)).toEqual([3, 2, 1]);
    expect(fed()).toEqual([3]);
    expect(logged()).toHaveLength(1);
    localStorage.removeItem(LAUNCHPAD_PINS_STORAGE_KEY);
    _resetPinsForTesting();
    await store.refresh();
    expect(fed()).toEqual([3]);
    expect(logged()).toHaveLength(1);
  });
});

describe("WorkspaceShell — pull requests on the rows", () => {
  const url = "https://x/pr/7";
  const mine = (checksRollup: string) => ({ ...pr(7), url, branch: "task/fix", checksRollup });
  const chip = () => row(X)!.querySelector<HTMLElement>(".ws-row__chip");
  const marks = () => container.querySelectorAll(".ws-group__prs").length;
  /** Mounted on /r1, the PR of X read. */
  async function mounted() {
    await mountShell();
    useTasks().select("/r1");
    await h.stores[0]!.refresh();
    await settle();
  }
  const browser = () => vi.spyOn(window, "open").mockReturnValue(null);
  async function showPr() {
    row(X)!.parentElement!.querySelector<HTMLElement>(".ws-row__more")!.click();
    await settle();
    container.querySelector<HTMLElement>('[data-action="show-pr"]')!.click();
    await settle();
  }

  it("a row that is not selected follows its checks at each read, and a failed read is said once", async () => {
    h.rows = [mine("PENDING")];
    await mounted();
    expect(row(X)!.classList.contains("ws-row--selected")).toBe(false);
    expect(chip()!.querySelector("svg")!.dataset.ci).toBe("running");
    h.rows = [mine("FAILURE")];
    await h.stores[0]!.refresh();
    await settle();
    expect(chip()!.querySelector("svg")!.dataset.ci).toBe("failing");
    expect(marks()).toBe(0);
    h.fail = true;
    await h.stores[0]!.refresh();
    await settle();
    expect(chip()).toBeNull();
    expect(marks()).toBe(1);
  });

  it("only the read of yours failed: the rows keep what the poll brought, under the mark", async () => {
    h.forge = "github";
    h.rows = [mine("SUCCESS")];
    await mounted();
    expect(chip()!.querySelector("svg")!.dataset.ci).toBe("passing");
    expect(marks()).toBe(1);
  });

  it("a task's pull request that neither the poll nor you opened shows, then merged, in one read each", async () => {
    h.forge = "github";
    const found = { ...mine("FAILURE"), state: "OPEN", labels: [], reviewDecision: "", mergeStateStatus: "", draft: false, headRefOid: "", mergedAt: null as string | null };
    h.byBranch = [found];
    await mounted();
    expect(h.branches[h.branches.length - 1]).toContain("task/fix");
    expect(chip()!.textContent).toContain("7");
    expect(chip()!.querySelector("svg")!.dataset.ci).toBe("failing");
    expect(marks()).toBe(0);
    const head = useTasks().groups.value.flatMap((g) => g.tasks).find((t) => t.path === X)!.head;
    h.byBranch = [{ ...found, state: "MERGED", headRefOid: head, mergedAt: "2026-01-02T00:00:00Z" }];
    await h.stores[0]!.refresh();
    await settle();
    expect(row(X)!.parentElement!.textContent).toContain(tw("row.prMerged", 7));
  });

  it("several signals from Integration make one read", async () => {
    h.rows = [mine("")];
    await mounted();
    vi.useFakeTimers();
    try {
      const before = h.polls;
      notifyPrChanged(X);
      notifyPrChanged(X);
      await vi.advanceTimersByTimeAsync(READ_SOON_MS);
      expect(h.polls).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the menu selects the task and opens the pull request view", async () => {
    h.forge = "github";
    h.rows = [mine("")];
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ws-centre") ? 1200 : 320;
    });
    await mounted();
    const opened = browser();
    await showPr();
    expect(useTasks().selected.value?.path).toBe(X);
    expect(paneView(X)).toBe("pr");
    expect(opened).not.toHaveBeenCalled();
  });

  it("on another forge the menu opens the browser", async () => {
    h.rows = [mine("")];
    await mounted();
    const opened = browser();
    await showPr();
    expect(useTasks().selected.value?.path).toBe(X);
    expect(paneView(X)).toBeNull();
    expect(opened.mock.calls[0]![0]).toBe(url);
  });
});
