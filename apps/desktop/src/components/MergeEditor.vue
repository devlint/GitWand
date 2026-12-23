<script setup lang="ts">
import { computed, defineAsyncComponent, inject, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { ConflictFile } from "../composables/useGitWand";
import { useResolutionSelection, contentStamp } from "../composables/useResolutionSelection";
import { summarizeTiers, type ConflictHunk } from "@gitwand/core";
import { highlightConflict } from "../utils/diffHighlight";
import { useI18n } from "../composables/useI18n";
import { safeHtml } from "../composables/useSafeHtml";
import { useAIProvider } from "../composables/useAIProvider";
import { useAiHunkQueue, remapHunkIndices } from "../composables/useAiHunkQueue";
import { createHunkHistoryRenderer } from "../composables/useConflictHistory";

import { useHunkExplanation } from "../composables/useHunkExplanation";
import { useResizeObserver } from "../composables/useResizeObserver";
import { useCustomAutomations } from "../composables/useCustomAutomations";
import {
  useResolutionMemory,
  detectPattern,
  applyMemory,
  isGeneralizableStrategy,
  type ResolutionStrategy,
  type ResolutionMemoryEntry,
} from "../composables/useResolutionMemory";
import LlmTracePanel from "./LlmTracePanel.vue";
import TokenMergePanel from "./TokenMergePanel.vue";
import ResolutionPreviewPanel from "./ResolutionPreviewPanel.vue";
import { CREATE_ISSUE_KEY } from "../composables/useCreateIssue";
import { useAcceptedReports } from "../composables/useAcceptedReports";
import { acceptedLabel, reportFor as buildReport, type ProposalKind, type ResolutionReport } from "../utils/resolutionReport";
import { hunkExplanation } from "../utils/hunkExplanation";
import { needsChoice } from "../utils/conflictSettled";
import type { AISuggestion } from "../composables/useAIProvider";
// Async on purpose, and NOT a contradiction of the static-import justification
// above: that one covers thin BaseModal wrappers with no heavy dependencies.
// CodeEditor is the entry point to CodeMirror (~400 KB), and it sits behind a
// `v-if` on a default-null flag, which is verbatim the apps/desktop/CLAUDE.md
// rule. Opening the merge editor must not pay for it; clicking Edit does.
const CodeEditor = defineAsyncComponent(() => import("./CodeEditor.vue"));
import AiSparkle from "./AiSparkle.vue";
// Not lazy-loaded: this is a thin wrapper around BaseModal (already always-eager
// per the P1.2 perf exception list) with no heavy additional deps — same static-import
// treatment as its sibling hunk panels (LlmTracePanel, TokenMergePanel, ResolutionPreviewPanel).
import ResolveAutoSummaryModal from "./ResolveAutoSummaryModal.vue";

const { t, locale } = useI18n();

/** An AI suggestion's explanation: the model's, or the app's own text in the UI language. */
function aiSuggestionText(s: AISuggestion): string {
  return s.explanationKey ? t(s.explanationKey) : s.explanation;
}
const { isAvailable: aiAvailable } = useAIProvider();
const { isGenerating: aiExplainLoading, explain: aiExplain } = useHunkExplanation();
const { findMatchingRule, executeRule } = useCustomAutomations();
const { findMemory, saveMemory, markUsed, detectPattern: _dp, applyMemory: _am } = useResolutionMemory();

const props = withDefaults(
  defineProps<{
    file: ConflictFile;
    /** Repo root, needed by custom automations and memory apply */
    cwd?: string;
    /** false: a manual choice never offers to remember itself (no toast, nothing saved). */
    memoryOffer?: boolean;
  }>(),
  { memoryOffer: true },
);

type ManualChoice = "ours" | "theirs" | "both" | "both-theirs-first";

const emit = defineEmits<{
  resolve: [path: string];
  resolveHunk: [path: string, hunkIndex: number, choice: ManualChoice];
  resolveHunkCustom: [path: string, hunkIndex: number, content: string];
  resolveFileBulk: [path: string, choice: "ours" | "theirs" | "both"];
  applyFileMemory: [path: string, entry: ResolutionMemoryEntry];
  /** Custom automation ran and committed; parent should refresh status */
  automationDone: [commitHash: string];
  resolveTreeConflict: [path: string, choice: "ours" | "theirs" | "delete"];
  reconstructConflict: [path: string];
  keepWorkingTree: [path: string];
  /** Conflicted file GitWand cannot decode: hand it to the user's own editor. */
  openExternally: [path: string];
}>();

// ─── Inline Edit State ──────────────────────────────────
const editingHunkIndex = ref<number | null>(null);
const editContent = ref("");
/** The text the box opened with: both sides, or the AI's. */
const editStart = ref("");
defineExpose({
  editing: computed(() => editingHunkIndex.value !== null),
  typed: computed(() => editingHunkIndex.value !== null && editContent.value !== editStart.value),
});

/**
 * How the open edit box was filled. The label above the box and the
 * explanation banner under it used to key on the queue's state instead, so a
 * plain Custom edit on a hunk that happened to carry a staged suggestion was
 * labelled "AI suggestion" while holding `startEditing`'s mechanical
 * ours-plus-theirs concatenation, with the model's explanation beneath it.
 * Provenance is a property of the opening, not of the queue.
 */
const editSource = ref<"custom" | "ai" | null>(null);

function startEditing(hunkIndex: number, hunk: ConflictHunk) {
  editContent.value = editStart.value = [...hunk.oursLines, ...hunk.theirsLines].join("\n");
  editSource.value = "custom";
  editingHunkIndex.value = hunkIndex;
}

function cancelEditing() {
  editingHunkIndex.value = null;
  editContent.value = "";
  editSource.value = null;
}

function validateEditing(hunkIndex: number) {
  resolveHunkCustomWithMemory(props.file.path, hunkIndex, editContent.value);
  editingHunkIndex.value = null;
  editContent.value = "";
  editSource.value = null;
}

// ─── AI Suggestion ─────────────────────────────────────
// v3.11.1 — one history renderer per conflict snapshot. It is rebuilt whenever
// `props.file.content` changes: after each applied hunk as well as on the next
// rebase step or a re-load. The settings are re-read on every request anyway.
const historyRenderer = computed(() => {
  void props.file.content;
  return props.cwd ? createHunkHistoryRenderer(props.cwd) : null;
});
const aiQueue = useAiHunkQueue(
  () => props.file.path,
  (hunk) => historyRenderer.value?.(props.file.path, hunk) ?? Promise.resolve(undefined),
);
// The reset of this state lives in the consolidated per-file watcher further
// down, which also keys on the hunk array's identity: resolving one conflict
// renumbers every later one under the same path, and per-hunk AI state that
// survives that renumbering is attributed to the wrong hunk.
//
// `consumedHunkIndex` is what lets that watcher renumber instead of reset in
// the one case where the renumbering is knowable: a single-hunk resolution
// this component asked for. Every such emit records the index it consumed
// here, and the watcher reads it once, on the re-parse that emit causes. An
// undo, a redo or a file-wide resolve records nothing, so those still drop
// the lot, which is safe by construction.
let consumedHunkIndex: number | null = null;

/**
 * A resolution of hunk `idx` is being sent. `acceptedReport` is the report of
 * the proposal being accepted, `null` for any other resolution (so a refused
 * accept is never later credited to a different resolution of that hunk).
 */
function consume(idx: number, acceptedReport: ResolutionReport | null = null) {
  consumedHunkIndex = idx;
  accepted.resolving(idx, acceptedReport);
}

/**
 * A whole-file write (Resolve auto, a file-level choice, a memory rule): no
 * single hunk is consumed, and an earlier single-hunk write that never came
 * back (refused) must not be credited to this one's reparse.
 */
function consumeWholeFile() {
  consumedHunkIndex = null;
  accepted.landed(null);
}

/**
 * Open a hunk's already-staged suggestion for review. Reads the stored
 * answer, so it costs nothing: a suggestion that has been paid for is opened,
 * never re-requested.
 */
function openAISuggestion(hunkIndex: number): void {
  const suggestion = aiQueue.suggestionFor(hunkIndex);
  if (!suggestion) return;
  editContent.value = editStart.value = suggestion.resolvedContent;
  editSource.value = "ai";
  editingHunkIndex.value = hunkIndex;
}

async function requestAISuggestion(hunkIndex: number, hunk: ConflictHunk) {
  const state = aiQueue.stateFor(hunkIndex);
  if (state === "queued" || state === "loading") return;

  // An answer is already staged for this hunk, typically by a batch: show it
  // instead of buying a second one. Asking the model again is an explicit
  // retry, which lives on the error banner where it belongs.
  if (state === "ready") {
    openAISuggestion(hunkIndex);
    return;
  }

  await aiQueue.request(hunkIndex, hunk);

  // Single-hunk behaviour is unchanged: the editor opens pre-filled so the
  // user reviews before confirming. The batch deliberately does NOT do this,
  // since only one hunk can be open at a time; it stages instead, and the
  // row's staged banner is how those answers are reached.
  if (aiQueue.stateFor(hunkIndex) === "ready") openAISuggestion(hunkIndex);
}

/** Ask the model again for a hunk whose call failed. */
async function retryAISuggestion(hunkIndex: number, hunk: ConflictHunk) {
  if (aiBusy(hunkIndex)) return;
  // Clears the error entry, so the request below is not short-circuited by a
  // stale `ready`/`error` state.
  aiQueue.dismiss(hunkIndex);
  await requestAISuggestion(hunkIndex, hunk);
}

function aiBusy(hunkIndex: number): boolean {
  const s = aiQueue.stateFor(hunkIndex);
  return s === "queued" || s === "loading";
}

/**
 * Guards every action in a hunk's row while its own AI suggestion is in
 * flight, not just the AI button itself: without this, accepting a hunk
 * mid-flight would let `requestAISuggestion`'s answer land on a hunk the
 * user already resolved and reopen its editor on finished work.
 */
function onRowAction(hunkIndex: number, fn: () => void): void {
  if (aiBusy(hunkIndex)) return;
  fn();
}

function dismissAISuggestion(hunkIndex: number) {
  aiQueue.dismiss(hunkIndex);
}

// ─── AI Explanation (Phase 1.3.2) ───────────────────────
const hunkExplanations = ref<Record<number, string>>({});
const explanationHunkIndex = ref<number | null>(null);
const explanationError = ref<string | null>(null);

async function requestHunkExplanation(hunkIndex: number, hunk: ConflictHunk) {
  explanationError.value = null;
  // Toggle off if already open for this hunk
  if (explanationHunkIndex.value === hunkIndex && hunkExplanations.value[hunkIndex]) {
    explanationHunkIndex.value = null;
    return;
  }
  explanationHunkIndex.value = hunkIndex;
  try {
    const text = await aiExplain(hunk, {
      locale: locale.value,
      filePath: props.file.path,
    });
    hunkExplanations.value = { ...hunkExplanations.value, [hunkIndex]: text };
  } catch (err: any) {
    explanationError.value = err?.message ?? String(err);
  }
}

function dismissExplanation() {
  explanationHunkIndex.value = null;
  explanationError.value = null;
}

// ─── Custom Automation banner ───────────────────────────
const matchingRule = computed(() => findMatchingRule(props.file.path));
const automationRunning = ref(false);
const automationOutput = ref<string | null>(null);
const automationError = ref<string | null>(null);

async function runAutomation() {
  if (!matchingRule.value || !props.cwd) return;
  automationRunning.value = true;
  automationOutput.value = null;
  automationError.value = null;
  try {
    const result = await executeRule(props.cwd, matchingRule.value, props.file.path);
    automationOutput.value = result.output;
    if (result.commitHash) {
      emit("automationDone", result.commitHash);
    }
  } catch (err: any) {
    automationError.value = err?.message ?? String(err);
  } finally {
    automationRunning.value = false;
  }
}

function dismissAutomation() {
  automationOutput.value = null;
  automationError.value = null;
}

// ─── Resolution Memory ──────────────────────────────────
/** After a manual choice, offer to remember it for this file. */
const memoryOfferHunkIndex = ref<number | null>(null);
const memoryOfferStrategy = ref<ResolutionStrategy | null>(null);
const memoryOfferContent = ref<string | null>(null);

/** The stored memory for the current file, if any. */
const fileMemory = computed(() => findMemory(props.file.path));

function offerMemory(hunkIndex: number, strategy: ResolutionStrategy, resolvedContent: string | null = null) {
  if (!props.memoryOffer) return;
  memoryOfferHunkIndex.value = hunkIndex;
  memoryOfferStrategy.value = strategy;
  memoryOfferContent.value = resolvedContent;
}

function acceptMemoryOffer() {
  if (!memoryOfferStrategy.value) return;
  const label = `${memoryOfferStrategy.value} — ${props.file.path.split("/").pop()}`;
  saveMemory(props.file.path, memoryOfferStrategy.value, label, memoryOfferContent.value);
  dismissMemoryOffer();
}

function dismissMemoryOffer() {
  memoryOfferHunkIndex.value = null;
  memoryOfferStrategy.value = null;
  memoryOfferContent.value = null;
}

function applyFileMemory(hunkIndex: number, hunk: ConflictHunk) {
  if (!fileMemory.value) return;
  const resolved = applyMemory(fileMemory.value, hunk);
  if (resolved !== null) {
    markUsed(fileMemory.value.id);
    consume(hunkIndex);
    emit("resolveHunkCustom", props.file.path, hunkIndex, resolved);
  }
}

/** Auto-detect learnable pattern when both sides share the same shape. */
function autoDetectPattern(hunk: ConflictHunk): ResolutionStrategy | null {
  const o = hunk.oursLines.join("\n");
  const th = hunk.theirsLines.join("\n");
  return detectPattern(o, th);
}

// ─── Override resolveHunk to capture memory offer ───────
function resolveHunkWithMemory(path: string, hunkIndex: number, choice: ManualChoice) {
  consume(hunkIndex);
  emit("resolveHunk", path, hunkIndex, choice);
  const strategy: ResolutionStrategy = choice === "ours" ? "ours"
    : choice === "theirs" ? "theirs"
    : "both";
  // Surface a "remember this?" toast after a brief delay so it doesn't clash with animations
  setTimeout(() => offerMemory(hunkIndex, strategy), 200);
}

function resolveHunkCustomWithMemory(path: string, hunkIndex: number, content: string) {
  consume(hunkIndex);
  emit("resolveHunkCustom", path, hunkIndex, content);
  // For custom edits, try to detect an auto-learnable pattern
  const hunk = hunks.value[hunkIndex];
  if (hunk) {
    const autoStrategy = autoDetectPattern(hunk);
    const strategy: ResolutionStrategy = autoStrategy ?? "custom";
    setTimeout(() => offerMemory(hunkIndex, strategy, content), 200);
  }
}

// ─── v2.5 — LLM trace UX state ─────────────────────────
//
// `llm_proposed` hunks come back from the core with an audit trail
// (`hunk.trace.llmTrace`). The user can:
//   - accept (default) → resolution applies through the normal auto-resolve
//     path, the panel just locks in visually
//   - reject → this specific hunk is downgraded to "needs manual handling",
//     even though the rest of the file's `llm_proposed` hunks stay accepted
//
// We track rejection client-side (per file path) because the core has
// already produced the resolution — we don't want to re-run it. The set
// is reset when the active file changes.
// v3.11 — one store for every kind of "do not apply this hunk". It used to be
// three independent refs, and `rejectedPreviewHunks` was read only by the
// `v-if` that hid its own panel: rejecting a resolution hid the panel and then
// applied the resolution anyway. Sharing one store with the code that actually
// writes is what stops that from happening again.
const selection = useResolutionSelection();

/** Fingerprint of the content the hunk indices were computed against. */
const fileStamp = computed(() => contentStamp(props.file.content));

/** Is this hunk excluded from the apply, whatever route excluded it? */
function isHunkExcluded(hunkIndex: number): boolean {
  return selection.isExcluded(props.file.path, hunkIndex, fileStamp.value);
}

/** Exclude one hunk from the apply (idempotent). */
function excludeHunk(hunkIndex: number): void {
  selection.setExcluded(props.file.path, hunkIndex, true, fileStamp.value);
}

/**
 * `file.result.stats.autoResolved` counts every hunk the core marked as
 * auto-resolvable, including `llm_proposed` ones. If the user rejected
 * some, we should not light up the "Resolve auto" button on their
 * behalf. Subtract rejections so the count reflects what *would*
 * actually be applied.
 */
const canResolve = computed(
  () => appliedResolutions.value.length > 0,
);

const hunks = computed(() => props.file.result.hunks);
const resolutions = computed(() => props.file.result.resolutions);

// v3.4 — "recoverable-before-model" tier summary for this file. Hidden when
// residual is 0 (every hunk was trivially resolved — nothing to measure).
const tierSummary = computed(() => summarizeTiers(props.file.result.stats.byType));

const treeExplanation = computed(() => {
  const tr = props.file.tree;
  if (!tr) return "";
  if (tr.hasOurs && !tr.hasTheirs) return t("merge.treeModifiedOursDeletedTheirs");
  if (!tr.hasOurs && tr.hasTheirs) return t("merge.treeDeletedOursModifiedTheirs");
  // Neither side present → both-deleted. Tree conflicts always have ≥1 side
  // missing (add/add carries markers and flows through the content path), so
  // there is no "added on both sides" case to handle here.
  return t("merge.treeBothDeleted");
});

/** How many of this file's hunks the saved rule can actually resolve. */
const memoryApplicableCount = computed(() => {
  const mem = fileMemory.value;
  if (!mem) return 0;
  // A "custom" rule is one verbatim blob bound to a single hunk; never offer to
  // stamp it across the whole file (would corrupt every other conflict).
  if (!isGeneralizableStrategy(mem.strategy)) return 0;
  return hunks.value.reduce(
    (n, h) => (applyMemory(mem, h) !== null ? n + 1 : n),
    0,
  );
});

/** Apply the saved rule to every hunk in the file (one click). */
function applyMemoryToWholeFile() {
  if (!fileMemory.value) return;
  consumeWholeFile();
  emit("applyFileMemory", props.file.path, fileMemory.value);
  markUsed(fileMemory.value.id);
}

// ─── File-level bulk resolution ─────────────────────────
/** True when the core flagged any hunk as a generated (build) file. */
const isGeneratedFileLocal = computed(() =>
  hunks.value.some((h) => h.type === "generated_file"),
);

function bulkResolve(choice: "ours" | "theirs" | "both") {
  consumeWholeFile();
  emit("resolveFileBulk", props.file.path, choice);
}

// ─── Bulk AI resolution (issue #196) ────────────────────
// Staged, not applied: unlike `bulkResolve` above this never emits
// `resolveFileBulk` or touches merged content. Suggestions land in the same
// per-hunk queue the single-hunk AI button uses, and the user still confirms
// each one.
/**
 * The hunks the RUNNING "Resolve all with AI" batch queued. The queue itself
 * is file-wide and is also driven by each hunk's own AI action, so the bulk
 * bar has to track its own membership: without it, a single per-hunk
 * request makes this button think a batch is running (and, since its click
 * handler cancels while running, would silently cancel a request the user
 * never associated with a batch).
 *
 * Emptied the moment the batch ends, cancel included. Membership that
 * outlived its batch caused exactly the bug it was meant to prevent: a later
 * per-hunk request on a hunk that happened to be in the last batch re-armed
 * the cancel, which then killed that unrelated request.
 */
const aiBatchIndices = ref<Set<number>>(new Set());

/**
 * What the last finished batch achieved, snapshotted as it ends. The summary
 * used to read it off `aiBatchIndices` afterwards, which is why that set had
 * to stay populated past the end of its own batch.
 */
const aiBatchCounts = ref<{ ready: number; error: number } | null>(null);

/**
 * Distinguishes batches, so a cancelled batch's awaiter cannot clear the
 * membership of the batch the user started right after it.
 */
let aiBatchRun = 0;

/** Snapshot the outcome, then let the membership die with its batch. */
function finishAiBatch(): void {
  let ready = 0;
  let error = 0;
  for (const i of aiBatchIndices.value) {
    const s = aiQueue.stateFor(i);
    if (s === "ready") ready += 1;
    else if (s === "error") error += 1;
  }
  aiBatchCounts.value = { ready, error };
  aiBatchIndices.value = new Set();
}

/**
 * Hunks that still need a human: everything the engine did not already
 * resolve, minus what already carries a staged answer. The `autoResolved`
 * test is the same signal `showResolutionPreviewFor` uses to hide those
 * hunks' action rows, so the batch cannot pay for a hunk whose AI action the
 * user could not even click.
 */
async function resolveAllWithAi() {
  const items = hunks.value
    .map((hunk, index) => ({ index, hunk }))
    .filter(({ index }) => !resolutions.value[index]?.autoResolved)
    .filter(({ index }) => aiQueue.stateFor(index) !== "ready");
  if (items.length === 0) return;

  const run = (aiBatchRun += 1);
  aiBatchCounts.value = null;
  aiBatchIndices.value = new Set(items.map((i) => i.index));
  await aiQueue.requestAll(items);
  if (run !== aiBatchRun) return;
  finishAiBatch();
}

/** Bulk Cancel: ends the batch here rather than leaving its membership behind. */
function cancelAiBatch(): void {
  aiBatchRun += 1;
  aiQueue.cancelAll();
  finishAiBatch();
}

/** True only while a hunk that THIS batch queued is still queued/loading. */
const aiBatchRunning = computed(() =>
  [...aiBatchIndices.value].some((i) => {
    const s = aiQueue.stateFor(i);
    return s === "queued" || s === "loading";
  }),
);

// Tracks what this batch actually queued, not every hunk in the file:
// `requestAll` skips hunks that already have an answer, so dividing by the
// file's full hunk count would read e.g. "8 of 12" forever on a second run.
const aiBatchProgress = computed(() => {
  const total = aiBatchIndices.value.size;
  const left = [...aiBatchIndices.value].filter((i) => {
    const s = aiQueue.stateFor(i);
    return s === "queued" || s === "loading";
  }).length;
  return t("merge.bulkAiProgress", String(total - left), String(total));
});

/** Shown once a batch has finished and at least one of its hunks failed. */
const aiBatchSummary = computed(() => {
  const counts = aiBatchCounts.value;
  if (!counts || counts.error === 0) return "";
  return t("merge.bulkAiSummary", String(counts.ready), String(counts.error));
});

/** Does a given hunk carry an `llm_proposed` decision with a trace? */
function hasLlmTrace(hunk: ConflictHunk): boolean {
  return (
    hunk.type === "llm_proposed" &&
    hunk.trace?.llmTrace != null
  );
}

/**
 * Should we show the LLM panel for this hunk? Hidden after rejection so
 * the user falls back to the 3-way diff (already rendered below).
 */
function showLlmPanelFor(hunkIndex: number, hunk: ConflictHunk): boolean {
  if (!hasLlmTrace(hunk)) return false;
  if (isHunkExcluded(hunkIndex)) return false;
  return true;
}

/** Visual badge — `true` once the user clicked Accept. UX-only, no state mutation. */
const acceptedLlmHunks = ref<Set<number>>(new Set());

function onLlmAccept(hunkId: string | number) {
  const idx = Number(hunkId);
  if (!Number.isFinite(idx)) return;
  acceptedLlmHunks.value = new Set([...acceptedLlmHunks.value, idx]);
}

function onLlmReject(hunkId: string | number) {
  const idx = Number(hunkId);
  if (!Number.isFinite(idx)) return;
  excludeHunk(idx);
  // Drop a previously-recorded accept so the UX badge doesn't lie.
  if (acceptedLlmHunks.value.has(idx)) {
    const a = new Set(acceptedLlmHunks.value);
    a.delete(idx);
    acceptedLlmHunks.value = a;
  }
}

// ─── v3.4 — token_level_merge proposal panel ────────────
// Unlike llm_proposed, the core NEVER pre-computes resolvedLines for this
// type (see resolver/assemble.ts) — accepting emits resolveHunkCustom with
// the proposed mergedLines, going through the exact same pathway as a
// manual edit or an AI suggestion. Rejecting just hides the panel — the
// hunk falls back to the normal 3-way manual view already rendered below.
const rejectedTokenMergeHunks = ref<Set<number>>(new Set());

function onTokenMergeAccept(hunkIndex: number) {
  const hunk = hunks.value[hunkIndex];
  const proposal = hunk?.trace.tokenMergeTrace;
  if (!proposal) return;
  consume(hunkIndex, createIssue ? reportFor("token", hunkIndex) : null);
  emit("resolveHunkCustom", props.file.path, hunkIndex, proposal.mergedLines.join("\n"));
}

function onTokenMergeReject(hunkIndex: number) {
  const next = new Set(rejectedTokenMergeHunks.value);
  next.add(hunkIndex);
  rejectedTokenMergeHunks.value = next;
}

function showTokenMergePanelFor(hunkIndex: number, hunk: ConflictHunk): boolean {
  if (hunk.type !== "token_level_merge") return false;
  if (!hunk.trace.tokenMergeTrace) return false;
  return !rejectedTokenMergeHunks.value.has(hunkIndex);
}

// ─── "Report" a resolution (#301 part 3) ─────────────────
// The issue form (App.vue provides it); without it, no Report button.
const createIssue = inject(CREATE_ISSUE_KEY, null);
// Only when a report could actually be sent (see `reportAvailable`).
const canReport = computed(() => !!createIssue && createIssue.reportAvailable.value);

/** What a report needs about hunk `idx`, as the panel shows it. */
function reportFor(kind: ProposalKind, idx: number): ResolutionReport | null {
  const hunk = hunks.value[idx];
  return hunk ? buildReport(kind, props.file.path, hunk, resolutions.value[idx]) : null;
}

function sendReport(r: ResolutionReport | null) {
  if (r && createIssue) void createIssue.openFromResolution(r);
}

function onReport(kind: ProposalKind, hunkId: string | number) {
  sendReport(reportFor(kind, Number(hunkId)));
}

// Accepted engine / token-level proposals stay reportable after their write
// (the hunk and its panel are gone after the reparse): see useAcceptedReports.
const accepted = useAcceptedReports();
const acceptedReports = accepted.list;


// Another file, or the same path in another repository.
watch([() => props.file.path, () => props.cwd], () => accepted.clear());

// ─── Generic resolution preview (non_overlapping, one_side_change, …) ───
// Unlike llm_proposed/token_level_merge, these types are already pre-resolved
// by the core (autoResolved: true) — accepting applies the SAME resolvedLines
// the "Résoudre auto" button would, via resolveHunkCustom. This replaces the
// classic action bar's "Accepter les deux" for these hunks, which previously
// did a raw ours+theirs concatenation instead of the engine's real merge.
function onPreviewAccept(hunkIndex: number) {
  const resolution = resolutions.value[hunkIndex];
  if (!resolution?.resolvedLines) return;
  consume(hunkIndex, createIssue ? reportFor("engine", hunkIndex) : null);
  emit("resolveHunkCustom", props.file.path, hunkIndex, resolution.resolvedLines.join("\n"));
}

function onPreviewReject(hunkIndex: number) {
  // Records the refusal where the apply path can see it, not merely where the
  // panel's own `v-if` can. That gap was the bug.
  excludeHunk(hunkIndex);
}

function showResolutionPreviewFor(hunkIndex: number, hunk: ConflictHunk): boolean {
  if (hunk.type === "llm_proposed" || hunk.type === "token_level_merge") return false;
  if (!resolutions.value[hunkIndex]?.autoResolved) return false;
  if (!resolutions.value[hunkIndex]?.resolvedLines) return false;
  return !isHunkExcluded(hunkIndex);
}

// ─── Reset per-file UI-only state on file change ────────
// Consolidated from 3 separate watch(() => props.file.path, ...) blocks that
// each reset one slice of this UI-only state (inline edit, LLM panel,
// token-merge/preview panels). Splitting them made it easy to add a new ref
// and forget to wire it into a reset — that's exactly what happened when
// rejectedTokenMergeHunks/rejectedPreviewHunks landed, and again when the AI
// queue arrived with a path-only reset of its own. One watcher, one place to
// extend.
//
// The hunk array's identity is watched alongside the path, and it is the half
// that matters most: every ref here is keyed by hunk index, resolving one
// conflict renumbers every later one, and the parent hands back a re-parsed
// `result` under the SAME path. A path-only watcher never fires on that, so
// index 2's AI suggestion, explanation and panel state would silently become
// index 1's.
watch(
  [() => props.file.path, () => props.file.result.hunks],
  ([nextPath, nextHunks], [prevPath, prevHunks]) => {
    editingHunkIndex.value = null;
    editContent.value = "";
    editSource.value = null;
    acceptedLlmHunks.value = new Set();
    rejectedTokenMergeHunks.value = new Set();

    // Read once, whatever happens next: a recorded index that its own
    // re-parse never arrived for (the store refuses a resolution whose
    // content moved under it) must not be believed by some later re-parse.
    const consumed = consumedHunkIndex;
    consumedHunkIndex = null;

    // Renumber only when the shape of the change is known: the same file, one
    // conflict fewer, and the index of the one that went. Anything else (an
    // undo, a redo, a file-wide resolve, a reload) could have moved any hunk,
    // so it falls back to dropping everything, which is what this watcher
    // always did. The AI queue keeps its settled answers across a renumber,
    // so the user does not pay twice for hunks they have not touched; the
    // batch's membership is index-keyed too and is renumbered by the same
    // function, or it would start describing the wrong hunks.
    const renumber =
      consumed !== null
      && nextPath === prevPath
      && nextHunks.length === prevHunks.length - 1;
    // An accepted proposal is listed only when its own write is what landed.
    accepted.landed(renumber ? consumed : null);
    // More conflicts than before in the same file (an undo, a reload): the
    // accepted resolutions may be undone, so they are no longer listed.
    if (nextPath === prevPath && nextHunks.length > prevHunks.length) accepted.clear();
    if (renumber) {
      aiQueue.remapAfterApply([consumed]);
      aiBatchIndices.value = new Set(
        remapHunkIndices(aiBatchIndices.value, [consumed]).values(),
      );
      return;
    }

    aiQueue.reset();
    aiBatchRun += 1;
    aiBatchIndices.value = new Set();
    aiBatchCounts.value = null;
    // The opt-out set is deliberately NOT cleared here. It is keyed by path
    // and guarded by a content stamp, so tabbing between two conflicted files
    // and back keeps the user's choices instead of silently discarding them.
    // It is cleared when the repository changes (App.vue).
  },
);

// ─── "Résoudre auto" summary confirmation ───────────────
const showResolveAutoSummary = ref(false);

/**
 * The resolutions that would actually be written right now: everything the
 * engine auto-resolved, minus what the confidence bar holds back, minus what
 * the user ticked off. This is the single source the summary modal, the
 * "Resolve auto" button's enabled state and its count all read, so they cannot
 * disagree with each other or with what the apply does.
 */
const appliedResolutions = computed(() =>
  resolutions.value
    .map((r, hunkIndex) => ({
      hunkIndex,
      resolvedLines: r.resolvedLines,
      score: r.hunk?.confidence?.score ?? 0,
      label: r.hunk?.confidence?.label ?? "low",
    }))
    .filter((r, i) =>
      selection.shouldApply(props.file.path, i, resolutions.value[i] as never, fileStamp.value),
    ) as Array<{ hunkIndex: number; resolvedLines: string[]; score: number; label: string }>,
);

/** Everything the engine offered, annotated with whether it is currently on. */
const autoResolutionsSummary = computed(() =>
  resolutions.value
    .map((r, hunkIndex) => ({
      hunkIndex,
      resolvedLines: r.resolvedLines,
      score: r.hunk?.confidence?.score ?? 0,
      label: String(r.hunk?.confidence?.label ?? "low"),
      excluded: !selection.shouldApply(
        props.file.path,
        hunkIndex,
        r as never,
        fileStamp.value,
      ),
    }))
    .filter((r) => r.resolvedLines !== null) as Array<{
      hunkIndex: number;
      resolvedLines: string[];
      score: number;
      label: string;
      excluded: boolean;
    }>,
);

/** Toggle one row from the summary modal. */
function toggleSummaryRow(hunkIndex: number) {
  selection.toggle(props.file.path, hunkIndex, fileStamp.value);
}

function confirmResolveAuto() {
  showResolveAutoSummary.value = false;
  consumeWholeFile();
  emit("resolve", props.file.path);
}

/** Parse file content into displayable segments (code + conflict hunks). */
interface Segment {
  type: "code" | "conflict";
  lines: string[];
  /** 1-based line number of the first line in the raw file */
  startLine: number;
  hunkIndex?: number;
  /** 1-based line number of the first "ours" line (conflict only) */
  oursStart?: number;
  /** 1-based line number of the first "base" line (diff3 only) */
  baseStart?: number | null;
  /** 1-based line number of the first "theirs" line (conflict only) */
  theirsStart?: number;
}

const segments = computed<Segment[]>(() => {
  const content = props.file.content;
  const lines = content.split("\n");
  const result: Segment[] = [];
  let current: string[] = [];
  let currentStart = 1;
  let inConflict = false;
  let hunkIdx = 0;
  let conflictLines: string[] = [];
  let conflictStart = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (line.startsWith("<<<<<<<")) {
      if (current.length > 0) {
        result.push({ type: "code", lines: [...current], startLine: currentStart });
        current = [];
      }
      inConflict = true;
      conflictLines = [line];
      conflictStart = lineNo;
    } else if (line.startsWith(">>>>>>>") && inConflict) {
      conflictLines.push(line);
      const hunk = hunks.value[hunkIdx];
      const oursLen = hunk?.oursLines.length ?? 0;
      const baseLen = hunk?.baseLines.length ?? 0;
      const hasBase = baseLen > 0;
      // Layout inside the conflict block:
      //   <<<<<<< (conflictStart)
      //   ...ours lines...          → oursStart
      //   ||||||| (diff3 only)
      //   ...base lines...          → baseStart
      //   =======
      //   ...theirs lines...        → theirsStart
      //   >>>>>>>
      const oursStart = conflictStart + 1;
      const baseStart = hasBase ? oursStart + oursLen + 1 : null;
      const theirsStart = hasBase
        ? (baseStart as number) + baseLen + 1
        : oursStart + oursLen + 1;
      result.push({
        type: "conflict",
        lines: [...conflictLines],
        hunkIndex: hunkIdx,
        startLine: conflictStart,
        oursStart,
        baseStart,
        theirsStart,
      });
      hunkIdx++;
      conflictLines = [];
      inConflict = false;
      currentStart = lineNo + 1;
    } else if (inConflict) {
      conflictLines.push(line);
    } else {
      if (current.length === 0) currentStart = lineNo;
      current.push(line);
    }
  }

  if (current.length > 0) {
    result.push({ type: "code", lines: current, startLine: currentStart });
  }

  return result;
});

function hunkForSegment(seg: Segment): ConflictHunk | undefined {
  if (seg.hunkIndex == null) return undefined;
  return hunks.value[seg.hunkIndex];
}

function isAutoResolvable(hunk: ConflictHunk): boolean {
  return hunk.type !== "complex" && hunk.type !== "token_level_merge" && hunk.confidence.label !== "low";
}

/**
 * Compute a recommendation for a hunk, if possible.
 * Returns the recommended choice or null if no clear recommendation.
 */
function recommendation(hunk: ConflictHunk): ManualChoice | null {
  // one_side_change: only one side modified → take the modified side
  if (hunk.type === "one_side_change") {
    // If ours == base, theirs has the change
    const oursMatchBase =
      hunk.oursLines.join("\n") === hunk.baseLines.join("\n");
    const theirsMatchBase =
      hunk.theirsLines.join("\n") === hunk.baseLines.join("\n");
    if (oursMatchBase && !theirsMatchBase) return "theirs";
    if (theirsMatchBase && !oursMatchBase) return "ours";
  }
  // same_change: both sides did the same thing → either is fine
  if (hunk.type === "same_change") return "ours";
  // whitespace_only: pick theirs (incoming) by convention
  if (hunk.type === "whitespace_only") return "theirs";
  // delete_no_change: one side deleted, other untouched → accept the deletion
  if (hunk.type === "delete_no_change") {
    if (hunk.oursLines.length === 0) return "ours";
    if (hunk.theirsLines.length === 0) return "theirs";
  }
  // non_overlapping: both added at different places → keep both
  if (hunk.type === "non_overlapping") return "both";
  return null;
}

function isRecommended(hunk: ConflictHunk, choice: ManualChoice): boolean {
  return recommendation(hunk) === choice;
}

/** Pre-computed highlighted HTML for each hunk, keyed by hunkIndex. */
const highlightedHunks = computed(() => {
  const map = new Map<number, ReturnType<typeof highlightConflict>>();
  for (let i = 0; i < hunks.value.length; i++) {
    const h = hunks.value[i];
    map.set(i, highlightConflict(h.oursLines, h.baseLines, h.theirsLines));
  }
  return map;
});

/** Per-line highlighted HTML array, used to pair each line with its line number. */
function highlightedLines(hunkIndex: number, panel: "ours" | "base" | "theirs"): string[] {
  const hl = highlightedHunks.value.get(hunkIndex);
  if (!hl) return [];
  return hl[panel].lines;
}

// ─── Minimap ───────────────────────────────────────────
const contentEl = ref<HTMLElement | null>(null);
const minimapCanvas = ref<HTMLCanvasElement | null>(null);
const MINIMAP_WIDTH = 48;

type MinimapLineKind = "code" | "conflict-auto" | "conflict-manual" | "conflict-proposed";

/** Flattened list of line kinds for minimap rendering, one entry per raw line. */
const allLineKinds = computed<MinimapLineKind[]>(() => {
  const kinds: MinimapLineKind[] = [];
  for (const seg of segments.value) {
    if (seg.type === "code") {
      for (let i = 0; i < seg.lines.length; i++) kinds.push("code");
    } else {
      const hunk = seg.hunkIndex != null ? hunks.value[seg.hunkIndex] : undefined;
      const kind: MinimapLineKind =
        hunk && hunk.type === "token_level_merge" ? "conflict-proposed"
        : hunk && isAutoResolvable(hunk) ? "conflict-auto"
        : "conflict-manual";
      for (let i = 0; i < seg.lines.length; i++) kinds.push(kind);
    }
  }
  return kinds;
});

function drawMinimap() {
  const canvas = minimapCanvas.value;
  if (!canvas) return;
  const kinds = allLineKinds.value;
  if (kinds.length === 0) return;

  const dpr = window.devicePixelRatio || 1;
  const containerHeight = canvas.parentElement?.clientHeight ?? 300;
  canvas.width = MINIMAP_WIDTH * dpr;
  canvas.height = containerHeight * dpr;
  canvas.style.width = `${MINIMAP_WIDTH}px`;
  canvas.style.height = `${containerHeight}px`;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, MINIMAP_WIDTH, containerHeight);

  const lineH = Math.max(1, containerHeight / kinds.length);

  for (let i = 0; i < kinds.length; i++) {
    const k = kinds[i];
    if (k === "code") continue; // skip for a cleaner look
    ctx.fillStyle =
      k === "conflict-auto" ? "rgba(34, 197, 94, 0.6)" // green — auto-resolvable
      : k === "conflict-proposed" ? "rgba(217, 119, 6, 0.6)" // amber — proposed, awaiting confirmation
      : "rgba(239, 68, 68, 0.6)"; // red — needs manual attention
    ctx.fillRect(0, i * lineH, MINIMAP_WIDTH, Math.max(lineH, 2));
  }

  // Viewport indicator
  const contentArea = contentEl.value;
  if (contentArea && contentArea.scrollHeight > 0) {
    const ratio = contentArea.scrollTop / contentArea.scrollHeight;
    const visibleRatio = contentArea.clientHeight / contentArea.scrollHeight;
    const vpY = ratio * containerHeight;
    const vpH = Math.max(visibleRatio * containerHeight, 10);
    ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
    ctx.fillRect(0, vpY, MINIMAP_WIDTH, vpH);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, vpY + 0.5, MINIMAP_WIDTH - 1, vpH - 1);
  }
}

let minimapCleanup: (() => void) | null = null;
onUnmounted(() => minimapCleanup?.());

function onMinimapMouseDown(e: MouseEvent) {
  const canvas = minimapCanvas.value;
  const contentArea = contentEl.value;
  if (!canvas || !contentArea) return;

  const scroll = (clientY: number) => {
    const rect = canvas.getBoundingClientRect();
    const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
    const ratio = y / rect.height;
    contentArea.scrollTop = ratio * contentArea.scrollHeight - contentArea.clientHeight / 2;
  };

  scroll(e.clientY);

  const onMouseMove = (moveEvent: MouseEvent) => {
    scroll(moveEvent.clientY);
  };

  const onMouseUp = () => {
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", onMouseUp);
    minimapCleanup = null;
  };

  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", onMouseUp);
  minimapCleanup = onMouseUp;
}

function onContentScroll() {
  drawMinimap();
}

watch(allLineKinds, () => nextTick(drawMinimap));
watch(
  () => props.file.path,
  () => nextTick(drawMinimap),
);

onMounted(() => {
  nextTick(drawMinimap);
});

// `contentEl` lives behind `v-if="!file.tree && !file.markerless"`, so it's
// absent from the DOM at mount time for tree/markerless conflicts. The helper
// re-observes every time the editor body (re)appears and redraws on resize.
useResizeObserver(contentEl, drawMinimap);
</script>

<template>
  <div class="merge-editor">
    <!-- File header bar -->
    <div class="editor-header">
      <div class="editor-file-info">
        <span class="editor-filename mono">{{ file.path }}</span>
        <span v-if="!needsChoice(file)" class="editor-stats muted">
          {{ file.result.stats.totalConflicts }} {{ t('merge.conflictType') }}{{ file.result.stats.totalConflicts > 1 ? 's' : '' }}
          <template v-if="file.result.stats.autoResolved > 0">
            — {{ file.result.stats.autoResolved }} {{ t('merge.autoResolved') }}
          </template>
          <template v-if="tierSummary.residual > 0">
            — {{ t('merge.recoverableBeforeModel', Math.round(tierSummary.recoverableBeforeModel * 100)) }}
          </template>
        </span>
      </div>
      <div class="me-bulk-actions" v-if="file.result.stats.totalConflicts > 0">
        <span class="me-bulk-label muted">{{ t('merge.bulkLabel') }}</span>
        <button class="me-bulk-btn" @click="bulkResolve('ours')">{{ t('merge.bulkOurs') }}</button>
        <button class="me-bulk-btn" @click="bulkResolve('theirs')">{{ t('merge.bulkTheirs') }}</button>
        <button class="me-bulk-btn" @click="bulkResolve('both')">{{ t('merge.bulkBoth') }}</button>
        <button
          v-if="aiAvailable"
          class="me-bulk-btn me-bulk-btn--ai"
          :class="{ 'ai-loading': aiBatchRunning }"
          @click="aiBatchRunning ? cancelAiBatch() : resolveAllWithAi()"
        >
          <!--
            `cancelAiBatch` ends this batch and calls `cancelAll()`, not a
            per-index cancel: it also stops any unrelated per-hunk request
            that happens to be in flight at the same time. That is a
            deliberate choice, not an oversight. A per-index cancel would be
            more surface in the queue composable for a case nobody has asked
            for, and cancelling everything AI-related when the user presses a
            visible Cancel button is the predictable behaviour. What is NOT
            acceptable is this button being armed at all outside a running
            batch, which is why the membership it reads dies with its batch.
          -->
          <AiSparkle :size="12" :animated="aiBatchRunning" />
          {{ aiBatchRunning
              ? `${t('merge.bulkAiCancel')} (${aiBatchProgress})`
              : t('merge.bulkAi') }}
        </button>
        <span v-if="aiBatchSummary" class="me-bulk-ai-summary muted">{{ aiBatchSummary }}</span>
        <span v-if="isGeneratedFileLocal" class="me-bulk-warn">{{ t('merge.bulkGeneratedWarning') }}</span>
      </div>
      <button
        v-if="canResolve"
        class="btn btn--resolve"
        @click="showResolveAutoSummary = true"
        :aria-label="t('merge.resolveAutoLabel')"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 1L9.5 5.5L14 7L9.5 8.5L8 13L6.5 8.5L2 7L6.5 5.5L8 1Z" fill="currentColor"/>
        </svg>
        {{ t('merge.resolveAuto') }}
      </button>
    </div>

    <!-- Proposals accepted in this session, still reportable (#301) -->
    <div v-if="canReport && acceptedReports.length" class="me-accepted" role="region" :aria-label="t('createIssue.report.acceptedTitle')">
      <span class="me-accepted-title">{{ t("createIssue.report.acceptedTitle") }}</span>
      <span v-for="(r, i) in acceptedReports" :key="i" class="me-accepted-item">
        {{ t("createIssue.report.acceptedItem", ...acceptedLabel(r)) }}
        <button type="button" class="me-accepted-btn" :title="t('createIssue.report.buttonTitle')" @click="sendReport(r)">
          {{ t("createIssue.report.button") }}
        </button>
      </span>
    </div>

    <!-- Custom Automation banner -->
    <div v-if="matchingRule" class="me-automation-banner">
      <div class="me-automation-body">
        <svg class="me-automation-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
        </svg>
        <span class="me-automation-text">
          <strong>{{ matchingRule.name }}</strong> —
          <code>{{ matchingRule.command }}</code>
        </span>
      </div>
      <div class="me-automation-actions">
        <span v-if="automationRunning" class="me-automation-running">{{ t("mergeEditor.automationRunning") }}</span>
        <template v-else>
          <button class="me-automation-btn me-automation-btn--run" :disabled="automationRunning" @click="runAutomation">
            {{ t("mergeEditor.automationRun") }}
          </button>
          <button class="me-automation-btn me-automation-btn--dismiss" @click="dismissAutomation">×</button>
        </template>
      </div>
    </div>

    <!-- Automation output / error -->
    <div v-if="automationOutput !== null || automationError !== null" class="me-automation-result" :class="{ 'me-automation-result--error': !!automationError }">
      <pre class="me-automation-output">{{ automationError ?? automationOutput }}</pre>
      <button class="me-automation-btn me-automation-btn--dismiss" @click="dismissAutomation">{{ t("common.close") }}</button>
    </div>

    <!-- Resolution Memory suggestion banner (actionable) -->
    <div v-if="fileMemory && !matchingRule" class="me-memory-banner">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 1a7 7 0 100 14A7 7 0 008 1zm.75 10.5h-1.5v-1.5h1.5v1.5zm0-3h-1.5V4.5h1.5V8.5z"/>
      </svg>
      <span class="me-memory-text">{{ t("mergeEditor.memoryBannerHint", fileMemory.description) }}</span>
      <button
        v-if="memoryApplicableCount > 0"
        class="me-memory-btn me-memory-btn--save"
        @click="applyMemoryToWholeFile"
      >
        {{ t("mergeEditor.memoryApplyAll", memoryApplicableCount) }}
      </button>
      <span v-if="memoryApplicableCount > 0 && memoryApplicableCount < hunks.length" class="muted">
        {{ t("mergeEditor.memoryApplyAllPartial", hunks.length - memoryApplicableCount) }}
      </span>
    </div>

    <!-- Memory offer toast (after a manual choice) -->
    <div v-if="memoryOfferHunkIndex !== null" class="me-memory-offer">
      <span>{{ t("mergeEditor.memorySaveOffer") }}</span>
      <button class="me-memory-btn me-memory-btn--save" @click="acceptMemoryOffer">{{ t("mergeEditor.memorySave") }}</button>
      <button class="me-memory-btn" @click="dismissMemoryOffer">{{ t("common.close") }}</button>
    </div>

    <!-- Tree conflict panel (modify/delete, both-deleted, …) -->
    <div v-if="file.tree" class="me-tree-panel">
      <h3 class="me-tree-title">{{ t('merge.treeTitle') }} — <span class="mono">{{ file.path }}</span></h3>
      <p class="me-tree-explanation">{{ treeExplanation }}</p>
      <div class="me-tree-actions">
        <button v-if="file.tree.hasOurs" class="me-bulk-btn" @click="emit('resolveTreeConflict', file.path, 'ours')">
          {{ t('merge.treeKeepOurs') }}
        </button>
        <button v-if="file.tree.hasTheirs" class="me-bulk-btn" @click="emit('resolveTreeConflict', file.path, 'theirs')">
          {{ t('merge.treeKeepTheirs') }}
        </button>
        <button class="me-bulk-btn me-tree-delete" @click="emit('resolveTreeConflict', file.path, 'delete')">
          {{ t('merge.treeAcceptDelete') }}
        </button>
      </div>
      <template v-if="file.content">
        <div class="me-tree-preview-label muted">{{ t('merge.treePreviewLabel') }}</div>
        <pre class="me-tree-preview">{{ file.content }}</pre>
      </template>
    </div>

    <!-- Markerless content conflict: working tree matches no side (possible manual edit) -->
    <div v-if="file.markerless" class="me-tree-panel">
      <h3 class="me-tree-title">{{ t('merge.markerlessTitle') }} — <span class="mono">{{ file.path }}</span></h3>
      <p class="me-tree-explanation">{{ t('merge.markerlessExplanation') }}</p>
      <div class="me-tree-actions">
        <button class="me-bulk-btn" @click="emit('reconstructConflict', file.path)">
          {{ t('merge.reconstructConflict') }}
        </button>
        <button class="me-bulk-btn" @click="emit('keepWorkingTree', file.path)">
          {{ t('merge.keepWorkingTree') }}
        </button>
      </div>
      <template v-if="file.content">
        <div class="me-tree-preview-label muted">{{ t('merge.treePreviewLabel') }}</div>
        <pre class="me-tree-preview">{{ file.content }}</pre>
      </template>
    </div>

    <!--
      Unreadable conflict: git says the file is unmerged but its bytes could not
      be decoded (read_file is read_to_string, so any non-UTF-8 file lands here).
      There is no text to show hunks for, but the file still blocks the rebase,
      so both side-picks are offered: they run `git checkout --ours/--theirs`,
      which works on bytes and never needs to decode anything.
    -->
    <div v-if="file.loadError" class="me-tree-panel">
      <h3 class="me-tree-title">{{ t(file.sideOnly ? 'merge.sideOnlyTitle' : 'merge.unreadableTitle') }} — <span class="mono">{{ file.path }}</span></h3>
      <p class="me-tree-explanation">{{ file.sideOnly ? file.loadError : t('merge.unreadableExplanation') }}</p>
      <div class="me-tree-actions">
        <button class="me-bulk-btn" @click="emit('resolveTreeConflict', file.path, 'ours')">
          {{ t('merge.unreadableKeepOurs') }}
        </button>
        <button class="me-bulk-btn" @click="emit('resolveTreeConflict', file.path, 'theirs')">
          {{ t('merge.unreadableKeepTheirs') }}
        </button>
        <button v-if="!file.sideOnly" class="me-bulk-btn" @click="emit('openExternally', file.path)">
          {{ t('merge.unreadableOpenExternally') }}
        </button>
      </div>
      <template v-if="!file.sideOnly">
        <div class="me-tree-preview-label muted">{{ t('merge.unreadableReasonLabel') }}</div>
        <pre class="me-tree-preview">{{ file.loadError }}</pre>
      </template>
    </div>

    <!-- Editor body: code + minimap -->
    <div class="merge-body" v-if="!file.tree && !file.markerless && !file.loadError">
      <div v-if="file.reconstructed" class="me-reconstructed-banner">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d="M8 1a7 7 0 100 14A7 7 0 008 1zm.75 10.5h-1.5v-1.5h1.5v1.5zm0-3h-1.5V4.5h1.5V8.5z"/>
        </svg>
        <span>{{ t('merge.reconstructedBanner') }}</span>
      </div>
      <div v-if="file.baseEnriched" class="me-base-enriched-banner">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d="M8 1a7 7 0 100 14A7 7 0 008 1zm.75 10.5h-1.5v-1.5h1.5v1.5zm0-3h-1.5V4.5h1.5V8.5z"/>
        </svg>
        <span>{{ t('merge.baseEnrichedBanner') }}</span>
      </div>
      <div class="merge-body-row">
    <div
      class="editor-content"
      ref="contentEl"
      role="document"
      :aria-label="file.path"
      @scroll="onContentScroll"
    >
      <div
        v-for="(seg, i) in segments"
        :key="i"
        :class="['segment', `segment--${seg.type}`]"
      >
        <!-- Normal code lines -->
        <template v-if="seg.type === 'code'">
          <table class="merge-code-table mono">
            <tbody>
              <tr
                v-for="(line, j) in seg.lines"
                :key="j"
                class="merge-code-row"
              >
                <td class="line-no mono">{{ seg.startLine + j }}</td>
                <td class="line-content mono">{{ line || '\u00a0' }}</td>
              </tr>
            </tbody>
          </table>
        </template>

        <!-- Conflict hunk -->
        <template v-else>
          <div class="conflict-hunk" :class="{ 'conflict-hunk--resolvable': hunkForSegment(seg) && isAutoResolvable(hunkForSegment(seg)!) }">

            <!-- ── v2.5 LLM trace audit (when llm_proposed and not rejected) ─── -->
            <LlmTracePanel
              v-if="hunkForSegment(seg) && seg.hunkIndex != null && showLlmPanelFor(seg.hunkIndex, hunkForSegment(seg)!)"
              :trace="hunkForSegment(seg)!.trace.llmTrace!"
              :file-path="file.path"
              :hunk-id="seg.hunkIndex"
              :accepted="acceptedLlmHunks.has(seg.hunkIndex)"
              :can-report="canReport"
              @accept="onLlmAccept"
              @reject="onLlmReject"
              @report="onReport('ai', $event)"
            />

            <!-- ── v3.4 token_level_merge proposal (when not rejected) ────── -->
            <TokenMergePanel
              v-if="hunkForSegment(seg) && seg.hunkIndex != null && showTokenMergePanelFor(seg.hunkIndex, hunkForSegment(seg)!)"
              :trace="hunkForSegment(seg)!.trace.tokenMergeTrace!"
              :hunk-id="seg.hunkIndex"
              :can-report="canReport"
              @accept="onTokenMergeAccept"
              @reject="onTokenMergeReject"
              @report="onReport('token', $event)"
            />

            <!-- ── Résolution générique pré-calculée (non_overlapping, one_side_change, …) ── -->
            <ResolutionPreviewPanel
              v-if="hunkForSegment(seg) && seg.hunkIndex != null && showResolutionPreviewFor(seg.hunkIndex, hunkForSegment(seg)!)"
              :resolved-lines="resolutions[seg.hunkIndex]!.resolvedLines!"
              :hunk-id="seg.hunkIndex"
              :explanation="hunkExplanation(hunkForSegment(seg)!)"
              :confidence-score="hunkForSegment(seg)!.confidence.score"
              :confidence-label="hunkForSegment(seg)!.confidence.label"
              :can-report="canReport"
              @accept="onPreviewAccept"
              @reject="onPreviewReject"
              @report="onReport('engine', $event)"
            />

            <!-- ── VS Code-style inline action bar ─────────── -->
            <div
              class="inline-actions"
              v-if="hunkForSegment(seg) && editingHunkIndex !== seg.hunkIndex && !showResolutionPreviewFor(seg.hunkIndex!, hunkForSegment(seg)!)"
            >
              <a
                class="inline-action inline-action--current"
                :class="{ 'inline-action--recommended': isRecommended(hunkForSegment(seg)!, 'ours') }"
                :aria-disabled="aiBusy(seg.hunkIndex!) ? 'true' : 'false'"
                href="#"
                @click.prevent="onRowAction(seg.hunkIndex!, () => resolveHunkWithMemory(file.path, seg.hunkIndex!, 'ours'))"
              >{{ t('merge.acceptCurrent') }}<svg v-if="isRecommended(hunkForSegment(seg)!, 'ours')" class="recommend-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1L9.5 5.5L14 7L9.5 8.5L8 13L6.5 8.5L2 7L6.5 5.5L8 1Z"/></svg></a>
              <span class="inline-sep">|</span>
              <a
                class="inline-action inline-action--incoming"
                :class="{ 'inline-action--recommended': isRecommended(hunkForSegment(seg)!, 'theirs') }"
                :aria-disabled="aiBusy(seg.hunkIndex!) ? 'true' : 'false'"
                href="#"
                @click.prevent="onRowAction(seg.hunkIndex!, () => resolveHunkWithMemory(file.path, seg.hunkIndex!, 'theirs'))"
              >{{ t('merge.acceptIncoming') }}<svg v-if="isRecommended(hunkForSegment(seg)!, 'theirs')" class="recommend-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1L9.5 5.5L14 7L9.5 8.5L8 13L6.5 8.5L2 7L6.5 5.5L8 1Z"/></svg></a>
              <span class="inline-sep">|</span>
              <a
                class="inline-action inline-action--both"
                :class="{ 'inline-action--recommended': isRecommended(hunkForSegment(seg)!, 'both') }"
                :aria-disabled="aiBusy(seg.hunkIndex!) ? 'true' : 'false'"
                href="#"
                @click.prevent="onRowAction(seg.hunkIndex!, () => resolveHunkWithMemory(file.path, seg.hunkIndex!, 'both'))"
              >{{ t('merge.acceptBoth') }}<svg v-if="isRecommended(hunkForSegment(seg)!, 'both')" class="recommend-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1L9.5 5.5L14 7L9.5 8.5L8 13L6.5 8.5L2 7L6.5 5.5L8 1Z"/></svg></a>
              <span class="inline-sep">|</span>
              <a
                class="inline-action inline-action--edit"
                :aria-disabled="aiBusy(seg.hunkIndex!) ? 'true' : 'false'"
                href="#"
                @click.prevent="onRowAction(seg.hunkIndex!, () => startEditing(seg.hunkIndex!, hunkForSegment(seg)!))"
              >{{ t('merge.customEdit') }}</a>
              <template v-if="aiAvailable">
                <span class="inline-sep">|</span>
                <a
                  class="inline-action inline-action--ai"
                  :class="{ 'inline-action--loading ai-loading': aiBusy(seg.hunkIndex!) }"
                  :aria-disabled="aiBusy(seg.hunkIndex!) ? 'true' : 'false'"
                  href="#"
                  @click.prevent="requestAISuggestion(seg.hunkIndex!, hunkForSegment(seg)!)"
                >
                  <AiSparkle :size="12" :animated="aiBusy(seg.hunkIndex!)" />
                  {{ aiBusy(seg.hunkIndex!) ? t('common.generating') : t('mergeEditor.aiButton') }}
                </a>
                <span class="inline-sep">|</span>
                <a
                  class="inline-action inline-action--explain"
                  :class="{ 'inline-action--loading ai-loading': aiExplainLoading && explanationHunkIndex === seg.hunkIndex }"
                  :aria-disabled="aiBusy(seg.hunkIndex!) ? 'true' : 'false'"
                  href="#"
                  :title="t('mergeEditor.explainTooltip')"
                  @click.prevent="onRowAction(seg.hunkIndex!, () => requestHunkExplanation(seg.hunkIndex!, hunkForSegment(seg)!))"
                >
                  <svg class="ai-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
                    <path d="M8 14.5a.75.75 0 0 0 .75-.75v-1h-1.5v1a.75.75 0 0 0 .75.75Z" fill="currentColor" stroke="none"/>
                    <path d="M8 1.5a4.5 4.5 0 0 0-3 7.85V11h6V9.35A4.5 4.5 0 0 0 8 1.5Z"/>
                  </svg>
                  {{ aiExplainLoading && explanationHunkIndex === seg.hunkIndex ? t('mergeEditor.explainAnalyzing') : t('mergeEditor.explain') }}
                </a>
              </template>
              <template v-if="fileMemory">
                <span class="inline-sep">|</span>
                <a
                  class="inline-action inline-action--memory"
                  :aria-disabled="aiBusy(seg.hunkIndex!) ? 'true' : 'false'"
                  href="#"
                  :title="fileMemory.description"
                  @click.prevent="onRowAction(seg.hunkIndex!, () => applyFileMemory(seg.hunkIndex!, hunkForSegment(seg)!))"
                >
                  <svg class="ai-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <path d="M8 1a7 7 0 100 14A7 7 0 008 1zm1 10H7v-1.5h2V11zm0-3H7V5h2v3z"/>
                  </svg>
                  {{ t('mergeEditor.memoryApply') }}
                </a>
              </template>
              <span
                v-if="recommendation(hunkForSegment(seg)!) !== null"
                class="inline-badge inline-badge--recommended"
              >{{ t('merge.recommended') }}</span>
            </div>

            <!-- ── AI error banner ──────────────────────── -->
            <div v-if="aiQueue.errorFor(seg.hunkIndex!)" class="ai-error-banner">
              <span>{{ t('mergeEditor.aiErrorPrefix') }} : {{ aiQueue.errorFor(seg.hunkIndex!) }}</span>
              <!-- Asking the model again is an explicit action, and it lives
                   here rather than being overloaded onto the hunk's AI entry:
                   that entry now opens an answer already paid for. -->
              <a
                v-if="hunkForSegment(seg)"
                href="#"
                class="ai-error-retry"
                @click.prevent="retryAISuggestion(seg.hunkIndex!, hunkForSegment(seg)!)"
              >{{ t('mergeEditor.aiRetry') }}</a>
              <a href="#" @click.prevent="dismissAISuggestion(seg.hunkIndex!)" class="ai-error-close">OK</a>
            </div>

            <!-- ── Staged AI suggestion, waiting to be reviewed ──────── -->
            <!-- A batch leaves no hunk in edit mode, so without this row its
                 answers would be invisible: both the explanation banner and
                 the edit area render only for the hunk currently open. -->
            <div
              v-if="aiQueue.stateFor(seg.hunkIndex!) === 'ready' && editingHunkIndex !== seg.hunkIndex"
              class="ai-staged-banner"
            >
              <AiSparkle :size="12" />
              <span class="ai-staged-label">{{ t('mergeEditor.aiStagedReady') }}</span>
              <a
                href="#"
                class="inline-action ai-staged-review"
                @click.prevent="openAISuggestion(seg.hunkIndex!)"
              >{{ t('mergeEditor.aiStagedReview') }}</a>
              <span class="inline-sep">|</span>
              <a
                href="#"
                class="inline-action ai-staged-discard"
                @click.prevent="dismissAISuggestion(seg.hunkIndex!)"
              >{{ t('mergeEditor.aiStagedDiscard') }}</a>
            </div>

            <!-- ── AI explanation banner ──────────────────── -->
            <div v-if="(aiQueue.suggestionFor(seg.hunkIndex!)?.explanation || aiQueue.suggestionFor(seg.hunkIndex!)?.explanationKey) && editingHunkIndex === seg.hunkIndex && editSource === 'ai'" class="ai-explanation-banner">
              <svg class="ai-explanation-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                <path d="M8 1v2m0 10v2M1 8h2m10 0h2"/><circle cx="8" cy="8" r="4"/><circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none"/>
              </svg>
              <span>{{ aiSuggestionText(aiQueue.suggestionFor(seg.hunkIndex!)!) }}</span>
            </div>

            <!-- ── Hunk NL explanation (Phase 1.3.2) ──────── -->
            <div v-if="explanationHunkIndex === seg.hunkIndex && (hunkExplanations[seg.hunkIndex!] || aiExplainLoading || explanationError)" class="hunk-explanation-banner" role="status" aria-live="polite">
              <svg class="hunk-explanation-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
                <path d="M8 1.5a4.5 4.5 0 0 0-3 7.85V11h6V9.35A4.5 4.5 0 0 0 8 1.5Z"/>
                <path d="M6.5 13h3M7 14.5h2"/>
              </svg>
              <span v-if="explanationError" class="hunk-explanation-error">{{ explanationError }}</span>
              <span v-else-if="aiExplainLoading && !hunkExplanations[seg.hunkIndex!]" class="ai-loading">{{ t('mergeEditor.analyzingConflict') }}</span>
              <span v-else>{{ hunkExplanations[seg.hunkIndex!] }}</span>
              <a v-if="!aiExplainLoading" class="hunk-explanation-close" href="#" @click.prevent="dismissExplanation">✕</a>
            </div>

            <!-- ── Inline Edit Mode ─────────────────────── -->
            <div v-if="editingHunkIndex === seg.hunkIndex" class="hunk-edit">
              <div class="edit-header">
                <!-- Keyed on how the box was opened, not on the queue: a
                     Custom edit on a hunk that carries a staged suggestion is
                     still a Custom edit. -->
                <span class="edit-label">{{ editSource === 'ai' ? t('mergeEditor.aiSuggestionLabel') : t('merge.customEdit') }}</span>
                <div class="edit-actions-inline">
                  <a
                    class="inline-action inline-action--validate"
                    href="#"
                    @click.prevent="validateEditing(seg.hunkIndex!)"
                  >{{ t('common.confirm') }}</a>
                  <span class="inline-sep">|</span>
                  <a
                    class="inline-action"
                    href="#"
                    @click.prevent="cancelEditing"
                  >{{ t('common.cancel') }}</a>
                </div>
              </div>
              <!-- `:key` is a correctness fix, not cosmetics. `requestAISuggestion`
                   can point `editingHunkIndex` at a different hunk while a box is
                   open; without the key Vue patches the existing component and
                   CodeMirror's undo history survives across hunks, so enough
                   Cmd+Z could resurrect hunk i's text into hunk j's write. -->
              <CodeEditor
                :key="seg.hunkIndex"
                class="edit-cm"
                v-model="editContent"
                :file-path="props.file.path"
                :aria-label="t('mergeEditor.editAriaLabel', String((seg.hunkIndex ?? 0) + 1))"
                :min-lines="8"
                :max-lines="24"
                autofocus
              />
            </div>

            <!-- ── Two-panel view (ours / theirs) ──────────── -->
            <template v-else>
              <div class="hunk-panels">
                <!-- Current (ours) -->
                <div class="hunk-panel hunk-panel--ours">
                  <div class="panel-label">
                    <span class="panel-dot panel-dot--ours" aria-hidden="true"></span>
                    {{ t('merge.currentBranch') }}
                  </div>
                  <table class="merge-panel-table mono">
                    <tbody>
                      <tr
                        v-for="(lineHtml, j) in highlightedLines(seg.hunkIndex!, 'ours')"
                        :key="j"
                        class="merge-panel-row"
                      >
                        <td class="line-no mono">{{ seg.oursStart! + j }}</td>
                        <td class="line-content mono"><span v-html="safeHtml(lineHtml) || '&nbsp;'"></span></td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <!-- Base (if diff3) -->
                <div
                  v-if="hunkForSegment(seg) && hunkForSegment(seg)!.baseLines.length > 0 && seg.baseStart != null"
                  class="hunk-panel hunk-panel--base"
                >
                  <div class="panel-label">
                    <span class="panel-dot panel-dot--base" aria-hidden="true"></span>
                    Base
                  </div>
                  <table class="merge-panel-table mono">
                    <tbody>
                      <tr
                        v-for="(lineHtml, j) in highlightedLines(seg.hunkIndex!, 'base')"
                        :key="j"
                        class="merge-panel-row"
                      >
                        <td class="line-no mono">{{ seg.baseStart! + j }}</td>
                        <td class="line-content mono"><span v-html="safeHtml(lineHtml) || '&nbsp;'"></span></td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <!-- Incoming (theirs) -->
                <div class="hunk-panel hunk-panel--theirs">
                  <div class="panel-label">
                    <span class="panel-dot panel-dot--theirs" aria-hidden="true"></span>
                    {{ t('merge.incomingBranch') }}
                  </div>
                  <table class="merge-panel-table mono">
                    <tbody>
                      <tr
                        v-for="(lineHtml, j) in highlightedLines(seg.hunkIndex!, 'theirs')"
                        :key="j"
                        class="merge-panel-row"
                      >
                        <td class="line-no mono">{{ seg.theirsStart! + j }}</td>
                        <td class="line-content mono"><span v-html="safeHtml(lineHtml) || '&nbsp;'"></span></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </template>

            <!-- Explanation -->
            <div
              v-if="hunkForSegment(seg)?.explanation"
              class="hunk-explanation muted"
            >
              {{ hunkExplanation(hunkForSegment(seg)!) }}
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- Minimap (right-side overview) -->
    <div class="merge-minimap" @mousedown="onMinimapMouseDown">
      <canvas ref="minimapCanvas"></canvas>
    </div>
      </div><!-- /merge-body-row -->
    </div><!-- /merge-body -->

    <ResolveAutoSummaryModal
      v-if="showResolveAutoSummary"
      :resolutions="autoResolutionsSummary"
      @toggle="toggleSummaryRow"
      @confirm="confirmResolveAuto"
      @cancel="showResolveAutoSummary = false"
    />
  </div>
</template>

<style scoped>
.me-accepted {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding: 6px 16px;
  border-bottom: 1px solid var(--color-border);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}
.me-accepted-title {
  font-weight: 600;
}
.me-accepted-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.me-accepted-btn {
  padding: 1px 8px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text);
  font: inherit;
  cursor: pointer;
}
.me-accepted-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}
.merge-editor {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.editor-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-secondary);
  flex-shrink: 0;
}

.editor-file-info {
  display: flex;
  align-items: baseline;
  gap: 12px;
  /* Pin the filename to the far left so the action clusters group on the right. */
  margin-right: auto;
}

.editor-filename {
  font-size: var(--text-md);
  font-weight: var(--font-semibold);
}

.editor-stats {
  font-size: var(--text-base);
}

.btn--resolve {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  font-weight: var(--font-medium);
  background: var(--color-accent);
  color: var(--color-accent-text);
  transition: background var(--transition-base);
}

.btn--resolve:hover {
  background: var(--color-accent-hover);
}

/* ─── Body layout (content + minimap) ──────────────────── */
.merge-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
}

.merge-body-row {
  flex: 1;
  display: flex;
  overflow: hidden;
  min-height: 0;
  position: relative;
}

.editor-content {
  flex: 1;
  overflow-y: auto;
  padding: 0;
  min-width: 0;
}

/* ─── Minimap ──────────────────────────────────────────── */
.merge-minimap {
  width: 48px;
  flex-shrink: 0;
  background: var(--color-bg-secondary);
  border-left: 1px solid var(--color-border);
  cursor: pointer;
  position: relative;
}

.merge-minimap canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.segment--code {
  background: var(--color-bg);
}

/* ─── Line-numbered code table (shared between segments & panels) ─── */
.merge-code-table,
.merge-panel-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: auto;
}

.merge-code-row,
.merge-panel-row {
  line-height: 1.6;
}

.merge-code-table .line-no,
.merge-panel-table .line-no {
  width: 48px;
  min-width: 48px;
  padding: 0 8px;
  text-align: right;
  font-size: var(--text-xs);
  color: var(--color-text-subtle);
  opacity: 0.5;
  user-select: none;
  vertical-align: top;
  border-right: 1px solid var(--color-border);
  font-variant-numeric: tabular-nums;
}

.merge-code-table .line-content,
.merge-panel-table .line-content {
  padding: 0 12px;
  font-size: var(--text-base);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  vertical-align: top;
}

.merge-code-table {
  padding: 4px 0;
}

/* ─── Conflict Hunk ────────────────────────────────────── */

.conflict-hunk {
  margin: 2px 0;
  border-left: 3px solid var(--color-danger);
  background: var(--color-danger-soft);
}

.conflict-hunk--resolvable {
  border-left-color: var(--color-success);
  background: var(--color-resolved-bg);
}

/* ─── VS Code-style Inline Actions ─────────────────────── */

.inline-actions {
  display: flex;
  align-items: center;
  gap: 0;
  padding: 6px 20px;
  background: var(--color-bg-secondary);
  border-bottom: 1px solid var(--color-border);
}

.inline-action {
  font-size: var(--text-base);
  font-weight: var(--font-medium);
  text-decoration: none;
  padding: 2px 0;
  cursor: pointer;
  transition: color var(--transition-fast);
  color: var(--color-text-muted);
}

.inline-action:hover {
  text-decoration: underline;
}

.inline-action--current {
  color: var(--color-ours);
}

.inline-action--current:hover {
  color: var(--color-ours);
}

.inline-action--incoming {
  color: var(--color-theirs);
}

.inline-action--incoming:hover {
  color: var(--color-theirs);
}

.inline-action--both {
  color: var(--color-warning);
}

.inline-action--both:hover {
  color: var(--color-warning);
}

.inline-action--edit {
  color: var(--color-text-muted);
}

.inline-action--edit:hover {
  color: var(--color-text);
}

.inline-action--validate {
  color: var(--color-success);
  font-weight: 600;
}

/* ─── AI action ──────────────────────────────────────── */

.inline-action--ai {
  color: var(--color-ai);
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-weight: var(--font-semibold);
}

.inline-action--ai:hover {
  color: var(--color-ai-hover);
  opacity: 1;
}

.inline-action--loading {
  opacity: 0.6;
  pointer-events: none;
}

.inline-action[aria-disabled="true"] {
  opacity: 0.55;
  pointer-events: none;
}

.ai-icon {
  flex-shrink: 0;
}

@keyframes aiPulse {
  0%, 100% { opacity: 0.6; }
  50% { opacity: 1; }
}

.inline-action--loading .ai-icon {
  animation: aiPulse 1s ease-in-out infinite;
}

/* ─── Recommended action ──────────────────────────────── */

.inline-action--recommended {
  font-weight: var(--font-bold);
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.recommend-icon {
  flex-shrink: 0;
  opacity: 0.8;
}

.inline-sep {
  color: var(--color-border);
  padding: 0 8px;
  font-size: var(--text-base);
  user-select: none;
}

.inline-badge--recommended {
  margin-left: auto;
  font-size: var(--text-xs);
  font-weight: var(--font-bold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--color-success-soft);
  color: var(--color-success);
}

/* ─── Two-way Panels ──────────────────────────────────── */

.hunk-panels {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 1px;
  background: var(--color-border);
}

.hunk-panel {
  background: var(--color-bg);
  min-width: 0;
}

/* 3-column layout when base is present */
.hunk-panels:has(.hunk-panel--base) {
  grid-template-columns: 1fr 1fr 1fr;
}

.panel-label {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  font-size: var(--text-xs);
  font-weight: var(--font-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-subtle);
  border-bottom: 1px solid var(--color-border);
}

.panel-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.panel-dot--ours { background: var(--color-ours); }
.panel-dot--base { background: var(--color-text-muted); }
.panel-dot--theirs { background: var(--color-theirs); }

.hunk-panel--ours .merge-panel-table {
  background: var(--color-ours-bg);
}

.hunk-panel--theirs .merge-panel-table {
  background: var(--color-theirs-bg);
}

.hunk-panel .merge-panel-table {
  padding: 4px 0;
  min-height: 32px;
}

/* ─── Inline Edit ──────────────────────────────────────── */

.hunk-edit {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.edit-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 20px;
  background: var(--color-bg-secondary);
  border-bottom: 1px solid var(--color-border);
}

.edit-label {
  font-size: var(--text-base);
  font-weight: var(--font-semibold);
  color: var(--color-accent);
}

.edit-actions-inline {
  display: flex;
  align-items: center;
  gap: 0;
}

/* The textarea this replaces had `resize: vertical`. That is deliberately not
   carried over: a CodeMirror view inside a user-resizable box fights its own
   measurement loop, and max-lines plus internal scrolling covers what the drag
   handle was for. */
.edit-cm {
  width: 100%;
  padding: 0 20px 12px;
}
.edit-cm :deep(.cm-editor) {
  border: none;
  border-bottom: 1px solid var(--color-border);
  border-radius: 0;
  background: var(--color-bg);
  font-size: var(--text-md);
  line-height: 1.6;
  tab-size: 2;
}

.edit-cm :deep(.cm-editor.cm-focused) {
  outline: none;
  background: var(--color-bg-secondary);
  box-shadow: inset 0 0 0 2px var(--color-accent);
}

/* ─── Diff Highlighting ────────────────────────────────── */

.merge-panel-table :deep(.diff-add) {
  background: var(--color-success-soft);
  border-radius: 2px;
  padding: 0 1px;
}

.hunk-panel--ours .merge-panel-table :deep(.diff-add) {
  background: var(--color-info-soft);
}

.hunk-panel--theirs .merge-panel-table :deep(.diff-add) {
  background: var(--color-accent-soft);
}

.merge-panel-table :deep(.diff-del) {
  background: var(--color-danger-soft);
  border-radius: 2px;
  padding: 0 1px;
  text-decoration: line-through;
  opacity: 0.7;
}

/* ─── Explanation ──────────────────────────────────────── */

.hunk-explanation {
  padding: 6px 20px 8px;
  font-size: var(--text-base);
  font-style: italic;
  border-top: 1px solid var(--color-border);
}

/* ─── AI banners ─────────────────────────────────────── */

.ai-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 14px;
  background: var(--color-danger-soft);
  color: var(--color-danger);
  font-size: var(--text-base);
  border-radius: var(--radius-sm);
  margin: 4px 12px;
}

.ai-error-close {
  color: var(--color-danger);
  font-weight: var(--font-semibold);
  font-size: var(--text-xs);
  text-decoration: none;
}

.ai-error-retry {
  color: var(--color-danger);
  font-weight: var(--font-semibold);
  font-size: var(--text-xs);
  text-decoration: none;
  margin-left: auto;
  margin-right: 12px;
}

.ai-staged-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 14px;
  margin: 4px 12px;
  background: var(--color-accent-soft);
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  color: var(--color-accent);
}

.ai-staged-label {
  margin-right: auto;
}

/* Single-class selectors on purpose: prefixing them with the banner would
   raise the specificity over `.inline-action` for no gain, and source order
   already settles it. */
.ai-staged-review,
.ai-staged-discard {
  color: var(--color-accent);
}

.ai-explanation-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 14px;
  margin: 4px 12px;
  background: var(--color-accent-soft);
  border: 1px solid var(--color-accent-soft);
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  line-height: 1.4;
  color: var(--color-accent);
}

.ai-explanation-icon {
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--color-accent);
}

.hunk-explanation-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 14px;
  margin: 4px 12px;
  background: var(--color-bg-secondary, rgba(148, 163, 184, 0.08));
  border: 1px solid var(--color-border);
  border-left: 3px solid var(--color-accent);
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  line-height: 1.4;
  color: var(--color-text);
}

.hunk-explanation-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--color-accent);
}

.hunk-explanation-error {
  color: var(--color-danger, #ef4444);
  flex: 1;
}

.hunk-explanation-close {
  margin-left: auto;
  color: var(--color-text-muted);
  text-decoration: none;
  font-size: var(--text-sm);
  padding: 0 4px;
}

.hunk-explanation-close:hover {
  color: var(--color-text);
}

.inline-action--explain {
  color: var(--color-ai);
}
.inline-action--explain:hover {
  color: var(--color-ai-hover);
  opacity: 1;
}

/* Memory action (same tone as AI but green-ish accent) */
.inline-action--memory {
  color: var(--color-success, #22c55e);
  opacity: 0.85;
}
.inline-action--memory:hover {
  opacity: 1;
}

/* ─── Custom Automation banner ─────────────────────────── */
.me-automation-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  background: var(--color-accent-soft);
  border-bottom: 1px solid var(--color-border);
  font-size: 12px;
}

.me-automation-body {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.me-automation-icon {
  flex-shrink: 0;
  color: var(--color-accent);
}

.me-automation-text {
  color: var(--color-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.me-automation-text code {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  background: var(--color-surface);
  border-radius: 3px;
  padding: 1px 4px;
}

.me-automation-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.me-automation-running {
  font-size: 11px;
  color: var(--color-text-muted);
  font-style: italic;
}

.me-automation-btn {
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: none;
  cursor: pointer;
  padding: 2px 8px;
  transition: background 0.12s;
}

.me-automation-btn--run {
  color: white;
  background: var(--color-accent);
  border-color: var(--color-accent);
}

.me-automation-btn--run:hover {
  opacity: 0.88;
}

.me-automation-btn--dismiss {
  color: var(--color-text-muted);
}

.me-automation-btn--dismiss:hover {
  background: var(--color-bg-tertiary);
}

.me-automation-result {
  padding: 8px 12px;
  background: var(--color-bg-tertiary);
  border-bottom: 1px solid var(--color-border);
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.me-automation-result--error {
  background: var(--color-danger-soft, rgba(239,68,68,.08));
  border-color: var(--color-danger, #ef4444);
}

.me-automation-output {
  flex: 1;
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--color-text-primary);
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 120px;
  overflow-y: auto;
}

/* ─── File-level bulk actions ──────────────────────────── */
.me-bulk-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.me-bulk-label {
  font-size: 12px;
}
.me-bulk-btn {
  font-size: 12px;
  padding: 2px 8px;
  border: 1px solid var(--border-color, #d0d0d0);
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
}
.me-bulk-btn:hover {
  background: var(--hover-bg, rgba(0, 0, 0, 0.05));
}
.me-bulk-btn--ai {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--color-ai);
  font-weight: var(--font-semibold);
}
.me-bulk-btn--ai:hover {
  color: var(--color-ai-hover);
}
.me-bulk-ai-summary {
  font-size: 11px;
}
.me-bulk-warn {
  font-size: 11px;
  color: var(--warning-color, #b8860b);
}

/* ─── Resolution Memory banner ─────────────────────────── */
.me-memory-banner {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  background: var(--color-success-soft, rgba(34,197,94,.08));
  border-bottom: 1px solid var(--color-border);
  font-size: 11px;
  color: var(--color-success, #22c55e);
}

.me-memory-text {
  flex: 1;
}

/* ─── Memory offer toast ────────────────────────────────── */
.me-memory-offer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  background: var(--color-bg-secondary);
  border-bottom: 1px solid var(--color-border);
  font-size: 11px;
  color: var(--color-text-primary);
}

.me-memory-btn {
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: none;
  cursor: pointer;
  padding: 2px 7px;
  color: var(--color-text-muted);
  transition: background 0.12s;
}

.me-memory-btn:hover {
  background: var(--color-bg-tertiary);
}

.me-memory-btn--save {
  color: var(--color-success, #22c55e);
  border-color: var(--color-success, #22c55e);
}

.me-memory-btn--save:hover {
  background: var(--color-success-soft, rgba(34,197,94,.12));
}

.me-tree-panel { padding: 20px; overflow: auto; }
.me-tree-title { font-size: 14px; margin: 0 0 8px; }
.me-tree-explanation { margin: 0 0 14px; color: var(--color-text-secondary, #888); }
.me-tree-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
.me-tree-delete { color: var(--color-danger, #c0392b); }
.me-tree-preview-label { font-size: 11px; margin-bottom: 4px; }
.me-tree-preview {
  margin: 0; padding: 10px; max-height: 320px; overflow: auto;
  background: var(--color-bg-secondary, #f5f5f5); border-radius: 6px;
  font-family: var(--font-mono, monospace); font-size: 12px; white-space: pre-wrap;
}

/* ─── Reconstructed-from-index info banner ─────────────── */
.me-reconstructed-banner {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  font-size: 12px;
  color: var(--color-text-secondary, #888);
  background: var(--color-bg-secondary, rgba(0,0,0,0.03));
  border-bottom: 1px solid var(--color-border, #e0e0e0);
}

.me-base-enriched-banner {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  font-size: 12px;
  color: var(--color-text-secondary, #888);
  background: var(--color-bg-secondary, rgba(0,0,0,0.03));
  border-bottom: 1px solid var(--color-border, #e0e0e0);
}
</style>
