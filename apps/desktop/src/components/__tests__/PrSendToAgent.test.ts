// @vitest-environment jsdom
/** "Send to agent" buttons: rendered only when a PR_SEND_KEY target is injected. */
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApp, ref, nextTick, type App } from "vue";
import PrDetailView from "../PrDetailView.vue";
import { PR_PANEL_KEY } from "../../composables/usePrPanel";
import { PR_SEND_KEY, type PrSendToAgent } from "../../composables/usePrPane";

const noop = () => {};
const FUNCTIONS = ["timeAgo", "checksIcon", "checkIcon", "handleSetThreadResolved", "checkoutPr",
  "convertDraftToReady", "armAutoMerge", "disarmAutoMerge", "mergePr", "toggleViewed", "handleApplySuggestion",
  "handleCreateComment", "handleAddToReview", "handleReplyComment", "handleEditComment", "handleDeleteComment",
  "handleRequestReviewers", "loadConflictPreview", "loadHotspots", "loadFileHistory", "dismissFinding", "setDetailVisible"];

function fakePanel(opts: { tab: string; resolved?: boolean; reply?: boolean; orphan?: boolean }): any {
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
    id: 1, body: "please fix", user: { login: "bob" }, path: "a.ts", line: 1, start_line: null,
    side: "RIGHT", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    in_reply_to_id: null, resolved: !!opts.resolved, thread_id: "t1",
  };
  const reply = { ...comment, id: 2, body: "done", user: { login: "ann" }, in_reply_to_id: 1 };
  // A reply whose parent is gone: nestReplies keeps it top-level.
  const orphan = { ...comment, id: 3, body: "late", user: { login: "cid" }, in_reply_to_id: 99 };
  const all = opts.orphan ? [orphan] : opts.reply ? [comment, reply] : [comment];
  const file = { path: "a.ts", additions: 1, deletions: 1, status: "modified" };
  const base: Record<string, unknown> = {
    selectedPr: ref(pr), prDetail: ref(detail), detailTab: ref(opts.tab),
    mergingPr: ref({ number: 7, title: "Fix it" }), mergeMethod: ref("merge"),
    forge: ref({ name: "github" }), forgeLabel: ref("GitHub"),
    selectedDiff: ref(diff), selectedDiffFile: ref("a.ts"),
    commentsForFile: ref(all), currentUser: ref("ann"),
    draftReviewComments: ref([]), cwd: ref("/r"), mergedAnnotationsByFile: ref({}),
    forgeSupportsCommentEdit: ref(true), forgeSupportsCommentDelete: ref(true),
    forgeSupportsResolveThread: ref(true),
    autoMergeOffer: ref({ kind: "arm" }), mergeBlocked: ref(false), mergeBlockedReason: ref(""),
    permalinkHeadSha: ref("abc1234"),
    prDiffFiles: ref([file]), visibleDiffFiles: ref([file]),
    prComments: ref(all), prReviews: ref([]), viewedPaths: ref(new Set<string>()),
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

const ONE = "Send to agent", ALL = "Send all to agent", NONE = "Nothing to send";

function fakeTarget(opts: { reason?: string | null; count?: number } = {}) {
  const send = vi.fn();
  const target: PrSendToAgent = {
    disabledReason: ref(opts.reason ?? null),
    labels: ref({ one: ONE, all: ALL, none: NONE }),
    send,
    sendableCount: () => opts.count ?? 1,
  };
  return { target, send };
}

let app: App | null = null;
let container: HTMLElement | null = null;

async function mountView(panel: any, target: PrSendToAgent | null) {
  container = document.createElement("div");
  document.body.appendChild(container);
  let failure: unknown = null;
  app = createApp(PrDetailView as any, {});
  app.config.errorHandler = (e) => { failure ??= e; };
  app.directive("tooltip", {});
  app.provide(PR_PANEL_KEY as any, panel);
  if (target) app.provide(PR_SEND_KEY as any, target);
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

const find = (c: HTMLElement, label: string) =>
  Array.from(c.querySelectorAll("button")).filter((b) => (b.textContent ?? "").trim() === label);

describe("PR send to agent", () => {
  it("without injection no send button anywhere", async () => {
    for (const tab of ["info", "diff"]) {
      const c = await mountView(fakePanel({ tab }), null);
      expect(find(c, ONE)).toHaveLength(0);
      expect(find(c, ALL)).toHaveLength(0);
      app?.unmount(); c.remove(); app = null;
    }
  });

  it("thread button sends that thread's root id", async () => {
    const { target, send } = fakeTarget();
    const panel = fakePanel({ tab: "info" });
    const c = await mountView(panel, target);
    const [btn] = find(c, ONE);
    expect(btn).toBeDefined();
    btn.click();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toBe(1);
    expect(send.mock.calls[0][0]).toEqual(panel.prComments.value);
  });

  it("diff tab thread button sends the thread's comments and root id", async () => {
    const { target, send } = fakeTarget();
    const c = await mountView(fakePanel({ tab: "diff", reply: true }), target);
    const [btn] = find(c, ONE);
    btn.click();
    expect(send).toHaveBeenCalledTimes(1);
    const [comments, root] = send.mock.calls[0];
    expect(root).toBe(1);
    expect(comments.map((x: any) => x.id)).toEqual([1, 2]);
  });

  it("resolved thread has no button", async () => {
    const { target } = fakeTarget();
    for (const tab of ["info", "diff"]) {
      const c = await mountView(fakePanel({ tab, resolved: true }), target);
      expect(find(c, ONE)).toHaveLength(0);
      app?.unmount(); c.remove(); app = null;
    }
  });

  it("orphan reply kept top-level on the info tab has no button", async () => {
    const { target } = fakeTarget();
    const c = await mountView(fakePanel({ tab: "info", orphan: true }), target);
    expect(c.textContent).toContain("late");
    expect(find(c, ONE)).toHaveLength(0);
  });

  it("send all passes every comment with rootId null", async () => {
    const { target, send } = fakeTarget();
    const panel = fakePanel({ tab: "diff" });
    const c = await mountView(panel, target);
    const [btn] = find(c, ALL);
    expect(btn.disabled).toBe(false);
    btn.click();
    expect(send).toHaveBeenCalledWith(panel.prComments.value, null);
  });

  it("send all disabled with the none label when nothing is sendable", async () => {
    const { target, send } = fakeTarget({ count: 0 });
    const c = await mountView(fakePanel({ tab: "diff" }), target);
    const [btn] = find(c, ALL);
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe(NONE);
    btn.click();
    expect(send).not.toHaveBeenCalled();
  });

  it("disabledReason disables both and is the title", async () => {
    const { target } = fakeTarget({ reason: "No agent tab" });
    const c = await mountView(fakePanel({ tab: "diff" }), target);
    const [all] = find(c, ALL);
    const [one] = find(c, ONE);
    for (const b of [all, one]) {
      expect(b.disabled).toBe(true);
      expect(b.title).toBe("No agent tab");
    }
  });
});
