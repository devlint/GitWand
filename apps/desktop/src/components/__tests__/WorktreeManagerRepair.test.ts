// @vitest-environment jsdom
/**
 * The panel repairs the worktrees' links when it opens. What GitWand refuses
 * (a place another worktree took) is said; git's own failure stays silent.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

vi.mock("../../utils/backend", async (original) => ({
  ...(await original<object>()),
  gitWorktreeList: vi.fn(async () => []),
  gitWorktreeRepair: vi.fn(async () => {}),
  gitWorktreeStatusAll: vi.fn(async () => []),
  worktreeHooksTrust: vi.fn(async () => ({ hooks: {}, hash: null, trusted: true, repoRoot: "/r" })),
}));

import { gitWorktreeList, gitWorktreeRepair } from "../../utils/backend";
import { useI18n } from "../../composables/useI18n";
import WorktreeManager from "../WorktreeManager.vue";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
  vi.mocked(gitWorktreeList).mockResolvedValue([]);
});

/** The panel's error once it opened, the repair having answered `failure`. */
async function errorAfter(failure: unknown) {
  vi.mocked(gitWorktreeRepair).mockRejectedValueOnce(failure);
  app = createApp(WorktreeManager, { cwd: "/r", branches: [] });
  app.mount(document.body.appendChild(document.createElement("div")));
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  await nextTick();
  return document.querySelector(".wt-error")?.textContent ?? null;
}

const { t } = useI18n();
const TAKEN = "another worktree is now at a place this repository still lists, repairing would take it over: /w";

describe("WorktreeManager: the repair on opening", () => {
  // A string from Tauri, an Error from the dev-server.
  it.each([[TAKEN], [new Error(TAKEN)]])("shows a refusal", async (refusal) => {
    expect(await errorAfter(refusal)).toBe(t("worktree.errorRepair").replace("{0}", TAKEN));
    expect(gitWorktreeList).toHaveBeenCalled();
  });

  it.each([
    ["git worktree repair failed: error: unable to locate repository"],
    ["Failed to repair worktrees: No such file or directory"],
    [new Error("Failed to repair worktrees: 500")],
  ])("says nothing of an ordinary failure: %s", async (failure) => {
    expect(await errorAfter(failure)).toBeNull();
  });

  it("the list's own error is the one shown", async () => {
    vi.mocked(gitWorktreeList).mockRejectedValue(new Error("no list"));
    expect(await errorAfter(TAKEN)).toBe(t("worktree.errorList").replace("{0}", "no list"));
  });
});
