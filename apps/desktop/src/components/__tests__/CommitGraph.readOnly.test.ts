// @vitest-environment jsdom
/**
 * CommitGraph.vue — `readOnly` (v4, Git Tree in a workspace pane): no writing
 * affordance (context menus, double-click checkout, scope chips, WIP inline
 * actions, submodule navigation), while selection, multi-selection and the
 * combined diff stay. Without the prop, v3 is unchanged.
 * Mounted like CommitGraph.multiSelect.test.ts.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApp, h, nextTick, ref, shallowRef, type App } from "vue";
import CommitGraph from "../CommitGraph.vue";
import type { GitLogEntry } from "../../utils/backend";
import { useCommitSelection } from "../../composables/useCommitSelection";

vi.mock("../../composables/useI18n", () => ({
  useI18n: () => ({ t: (key: string, ...args: unknown[]) => (args.length ? `${key}:${args.join(",")}` : key) }),
}));

const scope = vi.hoisted(() => ({ active: null as string | null }));
vi.mock("../../composables/useWorkspaceScope", async () => {
  const { ref: vueRef } = await import("vue");
  const activeScope = vueRef<string | null>(null);
  return {
    useWorkspaceScope: () => {
      activeScope.value = scope.active;
      return { activeScope, clearScope: () => (activeScope.value = null) };
    },
  };
});

// Non-mac: Ctrl is the toggle modifier.
vi.mock("../../utils/platform", async (orig) => {
  const actual = await orig<typeof import("../../utils/platform")>();
  return { ...actual, isToggleModifier: (e: { ctrlKey: boolean }) => e.ctrlKey };
});

const full = (h: string) => h.padEnd(40, "0");
const names = ["aaa1111", "bbb2222", "ccc3333", "ddd4444"];
const refsOf = ["HEAD -> main", "feature, tag: v1.0", "refs/stash", ""];
const entry = (hash: string, i: number): GitLogEntry => ({
  hash,
  hashFull: full(hash),
  author: "Dev",
  email: "dev@example.com",
  date: "2026-08-01T00:00:00Z",
  message: `commit ${hash}`,
  body: "",
  parents: i < names.length - 1 ? [full(names[i + 1])] : [],
  refs: refsOf[i],
});
const commits = names.map(entry);
const stats = { staged: 0, unstaged: 1, untracked: 0, conflicted: 0, added: 0, modified: 1, deleted: 0, renamed: 0 };

let app: App | null = null;
let container: HTMLElement | null = null;
let n = 0;
let cwd = "";

function mount(over: Record<string, unknown> = {}) {
  cwd = `/repo/ro-${n++}`;
  container = document.createElement("div");
  document.body.appendChild(container);
  const emitted: Record<string, unknown[][]> = {};
  const on = (name: string) => (...a: unknown[]) => {
    (emitted[name] ??= []).push(a);
  };
  app = createApp({
    setup: () => () =>
      h(CommitGraph, {
        commits,
        currentBranch: "main",
        cwd,
        selectedHash: full("aaa1111"),
        stashes: [{ index: 0, hash: full("ccc3333"), message: "wip" }],
        onSelectCommit: on("select-commit"),
        onOpenCombined: on("open-combined"),
        onCheckoutBranch: on("checkout-branch"),
        onWipDiscardAll: on("wip-discard-all"),
        ...over,
      }),
  });
  app.mount(container);
  return { emitted };
}

afterEach(() => {
  useCommitSelection(ref(cwd)).clear();
  app?.unmount();
  app = null;
  container?.remove();
  container = null;
  scope.active = null;
});

const rows = () => Array.from(document.querySelectorAll<HTMLElement>(".cg-row"));
const rowOf = (hash: string) => rows().find((r) => r.textContent?.includes(`commit ${hash}`))!;
const menu = () => document.querySelector(".commit-ctx-menu");
const ref_ = (row: HTMLElement, name: string) =>
  Array.from(row.querySelectorAll<HTMLElement>(".cg-ref")).find((r) => r.textContent?.trim() === name)!;
async function fire(el: Element, type: string, init: MouseEventInit = {}) {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 5, clientY: 5, ...init });
  el.dispatchEvent(ev);
  await nextTick();
  await nextTick();
  return ev;
}

describe("CommitGraph — readOnly", () => {
  it("readOnly: right-click on a row, a branch ref, a tag and a stash opens no context menu", async () => {
    mount({ readOnly: true });
    await nextTick();
    const tagged = rowOf("bbb2222");
    for (const target of [rowOf("ddd4444"), ref_(tagged, "feature"), ref_(tagged, "v1.0"), rowOf("ccc3333")]) {
      const ev = await fire(target, "contextmenu");
      expect(menu()).toBeNull();
      expect(ev.defaultPrevented).toBe(true); // no native webview menu either
    }
    // The SVG band and node of a row too.
    for (const el of document.querySelectorAll(".cg-row-tint, .cg-node")) {
      const ev = await fire(el, "contextmenu");
      expect(menu()).toBeNull();
      expect(ev.defaultPrevented).toBe(true);
    }
  });

  it("readOnly: double-click on a row and on a branch ref emits no checkout-branch", async () => {
    const { emitted } = mount({ readOnly: true });
    await nextTick();
    const tagged = rowOf("bbb2222");
    await fire(tagged, "dblclick");
    await fire(ref_(tagged, "feature"), "dblclick");
    expect(emitted["checkout-branch"]).toBeUndefined();
  });

  it("readOnly: no scope chip even with a classic scope set", async () => {
    scope.active = "packages/core";
    mount({ readOnly: true, hiddenCommitCount: 3 });
    await nextTick();
    expect(document.querySelector(".cg-scope-chip")).toBeNull();
    expect(document.querySelector(".cg-scope-badge")).toBeNull();
  });

  it("readOnly: no WIP inline actions (stash, quick stash, discard)", async () => {
    const { emitted } = mount({ readOnly: true, repoStats: stats });
    await nextTick();
    const wip = document.querySelector<HTMLElement>(".cg-row--wip");
    expect(wip).not.toBeNull();
    expect(document.querySelector(".wip-discard-inline")).toBeNull();
    const ev = await fire(wip!, "contextmenu");
    expect(menu()).toBeNull();
    expect(ev.defaultPrevented).toBe(true);
    expect(emitted["wip-discard-all"]).toBeUndefined();
  });

  it("readOnly: no submodule navigation badge", async () => {
    mount({ readOnly: true, submoduleChanges: { [full("ddd4444")]: [{ path: "vendor/lib", pointedSha: "abcdef1234" }] } });
    await nextTick();
    expect(document.querySelector(".cg-submodule-badge")).toBeNull();
  });

  it("readOnly: click still emits select-commit; modifier-click multi-selection still emits open-combined", async () => {
    const { emitted } = mount({ readOnly: true });
    await nextTick();
    await fire(rowOf("bbb2222"), "click");
    expect(emitted["select-commit"]).toEqual([[full("bbb2222")]]);
    // The parent owns `selectedHash` (still aaa1111 here): it seeds the selection.
    await fire(rowOf("ddd4444"), "click", { ctrlKey: true });
    const chip = document.querySelector<HTMLElement>(".cg-multi-chip__open");
    expect(chip).not.toBeNull();
    chip!.click();
    await nextTick();
    expect(emitted["open-combined"]).toEqual([[[full("aaa1111"), full("ddd4444")]]]);
  });

  it("readOnly: a reload that drops a selected commit prunes it, even with a classic scope set", async () => {
    // The classic scope belongs to v3's own instance: the pane's log ignores it.
    scope.active = "packages/core";
    const log = shallowRef(commits);
    cwd = `/repo/ro-${n++}`;
    container = document.createElement("div");
    document.body.appendChild(container);
    app = createApp({
      setup: () => () =>
        h(CommitGraph, { commits: log.value, hasMore: false, cwd, selectedHash: full("aaa1111"), readOnly: true }),
    });
    app.mount(container);
    await nextTick();
    await fire(rowOf("bbb2222"), "click", { ctrlKey: true });
    await fire(rowOf("ddd4444"), "click", { ctrlKey: true });
    expect(useCommitSelection(ref(cwd)).selected.value).toHaveLength(3);
    log.value = commits.filter((c) => c.hash !== "ddd4444");
    await nextTick();
    await nextTick();
    expect(useCommitSelection(ref(cwd)).selected.value).toEqual([full("aaa1111"), full("bbb2222")]);
  });

  it("without readOnly: right-click opens the menu and double-click emits checkout-branch", async () => {
    scope.active = "packages/core";
    const { emitted } = mount({ repoStats: stats });
    await nextTick();
    expect(document.querySelector(".cg-scope-chip")).not.toBeNull();
    expect(document.querySelector(".wip-discard-inline")).not.toBeNull();
    const tagged = rowOf("bbb2222");
    await fire(tagged, "contextmenu");
    expect(menu()).not.toBeNull();
    await fire(ref_(tagged, "feature"), "dblclick");
    expect(emitted["checkout-branch"]).toEqual([["feature", false]]);
  });
});
