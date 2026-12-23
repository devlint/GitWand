// @vitest-environment jsdom
/**
 * A `.gitwandrc` the backend refuses may hold a teardown that will not run: the
 * removal says so, and never starts by itself then.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import type { WorktreeGuard } from "../../utils/backend";

const backend = vi.hoisted(() => ({
  worktreeGuard: vi.fn(),
  worktreeRemovePrepare: vi.fn(async () => ({ survivors: [], snapshot: { id: "1-ab" } })),
  worktreeRemove: vi.fn(async () => ({ branch_deleted: null, warnings: [] })),
}));
vi.mock("../../utils/backend", async (original) => ({
  ...(await original<typeof import("../../utils/backend")>()),
  ...backend,
}));

import WorktreeRemoveDialog from "../WorktreeRemoveDialog.vue";
import { t } from "../../composables/useI18n";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function open(refused_config: WorktreeGuard["refused_config"], autoStart: boolean) {
  backend.worktreeGuard.mockResolvedValue({
    untouchable: false,
    reasons: [],
    owned: true,
    recorded: true,
    teardown_required: false,
    refused_config,
    branch: "task/x",
    lock_reason: null,
    ignored: { count: 0, sample: [] },
  } satisfies WorktreeGuard);
  app = createApp(WorktreeRemoveDialog, { cwd: "/r", repoPath: "/r", path: "/r.wt/x", autoStart });
  app.mount(document.body.appendChild(document.createElement("div")));
  await vi.waitFor(() => expect(backend.worktreeGuard).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
  return document.body.querySelector('[data-testid="refused-config"]')?.textContent ?? null;
}

describe("WorktreeRemoveDialog, refused configuration", () => {
  it.each([false, true])("says it before removing (automatic: %s)", async (autoStart) => {
    const said = await open({ file: ".gitwandrc", reason: "outside" }, autoStart);
    expect(said).toBe(t("worktree.configRefused", ".gitwandrc", t("worktree.configOutside")));
    expect(backend.worktreeRemovePrepare).not.toHaveBeenCalled();
  });

  it("says nothing when there is none", async () => {
    expect(await open(null, false)).toBeNull();
  });
});
