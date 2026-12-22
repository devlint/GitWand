// @vitest-environment jsdom
/**
 * The PR store as the shell wires it: the real poll, gate, log and feed sink,
 * with only the forge faked. Harness: `workspaceShellHarness.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  rows: [] as unknown[],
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
  forgeForRepo: vi.fn(async () => ({ name: "gitlab", listPRs: async () => h.rows })),
  isForgeConnected: () => true,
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

import { mountShell, useShellHarness } from "./workspaceShellHarness";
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
