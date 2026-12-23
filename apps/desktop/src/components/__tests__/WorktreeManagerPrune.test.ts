// @vitest-environment jsdom
/**
 * "Prune stale" loses what git keeps of a worktree whose folder is absent,
 * which may only be on a disk that is not connected: it names them, asks, and
 * touches no other.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

vi.mock("../../utils/backend", async (original) => ({
  ...(await original<object>()),
  gitWorktreeList: vi.fn(),
  gitWorktreePrune: vi.fn(async () => {}),
  gitWorktreeRepair: vi.fn(async () => {}),
  gitWorktreeStatusAll: vi.fn(async () => []),
  worktreeResolveBase: vi.fn(() => new Promise(() => {})),
}));

import { gitWorktreeList, gitWorktreePrune, type WorktreeEntry } from "../../utils/backend";
import WorktreeManager from "../WorktreeManager.vue";

const entry = (path: string, over: Partial<WorktreeEntry> = {}): WorktreeEntry => ({
  path,
  branch: "",
  head: "abc",
  is_main: false,
  is_bare: false,
  is_locked: false,
  lock_reason: null,
  is_prunable: false,
  prunable_reason: null,
  ...over,
}) as WorktreeEntry;
const stale = [
  entry("/r", { is_main: true, branch: "main" }),
  entry("/wt/live", { branch: "live" }),
  entry("/Volumes/usb/a", { branch: "a", is_prunable: true }),
  entry("/wt/b", { is_prunable: true }),
];

let app: App | null = null;
const ask = vi.fn();
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  await nextTick();
};
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === "Prune stale");

beforeEach(async () => {
  vi.mocked(gitWorktreePrune).mockClear();
  ask.mockReset();
  vi.mocked(gitWorktreeList).mockResolvedValue(stale);
  app = createApp(WorktreeManager, { cwd: "/r", branches: [] });
  app.provide("askConfirm", ask);
  app.mount(document.body.appendChild(document.createElement("div")));
  await settle();
});
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});

describe("WorktreeManager: prune stale", () => {
  it("names the worktrees and the unplugged disk before asking, from both buttons", async () => {
    ask.mockResolvedValue(false);
    expect(buttons()).toHaveLength(2);
    for (const button of buttons()) {
      ask.mockClear();
      button.click();
      await settle();
      const { message, danger } = ask.mock.calls[0][0];
      expect(message).toContain("\n/Volumes/usb/a (a)\n/wt/b\n");
      expect(message).toContain("disk that is not connected");
      expect(message).toContain("git worktree repair <new folder>");
      expect(message).not.toContain("/wt/live");
      expect(danger).toBe(true);
    }
    expect(gitWorktreePrune).not.toHaveBeenCalled();
  });

  it("forgets the ones it named once accepted", async () => {
    ask.mockResolvedValue(true);
    buttons()[0].click();
    await settle();
    expect(gitWorktreePrune).toHaveBeenCalledWith("/r", ["/Volumes/usb/a", "/wt/b"]);
  });

  it("reads the list again after a failure, and keeps the error", async () => {
    ask.mockResolvedValue(true);
    vi.mocked(gitWorktreePrune).mockImplementationOnce(async () => {
      vi.mocked(gitWorktreeList).mockResolvedValue(stale.slice(0, 3)); // /wt/b was forgotten
      throw new Error("denied");
    });
    buttons()[0].click();
    await settle();
    expect(document.body.textContent).not.toContain("/wt/b");
    expect(document.querySelectorAll(".badge-prunable")).toHaveLength(1);
    expect(document.querySelector(".wt-error")?.textContent).toContain("denied");
  });

  it("asks nothing when the disk is back", async () => {
    vi.mocked(gitWorktreeList).mockResolvedValue(stale.map((w) => ({ ...w, is_prunable: false })));
    buttons()[0].click();
    await settle();
    expect(ask).not.toHaveBeenCalled();
    expect(gitWorktreePrune).not.toHaveBeenCalled();
    expect(buttons()).toHaveLength(1);
    expect(buttons()[0].disabled).toBe(true);
  });

  it("asks nothing and forgets nothing when the list cannot be read", async () => {
    vi.mocked(gitWorktreeList).mockRejectedValue(new Error("no git"));
    buttons()[0].click();
    await settle();
    expect(ask).not.toHaveBeenCalled();
    expect(gitWorktreePrune).not.toHaveBeenCalled();
    expect(document.querySelector(".wt-error")?.textContent).toContain("no git");
  });
});
