// @vitest-environment jsdom
/**
 * PrDetailView `pane` mode: the actions that write the worktree or change the
 * PR's state are hidden; replies and resolve stay.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createApp, ref, nextTick, type App } from "vue";
import PrDetailView from "../PrDetailView.vue";
import { PR_PANEL_KEY } from "../../composables/usePrPanel";
import { useI18n } from "../../composables/useI18n";
import { typedDrafts } from "../../utils/unsavedWork";

const noop = () => {};
// Functions the render reads (called or passed as handlers).
const FUNCTIONS = ["timeAgo", "checksIcon", "checkIcon", "handleSetThreadResolved", "checkoutPr",
  "convertDraftToReady", "armAutoMerge", "disarmAutoMerge", "mergePr", "toggleViewed", "handleApplySuggestion",
  "handleCreateComment", "handleAddToReview", "handleReplyComment", "handleEditComment", "handleDeleteComment",
  "handleRequestReviewers", "loadConflictPreview", "loadHotspots", "loadFileHistory", "dismissFinding", "setDetailVisible"];

/** `resolved` and `tab` vary per test; everything the render reads is listed. */
function fakePanel(opts: { tab: string; resolved?: boolean }): any {
  const pr = { number: 7, title: "Fix it", state: "open", draft: true };
  const detail: any = {
    number: 7, title: "Fix it", state: "open", draft: true, author: "ann", url: "https://x/pull/7",
    branch: "feat", base: "main", body: "", headSha: "abc1234", reviewers: [], labels: [],
    additions: 1, deletions: 1, changedFiles: 1, comments: 0, merged: false, mergeable: "MERGEABLE",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const diff = {
    path: "a.ts",
    hunks: [{
      header: "@@ -1,1 +1,1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1,
      lines: [
        { type: "delete", content: "old", oldLineNo: 1 },
        { type: "add", content: "new", newLineNo: 1 },
      ],
    }],
  };
  const comment = {
    id: 1, body: "```suggestion\nnew2\n```", user: { login: "bob" }, path: "a.ts", line: 1, start_line: null,
    side: "RIGHT", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    in_reply_to_id: null, resolved: !!opts.resolved, thread_id: "t1",
  };
  const file = { path: "a.ts", additions: 1, deletions: 1, status: "modified" };
  const base: Record<string, unknown> = {
    selectedPr: ref(pr), prDetail: ref(detail), detailTab: ref(opts.tab),
    mergingPr: ref({ number: 7, title: "Fix it" }), mergeMethod: ref("merge"),
    forge: ref({ name: "github" }), forgeLabel: ref("GitHub"),
    selectedDiff: ref(diff), selectedDiffFile: ref("a.ts"),
    commentsForFile: ref([comment]), currentUser: ref("ann"),
    draftReviewComments: ref([]), cwd: ref("/r"), mergedAnnotationsByFile: ref({}),
    forgeSupportsCommentEdit: ref(true), forgeSupportsCommentDelete: ref(true),
    forgeSupportsResolveThread: ref(true),
    autoMergeOffer: ref({ kind: "arm" }), mergeBlocked: ref(false), mergeBlockedReason: ref(""),
    permalinkHeadSha: ref("abc1234"),
    prDiffFiles: ref([file]), visibleDiffFiles: ref([file]),
    prComments: ref([comment]), prReviews: ref([]), viewedPaths: ref(new Set<string>()),
    annotationsByFile: ref({}), viewedCount: ref(0), hideViewed: ref(false), detailLoading: ref(false),
    detailRefreshing: ref(false), forgeSupportsRequestReviewers: ref(null), mergeReadiness: ref(null), showReviewModal: ref(null), commentCount: ref(null), forgeSupportsEdit: ref(null), detailError: ref(null), success: ref(null), error: ref(null), preReviewFindings: ref(null), submittingReview: ref(null), prIssueComments: ref([]), checksWithConflict: ref([]),
  };
  for (const f of FUNCTIONS) base[f] = noop;
  base.timeAgo = () => "now";
  base.checksIcon = () => "";
  return new Proxy(base, {
    get(t, k) {
      if (typeof k === "symbol" || k.startsWith("__v")) return undefined;
      if (!(k in t)) throw new Error(`fake PrPanelState: the render reads an unlisted key "${k}"`);
      return t[k];
    },
  });
}

let app: App | null = null;
let container: HTMLElement | null = null;

async function mountView(props: Record<string, unknown>, panel: any) {
  container = document.createElement("div");
  document.body.appendChild(container);
  let failure: unknown = null;
  app = createApp(PrDetailView as any, props);
  app.config.errorHandler = (e) => { failure ??= e; };
  app.directive("tooltip", {});
  app.provide(PR_PANEL_KEY as any, panel);
  app.mount(container);
  await nextTick();
  await new Promise((r) => setTimeout(r, 0));
  if (failure) throw failure;
  return container;
}

afterEach(() => {
  app?.unmount();
  container?.remove();
  app = null; container = null;
});

const { t } = useI18n();
/** Exact trimmed text of every button (and its inner spans). */
const buttons = (c: HTMLElement) => Array.from(c.querySelectorAll("button")).map((b) => (b.textContent ?? "").trim());
const has = (c: HTMLElement, label: string) => buttons(c).includes(label);

describe("PrDetailView pane (hero actions, merge prompt)", () => {
  const hero = () => [t("pr.detail.checkout"), t("pr.detail.markAsReady"), t("pr.detail.merge"),
    t("pr.detail.autoMergeArm")];

  it("v3 (no pane): every action is there", async () => {
    const c = await mountView({}, fakePanel({ tab: "diff" }));
    for (const l of hero()) expect(has(c, l), l).toBe(true);
    expect(c.querySelector(".pdv-merge-dialog")).not.toBeNull();
    expect(c.textContent).toContain(t("pr.detail.mergeMethodSquash"));
    expect(has(c, t("pr.comment.applySuggestion"))).toBe(true);
  });

  it("pane: no checkout, ready, merge, auto-merge, merge prompt, apply suggestion; reply stays", async () => {
    const c = await mountView({ pane: true }, fakePanel({ tab: "diff" }));
    for (const l of hero()) expect(has(c, l), l).toBe(false);
    expect(c.querySelector(".pdv-merge-dialog")).toBeNull();
    expect(c.textContent).not.toContain(t("pr.detail.mergeMethodSquash"));
    expect(has(c, t("pr.comment.applySuggestion"))).toBe(false);
    expect(has(c, t("pr.comment.replyBtn"))).toBe(true);
    expect(has(c, "GitHub")).toBe(true);
  });
});

describe("PrDetailView pane (conversation threads)", () => {
  for (const pane of [false, true]) {
    it(`${pane ? "pane" : "v3"}: reply and resolve stay`, async () => {
      const c = await mountView(pane ? { pane } : {}, fakePanel({ tab: "info" }));
      expect(has(c, t("pr.comment.replyShort"))).toBe(true);
      expect(has(c, t("pr.comment.resolveThread"))).toBe(true);
    });
    it(`${pane ? "pane" : "v3"}: a resolved thread offers unresolve`, async () => {
      const c = await mountView(pane ? { pane } : {}, fakePanel({ tab: "info", resolved: true }));
      expect(has(c, t("pr.comment.unresolveThread"))).toBe(true);
    });
  }
});

describe("PrDetailView: texts lost on quit", () => {
  const type = async (el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
    el.value = text;
    el.dispatchEvent(new Event("input"));
    await nextTick();
  };

  it("counts a title and a description once they differ, and a reply", async () => {
    const panel = fakePanel({ tab: "info" });
    panel.forgeSupportsEdit.value = true;
    const c = await mountView({}, panel);
    const click = async (sel: string) => {
      c.querySelector<HTMLElement>(sel)!.click();
      await nextTick();
      await nextTick();
    };
    await click(".pdv-edit-btn--title");
    await click(".pdv-edit-btn:not(.pdv-edit-btn--title)");
    await click(".pdv-thread-btn--reply");
    expect(typedDrafts()).toBe(0);
    await type(c.querySelector(".pdv-title-edit input")!, "Fix it all");
    expect(typedDrafts()).toBe(1);
    for (const area of c.querySelectorAll("textarea")) await type(area, "words");
    expect([c.querySelectorAll("textarea").length, typedDrafts()]).toEqual([2, 3]);
    app!.unmount();
    app = null;
    expect(typedDrafts()).toBe(0);
  });
});
