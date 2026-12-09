// @vitest-environment jsdom
/**
 * PrDetailView `pane` mode: the actions that write the worktree or change the
 * PR's state are hidden; replies, resolve and the rest stay.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createApp, ref, shallowRef, computed, nextTick, type App } from "vue";
import PrDetailView from "../PrDetailView.vue";
import { PR_PANEL_KEY } from "../../composables/usePrPanel";
import { useI18n } from "../../composables/useI18n";

const noop = () => {};

function fakePanel(): any {
  const pr = { number: 7, title: "Fix it", state: "open", draft: true };
  const detail = {
    number: 7, title: "Fix it", state: "open", draft: true, author: "ann", url: "https://x/pull/7",
    branch: "feat", base: "main", body: "", headSha: "abc1234", reviewers: [], labels: [],
    additions: 1, deletions: 1, changedFiles: 1, comments: 0, merged: false, mergeable: "MERGEABLE",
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
    id: 1, body: "```suggestion\nnew2\n```", user: "bob", path: "a.ts", line: 1, start_line: null,
    side: "RIGHT", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    in_reply_to_id: null, resolved: false, thread_id: "t1",
  };
  const base: Record<string, unknown> = {
    selectedPr: ref(pr), prDetail: ref(detail), detailTab: ref("diff"),
    mergingPr: ref({ number: 7, title: "Fix it" }), mergeMethod: ref("merge"),
    forge: ref({ name: "github" }), forgeLabel: ref("GitHub"),
    selectedDiff: ref(diff), selectedDiffFile: ref("a.ts"),
    commentsForFile: ref([comment]), currentUser: ref("ann"),
    draftReviewComments: ref([]), cwd: ref("/r"), mergedAnnotationsByFile: ref({}),
    forgeSupportsCommentEdit: ref(true), forgeSupportsCommentDelete: ref(true),
    autoMergeOffer: ref({ kind: "arm" }), mergeBlocked: ref(false), mergeBlockedReason: ref(""),
    permalinkHeadSha: ref("abc1234"),
    prDiffFiles: ref([{ path: "a.ts", additions: 1, deletions: 1, status: "modified" }]),
    visibleDiffFiles: ref([{ path: "a.ts", additions: 1, deletions: 1, status: "modified" }]),
    prComments: ref([comment]), viewedPaths: ref(new Set<string>()), annotationsByFile: ref({}),
    viewedCount: ref(0), hideViewed: ref(false), detailLoading: ref(false),
  };
  return new Proxy(base, {
    get(t, k: string) {
      if (k in t) return t[k];
      // Anything else: a function that returns "" and also reads as an empty ref.
      const f: any = () => "";
      f.value = /(s|Conflict|Files|Draft)$/.test(k) ? [] : null;
      return f;
    },
  });
}

let app: App | null = null;
let container: HTMLElement | null = null;

async function mountView(props: Record<string, unknown>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(PrDetailView as any, props);
  app.directive("tooltip", {});
  app.provide(PR_PANEL_KEY as any, fakePanel());
  app.mount(container);
  await nextTick();
  await new Promise((r) => setTimeout(r, 0));
  return container;
}

afterEach(() => {
  app?.unmount();
  container?.remove();
  app = null; container = null;
});

describe("PrDetailView pane", () => {
  const { t } = useI18n();
  const labels = () => ({
    checkout: t("pr.detail.checkout"),
    ready: t("pr.detail.markAsReady"),
    merge: t("pr.detail.merge"),
    apply: t("pr.comment.applySuggestion"),
    auto: t("pr.detail.autoMergeArm"),
    radio: t("pr.detail.mergeMethodSquash"),
  });
  const text = (c: HTMLElement) => c.textContent ?? "";

  it("v3 (no pane): every action is there", async () => {
    const c = await mountView({});
    const l = labels();
    for (const k of ["checkout", "ready", "merge", "apply", "auto", "radio"] as const) {
      expect(text(c), k).toContain(l[k]);
    }
  });

  it("pane: no checkout, ready, merge, auto-merge, radios, apply suggestion; replies stay", async () => {
    const c = await mountView({ pane: true });
    const l = labels();
    for (const k of ["checkout", "ready", "merge", "apply", "auto", "radio"] as const) {
      expect(text(c), k).not.toContain(l[k]);
    }
    expect(c.querySelector(".pdv-merge-dialog")).toBeNull();
    expect(text(c)).toContain("GitHub");
    expect(text(c)).toContain(t("pr.comment.replyBtn"));
  });
});
