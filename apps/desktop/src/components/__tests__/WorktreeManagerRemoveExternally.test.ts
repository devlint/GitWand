// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";

vi.mock("../../utils/backend", () => ({
  gitWorktreeList: vi.fn(async () => [
    { path: "/repo", branch: "main", head: "a".repeat(40), is_main: true, is_bare: false, is_locked: false, is_prunable: false },
    { path: "/repo/.worktrees/x", branch: "x", head: "b".repeat(40), is_main: false, is_bare: false, is_locked: false, is_prunable: false },
  ]),
  gitWorktreePrune: vi.fn(async () => {}),
  gitWorktreeRepair: vi.fn(async () => {}),
  gitWorktreeStatusAll: vi.fn(async () => []),
  worktreeResolveBase: vi.fn(async () => null),
  openExternalUrl: vi.fn(),
  worktreeUrl: vi.fn(),
  worktreeCreate: vi.fn(),
  snapshotRestoreAsWorktree: vi.fn(),
}));

// The real dialog runs guards against the backend: a marker is enough here.
vi.mock("../WorktreeRemoveDialog.vue", () => ({
  default: defineComponent({
    props: { path: { type: String, required: true } },
    setup: (props) => () => h("div", { class: "remove-dialog-stub" }, props.path),
  }),
}));

import WorktreeManager from "../WorktreeManager.vue";

let app: App | null = null;

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

async function mount(props: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const removals: string[] = [];
  app = createApp({
    render: () =>
      h(WorktreeManager, {
        cwd: "/repo",
        branches: [],
        onRequestRemove: (path: string) => removals.push(path),
        ...props,
      }),
  });
  app.mount(host);
  await flush();
  return removals;
}

function removeButton(): HTMLButtonElement {
  const btn = Array.from(document.querySelectorAll<HTMLButtonElement>(".wt-item-actions .bm-btn--danger"))[0];
  expect(btn).toBeTruthy();
  return btn;
}

describe("WorktreeManager removeExternally", () => {
  it("hands the removal to its parent and opens no dialog", async () => {
    const removals = await mount({ removeExternally: true });
    removeButton().click();
    await flush();
    expect(removals).toEqual(["/repo/.worktrees/x"]);
    expect(document.querySelector(".remove-dialog-stub")).toBeNull();
  });

  it("opens its own dialog without the prop, as before", async () => {
    const removals = await mount();
    removeButton().click();
    await flush();
    expect(removals).toEqual([]);
    expect(document.querySelector(".remove-dialog-stub")?.textContent).toBe("/repo/.worktrees/x");
  });
});
