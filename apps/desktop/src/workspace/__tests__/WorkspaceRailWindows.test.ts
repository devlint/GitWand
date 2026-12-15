// @vitest-environment jsdom
/**
 * The rail's windows in the shell (slice 7b): they open in the split pane
 * beside the task (embedded, the tile pressed), close to their tile (the tile
 * again, the pane's ✕, the window's own close), follow the selected task, and
 * fall back to a modal with the workspace frame when the pane has no room.
 * The harness is `workspaceShellHarness.ts`; the five v3 windows are stand-ins
 * each rendering a real `BaseModal`, so embedded and modal are BaseModal's own.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({
  /** Every window stand-in mounted, with the folder it was given. */
  mounts: [] as { action: string; cwd: string }[],
  treeMounts: [] as string[],
  /** The shell's issue form (the real `useCreateIssue`, recorded as the shell makes it). */
  form: null as null | import("../../composables/useCreateIssue").CreateIssueApi,
  /** Every `cancel` the issue form's stand-in exposed. */
  cancels: [] as import("vitest").Mock[],
  /** Every window stand-in unmounted. */
  unmounts: [] as { action: string; cwd: string }[],
  /** The issue draft counts as typed: the stand-in's cancel asks before dropping it, as the real form does. */
  issueDirty: false,
  /** What the worktree stand-in's Create waits for, then the event it emits for its folder. */
  createGate: Promise.resolve(),
  created: null as null | ((cwd: string) => unknown),
}));

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    // New issue is offered: `gh` answers that issues are on, with no target to load pickers for.
    ghIssueAvailable: vi.fn(async () => true),
    ghIssueTargets: vi.fn(async () => ({ targets: [], defaultRepo: null })),
  }),
);
// The real composable, its instance recorded.
vi.mock("../../composables/useCreateIssue", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../composables/useCreateIssue")>();
  return { ...real, useCreateIssue: (deps: Parameters<typeof real.useCreateIssue>[0]) => (fake.form = real.useCreateIssue(deps)) };
});
// The issue form's stand-in: a real BaseModal titled "New issue", the shell's form, and a `cancel` that closes it.
vi.mock("../../components/CreateIssueModal.vue", async () => {
  const { defineComponent, h, inject } = await import("vue");
  const BaseModal = (await import("../../components/BaseModal.vue")).default;
  const { CREATE_ISSUE_KEY } = await import("../../composables/useCreateIssue");
  return {
    __esModule: true,
    default: defineComponent({
      setup(_, { expose }) {
        const form = inject(CREATE_ISSUE_KEY)!;
        const askConfirm = inject<(o: { title: string; message: string; danger?: boolean }) => Promise<boolean>>("askConfirm")!;
        const cancel = vi.fn(async () => {
          if (fake.issueDirty && !(await askConfirm({ title: "Discard draft?", message: "The draft is lost.", danger: true }))) return;
          form.close();
        });
        fake.cancels.push(cancel);
        expose({ cancel });
        return () =>
          h(BaseModal, { title: "New issue", onClose: () => void cancel() }, { default: () => h("input", { class: "issue-title" }) });
      },
    }),
  };
});
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
// Release notes are offered with an AI provider only: one is set up here.
vi.mock("../useAiAvailability", async () => {
  const { computed } = await import("vue");
  return { useAiAvailability: () => ({ available: computed(() => true), reread() {} }) };
});
vi.mock("../useTreePaneRepo", async () => {
  const { ref, shallowRef } = await import("vue");
  return {
    useTreePaneRepo() {
      const repo = shallowRef<{ path: string } | null>(null);
      return {
        repo,
        openError: ref<string | null>(null),
        async show(path: string | null) {
          if (repo.value?.path !== path) repo.value = path === null ? null : { path };
        },
        async refresh() {},
      };
    },
  };
});
vi.mock("../GitTreePane.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { repo: { type: Object, required: true }, cwd: { type: String, required: true }, openError: { type: String, default: null } },
      emits: ["close", "open-files"],
      setup(props, { emit }) {
        fake.treeMounts.push(props.cwd);
        return () =>
          h("section", { class: "tp-stub", "data-cwd": props.cwd }, [
            h("button", { class: "tp-close", onClick: () => emit("close") }, "✕"),
          ]);
      },
    }),
  };
});

/** A v3 window's stand-in: a real BaseModal titled after it, Done (`close`), a leave button, a removal, and an inner dialog. */
async function windowStub(action: string, leave?: { event: string; arg: string }, remove?: string) {
  const { defineComponent, h, onUnmounted, ref } = await import("vue");
  const BaseModal = (await import("../../components/BaseModal.vue")).default;
  return {
    __esModule: true,
    default: defineComponent({
      inheritAttrs: false,
      props: { cwd: { type: String, required: true } },
      emits: ["close", "refresh", "open-tab", "created", "load-branches", "open-setup-log", "merge-back", "request-remove", "refresh-updates"],
      setup(props, { emit }) {
        fake.mounts.push({ action, cwd: props.cwd });
        onUnmounted(() => fake.unmounts.push({ action, cwd: props.cwd }));
        const inner = ref(false);
        // As WorktreeManager: the event goes out after the creation's await.
        async function create() {
          await fake.createGate;
          emit("created", fake.created!(props.cwd));
        }
        return () =>
          h(
            BaseModal,
            { title: `win:${action}`, onClose: () => emit("close") },
            {
              default: () => [
                h("button", { class: "win-done", onClick: () => emit("close") }, "Done"),
                h("input", { class: "win-text" }),
                action === "worktrees" ? h("button", { class: "win-create", onClick: () => void create() }, "Create") : null,
                leave ? h("button", { class: "win-leave", onClick: () => emit(leave.event as "open-tab", leave.arg) }, "Leave") : null,
                remove ? h("button", { class: "win-remove", onClick: () => emit("request-remove", remove) }, "Remove") : null,
                h("button", { class: "win-dialog", onClick: () => (inner.value = true) }, "Dialog"),
                inner.value ? h(BaseModal, { title: "inner", onClose: () => (inner.value = false) }, { default: () => h("p", "inner") }) : null,
              ],
            },
          );
      },
    }),
  };
}
vi.mock("../../components/StashManager.vue", () => windowStub("stash"));
vi.mock("../../components/TagsPanel.vue", () => windowStub("tags"));
vi.mock("../../components/WorktreeManager.vue", async () => windowStub("worktrees", { event: "open-tab", arg: "/r1" }, "/r1.worktrees/fix"));
vi.mock("../../components/SubmodulePanel.vue", () => windowStub("submodules"));
vi.mock("../../components/ReleaseNotesModal.vue", () => windowStub("release-notes"));

import { X, container, key, mountShell, settle, useShellHarness, world } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { __resetPaneViewsForTests, paneView, setPaneView } from "../usePaneView";
import { resetTreePaneWidthForTests, TREE_TASK_MIN } from "../useTreePaneWidth";
import { IS_MAC } from "../../utils/platform";
import { ghIssueAvailable, ghIssueTargets } from "../../utils/backend";

useShellHarness();
let centre = 1200;
beforeEach(() => {
  fake.mounts = [];
  fake.treeMounts = [];
  fake.form = null;
  fake.cancels = [];
  fake.unmounts = [];
  fake.issueDirty = false;
  fake.createGate = Promise.resolve();
  fake.created = null;
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  centre = 1200;
  vi.mocked(ghIssueAvailable).mockImplementation(async () => true);
  vi.mocked(ghIssueTargets).mockImplementation(async () => ({ targets: [], defaultRepo: null }));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? centre : 320;
  });
});

const tile = (k: string) => container.querySelector<HTMLButtonElement>(`.ws-body__rail [data-rail="${k}"]`)!;
const win = (k?: string) => container.querySelector<HTMLElement>(k ? `.ws-tree-pane.ws-rail-window[data-window="${k}"]` : ".ws-rail-window");
const lastMount = () => fake.mounts[fake.mounts.length - 1];
const paletteKey = (): KeyboardEventInit => (IS_MAC ? { key: "k", metaKey: true } : { key: "k", ctrlKey: true });

async function selectX() {
  await mountShell();
  useTasks().select(X);
  await settle();
}
async function openWindow(k: string) {
  tile(k).click();
  await settle();
  await vi.waitFor(() => expect(win(k)?.querySelector(".win-done") ?? null).not.toBeNull(), { timeout: 3000 });
}

const cancelCalls = () => fake.cancels.reduce((n, c) => n + c.mock.calls.length, 0);
const issueOverlay = () => document.querySelector<HTMLElement>(".base-modal-overlay.ws-modal");
async function openIssue() {
  tile("issue").click();
  await settle();
  await vi.waitFor(() => expect(win("issue")?.querySelector(".base-modal-inline") ?? null).not.toBeNull(), { timeout: 3000 });
}
async function selectXWithIssues() {
  await selectX();
  await vi.waitFor(() => expect(tile("issue")).not.toBeNull(), { timeout: 3000 });
}

describe("WorkspaceShell — the rail's windows in the split pane", () => {
  it("a window tile opens the window in the pane, embedded, and presses the tile", async () => {
    await selectX();
    await openWindow("stash");
    expect(paneView(X)).toBe("stash");
    const w = win("stash")!;
    expect(container.querySelector(".ws-body")!.contains(w)).toBe(true);
    expect(w.parentElement).not.toBe(document.body);
    expect(w.querySelector(".base-modal-inline")).not.toBeNull();
    expect(document.querySelector(".base-modal-overlay")).toBeNull();
    expect(tile("stash").getAttribute("aria-pressed")).toBe("true");
    expect(tile("tree").getAttribute("aria-pressed")).toBe("false");
    expect(lastMount()).toEqual({ action: "stash", cwd: X });
  });

  it.each(["stash", "tags", "worktrees", "submodules", "release-notes"])("%s opens in the pane", async (k) => {
    await selectX();
    await openWindow(k);
    expect(paneView(X)).toBe(k);
    expect(win(k)!.querySelector(".base-modal-inline")).not.toBeNull();
    expect(document.querySelector(".base-modal-overlay")).toBeNull();
    expect(tile(k).getAttribute("aria-pressed")).toBe("true");
    expect(lastMount()).toEqual({ action: k, cwd: X });
  });

  describe("the tile again, ✕ and the window's own close each close it, and the focus goes back to the tile", () => {
    it("the tile again", async () => {
      await selectX();
      await openWindow("stash");
      tile("stash").click();
      await settle();
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
      expect(tile("stash").getAttribute("aria-pressed")).toBe("false");
    });

    it("the pane's ✕", async () => {
      await selectX();
      await openWindow("stash");
      win("stash")!.querySelector<HTMLButtonElement>(".win-done")!.focus();
      win("stash")!.querySelector<HTMLButtonElement>(".ws-rail-window__close")!.click();
      await settle();
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
      expect(document.activeElement).toBe(tile("stash"));
    });

    it("the window's own close (Done)", async () => {
      await selectX();
      await openWindow("stash");
      const done = win("stash")!.querySelector<HTMLButtonElement>(".win-done")!;
      done.focus();
      done.click();
      await settle();
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
      expect(document.activeElement).toBe(tile("stash"));
    });
  });

  it("a window replaces the tree, and the tree replaces a window", async () => {
    await selectX();
    tile("tree").click();
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".tp-stub")).not.toBeNull(), { timeout: 5000 });
    await openWindow("stash");
    expect(paneView(X)).toBe("stash");
    expect(container.querySelector(".tp-stub")).toBeNull();
    expect(tile("tree").getAttribute("aria-pressed")).toBe("false");
    tile("tree").click();
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".tp-stub")).not.toBeNull(), { timeout: 5000 });
    expect(win()).toBeNull();
    expect(paneView(X)).toBe("tree");
    expect(tile("stash").getAttribute("aria-pressed")).toBe("false");
  });

  it("per task: switching task hides the window (kept alive), coming back shows the same instance again", async () => {
    await selectX();
    await openWindow("stash");
    const before = fake.mounts.length;
    useTasks().select("/r1");
    await settle();
    expect(win()).toBeNull();
    expect(paneView(X)).toBe("stash");
    expect(tile("stash").getAttribute("aria-pressed")).toBe("false");
    useTasks().select(X);
    await settle();
    await vi.waitFor(() => expect(win("stash")?.querySelector(".win-done") ?? null).not.toBeNull(), { timeout: 3000 });
    expect(tile("stash").getAttribute("aria-pressed")).toBe("true");
    // Kept alive while hidden: no new mount, nothing unmounted.
    expect(fake.mounts.length).toBe(before);
    expect(fake.unmounts).toEqual([]);
  });

  it("a window that leaves to a task closes its view", async () => {
    await selectX();
    await openWindow("worktrees");
    const leave = win("worktrees")!.querySelector<HTMLButtonElement>(".win-leave")!;
    leave.focus();
    leave.click();
    await settle();
    expect(paneView(X)).toBeNull();
    expect(win()).toBeNull();
    // It went to another task: the focus is not pulled to the rail.
    expect(useTasks().selected.value?.path).toBe("/r1");
    expect(document.activeElement).not.toBe(tile("worktrees"));
  });

  it("a removal from the window leaves the focus in the archive's confirmation, not on the tile", async () => {
    world.owned = []; // a linked worktree with a live session: the archive asks first
    await selectX();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await settle();
    await openWindow("worktrees");
    const remove = win("worktrees")!.querySelector<HTMLButtonElement>(".win-remove")!;
    remove.focus();
    remove.click();
    await settle();
    const confirm = document.querySelector<HTMLElement>("[role=alertdialog]");
    expect(confirm).not.toBeNull();
    expect(paneView(X)).toBeNull();
    expect(document.activeElement).not.toBe(tile("worktrees"));
    expect(confirm!.contains(document.activeElement)).toBe(true);
  });

  describe("the room comes and goes", () => {
    let resized: (() => void)[] = [];
    beforeEach(() => {
      resized = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(cb: () => void) {
            resized.push(cb);
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
    });
    /** The centre at `w`: the observer fires until the pane settles (a shown pane counts in the split, as the shell measures it). */
    async function resize(w: number) {
      centre = w;
      for (let i = 0; i < 4; i++) {
        for (const cb of resized) cb();
        await settle();
      }
    }

    it("losing the room hides the window (still open, tile pressed); the room back shows it again", async () => {
      await selectX();
      await openWindow("stash");
      const before = fake.mounts.length;
      await resize(0);
      expect(container.querySelector(".ws-tree-resizer")).toBeNull();
      expect(win()).toBeNull();
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(paneView(X)).toBe("stash");
      expect(tile("stash").getAttribute("aria-pressed")).toBe("true");
      await resize(1200);
      await vi.waitFor(() => expect(win("stash")?.querySelector(".win-done") ?? null).not.toBeNull(), { timeout: 3000 });
      // The same instance, kept alive while the room was gone.
      expect(fake.mounts.length).toBe(before);
      expect(fake.unmounts).toEqual([]);
    });

    it("the issue form: losing the room hides it (tile pressed); the tile then hands the draft to a modal", async () => {
      await selectXWithIssues();
      await openIssue();
      await resize(0);
      expect(win()).toBeNull();
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(fake.form!.isOpen.value).toBe(true);
      expect(paneView(X)).toBe("issue");
      expect(tile("issue").getAttribute("aria-pressed")).toBe("true");
      tile("issue").click();
      await settle();
      await vi.waitFor(() => expect(issueOverlay()).not.toBeNull(), { timeout: 3000 });
      expect(issueOverlay()!.textContent).toContain("New issue");
      expect(cancelCalls()).toBe(0);
      expect(fake.form!.isOpen.value).toBe(true);
      expect(paneView(X)).toBeNull();
      expect(tile("issue").getAttribute("aria-pressed")).toBe("false");
    });

    it("a window hidden for lack of room: its tile opens it as the fallback modal in the same press", async () => {
      await selectX();
      await openWindow("tags");
      await resize(0);
      expect(win()).toBeNull();
      expect(tile("tags").getAttribute("aria-pressed")).toBe("true");
      tile("tags").click();
      await settle();
      await vi.waitFor(() => expect(document.querySelector(".base-modal-overlay.ws-modal")).not.toBeNull(), { timeout: 3000 });
      expect(document.querySelector(".base-modal-overlay.ws-modal")!.textContent).toContain("Done");
      expect(lastMount()).toEqual({ action: "tags", cwd: X });
      expect(paneView(X)).toBeNull();
      expect(tile("tags").getAttribute("aria-pressed")).toBe("false");
      // The pane's instance was closed, not kept.
      expect(fake.unmounts).toContainEqual({ action: "tags", cwd: X });
    });

    it("the room back leaves a fallback modal alone; once it closes, the pane's window comes back", async () => {
      await selectX();
      await openWindow("stash");
      await resize(0);
      expect(win()).toBeNull();
      tile("tags").click();
      await settle();
      await vi.waitFor(() => expect(document.querySelector(".base-modal-overlay.ws-modal")).not.toBeNull(), { timeout: 3000 });
      await resize(1200);
      const overlay = document.querySelector<HTMLElement>(".base-modal-overlay.ws-modal");
      expect(overlay).not.toBeNull();
      expect(overlay!.textContent).toContain("Done");
      expect(win()).toBeNull();
      expect(paneView(X)).toBe("stash");
      overlay!.querySelector<HTMLButtonElement>(".win-done")!.click();
      await settle();
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      await vi.waitFor(() => expect(win("stash")?.querySelector(".win-done") ?? null).not.toBeNull(), { timeout: 3000 });
    });
  });

  it("no room: a window opens as a modal, with the workspace frame", async () => {
    // As WorkspaceTreePane.test.ts sets it: 364 px less the pane's 10 px gap leaves the task under its minimum.
    // (TREE_PANE_MIN + TREE_TASK_MIN - 1 still shows a pane: below TREE_PANE_MIN it is clamped, not hidden.)
    centre = TREE_TASK_MIN + 4;
    await selectX();
    tile("tags").click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector(".base-modal-overlay.ws-modal")).not.toBeNull(), { timeout: 5000 });
    const overlay = document.querySelector<HTMLElement>(".base-modal-overlay.ws-modal")!;
    expect(overlay.parentElement).toBe(document.body);
    expect(overlay.querySelector('[aria-modal="true"]')).not.toBeNull();
    expect(win()).toBeNull();
    expect(paneView(X)).toBeNull();
    expect(tile("tags").getAttribute("aria-pressed")).toBe("false");
    overlay.querySelector<HTMLButtonElement>(".win-done")!.click();
    await settle();
    expect(document.querySelector(".base-modal-overlay")).toBeNull();
  });

  describe("a window in the pane does not block the keymap; a dialog from it does", () => {
    it("the palette opens beside a window in the pane", async () => {
      await selectX();
      await openWindow("stash");
      key(paletteKey());
      await settle();
      await vi.waitFor(() => expect(document.querySelector(".palette-input")).not.toBeNull(), { timeout: 3000 });
    });

    it("a dialog opened from the window blocks it", async () => {
      await selectX();
      await openWindow("stash");
      win("stash")!.querySelector<HTMLButtonElement>(".win-dialog")!.click();
      await settle();
      const inner = document.querySelector<HTMLElement>(".base-modal-overlay.ws-modal")!;
      expect(inner.parentElement).toBe(document.body);
      expect(inner.querySelector('[role="dialog"]')).not.toBeNull();
      // The keymap leaves the key alone when a dialog is up (no preventDefault): deterministic, unlike the lazy palette.
      expect(key(paletteKey()).defaultPrevented).toBe(false);
      await settle();
      expect(document.querySelector(".palette-input")).toBeNull();
    });
  });

  it("a disabled rail presses no tile", async () => {
    await mountShell();
    useTasks().select("/r1");
    await settle();
    setPaneView("/r1", "stash");
    await settle();
    expect(tile("stash").getAttribute("aria-pressed")).toBe("true");
    // The repository now lists nothing: its main task is in error and the rail cannot act.
    world.listings["/r1"] = [];
    await useTasks().refreshAll();
    await settle();
    expect(useTasks().selected.value?.error).not.toBeNull();
    expect(paneView("/r1")).toBe("stash");
    expect(tile("stash").classList.contains("btn--disabled")).toBe(true);
    expect(tile("stash").getAttribute("aria-pressed")).toBe("false");
  });

  it("the palette's rail entries toggle the same way", async () => {
    await selectX();
    const label = tile("stash").getAttribute("aria-label")!;
    async function runFromPalette() {
      key(paletteKey());
      await settle();
      await vi.waitFor(() => expect(document.querySelector(".palette-item")).not.toBeNull(), { timeout: 5000 });
      const item = [...document.querySelectorAll<HTMLElement>(".palette-item")].find(
        (el) => el.querySelector(".palette-item-label")?.textContent?.trim() === label,
      )!;
      expect(item).toBeDefined();
      item.click();
      await settle();
    }
    await runFromPalette();
    await vi.waitFor(() => expect(win("stash")?.querySelector(".win-done") ?? null).not.toBeNull(), { timeout: 3000 });
    expect(paneView(X)).toBe("stash");
    await runFromPalette();
    expect(paneView(X)).toBeNull();
    expect(win()).toBeNull();
  });

  describe("New issue in the pane", () => {

    it("the issue tile opens the form in the pane", async () => {
      await selectXWithIssues();
      await openIssue();
      expect(paneView(X)).toBe("issue");
      expect(win("issue")!.querySelector(".base-modal-inline .issue-title")).not.toBeNull();
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(tile("issue").getAttribute("aria-pressed")).toBe("true");
      expect(fake.form!.isOpen.value).toBe(true);
    });

    it("✕ and the tile run the form's own cancel", async () => {
      await selectXWithIssues();
      await openIssue();
      win("issue")!.querySelector<HTMLInputElement>(".issue-title")!.focus();
      win("issue")!.querySelector<HTMLButtonElement>(".ws-rail-window__close")!.click();
      await settle();
      expect(cancelCalls()).toBe(1);
      expect(fake.form!.isOpen.value).toBe(false);
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
      expect(document.activeElement).toBe(tile("issue"));

      await openIssue();
      tile("issue").focus();
      tile("issue").click();
      await settle();
      expect(cancelCalls()).toBe(2);
      expect(fake.form!.isOpen.value).toBe(false);
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
      expect(document.activeElement).toBe(tile("issue"));
    });

    it("a form created (closed by the composable) closes its view", async () => {
      await selectXWithIssues();
      await openIssue();
      win("issue")!.querySelector<HTMLInputElement>(".issue-title")!.focus();
      fake.form!.close();
      await settle();
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(document.activeElement).toBe(tile("issue"));
    });

    it("the tree over the form hides it; the tile brings the draft back", async () => {
      await selectXWithIssues();
      await openIssue();
      tile("tree").click();
      await settle();
      await vi.waitFor(() => expect(container.querySelector(".tp-stub")).not.toBeNull(), { timeout: 5000 });
      expect(win()).toBeNull();
      expect(fake.form!.isOpen.value).toBe(true);
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(tile("issue").getAttribute("aria-pressed")).toBe("false");
      const open = vi.spyOn(fake.form!, "open");
      await openIssue();
      expect(paneView(X)).toBe("issue");
      expect(fake.form!.isOpen.value).toBe(true);
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(open).not.toHaveBeenCalled();
    });

    it.each([
      ["its tile", () => tile("tree"), () => tile("tree")],
      ["its ✕", () => container.querySelector<HTMLButtonElement>(".tp-stub .tp-close")!, () => tile("issue")],
    ])("closing the tree over the form (%s) shows the form again", async (_how, control, focusAfter) => {
      await selectXWithIssues();
      await openIssue();
      tile("tree").click();
      await settle();
      await vi.waitFor(() => expect(container.querySelector(".tp-stub")).not.toBeNull(), { timeout: 5000 });
      expect(win()).toBeNull();
      const open = vi.spyOn(fake.form!, "open");
      control().focus();
      control().click();
      await settle();
      await vi.waitFor(() => expect(win("issue")?.querySelector(".issue-title") ?? null).not.toBeNull(), { timeout: 3000 });
      expect(paneView(X)).toBe("issue");
      expect(container.querySelector(".tp-stub")).toBeNull();
      expect(tile("issue").getAttribute("aria-pressed")).toBe("true");
      expect(tile("tree").getAttribute("aria-pressed")).toBe("false");
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(open).not.toHaveBeenCalled();
      expect(cancelCalls()).toBe(0);
      // The tile keeps the focus it had; from the pane's ✕ it goes to the issue tile (the form does not take it).
      expect(document.activeElement).toBe(focusAfter());
    });

    it.each([
      ["its tile", () => tile("stash"), () => tile("stash")],
      ["its ✕", () => win("stash")!.querySelector<HTMLButtonElement>(".ws-rail-window__close")!, () => tile("issue")],
      ["its own close (Done)", () => win("stash")!.querySelector<HTMLButtonElement>(".win-done")!, () => tile("issue")],
    ])("closing a rail window over the form (%s) shows the form again", async (_how, control, focusAfter) => {
      await selectXWithIssues();
      await openIssue();
      await openWindow("stash");
      expect(paneView(X)).toBe("stash");
      expect(win("issue")).toBeNull();
      const open = vi.spyOn(fake.form!, "open");
      control().focus();
      control().click();
      await settle();
      await vi.waitFor(() => expect(win("issue")?.querySelector(".issue-title") ?? null).not.toBeNull(), { timeout: 3000 });
      expect(paneView(X)).toBe("issue");
      expect(win("stash")).toBeNull();
      expect(tile("issue").getAttribute("aria-pressed")).toBe("true");
      expect(tile("stash").getAttribute("aria-pressed")).toBe("false");
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(open).not.toHaveBeenCalled();
      expect(cancelCalls()).toBe(0);
      expect(document.activeElement).toBe(focusAfter());
    });

    it("✕ on a typed draft asks first; discarding it closes the form and the focus goes to the issue tile", async () => {
      await selectXWithIssues();
      await openIssue();
      fake.issueDirty = true;
      const close = win("issue")!.querySelector<HTMLButtonElement>(".ws-rail-window__close")!;
      close.focus();
      close.click();
      await settle();
      const confirm = await vi.waitFor(
        () => {
          const el = document.querySelector<HTMLElement>("[role=alertdialog]");
          expect(el).not.toBeNull();
          return el!;
        },
        { timeout: 3000 },
      );
      expect(fake.form!.isOpen.value).toBe(true);
      confirm.querySelector<HTMLButtonElement>(".bm-btn--danger")!.click();
      await settle();
      expect(fake.form!.isOpen.value).toBe(false);
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
      expect(document.querySelector("[role=alertdialog]")).toBeNull();
      expect(document.activeElement).toBe(tile("issue"));
    });

    it("no room: the form opens as a modal", async () => {
      centre = TREE_TASK_MIN + 4;
      await selectXWithIssues();
      tile("issue").click();
      await settle();
      await vi.waitFor(() => expect(issueOverlay()).not.toBeNull(), { timeout: 5000 });
      const overlay = issueOverlay()!;
      expect(overlay.parentElement).toBe(document.body);
      expect(overlay.querySelector('[aria-modal="true"]')).not.toBeNull();
      expect(overlay.textContent).toContain("New issue");
      expect(win()).toBeNull();
      expect(paneView(X)).toBeNull();
    });

    it("a form from another surface stays a modal", async () => {
      await selectXWithIssues();
      void fake.form!.open(); // as a PR review or a diff selection does
      await settle();
      await vi.waitFor(() => expect(issueOverlay()).not.toBeNull(), { timeout: 5000 });
      expect(issueOverlay()!.parentElement).toBe(document.body);
      expect(issueOverlay()!.textContent).toContain("New issue");
      expect(paneView(X)).toBeNull();
      expect(win()).toBeNull();
    });

    it("the host task gone: the draft becomes a modal", async () => {
      await selectXWithIssues();
      await openIssue();
      // The worktree is removed from outside: the task leaves the list.
      world.listings["/r1"] = [world.listings["/r1"][0]];
      world.registry = world.registry.filter((t) => t.path !== X);
      await useTasks().refreshAll();
      await settle();
      expect(useTasks().selected.value?.path).not.toBe(X);
      await vi.waitFor(() => expect(issueOverlay()).not.toBeNull(), { timeout: 5000 });
      expect(issueOverlay()!.textContent).toContain("New issue");
      expect(fake.form!.isOpen.value).toBe(true);
      expect(win()).toBeNull();
    });

    it("another surface closing and reopening the form in one tick gets a modal, not the rail's pane", async () => {
      await selectXWithIssues();
      await openIssue();
      // What `makeRoom()` does for a commit, a diff selection or a report on a clean form.
      fake.form!.close();
      void fake.form!.open();
      await settle();
      await vi.waitFor(() => expect(issueOverlay()).not.toBeNull(), { timeout: 3000 });
      expect(issueOverlay()!.parentElement).toBe(document.body);
      expect(fake.form!.isOpen.value).toBe(true);
      expect(paneView(X)).toBeNull();
      expect(container.querySelector(".ws-rail-window")).toBeNull();
    });

    it("one form at a time: the form in one task's pane, the issue tile on another task does nothing", async () => {
      await selectXWithIssues();
      await openIssue();
      useTasks().select("/r1");
      await settle();
      expect(win()).toBeNull();
      const open = vi.spyOn(fake.form!, "open");
      tile("issue").click();
      await settle();
      expect(open).not.toHaveBeenCalled();
      expect(paneView("/r1")).toBeNull();
      expect(win()).toBeNull();
      expect(document.querySelector(".base-modal-overlay")).toBeNull();
      expect(fake.form!.isOpen.value).toBe(true);
      // Back on the first task: its pane still holds the form.
      useTasks().select(X);
      await settle();
      await vi.waitFor(() => expect(win("issue")?.querySelector(".issue-title") ?? null).not.toBeNull(), { timeout: 3000 });
      expect(tile("issue").getAttribute("aria-pressed")).toBe("true");
    });

    it("the issue form in the pane does not block the palette", async () => {
      await selectXWithIssues();
      await openIssue();
      key(paletteKey());
      await settle();
      await vi.waitFor(() => expect(document.querySelector(".palette-input")).not.toBeNull(), { timeout: 3000 });
    });
  });

  describe("a hidden window is kept alive, a closed one is not", () => {
    const createdFor = (cwd: string, open: boolean) => ({
      cwd,
      created: { path: X, branch: "task/fix", name: "fix", kind: "linked", base: {}, warnings: [{ path: "big.bin", reason: "too large" }], created_at: 0 },
      decision: { choice: "skip" },
      open,
    });

    it("a creation in flight finishes after a task switch: its event acts for its own task and window", async () => {
      let release!: () => void;
      fake.createGate = new Promise<void>((r) => (release = r));
      fake.created = (cwd) => createdFor(cwd, false);
      await selectX();
      await openWindow("worktrees");
      win("worktrees")!.querySelector<HTMLButtonElement>(".win-create")!.click();
      useTasks().select("/r1");
      await settle();
      await openWindow("stash");
      release();
      await settle();
      // What the shell does with a creation ran: the include warning is said.
      await vi.waitFor(() => expect(container.querySelector(".ws-error")?.textContent ?? "").toContain("big.bin"), { timeout: 3000 });
      expect(paneView(X)).toBe("worktrees");
      expect(paneView("/r1")).toBe("stash");
      expect(win("stash")).not.toBeNull();
    });

    it("a quick create in flight closes its own window, not the one on screen", async () => {
      let release!: () => void;
      fake.createGate = new Promise<void>((r) => (release = r));
      fake.created = (cwd) => createdFor(cwd, true);
      await selectX();
      await openWindow("worktrees");
      win("worktrees")!.querySelector<HTMLButtonElement>(".win-create")!.click();
      useTasks().select("/r1");
      await settle();
      await openWindow("stash");
      release();
      await settle();
      // The new task (X here) is selected, its manager closed; /r1's stash is still open.
      await vi.waitFor(() => expect(useTasks().selected.value?.path).toBe(X), { timeout: 3000 });
      expect(paneView(X)).toBeNull();
      expect(paneView("/r1")).toBe("stash");
      expect(fake.unmounts).toContainEqual({ action: "worktrees", cwd: X });
      expect(fake.unmounts).not.toContainEqual({ action: "stash", cwd: "/r1" });
    });

    it("typed text survives a task switch and back", async () => {
      await selectX();
      await openWindow("stash");
      win("stash")!.querySelector<HTMLInputElement>(".win-text")!.value = "wip: half done";
      useTasks().select("/r1");
      await settle();
      expect(win()).toBeNull();
      useTasks().select(X);
      await settle();
      await vi.waitFor(() => expect(win("stash")?.querySelector(".win-done") ?? null).not.toBeNull(), { timeout: 3000 });
      expect(win("stash")!.querySelector<HTMLInputElement>(".win-text")!.value).toBe("wip: half done");
    });

    it.each([
      ["its tile", () => tile("stash").click()],
      ["its ✕", () => win("stash")!.querySelector<HTMLButtonElement>(".ws-rail-window__close")!.click()],
      ["its own close", () => win("stash")!.querySelector<HTMLButtonElement>(".win-done")!.click()],
    ])("closed (%s), then reopened: a fresh instance", async (_how, closeIt) => {
      await selectX();
      await openWindow("stash");
      win("stash")!.querySelector<HTMLInputElement>(".win-text")!.value = "typed";
      closeIt();
      await settle();
      expect(fake.unmounts).toEqual([{ action: "stash", cwd: X }]);
      const before = fake.mounts.length;
      await openWindow("stash");
      expect(fake.mounts.length).toBe(before + 1);
      expect(win("stash")!.querySelector<HTMLInputElement>(".win-text")!.value).toBe("");
    });

    it("a window that leaves to a task is dropped too", async () => {
      await selectX();
      await openWindow("worktrees");
      win("worktrees")!.querySelector<HTMLButtonElement>(".win-leave")!.click();
      await settle();
      expect(fake.unmounts).toContainEqual({ action: "worktrees", cwd: X });
    });

    it("a removed task drops its kept windows", async () => {
      await selectX();
      await openWindow("stash");
      useTasks().select("/r1");
      await settle();
      expect(fake.unmounts).toEqual([]);
      world.listings["/r1"] = [world.listings["/r1"][0]];
      world.registry = world.registry.filter((t) => t.path !== X);
      await useTasks().refreshAll();
      await settle();
      await vi.waitFor(() => expect(fake.unmounts).toContainEqual({ action: "stash", cwd: X }), { timeout: 3000 });
    });
  });
});
