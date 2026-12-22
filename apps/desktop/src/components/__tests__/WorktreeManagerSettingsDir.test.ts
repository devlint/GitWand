// @vitest-environment jsdom
/**
 * The creation form fills its path in from the repository's settings: the
 * request says so while the path stays in that folder, so the backend can
 * check a place the user did not choose.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

vi.mock("../../utils/backend", async (original) => ({
  ...(await original<object>()),
  gitWorktreeList: vi.fn(async () => []),
  gitWorktreeRepair: vi.fn(async () => {}),
  gitWorktreeStatusAll: vi.fn(async () => []),
  worktreeHooksTrust: vi.fn(async () => ({ hooks: {}, hash: null, trusted: true, repoRoot: "/r" })),
  worktreeResolveBase: vi.fn(),
  worktreeCreate: vi.fn(() => new Promise(() => {})),
}));

import { worktreeCreate, worktreeResolveBase, type WorktreeBaseInfo } from "../../utils/backend";
import WorktreeManager from "../WorktreeManager.vue";

let app: App | null = null;
let answerBase: (info: WorktreeBaseInfo) => void;

const info = (dir: string): WorktreeBaseInfo => ({
  dir,
  base: { base_ref: "main", commit: "c", fetched_at: null, fallback_reason: null, fallback_detail: null },
});
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  await nextTick();
};
const input = () => document.querySelector<HTMLInputElement>("#wt-form-path")!;

beforeEach(async () => {
  vi.mocked(worktreeCreate).mockClear();
  vi.mocked(worktreeResolveBase).mockImplementation(() => new Promise((r) => (answerBase = r)));
  app = createApp(WorktreeManager, { cwd: "/r", branches: [], suggestedBranch: "fix/a" });
  app.mount(document.body.appendChild(document.createElement("div")));
  await settle();
});
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});

async function submit() {
  input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
  return vi.mocked(worktreeCreate).mock.calls[0][1];
}

describe("WorktreeManager: a path filled in from the settings", () => {
  it("follows the settings' folder once known, and says where it comes from", async () => {
    expect(input().value).toBe("/r.worktrees/fix/a");
    answerBase(info("/srv/trees"));
    await settle();
    expect(input().value).toBe("/srv/trees/fix/a");
    expect(await submit()).toMatchObject({ path: "/srv/trees/fix/a", pathFromSettings: true });
  });

  it("leaves a path the user typed alone", async () => {
    input().value = "/home/me/a";
    input().dispatchEvent(new Event("input"));
    answerBase(info("/srv/trees"));
    await settle();
    expect(input().value).toBe("/home/me/a");
    expect(await submit()).toMatchObject({ path: "/home/me/a", pathFromSettings: false });
  });
});
