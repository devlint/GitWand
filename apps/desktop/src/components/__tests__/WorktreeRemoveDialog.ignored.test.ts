// @vitest-environment jsdom
/**
 * 3.15.3: no snapshot holds a worktree's ignored files (`.env`, a local
 * database), so the removal dialog names them, and never starts by itself
 * when there are some.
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

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function open(ignored: WorktreeGuard["ignored"], autoStart: boolean) {
  backend.worktreeGuard.mockResolvedValue({
    untouchable: false,
    reasons: [],
    owned: true,
    recorded: true,
    teardown_required: false,
    branch: "task/x",
    lock_reason: null,
    ignored,
  } satisfies WorktreeGuard);
  const el = document.createElement("div");
  document.body.appendChild(el);
  app = createApp(WorktreeRemoveDialog, { cwd: "/r", repoPath: "/r", path: "/r.wt/x", autoStart });
  app.mount(el);
  await vi.waitFor(() => expect(backend.worktreeGuard).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
  return () => document.body.querySelector('[data-testid="ignored-files"]')?.textContent ?? null;
}

describe("WorktreeRemoveDialog, ignored files", () => {
  it("names them with their count", async () => {
    const warning = await open({ count: 7, sample: [".env", "dev.db", "node_modules/"] }, false);
    expect(warning()).toContain("7");
    expect(warning()).toContain(".env");
    expect(warning()).toContain("…");
  });

  it("asks before an automatic removal when there are some, or when they could not be read", async () => {
    await open({ count: 1, sample: [".env"] }, true);
    expect(backend.worktreeRemovePrepare).not.toHaveBeenCalled();
    app?.unmount();
    await open(null, true);
    expect(backend.worktreeRemovePrepare).not.toHaveBeenCalled();
  });

  it("still removes by itself, and says nothing, when there are none", async () => {
    const warning = await open({ count: 0, sample: [] }, true);
    await vi.waitFor(() => expect(backend.worktreeRemove).toHaveBeenCalled());
    expect(warning()).toBeNull();
  });
});
