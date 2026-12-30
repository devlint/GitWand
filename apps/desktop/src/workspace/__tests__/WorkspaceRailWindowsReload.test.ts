// @vitest-environment jsdom
/**
 * A rail window kept alive while hidden (slice 7b) reads its list again when
 * it is shown again: an agent in the task may have stashed, popped or tagged
 * meanwhile, and Stash's Drop / Apply act by index. The real StashManager and
 * TagsPanel run here, on a mocked backend; the shell is `workspaceShellHarness.ts`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import componentsSrc from "../../components/StashManager.vue?raw";
import tagsSrc from "../../components/TagsPanel.vue?raw";
import worktreesSrc from "../../components/WorktreeManager.vue?raw";
import submodulesSrc from "../../components/SubmodulePanel.vue?raw";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    gitStashList: vi.fn(async () => []),
    gitListTags: vi.fn(async () => []),
    gitRemoteInfo: vi.fn(async () => null),
    gitUnpushedTags: vi.fn(async () => []),
    ghIssueAvailable: vi.fn(async () => false),
  }),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);

import { X, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { __resetPaneViewsForTests } from "../usePaneView";
import { resetTreePaneWidthForTests } from "../useTreePaneWidth";
import { gitListTags, gitStashList, type GitTag, type StashEntry } from "../../utils/backend";

useShellHarness();
beforeEach(() => {
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const tile = (k: string) => container.querySelector<HTMLButtonElement>(`.ws-body__rail [data-rail="${k}"]`)!;
const win = (k: string) => container.querySelector<HTMLElement>(`.ws-rail-window[data-window="${k}"]`);
const stash = (index: number, message: string): StashEntry => ({ index, message, branch: "task/fix", date: "2026-12-15T10:00:00Z", hash: `h${index}` });
const tag = (name: string): GitTag => ({ name, hash: "abc1234", isAnnotated: false, date: "2026-12-15T10:00:00Z", message: "" });

async function selectX() {
  await mountShell();
  useTasks().select(X);
  await settle();
}
async function switchAwayAndBack() {
  useTasks().select("/r1");
  await settle();
  useTasks().select(X);
  await settle();
}

describe("a kept rail window reloads its list when shown again", () => {
  it("Stash: the list read on show again is the backend's current one, in the same instance", async () => {
    vi.mocked(gitStashList).mockResolvedValue([stash(0, "first")]);
    await selectX();
    tile("stash").click();
    await settle();
    await vi.waitFor(() => expect(win("stash")?.textContent ?? "").toContain("first"), { timeout: 3000 });
    // One read on first show: no extra one from the activation that follows the mount.
    expect(vi.mocked(gitStashList).mock.calls.filter(([cwd]) => cwd === X)).toHaveLength(1);
    const panel = win("stash")!.querySelector(".base-modal");
    // An agent stashed while the window was hidden.
    vi.mocked(gitStashList).mockResolvedValue([stash(0, "agent's"), stash(1, "first")]);
    await switchAwayAndBack();
    await vi.waitFor(() => expect(win("stash")?.textContent ?? "").toContain("agent's"), { timeout: 3000 });
    expect(win("stash")!.querySelector(".base-modal")).toBe(panel);
  });

  it("Tags: the same", async () => {
    vi.mocked(gitListTags).mockResolvedValue([tag("v1")]);
    await selectX();
    tile("tags").click();
    await settle();
    await vi.waitFor(() => expect(win("tags")?.textContent ?? "").toContain("v1"), { timeout: 3000 });
    expect(vi.mocked(gitListTags).mock.calls.filter(([cwd]) => cwd === X)).toHaveLength(1);
    const panel = win("tags")!.querySelector(".base-modal");
    vi.mocked(gitListTags).mockResolvedValue([tag("v2"), tag("v1")]);
    await switchAwayAndBack();
    await vi.waitFor(() => expect(win("tags")?.textContent ?? "").toContain("v2"), { timeout: 3000 });
    expect(win("tags")!.querySelector(".base-modal")).toBe(panel);
  });

  it.each([
    ["StashManager", componentsSrc, "loadStashes"],
    ["TagsPanel", tagsSrc, "load"],
    ["WorktreeManager", worktreesSrc, "loadWorktrees"],
    ["SubmodulePanel", submodulesSrc, "loadSubmodules"],
  ])("%s reloads its list when activated after being hidden, not on its first show", (_name, src, load) => {
    expect(src).toMatch(/onDeactivated\(\(\) => \(wasHidden = true\)\);/);
    expect(src).toMatch(new RegExp(`onActivated\\(\\(\\) => \\{\\s*if \\(wasHidden\\) void ${load}\\(\\);\\s*\\}\\);`));
  });
});
