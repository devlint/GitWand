// @vitest-environment jsdom
/** Slice 7b, Task 6: the five rail windows, classic (teleported dialog) and embedded (inline in a pane). */
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApp, h, nextTick, type App, type Component } from "vue";

vi.mock("../../utils/backend", async (orig) => ({
  ...(await orig<object>()),
  gitStashList: vi.fn(async () => []),
  gitListTags: vi.fn(async () => []),
  gitRemoteInfo: vi.fn(async () => null),
  gitUnpushedTags: vi.fn(async () => []),
  gitWorktreeRepair: vi.fn(async () => undefined),
  gitWorktreeList: vi.fn(async () => []),
  gitWorktreeStatusAll: vi.fn(async () => []),
  worktreeResolveBase: vi.fn(async () => null),
  gitSubmoduleList: vi.fn(async () => []),
  getGitBranches: vi.fn(async () => []),
  gitExec: vi.fn(async () => ({ exitCode: 0, stdout: "" })),
}));

vi.mock("../../composables/useI18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import * as backend from "../../utils/backend";
import StashManager from "../StashManager.vue";
import TagsPanel from "../TagsPanel.vue";
import WorktreeManager from "../WorktreeManager.vue";
import SubmodulePanel from "../SubmodulePanel.vue";
import ReleaseNotesModal from "../ReleaseNotesModal.vue";
import { MODAL_SCOPE_KEY } from "../../utils/modalScope";

let app: App | null = null;

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}

type Win = [string, Component, Record<string, unknown>];
const WINDOWS: Win[] = [
  ["StashManager", StashManager, { cwd: "/repo" }],
  ["TagsPanel", TagsPanel, { cwd: "/repo" }],
  ["WorktreeManager", WorktreeManager, { cwd: "/repo", branches: [] }],
  ["SubmodulePanel", SubmodulePanel, { cwd: "/repo", updates: {} }],
  ["ReleaseNotesModal", ReleaseNotesModal, { cwd: "/repo" }],
];

async function mountWindow(comp: Component, props: Record<string, unknown>, embedded: boolean) {
  const host = document.createElement("div");
  host.className = "host";
  document.body.appendChild(host);
  const closed: number[] = [];
  app = createApp({ render: () => h(comp, { ...props, onClose: () => closed.push(1) }) });
  if (embedded) app.provide(MODAL_SCOPE_KEY, "embedded");
  app.mount(host);
  await settle();
  return { host, closed };
}

const esc = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

describe.each(WINDOWS)("rail window %s", (_name, comp, props) => {
  it("classic (no provide): teleported, aria-modal, trapped, Esc closes", async () => {
    const { closed } = await mountWindow(comp, props, false);
    const overlays = document.body.querySelectorAll(":scope > .base-modal-overlay");
    expect(overlays).toHaveLength(1);
    expect(overlays[0].classList.contains("ws-modal")).toBe(false);
    const panel = overlays[0].querySelector(".base-modal")!;
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-modal")).toBe("true");
    esc();
    expect(closed).toHaveLength(1);
    // trapped: Tab from the last focusable wraps to the first
    const focusables = [...panel.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])")].filter(
      (el) => !(el as HTMLButtonElement).disabled,
    );
    expect(focusables.length).toBeGreaterThan(1);
    const last = focusables[focusables.length - 1];
    last.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    last.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusables[0]);
    expect(panel.querySelector(".base-modal__header h2")).not.toBeNull();
    expect(panel.querySelector(".base-modal__header .modal-close-btn")).not.toBeNull();
  });

  it("embedded: inline in the host, no dialog", async () => {
    const { host, closed } = await mountWindow(comp, props, true);
    expect(host.querySelector(".base-modal-inline")).not.toBeNull();
    expect(document.body.querySelector(":scope > .base-modal-overlay")).toBeNull();
    expect(document.querySelector("[role=dialog], [role=alertdialog]")).toBeNull();
    esc();
    expect(closed).toHaveLength(0);
  });
});

describe("rail window header actions, embedded", () => {
  const ACTION: Array<[Win, string]> = [
    [WINDOWS[0], ".base-modal__header .sm-header-actions button.sm-btn-sm"],
    [WINDOWS[2], ".base-modal__header > button.bm-btn--ghost"],
    [WINDOWS[3], ".base-modal__header > button.bm-btn--ghost"],
  ];
  it.each(ACTION)("%s keeps its own action button", async ([_n, comp, props], selector) => {
    const { host } = await mountWindow(comp, props, true);
    expect(host.querySelector(selector)).not.toBeNull();
  });
});

describe("Tags: the retag dialog from an embedded panel is a modal", () => {
  it("opens a ws-modal overlay on body while the panel stays inline", async () => {
    vi.mocked(backend.gitListTags).mockResolvedValueOnce([
      { name: "v1", hash: "abc1234", isAnnotated: false, date: "2026-01-01", message: "" },
    ]);
    const { host } = await mountWindow(TagsPanel, { cwd: "/repo" }, true);
    host.querySelector<HTMLElement>(".tp-action-btn")!.click();
    await settle();
    const overlay = document.body.querySelector(":scope > .base-modal-overlay.ws-modal");
    expect(overlay).not.toBeNull();
    expect(overlay!.querySelector(".base-modal")!.getAttribute("aria-modal")).toBe("true");
    expect(host.querySelector(".base-modal-inline")).not.toBeNull();
  });
});
