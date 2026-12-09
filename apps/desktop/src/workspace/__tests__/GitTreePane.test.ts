// @vitest-environment jsdom
/**
 * GitTreePane (v4, slice 13): the read-only Git Tree beside a task. The
 * graph, the commit diff and the combined diff are stubs that show what they
 * were given and hand their events to the test; the repository is a stand-in
 * with the refs and actions of `useGitRepo` the pane uses (the instance's own
 * behaviour is useTreePaneRepo.test.ts's and useGitRepo's).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";

type Emit = (event: string, ...args: unknown[]) => void;
const stubs = vi.hoisted(() => ({
  graphEmit: null as null | ((event: string, ...args: unknown[]) => void),
  graphProps: null as null | Record<string, unknown>,
  diffProps: null as null | Record<string, unknown>,
  combinedEmit: null as null | ((event: string, ...args: unknown[]) => void),
  combinedProps: null as null | Record<string, unknown>,
}));

vi.mock("../../components/CommitGraph.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      inheritAttrs: false,
      props: {
        commits: Array, selectedHash: String, currentBranch: String, branches: Array, stashes: Array,
        repoStats: Object, hasMore: Boolean, loadingMore: Boolean, logBranchFilter: String,
        logAuthorFilter: String, cwd: String, readOnly: { type: Boolean, default: false },
      },
      emits: ["select-commit", "open-combined", "change-view", "load-more", "load-branches",
        "set-log-branch-filter", "set-log-author-filter", "view-anchor"],
      setup(p, { emit }) {
        stubs.graphEmit = emit as Emit;
        stubs.graphProps = p as Record<string, unknown>;
        return () => h("div", { class: "stub-graph" });
      },
    }),
  };
});
vi.mock("../../components/CommitDiffViewer.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { diffs: Array, diffsHash: String, commitHash: String, commitInfo: Object, diffMode: String, scrollToFileIdx: Number },
      emits: ["update:diffMode"],
      setup(p) {
        stubs.diffProps = p as Record<string, unknown>;
        return () => h("div", { class: "stub-diff", "data-hash": p.commitHash ?? "" });
      },
    }),
  };
});
vi.mock("../../components/CombinedDiffView.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { cwd: String, request: Object, diffMode: String },
      emits: ["close", "select-commit", "update:diffMode"],
      setup(p, { emit }) {
        stubs.combinedEmit = emit as Emit;
        stubs.combinedProps = p as Record<string, unknown>;
        return () => h("div", { class: "stub-combined", "data-hashes": ((p.request as { hashes: string[] }).hashes).join(",") });
      },
    }),
  };
});

import GitTreePane from "../GitTreePane.vue";
import { tw } from "../../utils/workspaceStrings";

const CWD = "/task";
const COMMITS = [
  { hash: "aaa", hashFull: "a".repeat(40), refs: "", subject: "one" },
  { hash: "bbb", hashFull: "b".repeat(40), refs: "", subject: "two" },
];

function fakeRepo() {
  const r = {
    log: ref(COMMITS),
    selectedCommitHash: ref<string | null>(null),
    commitDiffs: ref<unknown[]>([]),
    commitDiffsHash: ref<string | null>(null),
    status: ref({ branch: "feat" }),
    branches: ref([]),
    stashes: ref([]),
    repoStats: ref({ staged: 0, unstaged: 1, untracked: 0, conflicted: 0, added: 0, modified: 1, deleted: 0, renamed: 0 }),
    logHasMore: ref(true),
    logLoadingMore: ref(false),
    logBranchFilter: ref<"all" | "current">("current"),
    logAuthorFilter: ref<"all" | "mine">("all"),
    error: ref<string | null>(null),
    commitError: ref<string | null>(null),
    clearSelectedCommit: vi.fn(() => {
      r.selectedCommitHash.value = null;
      r.commitDiffs.value = [];
      r.commitDiffsHash.value = null;
    }),
    selectCommit: vi.fn(async (hash: string) => {
      r.selectedCommitHash.value = hash;
      r.commitDiffs.value = [{ path: "x", hunks: [] }];
      r.commitDiffsHash.value = hash;
    }),
    loadMoreLog: vi.fn(async () => {}),
    loadBranches: vi.fn(async () => {}),
    setLogBranchFilter: vi.fn(async () => {}),
    setLogAuthorFilter: vi.fn(async () => {}),
    setLogViewAnchor: vi.fn(),
  };
  return r;
}

let app: App | null = null;
let host: HTMLElement;
let repo: ReturnType<typeof fakeRepo>;
const openError = ref<string | null>(null);
const commitRequest = ref<{ hash: string } | null>(null);
const onClose = vi.fn();
const onOpenFiles = vi.fn();

/** Async components resolve after their dynamic import (a macrotask on first load). */
async function settle() {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}

async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(GitTreePane, { repo: repo as never, cwd: CWD, openError: openError.value, commitRequest: commitRequest.value, onClose, "onOpen-files": onOpenFiles }),
  });
  app.mount(host);
  await settle();
}

const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
/** Whether the graph layer is the one on screen (not covered by a diff). */
const graphLayer = () => q(".ws-tree__graph")!;

beforeEach(() => {
  repo = fakeRepo();
  openError.value = null;
  commitRequest.value = null;
  onClose.mockReset();
  onOpenFiles.mockReset();
  stubs.graphEmit = stubs.combinedEmit = null;
  stubs.graphProps = stubs.diffProps = stubs.combinedProps = null;
});

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

describe("GitTreePane", () => {
  it("renders the title and a close button that emits close", async () => {
    await mount();
    expect(q(".ws-tree__title")!.textContent).toBe(tw("tree.title"));
    const close = q(`button[aria-label="${tw("tree.close")}"]`)!;
    expect(close).not.toBeNull();
    close.click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("select-commit shows the diff viewer for that commit, ✕ returns to the graph", async () => {
    await mount();
    stubs.graphEmit!("select-commit", "b".repeat(40));
    await settle();

    expect(repo.selectCommit).toHaveBeenCalledWith("b".repeat(40));
    expect(q(".stub-diff")!.dataset.hash).toBe("b".repeat(40));
    expect(stubs.diffProps!.commitInfo).toEqual(COMMITS[1]);
    expect(stubs.graphProps!.selectedHash).toBe("b".repeat(40));
    // The graph stays mounted (its scroll survives), out of reach under the diff.
    expect(q(".stub-graph")).not.toBeNull();
    expect(graphLayer().hasAttribute("inert")).toBe(true);

    q(`button[aria-label="${tw("tree.backToGraph")}"]`)!.click();
    await settle();
    expect(repo.clearSelectedCommit).toHaveBeenCalledTimes(1);
    expect(q(".stub-diff")).toBeNull();
    expect(graphLayer().hasAttribute("inert")).toBe(false);
    expect(stubs.graphProps!.selectedHash).toBeNull();
  });

  it("a commit request (the PR view's commit link) opens that commit's diff, at mount and later", async () => {
    commitRequest.value = { hash: "b".repeat(40) };
    await mount();
    expect(repo.selectCommit).toHaveBeenCalledWith("b".repeat(40));
    expect(q(".stub-diff")!.dataset.hash).toBe("b".repeat(40));
    // Back to the graph; a new request (even for the same commit) opens it again.
    q(`button[aria-label="${tw("tree.backToGraph")}"]`)!.click();
    await settle();
    expect(q(".stub-diff")).toBeNull();
    commitRequest.value = { hash: "b".repeat(40) };
    await settle();
    expect(repo.selectCommit).toHaveBeenCalledTimes(2);
    expect(q(".stub-diff")!.dataset.hash).toBe("b".repeat(40));
    // A commit outside the loaded log still opens its diff by hash, without the log's details.
    commitRequest.value = { hash: "c".repeat(40) };
    await settle();
    expect(repo.selectCommit).toHaveBeenLastCalledWith("c".repeat(40));
    expect(q(".stub-diff")!.dataset.hash).toBe("c".repeat(40));
    expect(stubs.diffProps!.commitInfo).toBeNull();
  });

  it("open-combined shows the combined diff, ✕ returns", async () => {
    await mount();
    stubs.graphEmit!("open-combined", ["aaa", "bbb"]);
    await settle();
    expect(q(".stub-combined")!.dataset.hashes).toBe("aaa,bbb");
    expect(stubs.combinedProps!.cwd).toBe(CWD);
    expect(graphLayer().hasAttribute("inert")).toBe(true);

    stubs.combinedEmit!("close");
    await settle();
    expect(q(".stub-combined")).toBeNull();
    expect(graphLayer().hasAttribute("inert")).toBe(false);
  });

  it("a commit picked in the combined diff opens its own diff", async () => {
    await mount();
    stubs.graphEmit!("open-combined", ["aaa", "bbb"]);
    await settle();
    stubs.combinedEmit!("select-commit", "a".repeat(40));
    await settle();
    expect(q(".stub-combined")).toBeNull();
    expect(q(".stub-diff")!.dataset.hash).toBe("a".repeat(40));
  });

  it("Esc inside the pane closes the combined diff, then the commit diff", async () => {
    await mount();
    const esc = (target: Element) => {
      const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      target.dispatchEvent(e);
      return e;
    };
    stubs.graphEmit!("select-commit", "b".repeat(40));
    await settle();
    const e1 = esc(q(".stub-diff")!);
    await settle();
    expect(e1.defaultPrevented).toBe(true);
    expect(q(".stub-diff")).toBeNull();
    expect(repo.clearSelectedCommit).toHaveBeenCalledTimes(1);

    stubs.graphEmit!("open-combined", ["aaa", "bbb"]);
    await settle();
    esc(q(".stub-combined")!);
    await settle();
    expect(q(".stub-combined")).toBeNull();

    // On the graph, Esc is not the pane's.
    const e3 = esc(q(".stub-graph")!);
    expect(e3.defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Esc already handled, or typed in a field, leaves the diff open", async () => {
    await mount();
    stubs.graphEmit!("select-commit", "b".repeat(40));
    await settle();
    const field = document.createElement("input");
    q(".stub-diff")!.appendChild(field);
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    q(".stub-diff")!.dispatchEvent(handled);
    await settle();
    expect(q(".stub-diff")).not.toBeNull();
  });

  it("shows the open failure it is given, not any later error", async () => {
    await mount();
    repo.error.value = "git show: bad object";
    await settle();
    expect(q(".ws-tree__error")).toBeNull();
    openError.value = "git status: not a git repository";
    await settle();
    expect(q(".ws-tree__error")!.textContent).toBe(tw("tree.loadError", "git status: not a git repository"));
  });

  it("a commit whose diff failed to load says why in its layer; another commit read fine does not", async () => {
    await mount();
    const B = "b".repeat(40);
    repo.selectCommit.mockImplementationOnce(async (hash: string) => {
      repo.selectedCommitHash.value = hash;
      repo.commitDiffs.value = [];
      repo.commitDiffsHash.value = hash;
      repo.error.value = "git show: bad object";
      repo.commitError.value = "git show: bad object";
    });
    stubs.graphEmit!("select-commit", B);
    await settle();
    const line = q(".ws-tree__layer > .ws-tree__error");
    expect(line!.textContent).toBe(tw("tree.commitError", "git show: bad object"));
    expect(line!.getAttribute("role")).toBe("alert");
    // Not the open-error line (under the header, outside the layer).
    expect(q(".ws-tree > .ws-tree__error")).toBeNull();

    // Another commit (the instance clears the failure on a new selection).
    repo.selectCommit.mockImplementationOnce(async (hash: string) => {
      repo.commitError.value = null;
      repo.selectedCommitHash.value = hash;
    });
    stubs.graphEmit!("select-commit", "a".repeat(40));
    await settle();
    expect(q(".ws-tree__layer > .ws-tree__error")).toBeNull();
  });

  it("opening a diff moves focus into it; Esc there closes it and focus returns to the pane", async () => {
    await mount();
    stubs.graphEmit!("select-commit", "b".repeat(40));
    await settle();
    const layer = q(".ws-tree__layer")!;
    expect(layer.contains(document.activeElement)).toBe(true);

    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(q(".ws-tree__layer")).toBeNull();
    expect(q(".ws-tree")!.contains(document.activeElement)).toBe(true);

    stubs.graphEmit!("open-combined", ["aaa", "bbb"]);
    await settle();
    expect(q(".ws-tree__layer")!.contains(document.activeElement)).toBe(true);
    // A commit picked in the combined diff: focus follows to its diff.
    stubs.combinedEmit!("select-commit", "a".repeat(40));
    await settle();
    expect(q(".stub-diff")).not.toBeNull();
    expect(q(".ws-tree__layer")!.contains(document.activeElement)).toBe(true);
  });

  it("closing a diff leaves focus alone when it sits elsewhere in the pane", async () => {
    await mount();
    stubs.graphEmit!("open-combined", ["aaa", "bbb"]);
    await settle();
    const headerClose = q(`button[aria-label="${tw("tree.close")}"]`)!;
    headerClose.focus();
    stubs.combinedEmit!("close");
    await settle();
    expect(q(".stub-combined")).toBeNull();
    expect(document.activeElement).toBe(headerClose);
  });

  it("focus held in the graph before the diff opened returns there", async () => {
    await mount();
    const row = document.createElement("button");
    q(".stub-graph")!.appendChild(row);
    row.focus();
    stubs.graphEmit!("select-commit", "b".repeat(40));
    await settle();
    expect(q(".ws-tree__layer")!.contains(document.activeElement)).toBe(true);
    q(`button[aria-label="${tw("tree.backToGraph")}"]`)!.click();
    await settle();
    expect(document.activeElement).toBe(row);
  });

  it('change-view "changes" emits open-files', async () => {
    await mount();
    stubs.graphEmit!("change-view", "changes");
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
    stubs.graphEmit!("change-view", "history");
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
  });

  it("passes readOnly to CommitGraph", async () => {
    await mount();
    expect(stubs.graphProps!.readOnly).toBe(true);
    expect(stubs.graphProps!.cwd).toBe(CWD);
    expect(stubs.graphProps!.commits).toEqual(COMMITS);
    expect(stubs.graphProps!.currentBranch).toBe("feat");
    expect(stubs.graphProps!.hasMore).toBe(true);
    expect(stubs.graphProps!.logBranchFilter).toBe("current");
  });

  it("load-more calls loadMoreLog", async () => {
    await mount();
    stubs.graphEmit!("load-more");
    expect(repo.loadMoreLog).toHaveBeenCalledTimes(1);
    expect(repo.loadMoreLog).toHaveBeenCalledWith();
  });

  it("set-log-branch-filter calls setLogBranchFilter", async () => {
    await mount();
    stubs.graphEmit!("set-log-branch-filter", "all");
    expect(repo.setLogBranchFilter).toHaveBeenCalledWith("all");
    stubs.graphEmit!("set-log-author-filter", "mine");
    expect(repo.setLogAuthorFilter).toHaveBeenCalledWith("mine");
    stubs.graphEmit!("load-branches");
    expect(repo.loadBranches).toHaveBeenCalledTimes(1);
    stubs.graphEmit!("view-anchor", "b".repeat(40));
    expect(repo.setLogViewAnchor).toHaveBeenCalledWith("b".repeat(40));
  });
});
