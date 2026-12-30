// @vitest-environment jsdom
/** A teardown stopped past its limit says so, not that it "stopped", and offers the same ways on. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import type { WorktreeGuard } from "../../utils/backend";

const backend = vi.hoisted(() => ({
  worktreeGuard: vi.fn(),
  worktreeRemovePrepare: vi.fn(async () => ({ survivors: [], snapshot: { id: "1-ab" } })),
  worktreeRemove: vi.fn(),
}));
vi.mock("../../utils/backend", async (original) => ({
  ...(await original<typeof import("../../utils/backend")>()),
  ...backend,
}));
vi.mock("../../composables/useWorktreeHookTrust", () => ({
  useWorktreeHookTrust: () => ({
    ensureTrusted: async () => ({ choice: "run", status: { hash: "h", hooks: { setup: null, teardown: "x", url: null } } }),
  }),
}));

import WorktreeRemoveDialog from "../WorktreeRemoveDialog.vue";
import { t } from "../../composables/useI18n";
import { registerRemovalHost } from "../../composables/useWorktreeRemoval";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

describe("WorktreeRemoveDialog, teardown past its limit", () => {
  it.each([
    [{ code: null, tabId: 1, timedOutAfter: 90 }, () => t("worktree.teardownTimedOutKept", 90)],
    [{ code: null, tabId: 1 }, () => t("worktree.teardownStoppedKept")],
  ])("%o", async (end, sentence) => {
    registerRemovalHost({ runTeardown: async () => end, disposeTabs: async () => {}, closeRepoTabs: () => {} });
    backend.worktreeGuard.mockResolvedValue({
      untouchable: false,
      reasons: [],
      owned: true,
      recorded: true,
      teardown_required: true,
      refused_config: null,
      branch: "task/x",
      lock_reason: null,
      ignored: { count: 0, sample: [] },
    } satisfies WorktreeGuard);
    app = createApp(WorktreeRemoveDialog, { cwd: "/r", repoPath: "/r", path: "/r.wt/x", autoStart: true });
    app.mount(document.body.appendChild(document.createElement("div")));
    await vi.waitFor(() => expect(document.body.textContent).toContain(sentence()));
    expect(document.body.textContent).toContain(t("worktree.removeAnyway"));
    expect(backend.worktreeRemove).not.toHaveBeenCalled();
  });
});
