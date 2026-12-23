// @vitest-environment jsdom
/**
 * BranchSelector: the scratch worktree is merged back or discarded only once
 * its origin is on screen. The user may stay on the scratch, for text not saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";

const mergeBack = vi.fn(async () => true);
const discard = vi.fn(async () => true);
vi.mock("../../../composables/useI18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("../../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../utils/backend")>()),
  gitSubmoduleList: vi.fn(async () => []),
  gitSubmoduleBranches: vi.fn(async () => []),
  getGitLog: vi.fn(async () => []),
  getGitBranchTopAuthors: vi.fn(async () => []),
}));
vi.mock("../../../composables/useScratchWorktree", () => ({
  useScratchWorktree: () => ({
    active: ref({ path: "/scratch" }), loading: ref(false), error: ref(null), cleanupWarning: ref(null),
    originCwd: ref("/origin"), create: vi.fn(), mergeBack, discard,
  }),
}));
vi.mock("../../../composables/useMergePreview", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../composables/useMergePreview")>();
  return { ...real, useMergePreview: (...a: Parameters<typeof real.useMergePreview>) => ({ ...real.useMergePreview(...a), computePreview: vi.fn(async () => {}) }) };
});
vi.mock("../../MergePreviewPanel.vue", () => ({
  __esModule: true,
  __v_isVNode: false,
  default: {
    emits: ["scratchMergeBack", "scratchDiscard"],
    render(this: { $emit(name: string): void }) {
      return [
        h("button", { class: "merge-back", onClick: () => this.$emit("scratchMergeBack") }),
        h("button", { class: "discard", onClick: () => this.$emit("scratchDiscard") }),
      ];
    },
  },
}));

import BranchSelector from "../BranchSelector.vue";
import { SHOW_REPO_KEY } from "../../../composables/branchPickerBridge";
import { PR_PANEL_KEY } from "../../../composables/usePrPanel";
import type { GitBranch } from "../../../utils/backend";

const branch = (name: string, isCurrent = false): GitBranch => ({
  name, isCurrent, isRemote: false, upstream: null, ahead: 0, behind: 0, mainCommitCount: 1,
  lastCommit: "abc", lastCommitDate: "2026-08-01T00:00:00Z",
});

let app: App;
let container: HTMLElement;
let answer!: (there: boolean) => void;
const showRepo = vi.fn((_path: string) => new Promise<boolean>((r) => (answer = r)));
const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r));
  }
};

beforeEach(async () => {
  vi.clearAllMocks();
  container = document.body.appendChild(document.createElement("div"));
  app = createApp({
    render: () =>
      h(BranchSelector, {
        branchDisplay: "main",
        repoStats: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, added: 0, modified: 0, deleted: 0, renamed: 0 },
        branches: [branch("main", true), branch("feature")],
        branchesLoading: false,
        isSwitchingBranch: false,
        cwd: "/scratch",
      }),
  });
  app.provide(PR_PANEL_KEY, { prs: ref([]), forge: ref(null), ensurePrsLoaded: async () => {} } as never);
  app.provide(SHOW_REPO_KEY, showRepo);
  app.directive("tooltip", {});
  app.mount(container);
  document.querySelector<HTMLButtonElement>(".branch-trigger")!.click();
  await flush();
  const row = [...document.querySelectorAll(".bp-item")].find((li) => li.querySelector(".bp-item-name")?.getAttribute("title") === "feature")!;
  row.querySelectorAll<HTMLButtonElement>(".bp-item-action")[2].click();
  await vi.waitFor(() => expect(document.querySelector(".merge-back")).not.toBeNull());
});
afterEach(() => {
  app.unmount();
  container.remove();
});

describe.each([
  ["merge back", ".merge-back", mergeBack],
  ["discard", ".discard", discard],
])("%s", (_name, button, action) => {
  it("waits for the origin, and does nothing when the user stays", async () => {
    document.querySelector<HTMLButtonElement>(button)!.click();
    await flush();
    expect(showRepo).toHaveBeenCalledWith("/origin");
    expect(action).not.toHaveBeenCalled();
    answer(false);
    await flush();
    expect(action).not.toHaveBeenCalled();
  });

  it("runs once the origin is on screen", async () => {
    document.querySelector<HTMLButtonElement>(button)!.click();
    await flush();
    answer(true);
    await flush();
    expect(action).toHaveBeenCalledTimes(1);
  });
});
