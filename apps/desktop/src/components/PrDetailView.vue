<script setup lang="ts">
/**
 * PrDetailView.vue
 *
 * Full PR detail rendered in <main> when viewMode === "prs".
 * Injects the shared usePrPanel composable. No modal wrapper — fills the main area.
 *
 * Visual language:
 * - Large PR title with number badge, author avatar + branch path in the hero
 * - Action cluster (Checkout / Merger / GitHub) using the design system .btn tokens
 * - Stat cards refined with icons + gradient hover
 * - Polished tabs with animation + count badges
 */
import { originalImageUrl, proxyImageUrl } from "../utils/imageProxy";
import { isTyped, useTypedDraft } from "../utils/unsavedWork";
import { computed, inject, nextTick, provide, ref, onMounted, onUnmounted, watch } from "vue";
import { PR_PANEL_KEY, isMergeConflict, type PrPanelState } from "../composables/usePrPanel";
import { renderMarkdown, onMarkdownLinkClick, hasBlockedRemoteImages } from "../composables/useSafeHtml";
import { PR_PANE_KEY, PR_SEND_KEY } from "../composables/usePrPane";
import { PR_REMOTE_IMAGES_KEY, commentsWithheldImages } from "../composables/useRemoteImages";
import { PR_ATTACHMENTS_KEY, usePrAttachments } from "../composables/usePrAttachments";
import RemoteImagesNotice from "./RemoteImagesNotice.vue";
import Avatar from "./Avatar.vue";
import { forgeAvatarUrl } from "../composables/useAvatar";
import { openExternalUrl, type ReviewerCandidate } from "../utils/backend";
import { useI18n } from "../composables/useI18n";
import { formatRelativeAge } from "../utils/relativeTime";
import PrInlineDiff from "./PrInlineDiff.vue";
import PrReviewModal from "./PrReviewModal.vue";
import PrIntelligencePanel from "./PrIntelligencePanel.vue";
import PrReactions from "./PrReactions.vue";
import { ESC_Z, useEscapeLayer } from "../utils/escapeStack";
import { resolvePrReviewShortcut, isEditableTarget } from "../composables/usePrReviewKeymap";
import { usePrReviewNav } from "../composables/usePrReviewNav";
import { useSettings } from "../composables/useSettings";
import { useAIProvider } from "../composables/useAIProvider";
import { usePrDescription } from "../composables/usePrDescription";
import { getTemplateLang, useAiTemplates } from "../composables/useAiTemplates";
import AiSparkle from "./AiSparkle.vue";
import AiTemplateMenu from "./AiTemplateMenu.vue";
import AiContextButton from "./AiContextButton.vue";
import { getAiExtraContext } from "../composables/useAiExtraContext";
import { nestReplies, type CommentWithReplies } from "../utils/prCommentThreads";

const { t } = useI18n();

const props = defineProps<{
  /** Shown in the workspace's split pane: the actions that write the
   *  repository's worktree or change the PR's state (checkout, mark as ready,
   *  merge, auto-merge, apply suggestion) are not offered. Absent in v3. */
  pane?: boolean;
}>();
provide(PR_PANE_KEY, computed(() => props.pane === true));
const sendTo = inject(PR_SEND_KEY, null);
const sendAllReason = computed(() => sendTo && (sendTo.disabledReason.value
  ?? (sendTo.sendableCount(p.prComments.value) ? null : sendTo.labels.value.none)));

const emit = defineEmits<{
  (e: "refresh"): void;
  (e: "navigate-commit", hash: string): void;
  /** B1 `?` shortcut — the host (App.vue) owns the global HelpView toggle. */
  (e: "open-help"): void;
}>();

const p = inject<PrPanelState>(PR_PANEL_KEY)!;

/** The loaded detail, only once it is the selected PR's: while another PR's
 *  detail is still loading, its URL and head would pair with the wrong
 *  number in an issue (#301). */
const detailOfSelectedPr = computed(() => {
  const d = p.prDetail.value;
  return d && d.number === p.selectedPr.value?.number ? d : null;
});
const { settings } = useSettings();

// window.open is a no-op in the Tauri webview — hand the URL to the OS opener.
function openInBrowser(url: string) { void openExternalUrl(url); }

const isOpenPr = computed(() => {
  const s = p.selectedPr.value?.state;
  return s === "OPEN" || s === "open";
});

/** Local UI state for the PR description's formatted / raw switch. */
const descriptionTab = ref<"formatted" | "raw">("formatted");

// ─── Title / description editing ────────────────────────
const canEditPr = computed(() => isOpenPr.value && p.forgeSupportsEdit.value);

// The AI draft lives in usePrDescription's module state so it survives leaving
// the view mid-generation; it is only shown on the PR it was made for.
const ai = useAIProvider();
const prDescription = usePrDescription();

const canUpdateDescription = computed(() => canEditPr.value && ai.isAvailable.value);
// Active PR template (picked from the AI split button), shown on the button.
const { activeTemplate: activePrTemplate } = useAiTemplates("pr", () => p.cwd.value);

const descriptionDraft = computed(() => {
  const n = p.prDetail.value?.number;
  return n == null ? null : prDescription.pendingUpdateFor(p.cwd.value, n);
});
const descriptionError = computed(() => {
  const n = p.prDetail.value?.number;
  return n == null ? null : prDescription.updateErrorFor(p.cwd.value, n);
});
/** An AI update is running for the PR on screen. */
const isAiUpdating = computed(() => {
  const n = p.prDetail.value?.number;
  return n != null && prDescription.isUpdatingFor(p.cwd.value, n);
});

/** Manual description edit in progress; null when not editing. */
const editingBody = ref<string | null>(null);
/** Manual title edit in progress; null when not editing. */
const editingTitle = ref<string | null>(null);
useTypedDraft(() => isTyped(editingBody.value ?? "", p.prDetail.value?.body));
useTypedDraft(() => isTyped(editingTitle.value ?? "", p.prDetail.value?.title));
const titleInput = ref<HTMLInputElement | null>(null);
const savingTitle = ref(false);
const savingBody = ref(false);

// While the AI drafts, a manual edit is locked out: applying the draft would
// overwrite it. An edit buffer left open when the draft arrives is dropped for
// the same reason — it must not resurface after Apply / Discard.
watch(descriptionDraft, (d) => {
  if (d) editingBody.value = null;
});

// A manual edit belongs to the PR it was started on.
// Watch the two values, not an array built per run: a new array is a new
// identity every time prDetail is replaced (poll, revalidate, a save), which
// would close the editors and drop what the user typed on the same PR.
watch(
  [() => p.cwd.value, () => p.prDetail.value?.number],
  () => {
    editingBody.value = null;
    editingTitle.value = null;
  },
);

// Remote images in this PR's description, comments and reviews are withheld
// until the user clicks "Show images". The choice covers this PR only — the
// next PR is someone else's markdown — and reaches the inline comment threads
// through `provide`.
const prImagesShown = ref(false);
provide(PR_REMOTE_IMAGES_KEY, prImagesShown);
watch([() => p.cwd.value, () => p.prDetail.value?.number], () => {
  prImagesShown.value = false;
});
/** Which editor the description panel shows: the AI draft wins over a manual edit. */
const bodyEditor = computed<"ai" | "manual" | null>(() =>
  descriptionDraft.value ? "ai" : editingBody.value !== null ? "manual" : null,
);

/** Editable in the Raw tab; writes back into whichever draft is open. */
const editorBody = computed({
  get: () =>
    bodyEditor.value === "ai" ? descriptionDraft.value!.body : (editingBody.value ?? ""),
  set: (body: string) => {
    if (bodyEditor.value === "ai") {
      const n = p.prDetail.value?.number;
      if (n != null) prDescription.setPendingBody(p.cwd.value, n, body);
    } else if (editingBody.value !== null) {
      editingBody.value = body;
    }
  },
});
// Files uploaded to GitHub (screenshots…) load through signed URLs, which a
// private repository needs (#302); the inline threads get the same resolver.
const isGithubPr = computed(() => p.forge.value.name === "github");
const attachments = usePrAttachments({
  cwd: computed(() => p.cwd.value),
  number: computed(() => p.prDetail.value?.number),
  enabled: isGithubPr,
  bodies: computed(() => [
    p.prDetail.value?.body,
    ...p.prComments.value.map((c) => c.body),
    ...p.prIssueComments.value.map((c) => c.body),
    ...p.prReviews.value.map((r) => r.body),
  ]),
});
const resolveImage = computed(() => (isGithubPr.value ? attachments.resolveImage : undefined));
provide(PR_ATTACHMENTS_KEY, resolveImage);
/** Render options for every markdown body of this PR. */
const mdOpts = computed(() => ({
  allowRemoteImages: prImagesShown.value,
  githubAttachments: isGithubPr.value,
  resolveImage: resolveImage.value,
}));
const editorHtml = computed(() => renderMarkdown(editorBody.value, mdOpts.value));
/**
 * The AI summary is model output, not one of the PR's GitHub bodies: its
 * images follow the plain remote-image rule.
 */
const summaryMdOpts = computed(() => ({ allowRemoteImages: prImagesShown.value }));

/** Extra-context scope of the "ctx" segment: one context per PR. */
function aiCtxScope(prNumber: number): string {
  return `pr-update:${prNumber}`;
}

async function updateDescriptionWithAI() {
  const detail = p.prDetail.value;
  if (!detail) return;
  // Same per-repo output language as PR creation.
  try {
    await prDescription.update(p.cwd.value, detail, {
      locale: getTemplateLang("pr", p.cwd.value),
      extraContext: getAiExtraContext(aiCtxScope(detail.number), p.cwd.value),
    });
    descriptionTab.value = "formatted";
  } catch {
    // updateError is set by the composable and rendered below.
  }
}

function startBodyEdit() {
  editingBody.value = p.prDetail.value?.body ?? "";
  descriptionTab.value = "raw";
}

/** `target` pins the PR the editor belongs to when closing after an await. */
function closeBodyEditor(kind: "ai" | "manual", target?: { cwd: string; number: number }) {
  const cwd = target?.cwd ?? p.cwd.value;
  const n = target?.number ?? p.prDetail.value?.number;
  if (kind === "ai") {
    if (n != null) prDescription.clearPendingUpdate(cwd, n);
  } else if (!target || (target.cwd === p.cwd.value && target.number === n && n === p.prDetail.value?.number)) {
    editingBody.value = null;
  }
}

async function saveBody() {
  const number = p.prDetail.value?.number;
  const kind = bodyEditor.value;
  if (number == null || !kind) return;
  const target = { cwd: p.cwd.value, number };
  savingBody.value = true;
  try {
    if (await p.updatePr(number, { body: editorBody.value })) closeBodyEditor(kind, target);
  } finally {
    savingBody.value = false;
  }
}

function startTitleEdit() {
  editingTitle.value = p.prDetail.value?.title ?? "";
  nextTick(() => {
    titleInput.value?.focus();
    titleInput.value?.select();
  });
}

async function saveTitle() {
  const detail = p.prDetail.value;
  const title = editingTitle.value?.trim();
  if (!detail || !title) return;
  if (title === detail.title) {
    editingTitle.value = null;
    return;
  }
  savingTitle.value = true;
  try {
    if (await p.updatePr(detail.number, { title })) editingTitle.value = null;
  } finally {
    savingTitle.value = false;
  }
}

const commitsUrl = computed(() => {
  const base = p.prDetail.value?.url || "";
  if (p.forge.value.name === "azure") return `${base}?_a=commits`;
  return `${base}/commits`;
});

const filesUrl = computed(() => {
  const base = p.prDetail.value?.url || "";
  if (p.forge.value.name === "azure") return `${base}?_a=files`;
  return `${base}/files`;
});

const checksUrl = computed(() => {
  const base = p.prDetail.value?.url || "";
  if (p.forge.value.name === "azure") return base;
  return `${base}/checks`;
});

/** CI tab tint: red on failure, green when all pass, yellow while pending. */
const ciTabState = computed<"ok" | "fail" | "pending" | null>(() => {
  // A merge conflict blocks the PR just like a failing check — flag it red even
  // when CI itself is green/empty.
  if (isMergeConflict(p.prDetail.value?.mergeable)) return "fail";
  const s = (p.prDetail.value?.checksStatus || "").toUpperCase();
  if (!s) return null;
  if (["FAILURE", "FAIL", "ERROR"].includes(s)) return "fail";
  if (s === "SUCCESS" || s === "PASS") return "ok";
  if (s === "PENDING") return "pending";
  return null;
});

/** Merge status shown in the stats grid — never claims "Mergeable" while CI is
 * red or the branch conflicts. */
const mergeStatus = computed<{ icon: string; label: string }>(() => {
  const m = (p.prDetail.value?.mergeable || "").toUpperCase();
  if (isMergeConflict(m)) {
    return { icon: "⚠️", label: t("pr.detail.mergeConflicting") };
  }
  // CI failed (red) but no git conflict — surface a generic problem instead of
  // a misleading "Mergeable".
  if (ciTabState.value === "fail") {
    return { icon: "⚠️", label: t("pr.detail.mergeProblem") };
  }
  if (m === "MERGEABLE") return { icon: "✅", label: t("pr.detail.mergeMergeable") };
  if (!m || m === "UNKNOWN") return { icon: "—", label: t("pr.detail.mergeUnknown") };
  return { icon: p.mergeableIcon(m), label: m };
});

/**
 * `autoMergeOffer.value` is a discriminated union, so pulling `.reason` out
 * here (plain TS, narrowed) rather than in the template avoids relying on
 * the template compiler to narrow a `v-if`/`v-else-if` chain on `.kind`.
 * Raw forge text, never translated, see AGENTS.md's i18n rule.
 */
const autoMergeExplainReason = computed(() => {
  const offer = p.autoMergeOffer.value;
  return offer.kind === "explain" ? offer.reason : "";
});

/**
 * Review + issue-level comments, sorted oldest-first for display under the
 * description. `bodyHtml` is rendered once here (markdown parse + sanitize is
 * expensive) instead of in the `v-html` binding, which would re-run on every
 * re-render for every comment.
 */
const sortedComments = computed(() =>
  [...p.prComments.value, ...p.prIssueComments.value]
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    .map((c) => ({ ...c, bodyHtml: renderMarkdown(c.body, mdOpts.value) })),
);

/** Translated verdict label + CSS modifier for a review state. */
function reviewStateMeta(state: string): { label: string; cls: string } {
  switch ((state || "").toUpperCase()) {
    case "APPROVED":
      return { label: t("pr.detail.reviewApproved"), cls: "pdv-review--approved" };
    case "CHANGES_REQUESTED":
      return { label: t("pr.detail.reviewChangesRequested"), cls: "pdv-review--changes" };
    case "DISMISSED":
      return { label: t("pr.detail.reviewDismissed"), cls: "pdv-review--dismissed" };
    default:
      return { label: t("pr.detail.reviewCommented"), cls: "pdv-review--commented" };
  }
}

type SortedComment = (typeof sortedComments.value)[number];
type TimelineComment = CommentWithReplies<SortedComment> & { kind: "comment" };
type TimelineReview = {
  kind: "review";
  id: number;
  author: string;
  verdictLabel: string;
  verdictCls: string;
  bodyHtml: string;
  ts: string;
  href: string;
};
type TimelineItem = TimelineComment | TimelineReview;

/**
 * Unified conversation timeline: inline/issue comments interleaved with the
 * review-level verdicts (Approve / Request changes / Comment), oldest-first.
 * Lets the "requested changes" review show up in the comments list — with its
 * summary body and a link back to the review on the forge — instead of being
 * hidden in a separate block.
 */
const timeline = computed<TimelineItem[]>(() => {
  // Inline replies sit under the review comment that opened their thread
  // (rendered as sub-messages), so only thread roots join the timeline.
  const comments: TimelineItem[] = nestReplies(sortedComments.value).map((c) => ({ ...c, kind: "comment" as const }));
  // PENDING reviews (unsubmitted drafts) are excluded; COMMENTED reviews with an
  // empty body carry no standalone signal (their inline notes live in the
  // comments thread). `bodyHtml` is rendered once, like `sortedComments`.
  const reviews: TimelineItem[] = p.prReviews.value
    .filter((r) => {
      const s = (r.state || "").toUpperCase();
      if (s === "PENDING") return false;
      if (s === "COMMENTED") return !!r.body?.trim();
      return true;
    })
    .map((r) => {
      const meta = reviewStateMeta(r.state);
      return {
        kind: "review" as const,
        id: r.id,
        author: r.user?.login ?? "",
        verdictLabel: meta.label,
        verdictCls: meta.cls,
        bodyHtml: r.body?.trim() ? renderMarkdown(r.body, mdOpts.value) : "",
        ts: r.submitted_at,
        href: r.html_url,
      };
    });
  return [...comments, ...reviews].sort((a, b) => {
    const ta = a.kind === "review" ? a.ts : a.created_at;
    const tb = b.kind === "review" ? b.ts : b.created_at;
    return new Date(ta).getTime() - new Date(tb).getTime();
  });
});

/** PR description rendered once (see `sortedComments` for the rationale). */
const descriptionHtml = computed(() => renderMarkdown(p.prDetail.value?.body, mdOpts.value));
const descriptionImagesBlocked = computed(() => hasBlockedRemoteImages(descriptionHtml.value));
const timelineImagesBlocked = computed(() =>
  timeline.value.some((item) =>
    hasBlockedRemoteImages(item.bodyHtml)
    || (item.kind === "comment" && item.replies.some((r) => hasBlockedRemoteImages(r.bodyHtml)))),
);
/** Conversation entries including nested replies — the section's count badge. */
const timelineCount = computed(() =>
  timeline.value.reduce((n, item) => n + 1 + (item.kind === "comment" ? item.replies.length : 0), 0),
);
// The inline review threads of the file shown in the Files tab render through
// PrCommentThread, which follows `prImagesShown` (provided above). Offer the
// same button there, or their withheld images could not be revealed.
const inlineImagesBlocked = computed(() =>
  commentsWithheldImages(p.commentsForFile.value, prImagesShown.value, isGithubPr.value),
);

const fullscreenImageUrl = ref<string | null>(null);

function handleDescriptionClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  const img = target?.closest("img");
  if (img) {
    const src = img.getAttribute("src");
    if (src) {
      // The remote URL, not the proxied one: `currentUrl` re-signs it.
      fullscreenImageUrl.value = originalImageUrl(src);
      return;
    }
  }
  onMarkdownLinkClick(e);
}

const lastMousePos = { x: 0, y: 0 };
function trackMouse(e: MouseEvent) {
  lastMousePos.x = e.clientX;
  lastMousePos.y = e.clientY;
}

const prInlineDiffRef = ref<InstanceType<typeof PrInlineDiff> | null>(null);
const prReviewNav = usePrReviewNav({
  prDiffFiles: p.prDiffFiles,
  selectedDiffFile: p.selectedDiffFile,
  selectedDiff: p.selectedDiff,
  diffHandle: prInlineDiffRef,
  onHelp: () => emit("open-help"),
  onToggleViewed: (path) => p.toggleViewed(path),
  hideViewed: p.hideViewed,
  onSubmitReview: () => { p.showReviewModal.value = true; },
  submittingReview: p.submittingReview,
  findings: p.preReviewFindings,
});

useEscapeLayer(() => fullscreenImageUrl.value, () => { fullscreenImageUrl.value = null; }, ESC_Z.image);

function handleKeydown(e: KeyboardEvent) {
  if (p.detailTab.value === "diff") {
    const focused = !isEditableTarget(document.activeElement) && !fullscreenImageUrl.value;
    const action = resolvePrReviewShortcut(e, { focused });
    if (action) {
      e.preventDefault();
      prReviewNav.dispatch(action);
    }
  }
}

onMounted(() => {
  // Live CI polls only while this view is on screen (usePrPanel).
  p.setDetailVisible(true);
  window.addEventListener("keydown", handleKeydown);
  window.addEventListener("mousemove", trackMouse);
});

onUnmounted(() => {
  p.setDetailVisible(false);
  window.removeEventListener("keydown", handleKeydown);
  window.removeEventListener("mousemove", trackMouse);
  document.body.style.cursor = "";
  clearTimeout(copiedTimer);
});

watch(fullscreenImageUrl, (newUrl) => {
  if (newUrl) {
    document.body.style.cursor = "zoom-out";
    nextTick(() => {
      const dummyEvent = new MouseEvent("mousemove", {
        bubbles: true,
        cancelable: true,
        clientX: lastMousePos.x,
        clientY: lastMousePos.y,
      });
      document.dispatchEvent(dummyEvent);
    });
  }
});

function handleAfterLeave() {
  document.body.style.cursor = "";
  const dummyEvent = new MouseEvent("mousemove", {
    bubbles: true,
    cancelable: true,
    clientX: lastMousePos.x,
    clientY: lastMousePos.y,
  });
  document.dispatchEvent(dummyEvent);
}

/** Anchor at the bottom of the comments list — target for the Comments tile. */
const commentsEnd = ref<HTMLElement | null>(null);

/** Clicking the Comments tile jumps to the Info tab and scrolls to the last comment. */
async function scrollToLastComment() {
  p.detailTab.value = "info";
  await nextTick();
  commentsEnd.value?.scrollIntoView({ behavior: "smooth", block: "end" });
}

/** D1 — copy the AI PR summary to the clipboard. */
function copySummary() {
  if (p.prSummary.value) navigator.clipboard?.writeText(p.prSummary.value);
}

/** C4 — click a finding in the Intelligence panel's list: switch to the
 *  Diff tab, select the file, and scroll to the finding's line. */
async function jumpToFinding(path: string, line: number) {
  p.detailTab.value = "diff";
  p.selectedDiffFile.value = path;
  await nextTick();
  const rows = prInlineDiffRef.value?.rows ?? [];
  const rowIdx = rows.findIndex((r: any) => {
    if (r.kind !== "line") return false;
    const lineNo = r.dl.type === "delete" ? r.dl.oldLineNo : r.dl.newLineNo;
    return lineNo === line;
  });
  if (rowIdx !== -1) prInlineDiffRef.value?.scrollToLine(rowIdx);
}

/**
 * Web URL for a comment's "Go to" button. GitHub/Bitbucket expose a direct
 * per-comment permalink; GitLab/Azure don't, so fall back to the PR/MR page
 * (with the GitLab `#note_<id>` anchor when the base is a GitLab MR).
 */
function commentHref(c: { url: string; id: number }): string {
  if (c.url) return c.url;
  const base = p.prDetail.value?.url ?? "";
  if (!base) return "";
  return /gitlab/i.test(base) && c.id ? `${base}#note_${c.id}` : base;
}

/** Short relative time for a comment timestamp. */
function commentTimeAgo(dateStr: string): string {
  return formatRelativeAge(dateStr, t);
}

// ─── Comment actions (Conversation tab) ────────────────────
/** Edit / delete are offered on the viewer's own inline review comments only:
 *  issue-level comments have no edit/delete path wired to a forge yet. */
function canManageComment(c: { path: string; author: string }): boolean {
  return !!c.path && !!p.currentUser.value && c.author === p.currentUser.value;
}

const copiedLinkId = ref<number | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
function copyCommentLink(c: { url: string; id: number }) {
  const href = commentHref(c);
  if (!href) return;
  navigator.clipboard?.writeText(href).then(() => {
    copiedLinkId.value = c.id;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { copiedLinkId.value = null; }, 1500);
  }).catch(() => {});
}

const editingCommentId = ref<number | null>(null);
const editDraft = ref("");
/** The comment as it was. */
const editStart = ref("");
useTypedDraft(() => isTyped(editDraft.value, editStart.value));
const editSaving = ref(false);
function startCommentEdit(c: { id: number; body: string }) {
  confirmingDeleteId.value = null;
  editingCommentId.value = c.id;
  editDraft.value = editStart.value = c.body;
}
function cancelCommentEdit() {
  editingCommentId.value = null;
  editDraft.value = "";
}
async function saveCommentEdit() {
  const id = editingCommentId.value;
  // Markdown is whitespace-sensitive (indented code, trailing hard breaks):
  // trim only to test for emptiness, save what the user typed.
  const body = editDraft.value;
  if (id == null || !body.trim() || editSaving.value) return;
  editSaving.value = true;
  try {
    if (await p.handleEditComment(id, body)) cancelCommentEdit();
  } finally {
    editSaving.value = false;
  }
}

/** Delete asks for an inline confirmation first — it can't be undone. */
const confirmingDeleteId = ref<number | null>(null);
const deletingCommentId = ref<number | null>(null);
async function confirmCommentDelete(id: number) {
  if (deletingCommentId.value != null) return;
  deletingCommentId.value = id;
  try {
    await p.handleDeleteComment(id);
  } finally {
    deletingCommentId.value = null;
    confirmingDeleteId.value = null;
  }
}

/** A save or delete is in flight for this comment — shows the busy overlay. */
function isCommentBusy(id: number): boolean {
  return deletingCommentId.value === id || (editSaving.value && editingCommentId.value === id);
}

// ─── Thread reply box (Conversation tab) ───────────────────
// One box open at a time, keyed by the id of the comment that opened the thread.
const replyingTo = ref<number | null>(null);
const replyDraft = ref("");
useTypedDraft(() => isTyped(replyDraft.value));
const replySending = ref(false);
let replyBox: HTMLTextAreaElement | null = null;
function setReplyBox(el: unknown) {
  replyBox = el instanceof HTMLTextAreaElement ? el : null;
}

function openThreadReply(rootId: number) {
  replyingTo.value = rootId;
  replyDraft.value = "";
  nextTick(() => replyBox?.focus());
}

function cancelThreadReply() {
  replyingTo.value = null;
  replyDraft.value = "";
}

async function submitThreadReply(rootId: number) {
  const body = replyDraft.value; // untrimmed, as in saveCommentEdit
  if (!body.trim() || replySending.value) return;
  replySending.value = true;
  try {
    if (await p.handleReplyComment(rootId, body)) cancelThreadReply();
  } finally {
    replySending.value = false;
  }
}

// ─── Reviews admin: dismiss + request reviewers (B4) ───────
const reviewerCandidates = ref<ReviewerCandidate[]>([]);
const requestReviewersInput = ref("");

async function loadReviewerCandidatesOnce() {
  if (!p.forgeSupportsRequestReviewers.value || reviewerCandidates.value.length || !p.cwd.value) return;
  try {
    reviewerCandidates.value = await p.forge.value.listReviewerCandidates(p.cwd.value);
  } catch { /* non-fatal — the input still works without suggestions */ }
}

function submitRequestReviewers() {
  const logins = requestReviewersInput.value
    .split(/[,\s]+/)
    .map((s) => s.replace(/^@/, "").trim())
    .filter(Boolean);
  if (!logins.length) return;
  p.handleRequestReviewers(logins);
  requestReviewersInput.value = "";
}
</script>

<template>
  <!-- An attachment image that fails to load (private repository, expired
       signed URL) fetches signed URLs: `error` does not bubble, hence capture. -->
  <div class="pdv-root" @error.capture="attachments.onImageError">
    <!-- Merge dialog -->
    <div v-if="!pane && p.mergingPr.value" class="pdv-merge-dialog">
      <p class="pdv-merge-prompt">
        {{ t('pr.detail.mergePromptPrefix') }}
        <strong>#{{ p.mergingPr.value.number }}</strong>
        <span class="pdv-merge-title">— {{ p.mergingPr.value.title }}</span>
      </p>
      <div class="pdv-merge-options">
        <label class="pdv-merge-opt">
          <input type="radio" v-model="p.mergeMethod.value" value="merge" />
          <span>{{ t('pr.detail.mergeMethodMerge') }}</span>
        </label>
        <label class="pdv-merge-opt">
          <input type="radio" v-model="p.mergeMethod.value" value="squash" />
          <span>{{ t('pr.detail.mergeMethodSquash') }}</span>
        </label>
        <label class="pdv-merge-opt">
          <input type="radio" v-model="p.mergeMethod.value" value="rebase" />
          <span>{{ t('pr.detail.mergeMethodRebase') }}</span>
        </label>
      </div>
      <div class="pdv-merge-actions">
        <button class="pdv-btn pdv-btn--primary" @click="p.mergePr">{{ t('pr.detail.merge') }}</button>
        <button class="pdv-btn" @click="p.mergingPr.value = null">{{ t('pr.detail.cancel') }}</button>
      </div>
    </div>

    <!-- Messages -->
    <div v-if="p.error.value" class="pdv-msg pdv-msg--error">{{ p.error.value }}</div>
    <div v-if="p.success.value" class="pdv-msg pdv-msg--success" @click="p.success.value = null">{{ p.success.value }}</div>

    <!-- Empty state -->
    <div v-if="!p.selectedPr.value" class="pdv-empty">
      <div class="pdv-empty-illustration" aria-hidden="true">
        <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2">
          <circle cx="18" cy="18" r="3" />
          <circle cx="6" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M6 9v6M18 15V9a3 3 0 0 0-3-3H9" />
        </svg>
      </div>
      <span class="pdv-empty-label">{{ t('pr.detail.emptySelect') }}</span>
      <button v-if="p.prSupported.value" class="pdv-empty-new-btn" @click="p.showCreateForm.value = true">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
          <path d="M8 3v10M3 8h10" />
        </svg>
        <span>{{ t('pr.list.newBtn').replace(/^\+\s*/, '') }}</span>
      </button>
    </div>

    <!-- Detail loading -->
    <div v-else-if="p.detailLoading.value && !p.prDetail.value" class="pdv-empty">
      <div class="pdv-spinner" aria-hidden="true"></div>
      <span class="pdv-empty-label">{{ t('pr.detail.loading') }}</span>
    </div>

    <!-- Detail error -->
    <div v-else-if="p.detailError.value && !p.prDetail.value" class="pdv-msg pdv-msg--error pdv-msg--full">
      {{ p.detailError.value }}
    </div>

    <!-- Detail content -->
    <template v-else-if="p.prDetail.value">
      <!-- Hero header -->
      <header class="pdv-hero">
        <div class="pdv-hero-top">
          <div class="pdv-hero-title">
            <span class="pdv-pr-num">#{{ p.prDetail.value.number }}</span>
            <div class="pdv-hero-title-text">
              <form v-if="editingTitle !== null" class="pdv-title-edit" @submit.prevent="saveTitle">
                <input
                  ref="titleInput"
                  v-model="editingTitle"
                  class="pdv-title-input"
                  type="text"
                  spellcheck="true"
                  :aria-label="t('pr.detail.editTitle')"
                  :disabled="savingTitle"
                  @keydown.esc.prevent="editingTitle = null"
                />
                <div class="pdv-title-edit-actions">
                  <button
                    type="button"
                    class="pdv-btn pdv-btn--sm pdv-btn--ghost"
                    :disabled="savingTitle"
                    @click="editingTitle = null"
                  >
                    {{ t('pr.detail.editCancel') }}
                  </button>
                  <button
                    type="submit"
                    class="pdv-btn pdv-btn--sm pdv-btn--primary"
                    :disabled="savingTitle || !editingTitle.trim()"
                  >
                    {{ savingTitle ? t('pr.detail.editSaving') : t('pr.detail.editSave') }}
                  </button>
                </div>
              </form>
              <h1 v-else class="pdv-pr-title">
                {{ p.prDetail.value.title }}
                <button
                  v-if="canEditPr && !isAiUpdating"
                  type="button"
                  class="pdv-edit-btn pdv-edit-btn--title"
                  :title="t('pr.detail.editTitle')"
                  :aria-label="t('pr.detail.editTitle')"
                  @click="startTitleEdit"
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M11 2.5l2.5 2.5L6 12.5l-3.2.7.7-3.2L11 2.5z" />
                  <path d="M9.5 4l2.5 2.5" />
                </svg>
                </button>
              </h1>
              <!-- SWR: cached detail is on screen; show a small badge under the
                   title while the background revalidation runs. -->
              <span
                v-if="p.detailRefreshing.value"
                class="pdv-refresh-badge"
                role="status"
                :title="t('pr.detail.refreshing')"
              >
                <span class="pdv-spinner pdv-spinner--sm" aria-hidden="true"></span>
                {{ t('pr.detail.refreshing') }}
              </span>
            </div>
          </div>
          <div class="pdv-hero-actions">
            <div class="pdv-hero-buttons">
              <button class="pdv-btn" @click="openInBrowser(p.prDetail.value.url)" :title="p.forgeLabel.value">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M6.5 3H3v10h10V9.5M9.5 2.5H13V6M13 3l-6 6" />
                </svg>
                <span>{{ p.forgeLabel.value }}</span>
              </button>
              <button v-if="!pane" class="pdv-btn" @click="p.checkoutPr(p.selectedPr.value!)">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 8h10M8 3l5 5-5 5" />
                </svg>
                <span>{{ t('pr.detail.checkout') }}</span>
              </button>
              <button
                v-if="!pane && isOpenPr && p.prDetail.value?.draft"
                class="pdv-btn pdv-btn--accent"
                @click="p.convertDraftToReady(p.selectedPr.value!)"
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 8l4 4 6-7"/>
                </svg>
                <span>{{ t('pr.detail.markAsReady') }}</span>
              </button>
              <button
                v-if="!pane && isOpenPr"
                class="pdv-btn pdv-btn--primary"
                :disabled="p.mergeBlocked.value"
                :title="p.mergeBlocked.value ? p.mergeBlockedReason.value : undefined"
                @click="p.mergingPr.value = p.selectedPr.value"
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="4" cy="4" r="2" />
                  <circle cx="4" cy="12" r="2" />
                  <circle cx="12" cy="12" r="2" />
                  <path d="M4 6v4" />
                  <path d="M4 12a8 8 0 0 0 8-8" />
                </svg>
                <span>{{ t('pr.detail.merge') }}</span>
              </button>
              <button
                v-if="!pane && isOpenPr && p.autoMergeOffer.value.kind === 'arm'"
                class="pdv-btn"
                @click="p.armAutoMerge()"
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="6" />
                  <path d="M8 4.5V8l2.6 1.6" />
                </svg>
                <span>{{ t('pr.detail.autoMergeArm') }}</span>
              </button>
              <span v-else-if="!pane && isOpenPr && p.autoMergeOffer.value.kind === 'disarm'" class="pdv-automerge-armed">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="6" />
                  <path d="M8 4.5V8l2.6 1.6" />
                </svg>
                <span>{{ t('pr.detail.autoMergeArmed') }}</span>
                <button class="pdv-btn pdv-btn--sm pdv-btn--ghost" @click="p.disarmAutoMerge()">
                  {{ t('pr.detail.autoMergeDisarm') }}
                </button>
              </span>
            </div>
            <!-- Under the buttons, not beside them: the reason can be long. -->
            <p
              v-if="!pane && isOpenPr && p.autoMergeOffer.value.kind === 'explain'"
              class="pdv-automerge-unavailable"
              :title="autoMergeExplainReason || undefined"
            >
              {{ t('pr.detail.autoMergeUnavailable') }}<template v-if="autoMergeExplainReason">: {{ autoMergeExplainReason }}</template>
            </p>
          </div>
        </div>

        <div class="pdv-hero-meta">
          <span class="pdv-author">
            <Avatar class="pdv-avatar" :name="p.prDetail.value.author" :url="forgeAvatarUrl(p.forge.value.name, p.prDetail.value.author)" />
            <span class="pdv-author-name">{{ p.prDetail.value.author }}</span>
          </span>
          <span class="pdv-meta-sep" aria-hidden="true">·</span>
          <span class="pdv-branch-path">
            <span class="pdv-branch mono">{{ p.prDetail.value.branch }}</span>
            <svg class="pdv-branch-arrow" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 8h10M9 4l4 4-4 4" />
            </svg>
            <span class="pdv-branch mono">{{ p.prDetail.value.base }}</span>
          </span>
          <span class="pdv-meta-sep" aria-hidden="true">·</span>
          <span class="pdv-time">{{ p.timeAgo(p.prDetail.value.createdAt) }}</span>
          <span v-if="p.prDetail.value.mergedAt" class="pdv-merged-ago">
            {{ t('pr.detail.mergedAgo', p.timeAgo(p.prDetail.value.mergedAt)) }}
          </span>

          <div style="flex: 1"></div>

          <div class="pdv-hero-links">
            <button class="pdv-hero-link" @click="openInBrowser(commitsUrl)">
              {{ t('pr.detail.linkCommits') }}
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M6.5 3H3v10h10V9.5M9.5 2.5H13V6M13 3l-6 6" />
              </svg>
            </button>
            <button class="pdv-hero-link" @click="openInBrowser(filesUrl)">
              {{ t('pr.detail.linkFiles') }}
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M6.5 3H3v10h10V9.5M9.5 2.5H13V6M13 3l-6 6" />
              </svg>
            </button>
            <button
              v-if="p.prDetail.value.checksStatus"
              class="pdv-hero-link"
              @click="openInBrowser(checksUrl)"
            >
              {{ t('pr.detail.linkCi') }}
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M6.5 3H3v10h10V9.5M9.5 2.5H13V6M13 3l-6 6" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <!-- Tabs -->
      <nav class="pdv-tabs" :aria-label="t('pr.detail.tabInfo')">
        <button
          :class="['pdv-tab', { 'pdv-tab--active': p.detailTab.value === 'info' }]"
          @click="p.detailTab.value = 'info'"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <circle cx="8" cy="8" r="6" />
            <path d="M8 7v4M8 5v.01" stroke-linecap="round" />
          </svg>
          {{ t('pr.detail.tabInfo') }}
        </button>
        <button
          :class="['pdv-tab', { 'pdv-tab--active': p.detailTab.value === 'diff' }]"
          @click="p.detailTab.value = 'diff'"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 2v6a3 3 0 0 0 3 3h3" />
            <path d="M11 5V3h2v2zM11 14v-2h2v2z" />
          </svg>
          {{ t('pr.detail.tabDiff') }}
          <span v-if="p.prDetail.value.changedFiles" class="pdv-tab-count">{{ p.prDetail.value.changedFiles }}</span>
          <span v-if="p.commentCount.value" class="pdv-tab-count pdv-tab-count--accent" :title="t('pr.detail.description')">
            <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <path d="M14 8c0 3-3 5.5-6 5.5-.7 0-1.4-.1-2-.3L3 14l.7-2.8A5.5 5.5 0 0 1 2 8c0-3 3-5.5 6-5.5S14 5 14 8z" />
            </svg>
            {{ p.commentCount.value }}
          </span>
        </button>
        <button
          :class="['pdv-tab', ciTabState ? `pdv-tab--ci-${ciTabState}` : '', { 'pdv-tab--active': p.detailTab.value === 'checks' }]"
          @click="p.detailTab.value = 'checks'"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M1.5 8h2.5l1.5-4 3 9 2-6 1.5 3h3" />
          </svg>
          {{ t('pr.detail.tabCi') }}
          <span
            v-if="p.prDetail.value.checksStatus"
            class="pdv-tab-emoji pdv-tab-emoji--sm"
            :title="p.prDetail.value.checksStatus"
          >{{ p.checksIcon(p.prDetail.value.checksStatus) }}</span>
          <span v-if="p.checksWithConflict.value.length" class="pdv-tab-count">{{ p.checksWithConflict.value.length }}</span>
        </button>
        <button
          :class="['pdv-tab', { 'pdv-tab--active': p.detailTab.value === 'intelligence' }]"
          @click="p.detailTab.value = 'intelligence'"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M6.5 2l1 2.8 2.8 1-2.8 1-1 2.8-1-2.8-2.8-1 2.8-1z" />
            <path d="M11.5 9l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z" />
          </svg>
          {{ t('pr.detail.tabIntelligence') }}
        </button>
        <div class="pdv-tab-spacer" />
        <button
          class="pdv-review-btn"
          :class="{ 'pdv-review-btn--primary': p.draftReviewComments.value.length }"
          @click="p.showReviewModal.value = true"
          :title="t('pr.detail.reviewBtn')"
        >
          <svg
            v-if="!p.draftReviewComments.value.length"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M11 2l3 3-8 8H3v-3z" />
            <path d="M10 3l3 3" />
          </svg>
          <svg
            v-else
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M2.5 8l3 3 7-7" />
          </svg>
          <span class="pdv-review-btn-label">{{ t('pr.detail.reviewBtn') }}</span>
          <span
            v-if="p.draftReviewComments.value.length"
            class="pdv-review-count"
            :aria-label="String(p.draftReviewComments.value.length)"
          >{{ p.draftReviewComments.value.length }}</span>
        </button>
      </nav>

      <!-- Tab content -->
      <div class="pdv-content">

        <!-- Info tab -->
        <div v-if="p.detailTab.value === 'info'" class="pdv-body pdv-info">
          <!-- Merge readiness banner -->
          <div
            v-if="p.mergeReadiness.value"
            class="pdv-readiness"
            :class="p.mergeReadiness.value.ready ? 'pdv-readiness--ok' : 'pdv-readiness--wait'"
          >
            <span class="pdv-readiness-icon">{{ p.mergeReadiness.value.ready ? '✅' : '⏳' }}</span>
            <span class="pdv-readiness-text">{{ p.mergeReadiness.value.reason }}</span>
          </div>

          <!-- AI PR summary (D1, v3.6.0) — opt-in, shown only once something
               has actually loaded/is loading, never an empty shell. -->
          <section
            v-if="settings.reviewAiSummary && (p.prSummary.value || p.prSummaryLoading.value)"
            class="pdv-summary"
          >
            <header class="pdv-summary-head">
              <h2 class="pdv-section-label">{{ t('pr.summary.title') }}</h2>
              <div class="pdv-summary-actions">
                <button
                  type="button"
                  class="pdv-summary-btn"
                  :disabled="p.prSummaryLoading.value"
                  :title="t('pr.summary.regenerate')"
                  @click="p.regenerateSummary()"
                >{{ t('pr.summary.regenerate') }}</button>
                <button
                  type="button"
                  class="pdv-summary-btn"
                  :disabled="!p.prSummary.value"
                  :title="t('pr.summary.copy')"
                  @click="copySummary"
                >{{ t('pr.summary.copy') }}</button>
              </div>
            </header>
            <div v-if="p.prSummaryLoading.value && !p.prSummary.value" class="pdv-summary-loading ai-loading">
              {{ t('pr.summary.loading') }}
            </div>
            <div v-else class="pdv-summary-body" v-html="renderMarkdown(p.prSummary.value, summaryMdOpts)" />
          </section>

          <!-- Stat cards -->
          <div class="pdv-stats-grid">
            <div class="pdv-stat">
              <span class="pdv-stat-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="4" cy="4" r="2" />
                  <circle cx="12" cy="12" r="2" />
                  <path d="M4 6v4a4 4 0 0 0 4 4" />
                </svg>
              </span>
              <span class="pdv-stat-label">{{ t('pr.detail.statMerge') }}</span>
              <span class="pdv-stat-value">
                <span class="pdv-stat-emoji">{{ mergeStatus.icon }}</span>
                {{ mergeStatus.label }}
              </span>
            </div>

            <button type="button" class="pdv-stat pdv-stat--clickable" @click="p.detailTab.value = 'diff'">
              <span class="pdv-stat-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M10 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5z" />
                  <path d="M10 2v3h3" />
                </svg>
              </span>
              <span class="pdv-stat-label">{{ t('pr.detail.statFiles') }}</span>
              <span class="pdv-stat-value">{{ p.prDetail.value.changedFiles }}</span>
            </button>

            <button type="button" class="pdv-stat pdv-stat--clickable" @click="p.detailTab.value = 'diff'">
              <span class="pdv-stat-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
                  <path d="M8 3v10M3 8h10" />
                </svg>
              </span>
              <span class="pdv-stat-label">{{ t('pr.detail.statDiff') }}</span>
              <span class="pdv-stat-value pdv-stat-diff">
                <span class="pdv-add">+{{ p.prDetail.value.additions }}</span>
                <span class="pdv-del">−{{ p.prDetail.value.deletions }}</span>
              </span>
            </button>

            <component
              :is="sortedComments.length ? 'button' : 'div'"
              :type="sortedComments.length ? 'button' : undefined"
              class="pdv-stat"
              :class="{ 'pdv-stat--clickable': sortedComments.length }"
              @click="sortedComments.length && scrollToLastComment()"
            >
              <span class="pdv-stat-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M14 8c0 3-3 5.5-6 5.5-.7 0-1.4-.1-2-.3L3 14l.7-2.8A5.5 5.5 0 0 1 2 8c0-3 3-5.5 6-5.5S14 5 14 8z" />
                </svg>
              </span>
              <span class="pdv-stat-label">{{ t('pr.detail.statComments') }}</span>
              <span class="pdv-stat-value">{{ Math.max(p.prDetail.value.comments + p.prDetail.value.reviewComments, sortedComments.length) }}</span>
            </component>
          </div>

          <!-- Reviewers -->
          <section v-if="p.prDetail.value.reviewers.length || p.forgeSupportsRequestReviewers.value" class="pdv-section">
            <h2 class="pdv-section-label">{{ t('pr.detail.reviewers') }}</h2>
            <div v-if="p.prDetail.value.reviewers.length" class="pdv-chips">
              <span v-for="r in p.prDetail.value.reviewers" :key="r" class="pdv-chip pdv-chip--reviewer">
                <Avatar class="pdv-chip-avatar" :name="r" :url="forgeAvatarUrl(p.forge.value.name, r)" />
                {{ r }}
              </span>
            </div>
            <!-- B4 — request reviewers (capability-gated: hidden, not erroring, when unsupported) -->
            <div v-if="p.forgeSupportsRequestReviewers.value" class="pdv-request-reviewers">
              <input
                v-model="requestReviewersInput"
                type="text"
                list="pdv-reviewer-suggestions"
                class="pdv-request-reviewers-input"
                :placeholder="t('pr.reviews.requestReviewersPlaceholder')"
                @focus="loadReviewerCandidatesOnce"
                @keydown.enter.prevent="submitRequestReviewers"
              />
              <datalist id="pdv-reviewer-suggestions">
                <option v-for="c in reviewerCandidates" :key="c.login" :value="c.login" />
              </datalist>
              <button type="button" class="pdv-request-reviewers-btn" @click="submitRequestReviewers">
                {{ t('pr.reviews.requestReviewers') }}
              </button>
            </div>
          </section>

          <!-- Labels -->
          <section v-if="p.prDetail.value.labels.length" class="pdv-section">
            <h2 class="pdv-section-label">{{ t('pr.detail.labels') }}</h2>
            <div class="pdv-chips">
              <span v-for="l in p.prDetail.value.labels" :key="l" class="pdv-chip pdv-chip--label">{{ l }}</span>
            </div>
          </section>

          <!-- Description -->
          <section class="pdv-section pdv-section--desc">
            <div class="pdv-desc-head">
              <span class="pdv-desc-title">
                <h2 class="pdv-section-label">{{ t('pr.detail.description') }}</h2>
                <button
                  v-if="canEditPr && !bodyEditor && !isAiUpdating"
                  type="button"
                  class="pdv-edit-btn"
                  :title="t('pr.detail.editDescription')"
                  :aria-label="t('pr.detail.editDescription')"
                  @click="startBodyEdit"
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M11 2.5l2.5 2.5L6 12.5l-3.2.7.7-3.2L11 2.5z" />
                  <path d="M9.5 4l2.5 2.5" />
                </svg>
                </button>
              </span>
              <div v-if="canUpdateDescription && !bodyEditor" class="pdv-desc-ai-split ai-split">
                <button
                  type="button"
                  class="btn btn--ai pdv-desc-ai"
                  :disabled="isAiUpdating"
                  v-tooltip="t('pr.detail.aiUpdateHint')"
                  @click="updateDescriptionWithAI"
                >
                  <span v-if="isAiUpdating" class="pdv-desc-ai-label ai-loading">
                    <span class="pdv-spinner pdv-spinner--sm" aria-hidden="true"></span>
                    {{ t('pr.detail.aiUpdating') }}
                  </span>
                  <span v-else class="pdv-desc-ai-label">
                    <AiSparkle :size="13" />
                    {{ t('pr.detail.aiUpdate') }}
                    <span v-if="activePrTemplate" class="pdv-desc-ai-tpl">· {{ activePrTemplate.name }}</span>
                  </span>
                </button>
                <AiContextButton
                  :scope="aiCtxScope(p.prDetail.value.number)"
                  :cwd="p.cwd.value"
                  :disabled="isAiUpdating"
                  button-class="btn btn--ai"
                />
                <AiTemplateMenu
                  kind="pr"
                  :cwd="p.cwd.value"
                  :disabled="isAiUpdating"
                  chevron-class="btn btn--ai pdv-desc-ai-chevron"
                />
              </div>
              <div v-if="p.prDetail.value.body || bodyEditor" class="pdv-desc-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  class="pdv-desc-tab"
                  :class="{ 'pdv-desc-tab--active': descriptionTab === 'formatted' }"
                  :aria-selected="descriptionTab === 'formatted'"
                  @click="descriptionTab = 'formatted'"
                >
                  {{ t('dashboard.formatted') }}
                </button>
                <button
                  type="button"
                  role="tab"
                  class="pdv-desc-tab"
                  :class="{ 'pdv-desc-tab--active': descriptionTab === 'raw' }"
                  :aria-selected="descriptionTab === 'raw'"
                  @click="descriptionTab = 'raw'"
                >
                  {{ t('dashboard.raw') }}
                </button>
              </div>
            </div>
            <p v-if="descriptionError && !descriptionDraft" class="pdv-desc-error">
              {{ descriptionError }}
            </p>
            <div v-if="bodyEditor" class="pdv-desc-body pdv-desc-body--draft">
              <p class="pdv-desc-draft-note">
                <AiSparkle v-if="bodyEditor === 'ai'" :size="12" />
                {{ bodyEditor === 'ai' ? t('pr.detail.aiUpdateDraftNote') : t('pr.detail.editDraftNote') }}
              </p>
              <div
                v-if="descriptionTab === 'formatted'"
                class="pdv-body-formatted"
                @click="handleDescriptionClick"
                v-html="editorHtml"
              />
              <textarea
                v-else
                v-model="editorBody"
                class="pdv-desc-draft-input"
                spellcheck="true"
                :aria-label="t('pr.detail.description')"
                @keydown.esc.prevent="closeBodyEditor(bodyEditor)"
              />
              <div class="pdv-desc-draft-actions">
                <button
                  type="button"
                  class="pdv-btn pdv-btn--sm pdv-btn--ghost"
                  :disabled="savingBody"
                  @click="closeBodyEditor(bodyEditor)"
                >
                  {{ bodyEditor === 'ai' ? t('pr.detail.aiUpdateDiscard') : t('pr.detail.editCancel') }}
                </button>
                <button
                  type="button"
                  class="pdv-btn pdv-btn--sm pdv-btn--primary"
                  :disabled="savingBody || (bodyEditor === 'ai' && !editorBody.trim())"
                  @click="saveBody"
                >
                  <template v-if="bodyEditor === 'ai'">
                    {{ savingBody ? t('pr.detail.aiUpdateApplying') : t('pr.detail.aiUpdateApply') }}
                  </template>
                  <template v-else>
                    {{ savingBody ? t('pr.detail.editSaving') : t('pr.detail.editSave') }}
                  </template>
                </button>
              </div>
            </div>
            <div v-else-if="p.prDetail.value.body" class="pdv-desc-body">
              <RemoteImagesNotice
                v-if="descriptionTab === 'formatted' && descriptionImagesBlocked"
                @allow="prImagesShown = true"
              />
              <div
                v-if="descriptionTab === 'formatted'"
                class="pdv-body-formatted"
                @click="handleDescriptionClick"
                v-html="descriptionHtml"
              />
              <pre v-else class="pdv-body-raw"><code>{{ p.prDetail.value.body }}</code></pre>
              <div v-if="p.selectedPr.value" class="pdv-desc-reactions">
                <PrReactions
                  :cwd="p.cwd.value"
                  :pr-number="p.selectedPr.value.number"
                  target-type="pr"
                  :target-id="p.selectedPr.value.number"
                  :current-user="p.currentUser.value"
                  :forge-name="p.forge.value.name"
                />
              </div>
            </div>
            <div v-else class="pdv-muted">{{ t('pr.detail.noDescription') }}</div>
          </section>

          <!-- Conversation: comments + review verdicts, oldest-first -->
          <section v-if="timeline.length" class="pdv-section pdv-section--comments">
            <h2 class="pdv-section-label">
              {{ t('pr.detail.statComments') }}
              <span class="pdv-section-count">{{ timelineCount }}</span>
            </h2>
            <!-- One button per PR: skip it here when the description shows it. -->
            <RemoteImagesNotice
              v-if="timelineImagesBlocked && !(descriptionImagesBlocked && descriptionTab === 'formatted')"
              @allow="prImagesShown = true"
            />
            <ul class="pdv-comments">
              <template v-for="item in timeline">
                <!-- Review verdict (Approve / Request changes / Comment) -->
                <li
                  v-if="item.kind === 'review'"
                  :key="`review-${item.id}`"
                  class="pdv-comment pdv-review"
                  :class="item.verdictCls"
                >
                  <div class="pdv-comment-head">
                    <Avatar class="pdv-comment-avatar" :name="item.author" :url="forgeAvatarUrl(p.forge.value.name, item.author)" />
                    <span class="pdv-comment-author">{{ item.author }}</span>
                    <span class="pdv-review-verdict">{{ item.verdictLabel }}</span>
                    <button
                      v-if="item.href"
                      type="button"
                      class="pdv-comment-goto"
                      :title="t('pr.detail.commentGoto')"
                      @click="openInBrowser(item.href)"
                    >
                      {{ t('pr.detail.commentGoto') }}
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M6 3H3v10h10v-3M9 3h4v4M13 3 7 9" />
                      </svg>
                    </button>
                    <span class="pdv-comment-time" :title="item.ts">{{ commentTimeAgo(item.ts) }}</span>
                    <!-- B4 — dismiss (capability-gated; hidden rather than erroring on GitLab/Bitbucket/Azure) -->
                    <button
                      v-if="p.forgeSupportsDismissReview.value && item.verdictCls !== 'pdv-review--dismissed' && item.id"
                      type="button"
                      class="pdv-review-dismiss"
                      :title="t('pr.reviews.dismiss')"
                      @click="p.handleDismissReview(item.id)"
                    >{{ t('pr.reviews.dismiss') }}</button>
                  </div>
                  <div v-if="item.bodyHtml" class="pdv-comment-body" @click="onMarkdownLinkClick" v-html="item.bodyHtml" />
                  <!-- Reactions only on reviews that carry a body — there is no
                       reaction target for a bodyless verdict (e.g. a bare Approve).
                       PrReactions itself gates which forges support a review target. -->
                  <PrReactions
                    v-if="item.bodyHtml && p.selectedPr.value"
                    :cwd="p.cwd.value"
                    :pr-number="p.selectedPr.value.number"
                    target-type="review"
                    :target-id="item.id"
                    :current-user="p.currentUser.value"
                    :forge-name="p.forge.value.name"
                  />
                </li>
                <!-- Inline / issue comment; replies of its review thread nest under it -->
                <li v-else :key="`comment-${item.path}#${item.id}`" class="pdv-comment">
                  <div
                    v-for="(c, i) in [item, ...item.replies]"
                    :key="c.id"
                    class="pdv-comment-entry"
                    :class="{ 'pdv-comment-entry--reply': i > 0 }"
                    :aria-busy="isCommentBusy(c.id)"
                  >
                    <Transition name="pdv-busy">
                      <div v-if="isCommentBusy(c.id)" class="pdv-comment-busy" aria-hidden="true">
                        <span class="pdv-spinner" />
                      </div>
                    </Transition>
                    <div class="pdv-comment-head">
                      <Avatar class="pdv-comment-avatar" :name="c.author" :url="forgeAvatarUrl(p.forge.value.name, c.author)" />
                      <span class="pdv-comment-author">{{ c.author }}</span>
                      <span v-if="i === 0 && c.resolved" class="pdv-comment-resolved">✓ {{ t('pr.detail.commentResolved') }}</span>
                      <button
                        v-if="commentHref(c)"
                        type="button"
                        class="pdv-comment-goto"
                        :title="t('pr.detail.commentGoto')"
                        @click="openInBrowser(commentHref(c))"
                      >
                        {{ t('pr.detail.commentGoto') }}
                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M6 3H3v10h10v-3M9 3h4v4M13 3 7 9" />
                        </svg>
                      </button>
                      <span v-if="i === 0 && c.path" class="pdv-comment-anchor">{{ c.path.split('/').pop() }}<template v-if="c.line">:{{ c.line }}</template></span>
                      <span class="pdv-comment-time" :title="c.created_at">{{ commentTimeAgo(c.created_at) }}</span>
                      <div class="pdv-comment-actions">
                        <button
                          v-if="commentHref(c)"
                          type="button"
                          class="pdv-comment-action"
                          :class="{ 'pdv-comment-action--done': copiedLinkId === c.id }"
                          v-tooltip="copiedLinkId === c.id ? t('pr.comment.linkCopied') : t('pr.comment.copyLink')"
                          :aria-label="t('pr.comment.copyLink')"
                          @click="copyCommentLink(c)"
                        >
                          <svg v-if="copiedLinkId === c.id" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5 6.5 12 13 4.5" /></svg>
                          <svg v-else width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 9.5a3 3 0 0 0 4.2 0l2.3-2.3a3 3 0 0 0-4.2-4.2l-.8.8M9.5 6.5a3 3 0 0 0-4.2 0L3 8.8A3 3 0 0 0 7.2 13l.8-.8" /></svg>
                        </button>
                        <button
                          v-if="canManageComment(c) && p.forgeSupportsCommentEdit.value"
                          type="button"
                          class="pdv-comment-action"
                          v-tooltip="t('pr.comment.edit')"
                          :aria-label="t('pr.comment.edit')"
                          @click="startCommentEdit(c)"
                        >
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 2.5 13.5 5 6 12.5 3 13l.5-3L11 2.5Z" /></svg>
                        </button>
                        <button
                          v-if="canManageComment(c) && p.forgeSupportsCommentDelete.value"
                          type="button"
                          class="pdv-comment-action pdv-comment-action--danger"
                          v-tooltip="t('pr.comment.delete')"
                          :aria-label="t('pr.comment.delete')"
                          @click="cancelCommentEdit(); confirmingDeleteId = c.id"
                        >
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5" /></svg>
                        </button>
                      </div>
                    </div>
                    <div v-if="confirmingDeleteId === c.id" class="pdv-comment-confirm">
                      <span>{{ t('pr.comment.deleteConfirm') }}</span>
                      <button type="button" class="pdv-thread-btn" :disabled="deletingCommentId === c.id" @click="confirmingDeleteId = null">{{ t('pr.comment.cancel') }}</button>
                      <button
                        type="button"
                        class="pdv-thread-btn pdv-thread-btn--danger"
                        :disabled="deletingCommentId === c.id"
                        @click="confirmCommentDelete(c.id)"
                      >{{ t('pr.comment.delete') }}</button>
                    </div>
                    <div v-if="editingCommentId === c.id" class="pdv-thread-compose">
                      <textarea
                        v-model="editDraft"
                        class="pdv-thread-textarea"
                        rows="4"
                        :disabled="editSaving"
                        @keydown.ctrl.enter.prevent="saveCommentEdit"
                        @keydown.meta.enter.prevent="saveCommentEdit"
                        @keydown.escape="cancelCommentEdit"
                      />
                      <div class="pdv-thread-actions pdv-thread-actions--end">
                        <button type="button" class="pdv-thread-btn" :disabled="editSaving" @click="cancelCommentEdit">{{ t('pr.comment.cancel') }}</button>
                        <button
                          type="button"
                          class="pdv-thread-btn pdv-thread-btn--primary"
                          :disabled="!editDraft.trim() || editSaving"
                          @click="saveCommentEdit"
                        >{{ t('pr.comment.save') }}</button>
                      </div>
                    </div>
                    <div v-else class="pdv-comment-body" @click="onMarkdownLinkClick" v-html="c.bodyHtml" />
                    <PrReactions
                      v-if="p.selectedPr.value"
                      :cwd="p.cwd.value"
                      :pr-number="p.selectedPr.value.number"
                      :target-type="c.path ? 'review_comment' : 'issue_comment'"
                      :target-id="c.id"
                      :current-user="p.currentUser.value"
                      :forge-name="p.forge.value.name"
                    />
                  </div>
                  <!-- Reply being posted: a placeholder reply under the busy overlay -->
                  <Transition name="pdv-busy">
                    <div
                      v-if="replySending && replyingTo === item.id"
                      class="pdv-comment-entry pdv-comment-entry--reply pdv-comment-entry--pending"
                      aria-busy="true"
                    >
                      <div class="pdv-comment-busy" aria-hidden="true">
                        <span class="pdv-spinner" />
                      </div>
                      <div class="pdv-comment-head">
                        <Avatar class="pdv-comment-avatar" :name="p.currentUser.value || ''" :url="forgeAvatarUrl(p.forge.value.name, p.currentUser.value || '')" />
                        <span class="pdv-comment-author">{{ p.currentUser.value }}</span>
                      </div>
                      <div class="pdv-comment-body pdv-comment-body--pending">{{ replyDraft }}</div>
                    </div>
                  </Transition>
                  <!-- Review threads: reply at the bottom + resolve conversation -->
                  <div v-if="item.path && !(replySending && replyingTo === item.id)" class="pdv-thread-footer">
                    <div v-if="replyingTo === item.id" class="pdv-thread-compose">
                      <textarea
                        :ref="setReplyBox"
                        v-model="replyDraft"
                        class="pdv-thread-textarea"
                        rows="3"
                        :placeholder="t('pr.comment.replyPlaceholder')"
                        @keydown.ctrl.enter.prevent="submitThreadReply(item.id)"
                        @keydown.meta.enter.prevent="submitThreadReply(item.id)"
                        @keydown.escape="cancelThreadReply"
                      />
                      <div class="pdv-thread-actions pdv-thread-actions--end">
                        <button type="button" class="pdv-thread-btn" @click="cancelThreadReply">{{ t('pr.comment.cancel') }}</button>
                        <button
                          type="button"
                          class="pdv-thread-btn pdv-thread-btn--primary"
                          :disabled="!replyDraft.trim() || replySending"
                          @click="submitThreadReply(item.id)"
                        >{{ t('pr.comment.replyShort') }}</button>
                      </div>
                    </div>
                    <div v-else class="pdv-thread-actions">
                      <button type="button" class="pdv-thread-btn pdv-thread-btn--reply" @click="openThreadReply(item.id)">{{ t('pr.comment.replyShort') }}</button>
                      <button
                        v-if="p.forgeSupportsResolveThread.value && item.thread_id"
                        type="button"
                        class="pdv-thread-btn"
                        :class="{ 'pdv-thread-btn--resolve': !item.resolved }"
                        @click="p.handleSetThreadResolved(item, !item.resolved)"
                      >{{ item.resolved ? t('pr.comment.unresolveThread') : t('pr.comment.resolveThread') }}</button>
                      <button
                        v-if="sendTo && !item.resolved && item.in_reply_to_id == null"
                        type="button"
                        class="btn btn--ghost btn--sm"
                        :disabled="!!sendTo.disabledReason.value"
                        :title="sendTo.disabledReason.value ?? undefined"
                        @click="sendTo.send(p.prComments.value, item.id)"
                      >{{ sendTo.labels.value.one }}</button>
                    </div>
                  </div>
                </li>
              </template>
            </ul>
            <div ref="commentsEnd"></div>
          </section>
        </div>

        <!-- Diff tab -->
        <div v-else-if="p.detailTab.value === 'diff'" class="pdv-body pdv-diff-body">
          <div v-if="p.detailLoading.value && !p.prDiffFiles.value.length" class="pdv-loading">
            <div class="pdv-spinner" aria-hidden="true"></div>
            <span>{{ t('pr.detail.loadingDiff') }}</span>
          </div>
          <template v-else-if="p.prDiffFiles.value.length">
            <!-- File sidebar -->
            <div class="pdv-diff-sidebar">
              <div class="pdv-diff-count">{{ t('pr.detail.filesCount', p.prDiffFiles.value.length) }}</div>
              <!-- B2 — viewed-file progress + hide-viewed toggle -->
              <div class="pdv-diff-viewed-bar">
                <span class="pdv-diff-viewed-progress">
                  {{ t('pr.viewed.progress', p.viewedCount.value, p.prDiffFiles.value.length) }}
                </span>
                <button
                  type="button"
                  class="pdv-diff-viewed-hide"
                  :class="{ 'pdv-diff-viewed-hide--active': p.hideViewed.value }"
                  :aria-pressed="p.hideViewed.value"
                  :title="t('pr.viewed.hide')"
                  @click="p.hideViewed.value = !p.hideViewed.value"
                >{{ t('pr.viewed.hide') }}</button>
              </div>
              <button
                v-if="sendTo"
                type="button"
                class="btn btn--ghost btn--sm"
                :disabled="!!sendAllReason"
                :title="sendAllReason ?? undefined"
                @click="sendTo.send(p.prComments.value, null)"
              >{{ sendTo.labels.value.all }}</button>
              <button
                v-for="file in p.visibleDiffFiles.value"
                :key="file.path"
                :class="['pdv-diff-file', { 'pdv-diff-file--active': p.selectedDiffFile.value === file.path }]"
                @click="p.selectedDiffFile.value = file.path"
              >
                <div class="pdv-diff-file-top">
                  <input
                    type="checkbox"
                    class="pdv-diff-file-viewed"
                    :checked="p.viewedPaths.value.has(file.path)"
                    :title="t('pr.viewed.toggle')"
                    @click.stop="p.toggleViewed(file.path)"
                  />
                  <span class="pdv-diff-file-name">{{ file.path.split('/').pop() }}</span>
                  <!-- v2.18 — CI annotations on this file -->
                  <span
                    v-if="p.annotationsByFile.value[file.path]?.length"
                    class="pdv-diff-file-annotations"
                    :title="t('pr.annotations.badge', p.annotationsByFile.value[file.path].length)"
                  >⚠{{ p.annotationsByFile.value[file.path].length }}</span>
                  <span
                    v-if="p.prComments.value.filter(c => c.path === file.path).length"
                    class="pdv-diff-file-comments"
                  >💬{{ p.prComments.value.filter(c => c.path === file.path).length }}</span>
                </div>
                <span class="pdv-diff-file-path">{{ file.path }}</span>
              </button>
            </div>
            <!-- Diff viewer -->
            <div class="pdv-diff-viewer">
              <RemoteImagesNotice
                v-if="p.selectedDiff.value && inlineImagesBlocked"
                @allow="prImagesShown = true"
              />
              <PrInlineDiff
                v-if="p.selectedDiff.value"
                ref="prInlineDiffRef"
                :diff="p.selectedDiff.value"
                :file-path="p.selectedDiffFile.value"
                :comments="p.commentsForFile.value"
                :current-user="p.currentUser.value ?? undefined"
                :review-draft-count="p.draftReviewComments.value.length"
                :cwd="p.cwd.value"
                :pr-number="p.selectedPr.value?.number"
                :pr-url="detailOfSelectedPr?.url"
                :head-sha="detailOfSelectedPr ? (p.permalinkHeadSha.value ?? undefined) : undefined"
                :forge-name="p.forge.value.name"
                :annotations="p.selectedDiffFile.value ? (p.mergedAnnotationsByFile.value[p.selectedDiffFile.value] ?? []) : []"
                :can-edit-comments="p.forgeSupportsCommentEdit.value"
                :can-delete-comments="p.forgeSupportsCommentDelete.value"
                @create-comment="p.handleCreateComment"
                @add-to-review="p.handleAddToReview"
                @reply-comment="p.handleReplyComment"
                @edit-comment="p.handleEditComment"
                @delete-comment="p.handleDeleteComment"
                @apply-suggestion="p.handleApplySuggestion"
              />
            </div>
          </template>
          <div v-else class="pdv-loading">{{ t('pr.detail.noDiff') }}</div>
        </div>

        <!-- CI tab -->
        <div v-else-if="p.detailTab.value === 'checks'" class="pdv-body pdv-checks-body">
          <div v-if="p.checksWithConflict.value.length === 0" class="pdv-loading">
            {{ p.checksError.value ? t('pr.detail.checksLoadFailed') : t('pr.detail.noChecks') }}
          </div>
          <div v-else class="pdv-checks">
            <!-- A list that stopped updating, or only the virtual merge-conflict
                 entry over checks that never loaded. -->
            <div v-if="p.checksError.value" class="pdv-checks-stale" role="status">
              {{ p.prChecks.value.length ? t('pr.detail.checksStale') : t('pr.detail.checksLoadFailed') }}
            </div>
            <!-- The list is another commit's (a push the CI has not caught up with). -->
            <div v-if="p.checksOtherCommit.value" class="pdv-checks-stale" role="status">
              {{ t('pr.detail.checksOtherCommit', p.checksOtherCommit.value.slice(0, 7), (p.prDetail.value?.headSha ?? '').slice(0, 7)) }}
            </div>
            <div v-for="c in p.checksWithConflict.value" :key="c.name" class="pdv-check">
              <span class="pdv-check-icon">{{ p.checkIcon(c) }}</span>
              <span class="pdv-check-name">{{ c.name }}</span>
              <!-- v2.18 — clickable "N annotations" badge → jump to the diff -->
              <button
                v-if="p.annotationCountByCheck.value[c.name]"
                class="pdv-check-annotations"
                :title="t('pr.annotations.badgeTooltip')"
                @click="p.detailTab.value = 'diff'"
              >
                {{ t('pr.annotations.badge', p.annotationCountByCheck.value[c.name]) }}
              </button>
              <span class="pdv-check-state">{{ c.conclusion || c.state }}</span>
              <button v-if="c.detailsUrl" class="pdv-btn pdv-btn--ghost pdv-btn--sm" @click="openInBrowser(c.detailsUrl)">↗</button>
            </div>
          </div>
        </div>

        <!-- Intelligence tab -->
        <div v-else-if="p.detailTab.value === 'intelligence'" class="pdv-body pdv-intelligence-body">
          <PrIntelligencePanel
            :cwd="''"
            :pr-detail="p.prDetail.value"
            :pr-diff-files="p.prDiffFiles.value"
            :total-repo-files="p.totalRepoFiles.value"
            :conflict-preview="p.conflictPreview.value"
            :conflict-loading="p.conflictLoading.value"
            :conflict-error="p.conflictError.value"
            :hotspots="p.hotspots.value"
            :hotspots-loading="p.hotspotsLoading.value"
            :file-history="p.fileHistory.value"
            :file-history-loading="p.fileHistoryLoading.value"
            :pre-review-findings="p.preReviewFindings.value"
            :pre-review-progress="p.preReviewProgress.value"
            :pre-review-running="p.preReviewRunning.value"
            :static-flags="p.staticFlags.value"
            @load-conflict-preview="p.loadConflictPreview"
            @load-hotspots="p.loadHotspots"
            @load-file-history="p.loadFileHistory"
            @dismiss-finding="p.dismissFinding"
            @jump-to-finding="jumpToFinding"
          />
        </div>
      </div>
    </template>

    <!-- Review modal (BaseModal handles its own Teleport) -->
    <PrReviewModal
      v-if="p.showReviewModal.value && p.selectedPr.value"
      :pr-number="p.selectedPr.value.number"
      :draft-comments="p.draftReviewComments.value"
      :submitting="p.submittingReview.value"
      @submit="p.handleSubmitReview"
      @close="p.showReviewModal.value = false"
    />

    <!-- Fullscreen Image Viewer Modal -->
    <Transition name="pdv-fade" @after-leave="handleAfterLeave">
      <div
        v-if="fullscreenImageUrl"
        class="pdv-image-overlay"
        @click="fullscreenImageUrl = null"
      >
        <button
          type="button"
          class="pdv-image-overlay-close"
          @click="fullscreenImageUrl = null"
          aria-label="Close fullscreen view"
        >
          <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
        <!-- Re-resolved: a GitHub attachment's signed URL may have been
             replaced since the click (#302). -->
        <img
          :src="proxyImageUrl(attachments.currentUrl(fullscreenImageUrl))"
          class="pdv-image-overlay-content"
        />
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/* ─── Shell ──────────────────────────────────────────────── */
.pdv-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--color-bg);
}

/* ─── Merge dialog ───────────────────────────────────────── */
.pdv-merge-dialog {
  padding: var(--space-5) var(--space-7);
  border-bottom: 1px solid var(--color-border);
  background: linear-gradient(180deg, var(--color-bg-secondary), var(--color-bg-tertiary));
  flex-shrink: 0;
}
.pdv-merge-prompt {
  margin: 0 0 var(--space-4);
  font-size: var(--font-size-md);
  line-height: var(--line-height-snug);
}
.pdv-merge-title {
  color: var(--color-text-muted);
}
.pdv-merge-options {
  display: flex;
  gap: var(--space-4);
  margin-bottom: var(--space-4);
  flex-wrap: wrap;
}
.pdv-merge-opt {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--font-size-base);
  cursor: pointer;
  padding: var(--space-4) var(--space-6);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  background: var(--color-bg-secondary);
  transition: all var(--transition-base);
  flex: 1;
  min-width: 140px;
  justify-content: center;
  font-weight: var(--font-weight-medium);
}
.pdv-merge-opt:hover {
  background: var(--color-bg-hover);
  border-color: var(--color-border-strong);
}
.pdv-merge-opt:has(input:checked) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  box-shadow: 0 0 0 1px var(--color-accent);
}
.pdv-merge-opt input {
  display: none;
}
.pdv-merge-actions {
  display: flex;
  gap: var(--space-3);
}

/* ─── Messages ───────────────────────────────────────────── */
.pdv-msg {
  font-size: var(--font-size-base);
  padding: var(--space-4) var(--space-7);
  flex-shrink: 0;
  line-height: var(--line-height-snug);
}
.pdv-msg--error {
  color: var(--color-danger);
  background: var(--color-danger-soft);
  border-bottom: 1px solid var(--color-danger);
}
.pdv-msg--success {
  color: var(--color-success);
  background: var(--color-success-soft);
  border-bottom: 1px solid var(--color-success);
  cursor: pointer;
}
.pdv-msg--full {
  padding: var(--space-7);
  font-size: var(--font-size-md);
}

/* ─── Empty state ────────────────────────────────────────── */
.pdv-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-5);
  color: var(--color-text-muted);
  font-size: var(--font-size-md);
}
.pdv-empty-illustration {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 88px;
  height: 88px;
  border-radius: 50%;
  background: radial-gradient(circle, var(--color-accent-soft), transparent 70%);
  color: var(--color-accent);
  opacity: 0.6;
}
.pdv-empty-label {
  font-size: var(--font-size-md);
}
.pdv-empty-new-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  background: var(--color-accent);
  color: var(--color-accent-text);
  border: none;
  border-radius: var(--radius-md);
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12), 0 0 0 0 var(--color-accent-soft);
  transition: background var(--transition-fast), box-shadow var(--transition-fast), transform var(--transition-fast);
  margin-top: 8px;
}
.pdv-empty-new-btn:hover {
  background: var(--color-accent-hover);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.22), 0 0 0 3px var(--color-accent-soft);
}

.pdv-spinner {
  width: 22px;
  height: 22px;
  border: 2px solid var(--color-border);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: pdv-spin 0.8s linear infinite;
}

.pdv-spinner--sm {
  width: 11px;
  height: 11px;
  border-width: 1.5px;
}

@keyframes pdv-spin {
  to { transform: rotate(360deg); }
}

/* SWR background-refresh badge in the hero. */
.pdv-refresh-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  align-self: flex-start;
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  white-space: nowrap;
}

/* ─── Hero header ────────────────────────────────────────── */
.pdv-hero {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-6) var(--space-7) var(--space-5);
  border-bottom: 1px solid var(--color-border);
  background: linear-gradient(180deg, var(--color-bg-secondary), var(--color-bg));
  flex-shrink: 0;
}

.pdv-hero-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--space-5);
  flex-wrap: wrap;
}

.pdv-hero-title {
  display: flex;
  align-items: baseline;
  gap: var(--space-4);
  min-width: 0;
  /* The 280px basis is what makes the actions wrap onto their own line on
     narrow screens, rather than crushing the title. */
  flex: 1 1 280px;
}

/* Small icon-only edit button (pencil) beside the title / description label. */
.pdv-edit-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.pdv-edit-btn:hover {
  background: var(--color-bg-tertiary);
  color: var(--color-text);
}
.pdv-edit-btn:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 1px;
}
/* Inline after the last word of the title, centred on its line. */
.pdv-edit-btn--title {
  margin-left: var(--space-2);
  vertical-align: middle;
}

/* Full-width input with its actions on a row underneath. */
.pdv-title-edit {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  max-width: 700px;
}
.pdv-title-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-3);
}
.pdv-title-input {
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--color-accent);
  border-radius: var(--radius-sm);
  background: var(--color-bg);
  color: var(--color-text);
  font: inherit;
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-bold);
  line-height: var(--line-height-snug);
}
.pdv-title-input:focus {
  outline: none;
  box-shadow: 0 0 0 2px var(--color-accent-soft);
}

.pdv-desc-title {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

/* Title + the refresh badge stacked under it. */
.pdv-hero-title-text {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
  /* Takes the row's remaining width so the title input can fill it. */
  flex: 1;
}

.pdv-pr-num {
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-bold);
  color: var(--color-accent);
  font-family: var(--font-mono);
  flex-shrink: 0;
  padding: 2px var(--space-3);
  background: var(--color-accent-soft);
  border-radius: var(--radius-sm);
  line-height: 1.4;
}

.pdv-pr-title {
  margin: 0;
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-bold);
  color: var(--color-text);
  line-height: var(--line-height-snug);
  word-break: break-word;
}

.pdv-hero-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-2);
  /* Stays right-aligned when wrapped onto its own line. */
  margin-left: auto;
  min-width: 0;
  max-width: 100%;
}
.pdv-hero-buttons {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-3);
  align-items: center;
  max-width: 100%;
}

/* Forge-side auto-merge (v3.11.0): armed status + inline cancel. */
.pdv-automerge-armed {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);
  border-radius: var(--radius-sm);
  background: var(--color-success-soft);
  color: var(--color-success);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
  white-space: nowrap;
}

/* Disabled explanation row: the forge's own reason text is rendered as-is
   next to the label (never translated, see AGENTS.md's i18n rule). */
.pdv-automerge-unavailable {
  /* One line when there is room; wraps on narrow screens. */
  margin: 0;
  max-width: 100%;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
  text-align: right;
}

.pdv-hero-meta {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--font-size-base);
  color: var(--color-text-muted);
  flex-wrap: wrap;
}

.pdv-author {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
}

.pdv-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 1.5px solid currentColor;
  font-size: 9px;
  font-weight: var(--font-weight-bold);
  letter-spacing: 0.02em;
  flex-shrink: 0;
}

.pdv-author-name {
  font-weight: var(--font-weight-semibold);
  color: var(--color-text);
}

.pdv-meta-sep {
  color: var(--color-text-subtle);
}

.pdv-branch-path {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
}

.pdv-branch {
  padding: 1px var(--space-3);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-sm);
  color: var(--color-text);
}

.pdv-branch-arrow {
  color: var(--color-text-subtle);
}

.pdv-merged-ago {
  color: var(--color-accent);
  font-weight: var(--font-weight-semibold);
}

/* ─── Tabs ───────────────────────────────────────────────── */
.pdv-tabs {
  display: flex;
  align-items: center;
  gap: 0;
  padding: 0 var(--space-5);
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-secondary);
  flex-shrink: 0;
}

.pdv-tab {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  color: var(--color-text-muted);
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
  cursor: pointer;
  white-space: nowrap;
  margin-bottom: -1px;
  transition: color var(--transition-fast), border-color var(--transition-fast), background var(--transition-fast);
  position: relative;
}

.pdv-tab:hover {
  color: var(--color-text);
  background: rgba(255, 255, 255, 0.02);
}

.pdv-tab--active {
  color: var(--color-accent);
  border-bottom-color: var(--color-accent);
  font-weight: var(--font-weight-semibold);
}

/* CI tab tint — visible at a glance even when the tab isn't selected. */
.pdv-tab--ci-fail:not(.pdv-tab--active) {
  color: var(--color-danger, #ef4444);
}
.pdv-tab--ci-ok:not(.pdv-tab--active) {
  color: var(--color-success, #3fb950);
}
.pdv-tab--ci-pending:not(.pdv-tab--active) {
  color: var(--color-warning, #f59e0b);
}

.pdv-tab-emoji {
  font-size: var(--font-size-md);
  line-height: 1;
}
.pdv-tab-emoji--sm {
  font-size: var(--font-size-sm);
  opacity: 0.9;
}

.pdv-tab-count {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: var(--font-size-xs);
  padding: 1px var(--space-3);
  border-radius: var(--radius-pill);
  background: var(--color-bg-tertiary);
  color: var(--color-text-muted);
  font-weight: var(--font-weight-semibold);
  line-height: 1.5;
}

.pdv-tab-count--accent {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.pdv-tab-spacer {
  flex: 1;
}

.pdv-review-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-4);
  margin: var(--space-3) 0 var(--space-3) var(--space-3);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
  font-family: inherit;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg);
  color: var(--color-text-muted);
  cursor: pointer;
  line-height: 1.4;
  white-space: nowrap;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast), box-shadow var(--transition-fast), transform var(--transition-fast);
}
.pdv-review-btn:hover {
  background: var(--color-bg-tertiary);
  border-color: var(--color-accent);
  color: var(--color-accent);
  transform: translateY(-1px);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.14);
}
.pdv-review-btn:active {
  transform: translateY(0);
  box-shadow: none;
}
.pdv-review-btn-label {
  line-height: 1.4;
}
.pdv-review-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 var(--space-2);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  font-variant-numeric: tabular-nums;
  color: var(--color-accent-text);
  background: rgba(255, 255, 255, 0.22);
  border-radius: var(--radius-pill);
  line-height: 1;
}

.pdv-review-btn--primary {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-accent-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12), 0 0 0 0 var(--color-accent-soft);
}
.pdv-review-btn--primary:hover {
  background: var(--color-accent-hover);
  border-color: var(--color-accent-hover);
  color: var(--color-accent-text);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.24), 0 0 0 3px var(--color-accent-soft);
}

@media (prefers-reduced-motion: reduce) {
  .pdv-review-btn,
  .pdv-review-btn:hover,
  .pdv-review-btn:active {
    transition: none;
    transform: none;
  }
}

/* ─── Content area ───────────────────────────────────────── */
.pdv-content {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.pdv-body {
  flex: 1;
  overflow-y: auto;
  padding: var(--space-6) var(--space-7);
  /* Clear the floating AppDock (12px offset + pill + breathing room) so the
     last content can scroll out from under it. */
  padding-bottom: calc(var(--space-6) + var(--app-dock-height, 44px) + 2 * var(--space-4, 12px));
}

/* ─── Info tab ───────────────────────────────────────────── */
.pdv-info {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.pdv-readiness {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
  border-radius: var(--radius-md);
  font-size: var(--font-size-base);
  line-height: var(--line-height-snug);
}
.pdv-readiness-icon {
  font-size: var(--font-size-lg);
  flex-shrink: 0;
}
.pdv-readiness--ok {
  background: var(--color-success-soft);
  border: 1px solid var(--color-success);
  color: var(--color-success);
}
.pdv-readiness--wait {
  background: var(--color-warning-soft);
  border: 1px solid var(--color-warning);
  color: var(--color-warning);
  font-weight: var(--font-weight-semibold);
}

/* AI PR summary (D1, v3.6.0) */
.pdv-summary {
  padding: var(--space-4) var(--space-5);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-secondary);
}
.pdv-summary-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-2);
}
.pdv-summary-actions {
  display: flex;
  gap: var(--space-2);
  flex-shrink: 0;
}
.pdv-summary-btn {
  font-size: var(--font-size-xs);
  padding: 2px var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
}
.pdv-summary-btn:hover:not(:disabled) {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
.pdv-summary-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.pdv-summary-loading {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
.pdv-summary-body {
  font-size: var(--font-size-sm);
  line-height: var(--line-height-relaxed, 1.6);
  color: var(--color-text);
}

/* Stats grid */
.pdv-stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--space-4);
}

.pdv-stat {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-5);
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  transition: border-color var(--transition-fast), transform var(--transition-fast), box-shadow var(--transition-fast);
  overflow: hidden;
}

.pdv-stat--clickable {
  cursor: pointer;
  text-align: left;
  font: inherit;
  color: inherit;
  width: 100%;
}

.pdv-stat::before {
  content: "";
  position: absolute;
  inset: 0;
  background: radial-gradient(120% 100% at 100% 0%, var(--color-accent-soft), transparent 50%);
  opacity: 0;
  transition: opacity var(--transition-base);
  pointer-events: none;
}

.pdv-stat:hover {
  border-color: var(--color-border-strong);
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
}
.pdv-stat:hover::before {
  opacity: 0.4;
}

.pdv-stat-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-sm);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.pdv-stat-label {
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.pdv-stat-value {
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-bold);
  color: var(--color-text);
  display: inline-flex;
  align-items: baseline;
  gap: var(--space-3);
}

.pdv-stat-emoji {
  font-size: var(--font-size-md);
}

.pdv-stat-diff {
  font-family: var(--font-mono);
}

.pdv-add { color: var(--color-success); font-weight: var(--font-weight-bold); }
.pdv-del { color: var(--color-danger); font-weight: var(--font-weight-bold); }

/* Sections (reviewers, labels, description) */
.pdv-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.pdv-section-label {
  margin: 0;
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.pdv-section-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  margin-left: var(--space-2);
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  color: var(--color-text);
}

.pdv-comments {
  list-style: none;
  margin: var(--space-4) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

/* Review verdict rows in the conversation timeline (extend .pdv-comment) */
.pdv-review {
  border-left-width: 3px;
}

/* Electric blue for "changes requested" — intentional brand accent, defined
   once here and reused for the border + verdict text below. */
.pdv-review--changes { --pdv-review-changes: #2f81f7; }
.pdv-review--approved { border-left-color: var(--color-success); }
.pdv-review--changes { border-left-color: var(--pdv-review-changes); }
.pdv-review--dismissed { border-left-color: var(--color-danger); }
.pdv-review--commented { border-left-color: var(--color-accent); }

.pdv-review-verdict {
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-bold);
  color: var(--color-text-muted);
}

/* Verdict text colors + glow, keyed on the review state */
.pdv-review--changes .pdv-review-verdict {
  color: var(--pdv-review-changes);
  text-shadow: 0 0 6px rgba(47, 129, 247, 0.7), 0 0 12px rgba(47, 129, 247, 0.4);
}
.pdv-review--approved .pdv-review-verdict {
  color: var(--color-success);
  text-shadow: 0 0 6px rgba(46, 160, 67, 0.6);
}
.pdv-review--dismissed .pdv-review-verdict {
  color: var(--color-danger);
  text-shadow: 0 0 6px rgba(248, 81, 73, 0.6);
}

.pdv-comment {
  padding: var(--space-4);
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

/* Replies of a review thread: indented sub-messages under the root comment,
   tied to it by a left rule. */
.pdv-comment-entry--reply {
  margin-top: var(--space-7);
  margin-left: 0;
  padding-left: var(--space-4);
  border-left: 2px solid var(--color-border);
}
/* Busy overlay over a comment being saved / deleted / posted: a darkened
   veil that breathes while the request runs, fading in and out. */
.pdv-comment-entry { position: relative; }
.pdv-comment-busy {
  position: absolute;
  inset: calc(-1 * var(--space-2));
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  background: rgba(0, 0, 0, 0.2);
  animation: pdv-busy-breathe 1.1s ease-in-out infinite alternate;
}
@keyframes pdv-busy-breathe {
  to { background: rgba(0, 0, 0, 0.45); }
}
.pdv-busy-enter-active,
.pdv-busy-leave-active { transition: opacity 0.25s ease; }
.pdv-busy-enter-from,
.pdv-busy-leave-to { opacity: 0; }
.pdv-comment-entry--pending { min-height: 56px; }
.pdv-comment-body--pending {
  white-space: pre-wrap;
  color: var(--color-text-muted);
}

/* Per-comment actions: copy link, edit, delete. */
.pdv-comment-actions {
  display: flex;
  gap: var(--space-1);
}
.pdv-comment-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
}
.pdv-comment-action:hover {
  color: var(--color-accent);
  border-color: var(--color-border);
}
.pdv-comment-action--danger:hover { color: var(--color-danger, #ef4444); }
.pdv-comment-action--done { color: var(--color-success); }
.pdv-comment-confirm {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  font-size: var(--font-size-sm);
  color: var(--color-text);
}
.pdv-comment-confirm span { margin-right: auto; }

/* Reply box + resolve action closing a review thread. */
.pdv-thread-footer {
  margin-top: var(--space-6);
  padding-top: var(--space-4);
  border-top: 1px solid var(--color-border);
}
.pdv-thread-compose {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.pdv-thread-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-3) var(--space-4);
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  color: var(--color-text);
  font: inherit;
  font-size: var(--font-size-sm);
  resize: vertical;
}
.pdv-thread-textarea:focus {
  outline: none;
  border-color: var(--color-accent);
}
.pdv-thread-actions {
  display: flex;
  gap: var(--space-3);
}
.pdv-thread-actions--end { justify-content: flex-end; }
.pdv-thread-btn {
  padding: var(--space-2) var(--space-5);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.pdv-thread-btn:hover:not(:disabled) {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
/* Filled variants: each sets only its colours, the shared rule does the rest. */
.pdv-thread-btn--primary { --pdv-btn-bg: var(--color-accent); --pdv-btn-fg: var(--color-accent-text); }
.pdv-thread-btn--reply { --pdv-btn-bg: var(--color-accent); }
.pdv-thread-btn--resolve { --pdv-btn-bg: color-mix(in srgb, var(--color-success) 80%, black); }
.pdv-thread-btn--danger { --pdv-btn-bg: var(--color-danger, #ef4444); }
.pdv-thread-btn:is(.pdv-thread-btn--primary, .pdv-thread-btn--reply, .pdv-thread-btn--resolve, .pdv-thread-btn--danger),
.pdv-thread-btn:is(.pdv-thread-btn--primary, .pdv-thread-btn--reply, .pdv-thread-btn--resolve, .pdv-thread-btn--danger):hover:not(:disabled) {
  background: var(--pdv-btn-bg);
  border-color: var(--pdv-btn-bg);
  color: var(--pdv-btn-fg, #ffffff);
  font-weight: var(--font-weight-semibold);
}
.pdv-thread-btn:is(.pdv-thread-btn--primary, .pdv-thread-btn--reply, .pdv-thread-btn--resolve, .pdv-thread-btn--danger):hover:not(:disabled) {
  filter: brightness(1.1);
}
.pdv-thread-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.pdv-comment-entry--reply:last-child {
  margin-bottom: var(--space-4);
}

.pdv-comment-head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}
/* Bodyless rows (e.g. an Approve verdict with no summary) — drop the head's
   bottom margin so the row isn't padded unevenly at the bottom. */
.pdv-comment-head:last-child {
  margin-bottom: 0;
}

.pdv-comment-avatar {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 1.5px solid currentColor;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: var(--font-weight-bold);
  flex-shrink: 0;
}

.pdv-comment-author {
  font-weight: var(--font-weight-bold);
  color: var(--color-text);
  font-size: var(--font-size-sm);
}

.pdv-comment-anchor {
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  background: var(--color-bg-tertiary);
  padding: 1px var(--space-2);
  border-radius: var(--radius-sm);
}

.pdv-comment-time {
  margin-left: auto;
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
}

.pdv-comment-resolved {
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  color: var(--color-success);
}

.pdv-comment-goto {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 1px var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  font-size: var(--font-size-xs);
  cursor: pointer;
  transition: color var(--transition-fast), border-color var(--transition-fast);
}
.pdv-comment-goto:hover {
  color: var(--color-accent);
  border-color: var(--color-accent);
}

/* B4 — dismiss review */
.pdv-review-dismiss {
  padding: 1px var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.pdv-review-dismiss:hover {
  color: var(--color-danger, #ef4444);
  border-color: var(--color-danger, #ef4444);
}

/* B4 — request reviewers */
.pdv-request-reviewers {
  display: flex;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.pdv-request-reviewers-input {
  flex: 1;
  min-width: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg);
  color: var(--color-text);
  font-size: var(--font-size-sm);
}
.pdv-request-reviewers-btn {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text);
  font-size: var(--font-size-sm);
  cursor: pointer;
  white-space: nowrap;
}
.pdv-request-reviewers-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.pdv-comment-body {
  color: var(--color-text);
  font-size: var(--font-size-sm);
  line-height: 1.5;
  word-break: break-word;
}
/* Breathing room between a comment's body and its reaction row. */
.pdv-comment-body + .prt-reactions { margin-top: var(--space-7); }
.pdv-comment-body :deep(p) { margin-bottom: var(--space-5); }
.pdv-comment-body :deep(p:last-child) { margin-bottom: 0; }
.pdv-comment-body :deep(h1),
.pdv-comment-body :deep(h2),
.pdv-comment-body :deep(h3),
.pdv-comment-body :deep(h4) {
  margin-top: var(--space-6);
  margin-bottom: var(--space-3);
  font-weight: 600;
  line-height: 1.3;
}
.pdv-comment-body :deep(h1:first-child),
.pdv-comment-body :deep(h2:first-child) {
  margin-top: 0;
}
.pdv-comment-body :deep(h1) { font-size: var(--font-size-lg); }
.pdv-comment-body :deep(h2) { font-size: var(--font-size-md); }
.pdv-comment-body :deep(ul),
.pdv-comment-body :deep(ol) {
  margin: var(--space-1) 0 var(--space-2) 0;
  padding-left: var(--space-6);
}
.pdv-comment-body :deep(li) { margin-bottom: 2px; }
.pdv-comment-body :deep(.md-code-block) {
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  padding: var(--space-3);
  margin: var(--space-2) 0;
  font-family: var(--font-mono);
  font-size: 0.95em;
  overflow-x: auto;
}
.pdv-comment-body :deep(.md-inline-code) {
  background: var(--color-bg-tertiary);
  padding: 1px 4px;
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
}
.pdv-comment-body :deep(.md-hr) {
  border: none;
  border-top: 1px solid var(--color-border);
  margin: var(--space-4) 0;
}

/* Lighter blue than --color-accent (purple), which read too dark on the bg. */
.pdv-comment-body :deep(.md-link) {
  color: #79c0ff;
  text-decoration: none;
}
.pdv-comment-body :deep(.md-link:hover) {
  color: #a5d6ff;
  text-decoration: underline;
}

.pdv-comment-body :deep(.md-table) {
  border-collapse: collapse;
  width: 100%;
  margin-bottom: var(--space-5);
  font-size: var(--font-size-sm);
}
.pdv-comment-body :deep(.md-table th),
.pdv-comment-body :deep(.md-table td) {
  border: 1px solid var(--color-border);
  padding: 6px 10px;
  text-align: left;
}
.pdv-comment-body :deep(.md-table thead th) {
  background: var(--color-bg-secondary);
  font-weight: var(--font-weight-semibold);
  white-space: nowrap;
}
.pdv-comment-body :deep(.md-table tbody tr:nth-child(even)) {
  background: var(--color-bg-secondary);
}

.pdv-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.pdv-chip {
  display: inline-flex;
  align-items: center;
  font-size: var(--font-size-sm);
  padding: var(--space-2) var(--space-4);
  border-radius: var(--radius-pill);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  color: var(--color-text);
  font-weight: var(--font-weight-medium);
}

.pdv-chip--reviewer {
  gap: var(--space-3);
  padding-left: var(--space-2);
}

.pdv-chip-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 1.5px solid currentColor;
  font-size: 8px;
  font-weight: var(--font-weight-bold);
  flex-shrink: 0;
}

.pdv-chip--label {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  border-color: transparent;
}

/* Description head: section label + formatted/raw segmented pill */
.pdv-section--desc {
  gap: var(--space-3);
}
.pdv-desc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  flex-wrap: wrap;
}
.pdv-desc-tabs {
  display: inline-flex;
  background: var(--color-bg-tertiary);
  border-radius: var(--radius-md);
  padding: 2px;
  gap: 2px;
}
.pdv-desc-tab {
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-medium);
  font-family: inherit;
  padding: 2px var(--space-4);
  border-radius: var(--radius-sm);
  border: none;
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  line-height: 1.6;
  transition: background var(--transition-fast), color var(--transition-fast), box-shadow var(--transition-fast);
}
.pdv-desc-tab:hover {
  color: var(--color-text);
}
.pdv-desc-tab--active {
  background: var(--color-bg-secondary);
  color: var(--color-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}

.pdv-desc-body {
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}

/* AI description update — split button: frame, seams, radii and the ctx
   segment come from .ai-split in main.css. One rule sizes every segment,
   including the ctx (AiContextButton) and chevron (AiTemplateMenu) ones. */
.pdv-desc-ai-split {
  margin-right: auto;
}
.pdv-desc-ai-split > :deep(.btn.btn--ai) {
  min-height: 24px;
  padding-top: 3px;
  padding-bottom: 3px;
  font-size: var(--font-size-sm);
  color: var(--color-text);
}
.btn.btn--ai.pdv-desc-ai {
  /* Narrower left side: the sparkle glyph carries its own inset. */
  padding-left: 8px;
  padding-right: 12px;
}
.pdv-desc-ai-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.pdv-desc-ai-split :deep(.btn.btn--ai.pdv-desc-ai-chevron) {
  padding-left: 8px;
  padding-right: 8px;
}
.pdv-desc-ai-tpl {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.7;
}
.pdv-desc-body--draft {
  border-color: var(--color-accent);
}
.pdv-desc-draft-note {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-3) var(--space-6);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  border-bottom: 1px solid var(--color-border);
}
.pdv-desc-draft-input {
  display: block;
  width: 100%;
  min-height: 280px;
  box-sizing: border-box;
  margin: 0;
  padding: var(--space-5) var(--space-6);
  border: none;
  outline: none;
  resize: vertical;
  background: var(--color-bg);
  color: var(--color-text);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  line-height: 1.6;
}
.pdv-desc-draft-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-6);
  border-top: 1px solid var(--color-border);
}
.pdv-desc-error {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-danger);
}

.pdv-body-formatted {
  font-size: var(--font-size-md);
  color: var(--color-text);
  line-height: var(--line-height-normal);
  padding: var(--space-5) var(--space-6);
  word-break: break-word;
}

/* Reaction strip reserved at the bottom of the description box, mirroring
   how reactions sit inside each PR comment. Extra bottom padding gives the
   strip a bit of breathing room. */
.pdv-desc-reactions {
  padding: 0 var(--space-6) var(--space-5);
}
.pdv-desc-reactions :deep(.prt-reactions) {
  margin-top: 0;
}

/* Markdown primitives inside the PR description. Mirrors the README
   renderer so `renderMarkdown()` output is styled consistently. */
.pdv-body-formatted :deep(h1),
.pdv-body-formatted :deep(h2),
.pdv-body-formatted :deep(h3),
.pdv-body-formatted :deep(h4),
.pdv-body-formatted :deep(h5),
.pdv-body-formatted :deep(h6) {
  margin: var(--space-5) 0 var(--space-3);
  font-weight: var(--font-weight-semibold);
  line-height: var(--line-height-snug);
  color: var(--color-text);
}
.pdv-body-formatted :deep(h1) {
  font-size: var(--font-size-xl);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--color-border);
  margin-top: 0;
}
.pdv-body-formatted :deep(h2) {
  font-size: var(--font-size-lg);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--color-border);
}
.pdv-body-formatted :deep(h3) { font-size: var(--font-size-md); }
.pdv-body-formatted :deep(p) { margin: 0 0 var(--space-3) 0; }
.pdv-body-formatted :deep(p:last-child) { margin-bottom: 0; }
.pdv-body-formatted :deep(ul),
.pdv-body-formatted :deep(ol) {
  margin: 0 0 var(--space-3) 0;
  padding-left: var(--space-6);
}
.pdv-body-formatted :deep(li) { margin-bottom: var(--space-2); }
.pdv-body-formatted :deep(strong) { font-weight: var(--font-weight-semibold); }
.pdv-body-formatted :deep(.md-code-block) {
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  padding: var(--space-4);
  overflow-x: auto;
  margin: 0 0 var(--space-3) 0;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  line-height: 1.5;
}
.pdv-body-formatted :deep(.md-inline-code),
.pdv-body-formatted :deep(code),
.pdv-body-formatted :deep(.pr-code) {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  padding: 1px var(--space-2);
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
}
.pdv-body-formatted :deep(.md-link) {
  color: var(--color-accent);
  text-decoration: none;
}
.pdv-body-formatted :deep(.md-link:hover) { text-decoration: underline; }

.pdv-body-formatted :deep(.md-table) {
  border-collapse: collapse;
  width: 100%;
  margin-bottom: var(--space-3);
  font-size: var(--font-size-sm);
}
.pdv-body-formatted :deep(.md-table th),
.pdv-body-formatted :deep(.md-table td) {
  border: 1px solid var(--color-border);
  padding: 6px 10px;
  text-align: left;
}
.pdv-body-formatted :deep(.md-table thead th) {
  background: var(--color-bg-secondary);
  font-weight: var(--font-weight-semibold);
  white-space: nowrap;
}
.pdv-body-formatted :deep(.md-table tbody tr:nth-child(even)) {
  background: var(--color-bg-secondary);
}
.pdv-body-formatted :deep(.md-blockquote) {
  border-left: 3px solid var(--color-accent-soft);
  padding-left: var(--space-5);
  color: var(--color-text-muted);
  margin: 0 0 var(--space-3) 0;
}
.pdv-body-formatted :deep(.md-hr) {
  border: none;
  border-top: 1px solid var(--color-border);
  margin: var(--space-5) 0;
}
.pdv-body-formatted :deep(.md-table) {
  width: 100%;
  border-collapse: collapse;
  margin: 0 0 var(--space-4) 0;
  font-size: var(--font-size-sm);
}
.pdv-body-formatted :deep(.md-table th),
.pdv-body-formatted :deep(.md-table td) {
  text-align: left;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border);
}
.pdv-body-formatted :deep(.md-table th) {
  background: var(--color-bg-tertiary);
  font-weight: var(--font-weight-semibold);
}
.pdv-body-formatted :deep(img),
.pdv-body-formatted :deep(.md-img) {
  max-width: 100%;
  height: auto !important;
  border-radius: var(--radius-sm);
  cursor: zoom-in;
  transition: opacity 0.2s ease;
}
.pdv-body-formatted :deep(img:hover),
.pdv-body-formatted :deep(.md-img:hover) {
  opacity: 0.95;
}

.pdv-body-raw {
  margin: 0;
  padding: var(--space-5) var(--space-6);
  background: var(--color-bg);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--color-text-muted);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}
.pdv-body-raw code { font-family: inherit; }

.pdv-muted {
  font-size: var(--font-size-base);
  color: var(--color-text-muted);
  font-style: italic;
  padding: var(--space-4);
  background: var(--color-bg-secondary);
  border: 1px dashed var(--color-border);
  border-radius: var(--radius-md);
  text-align: center;
}

.pdv-hero-links {
  display: flex;
  gap: var(--space-2);
}

.pdv-hero-link {
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  color: var(--color-text-muted);
  font-size: var(--font-size-xs);
  padding: 1px var(--space-2);
  cursor: pointer;
  transition: all var(--transition-fast);
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.pdv-hero-link:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
  background: var(--color-accent-soft);
}

.pdv-loading {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-4);
  font-size: var(--font-size-md);
  color: var(--color-text-muted);
  padding: var(--space-8);
}

/* ─── Diff tab ───────────────────────────────────────────── */
.pdv-diff-body {
  display: flex;
  padding: 0;
  overflow: hidden;
  flex: 1;
}

.pdv-diff-sidebar {
  width: 240px;
  min-width: 200px;
  border-right: 1px solid var(--color-border);
  overflow-y: auto;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: var(--space-4);
  background: var(--color-bg-secondary);
}

.pdv-diff-count {
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  padding: var(--space-2) var(--space-3) var(--space-4);
}

/* B2 — viewed-file progress bar + hide-viewed toggle */
.pdv-diff-viewed-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: 0 var(--space-3) var(--space-3);
  margin-top: calc(var(--space-4) * -1);
}
.pdv-diff-viewed-progress {
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
}
.pdv-diff-viewed-hide {
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  padding: 2px 8px;
  cursor: pointer;
}
.pdv-diff-viewed-hide--active {
  color: var(--color-accent);
  border-color: var(--color-accent);
}
.pdv-diff-file-viewed {
  flex-shrink: 0;
  cursor: pointer;
}

.pdv-diff-file {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-sm);
  cursor: pointer;
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  color: var(--color-text);
  width: 100%;
  transition: background var(--transition-fast), border-color var(--transition-fast);
}
.pdv-diff-file:hover {
  background: var(--color-bg-tertiary);
}
.pdv-diff-file--active {
  background: var(--color-accent-soft);
  border-color: var(--color-accent);
}

.pdv-diff-file-top {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  overflow: hidden;
}
.pdv-diff-file-name {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}
.pdv-diff-file-comments {
  font-size: var(--font-size-xs);
  color: var(--color-accent);
  flex-shrink: 0;
}
/* v2.18 — CI annotations count on a file */
.pdv-diff-file-annotations {
  font-size: var(--font-size-xs);
  color: var(--color-warning);
  flex-shrink: 0;
}
.pdv-diff-file-path {
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pdv-diff-viewer {
  flex: 1;
  overflow: auto;
}

/* ─── CI tab ─────────────────────────────────────────────── */
.pdv-checks-body { overflow-y: auto; }
.pdv-checks {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.pdv-checks-stale {
  padding: var(--space-3) var(--space-5);
  background: var(--color-warning-soft);
  border: 1px solid var(--color-warning);
  border-radius: var(--radius-md);
  font-size: var(--font-size-sm);
  color: var(--color-text);
}
.pdv-check {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-size-base);
  transition: border-color var(--transition-fast);
}
.pdv-check:hover {
  border-color: var(--color-border-strong);
}
.pdv-check-icon {
  font-size: var(--font-size-lg);
  flex-shrink: 0;
}
.pdv-check-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: var(--font-weight-medium);
}
.pdv-check-state {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-weight: var(--font-weight-semibold);
}
/* v2.18 — "N annotations" badge */
.pdv-check-annotations {
  flex-shrink: 0;
  padding: 1px var(--space-3);
  background: transparent;
  border: 1px solid var(--color-warning);
  border-radius: var(--radius-full, 999px);
  color: var(--color-warning);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.pdv-check-annotations:hover {
  background: var(--color-warning);
  /* `--color-bg-primary` is not defined by either theme, so this declaration
     was invalid and the colour stayed the base rule's `--color-warning`: on
     hover the badge became orange text on an orange fill, which is unreadable.
     `--color-bg` is the page background this knockout was reaching for, and it
     flips with the theme. */
  color: var(--color-bg);
}

/* ─── Intelligence tab ───────────────────────────────────── */
.pdv-intelligence-body {
  padding: 0;
  overflow: hidden;
  flex: 1;
}

/* ─── Action buttons ─────────────────────────────────────── */
.pdv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-5);
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-semibold);
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-border);
  background: var(--color-bg-tertiary);
  color: var(--color-text);
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast), box-shadow var(--transition-fast), transform var(--transition-fast);
  line-height: var(--line-height-snug);
}
.pdv-btn:hover {
  background: var(--color-bg);
  border-color: var(--color-border-strong);
  color: var(--color-text);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.15);
}
.pdv-btn:active {
  box-shadow: none;
}
.pdv-btn:disabled,
.pdv-btn:disabled:hover {
  cursor: not-allowed;
  opacity: 0.5;
  box-shadow: none;
  transform: none;
  background: var(--color-bg-tertiary);
  border-color: var(--color-border);
  color: var(--color-text-muted);
}

.pdv-btn--sm {
  padding: var(--space-2) var(--space-4);
  font-size: var(--font-size-sm);
}

.pdv-btn--primary {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-accent-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14), 0 0 0 0 var(--color-accent-soft);
}
.pdv-btn--primary:hover {
  background: var(--color-accent-hover);
  border-color: var(--color-accent-hover);
  color: var(--color-accent-text);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.24), 0 0 0 3px var(--color-accent-soft);
}

.pdv-btn--ghost {
  background: transparent;
  border-color: transparent;
  color: var(--color-text-muted);
}
.pdv-btn--ghost:hover {
  background: var(--color-bg-tertiary);
  border-color: var(--color-border);
  color: var(--color-text);
  box-shadow: none;
}

.pdv-btn--accent {
  background: var(--color-success, #22863a);
  border-color: var(--color-success, #22863a);
  color: #fff;
}
.pdv-btn--accent:hover {
  background: var(--color-success-hover, #1a6e2e);
  border-color: var(--color-success-hover, #1a6e2e);
  color: #fff;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.24);
}

.mono {
  font-family: var(--font-mono);
}

@media (prefers-reduced-motion: reduce) {
  .pdv-btn,
  .pdv-stat,
  .pdv-tab {
    transition: none;
  }
  .pdv-btn:hover,
  .pdv-stat:hover {
    transform: none;
  }
  .pdv-spinner {
    animation: none;
  }
}

/* Image overlay transition */
.pdv-fade-enter-active,
.pdv-fade-leave-active {
  transition: opacity 0.2s ease;
}
.pdv-fade-enter-active .pdv-image-overlay-content,
.pdv-fade-leave-active .pdv-image-overlay-content {
  transition: transform 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}
.pdv-fade-enter-from,
.pdv-fade-leave-to {
  opacity: 0;
}
.pdv-fade-enter-from .pdv-image-overlay-content,
.pdv-fade-leave-to .pdv-image-overlay-content {
  transform: scale(0.96);
}

/* Image overlay styling */
.pdv-image-overlay {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  background: rgba(0, 0, 0, 0.85);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
  cursor: zoom-out;
}

.pdv-image-overlay-content {
  width: 90vw;
  height: 90vh;
  object-fit: contain;
  border-radius: var(--radius-md);
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
  cursor: zoom-out;
  user-select: none;
}

.pdv-image-overlay-close {
  position: absolute;
  top: var(--space-6);
  right: var(--space-6);
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 50%;
  width: 40px;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  cursor: pointer;
  transition: background 0.15s, transform 0.15s;
}

.pdv-image-overlay-close:hover {
  background: rgba(255, 255, 255, 0.2);
  transform: scale(1.05);
}

.pdv-image-overlay-close svg {
  width: 20px;
  height: 20px;
}
</style>
