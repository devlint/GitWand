<script setup lang="ts">
import { ref, computed, defineAsyncComponent, nextTick, watch, onMounted, onUnmounted, inject } from "vue";
import { TOGGLE_GIT_TREE_KEY } from "../composables/branchPickerBridge";
import { useTypedDraft } from "../utils/unsavedWork";
import type { GitDiff, DiffLine } from "../utils/backend";
import { lineKeyFor } from "../utils/diffLineKey";
import { useI18n } from "../composables/useI18n";
import { useTheme } from "../composables/useTheme";
import type { DiffMode } from "../utils/diffMode";
import { detectLanguage, highlightLine } from "../utils/highlight";
import { safeHtml } from "../composables/useSafeHtml";
import { wordDiff, segmentsToHtml } from "../utils/wordDiff";
import { buildPatch, selectWholeHunk, type LineSelection } from "../utils/patchBuilder";
import { hunkPostImage } from "../composables/useDiffEdit";
import type { ReviewFinding } from "../composables/usePrPreReview";
import { fromFinding, annotationsByLine, worstSeverity, type LineAnnotation } from "../composables/prAnnotations";

const { t } = useI18n();

const toggleGitTree = inject(TOGGLE_GIT_TREE_KEY, () => {});
function onFileItemDblClick() {
  toggleGitTree();
  window.getSelection()?.removeAllRanges();
}

const props = withDefaults(
  defineProps<{
    diff: GitDiff | null;
    filePath: string | null;
    diffMode: DiffMode;
    /** Enable line/hunk selection for partial staging */
    selectable?: boolean;
    /**
     * Optional seed for the internal selection state. Hosts like SplitCommitModal
     * that mount/unmount the viewer (e.g. when collapsing/expanding a file row)
     * pass the previously emitted selection here so it survives the remount.
     * Plain DiffViewer usage can leave this unset — selection starts empty.
     */
    initialSelection?: LineSelection;
    /**
     * Commit Review findings (Task 1b, v3.7.0) for the file currently
     * displayed. Rendered as inline finding rows in inline mode, and as a
     * severity gutter marker (no card) in side-by-side mode (decision D4).
     */
    findings?: ReviewFinding[];
  /**
   * v3.11 — allow editing a hunk in place. Default false, so every existing
   * caller (SplitCommitModal, commit and file-history diffs) is unchanged.
   * App.vue enables it only for an unstaged, non-conflicted working-tree file:
   * a staged diff is index-vs-HEAD, so editing the working tree would not
   * change what you are looking at, and a conflicted file belongs to
   * MergeEditor.
   */
  editable?: boolean;
  /**
   * Show the file-history button. Default true; a host that cannot open a file
   * history (Files mode of a workspace) turns it off.
   */
  fileHistory?: boolean;
  }>(),
  { findings: () => [], fileHistory: true },
);

const emit = defineEmits<{
  "update:diffMode": [mode: DiffMode];
  "open-file-history": [path: string];
  /** Emitted when user wants to open the file in the configured external editor */
  "open-in-editor": [path: string];
  /** Emitted when user wants to stage a partial patch */
  "stage-patch": [patch: string];
  /** Emitted when user clicks a file inside a new untracked directory */
  "select-dir-file": [path: string];
  /** Emitted when user wants to open a nested repository as its own tab */
  "open-repo-tab": [path: string];
  /** Emitted when user wants to add a path to .gitignore */
  "add-to-gitignore": [path: string];
  /**
   * Emitted whenever the per-hunk/line selection changes. Used by hosts
   * (like SplitCommitModal) that need to observe selection without needing
   * a "stage" action — they compute the partial patch on demand instead.
   */
  "selection-change": [selection: LineSelection];
  /** Task 1b (v3.7.0) — user dismissed a commit-review finding inline. */
  "dismiss-finding": [id: string];
  /**
   * v3.11 — the user confirmed an inline hunk edit. The parent re-reads the
   * file, splices and writes: the splice needs the current bytes on disk, and
   * that I/O belongs to the app shell, not to a rendering component.
   */
  "edit-hunk": [path: string, hunkIdx: number, replacement: string];
}>();

// ─── v3.11 — editable diff (inline mode, one hunk at a time) ─────────────
//
// Deliberately narrow. Editing is offered only when the parent says the diff
// is an unstaged, non-conflicted working-tree file, only in inline mode (there
// is no single-column text substrate in side-by-side), and only for one hunk
// at a time, which bounds every invalidation problem: while a hunk is open the
// rest of the diff is frozen.
//
// The editor is seeded with the hunk's post-image, which is literally what is
// on disk over that range, and written back with `writeFile` rather than a
// synthesized patch. Building a valid unified patch out of arbitrary edited
// text means re-diffing the hunk, and an apply failure surfaces as an opaque
// backend error; writing the file is what `saveFile` and the File Explorer
// already do, and it keeps the honest model that an edit is a working-tree
// change you stage afterwards like any other.
const CodeEditor = defineAsyncComponent(() => import("./CodeEditor.vue"));

const editingHunkIdx = ref<number | null>(null);
const editDraft = ref("");
/** The hunk as it is, which the box opens with. */
const editStart = ref("");
useTypedDraft(() => editingHunkIdx.value !== null && editDraft.value !== editStart.value);
const editError = ref<string | null>(null);

/** Editing is possible at all: parent opted in, inline mode, a real path. */
const canEdit = computed(
  () => props.editable === true && props.diffMode === "inline" && !!props.filePath,
);

function startHunkEdit(hunkIdx: number) {
  if (!canEdit.value || editingHunkIdx.value !== null) return;
  const hunk = props.diff?.hunks[hunkIdx];
  if (!hunk) return;
  editError.value = null;
  editDraft.value = editStart.value = hunkPostImage(hunk);
  editingHunkIdx.value = hunkIdx;
}

function cancelHunkEdit() {
  editingHunkIdx.value = null;
  editDraft.value = "";
  editError.value = null;
}

/**
 * Hand the edit up rather than performing it.
 *
 * The splice needs the file's CURRENT bytes, and reading and writing them is
 * I/O this component has no business doing: DiffViewer renders, App.vue owns
 * the repo. It also keeps the re-read honest, since the app shell is the thing
 * that knows the cwd and can report a stale hunk the same way it reports any
 * other repo error.
 */
function confirmHunkEdit() {
  const hunkIdx = editingHunkIdx.value;
  const path = props.filePath;
  if (hunkIdx === null || !path) return;
  emit("edit-hunk", path, hunkIdx, editDraft.value);
  cancelHunkEdit();
}

// ─── Commit Review (Task 1b, v3.7.0) — findings anchored on diff lines ────

/** `${side}:${line}` → the annotations anchored there. Reuses the exact
 *  same grouping contract as the PR pre-review overlay (`prAnnotations.ts`)
 *  — LEFT/RIGHT on the same line number never merge. */
const findingsByLine = computed(() => annotationsByLine(props.findings.map(fromFinding)));

/** Findings anchored on this diff line, or `[]` for a line with none — an
 *  orphan finding (line not present in this diff) simply never matches any
 *  key, so it renders nothing rather than throwing. */
function findingsForLine(dl: DiffLine): LineAnnotation[] {
  return findingsByLine.value.get(lineKeyFor(dl) ?? "") ?? [];
}

const FINDING_SEVERITY_LABEL_KEY: Record<string, "commitReview.severityRisk" | "commitReview.severitySuggestion" | "commitReview.severityNit"> = {
  risk: "commitReview.severityRisk",
  suggestion: "commitReview.severitySuggestion",
  nit: "commitReview.severityNit",
};

function findingSeverityLabel(severity: string): string {
  return t(FINDING_SEVERITY_LABEL_KEY[severity] ?? "commitReview.severitySuggestion");
}

/** Side-by-side mode (decision D4): a gutter severity marker only, no card.
 *  `dl` is the SBS pair's line on the given side (may be null when the pair
 *  has no counterpart on that side). */
function sbsFindings(dl: DiffLine | null, side: "LEFT" | "RIGHT"): LineAnnotation[] {
  if (!dl) return [];
  const lineNo = side === "LEFT" ? dl.oldLineNo : dl.newLineNo;
  if (lineNo == null) return [];
  return findingsByLine.value.get(`${side}:${lineNo}`) ?? [];
}

function sbsMarkerClass(dl: DiffLine | null, side: "LEFT" | "RIGHT"): string {
  const anns = sbsFindings(dl, side);
  return anns.length ? `sbs-finding-marker sbs-finding-marker--${worstSeverity(anns)}` : "";
}

function sbsMarkerTitle(dl: DiffLine | null, side: "LEFT" | "RIGHT"): string | undefined {
  const anns = sbsFindings(dl, side);
  return anns.length ? anns.map((a) => a.title).join("; ") : undefined;
}

/** Scroll the rendered row for `(line, side)` into view — used by
 *  `useCommitReviewNav` (Task 2) to jump between findings. Looks up the
 *  `data-line-key` (inline mode) or `data-line-key-left`/`-right` (SBS mode)
 *  attribute set on each diff-line row below. No-op if the line isn't
 *  currently rendered (collapsed section, wrong mode, etc.). */
function scrollToFinding(line: number, side: "LEFT" | "RIGHT") {
  const key = `${side}:${line}`;
  const el = contentEl.value?.querySelector(
    `[data-line-key="${key}"],[data-line-key-left="${key}"],[data-line-key-right="${key}"]`,
  ) as HTMLElement | null;
  el?.scrollIntoView({ block: "center" });
}

defineExpose({ scrollToFinding, editing: computed(() => editingHunkIdx.value !== null) });

const hasContent = computed(() => {
  return props.diff && props.diff.hunks.length > 0;
});

const totalStats = computed(() => {
  if (!props.diff) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const hunk of props.diff.hunks) {
    for (const line of hunk.lines) {
      if (line.type === "add") additions++;
      else if (line.type === "delete") deletions++;
    }
  }
  return { additions, deletions };
});

function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

/** Detected language for syntax highlighting */
const language = computed(() => props.filePath ? detectLanguage(props.filePath) : null);

// R2 — module-level cache: keyed by content + language.
// highlightLine + safeHtml are called ONCE per unique line text
// instead of every render cycle. Cache is shared across all
// DiffViewer instances (e.g. CommitDiffViewer also imports hl).
const _dvHlCache = new Map<string, string>();
const _DV_HL_MAX = 5_000;

/** Highlight a line's content, returns pre-sanitized HTML safe for v-html. */
function hl(content: string): string {
  const lang = language.value;
  const key = content + '|' + (lang ?? '');
  const cached = _dvHlCache.get(key);
  if (cached) return cached;
  const html = safeHtml(highlightLine(content, lang));
  if (_dvHlCache.size < _DV_HL_MAX) _dvHlCache.set(key, html);
  return html;
}

// ─── Side-by-side: pair lines into left/right rows ─────
interface SbsPair {
  left: DiffLine | null;
  right: DiffLine | null;
  /** Word-diff HTML for the left (old) side, if available */
  leftHtml?: string;
  /** Word-diff HTML for the right (new) side, if available */
  rightHtml?: string;
}

// R3 — Single source of truth for the wordDiff computation.
//
// Before this refactor, `pairedHunks` (SBS mode) and `inlineWordDiff`
// (inline mode) each performed their own pass through the hunks AND
// called `wordDiff(del.content, add.content)` independently. The user
// only sees one mode at a time, but Vue's per-computed cache meant that
// toggling SBS ↔ inline ran the word-diff work twice over the diff's
// lifetime — wasted CPU.
//
// We now compute both shapes in one pass:
//   - `sbsByHunk` — the side-by-side pair list, ready for the SBS view
//   - `inlineMap` — the line-index → HTML map, ready for the inline view
//
// Both downstream computeds become thin field accessors that share the
// same underlying memoized value.
const _diffPaired = computed<{ sbsByHunk: SbsPair[][]; inlineMap: Map<string, string> }>(() => {
  const sbsByHunk: SbsPair[][] = [];
  const inlineMap = new Map<string, string>();
  if (!props.diff) return { sbsByHunk, inlineMap };

  for (let hIdx = 0; hIdx < props.diff.hunks.length; hIdx++) {
    const lines = props.diff.hunks[hIdx].lines;
    const pairs: SbsPair[] = [];
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type === "context") {
        pairs.push({ left: lines[i], right: lines[i] });
        i++;
        continue;
      }
      // Walk a consecutive delete-run, then a consecutive add-run.
      const delStart = i;
      while (i < lines.length && lines[i].type === "delete") i++;
      const addStart = i;
      while (i < lines.length && lines[i].type === "add") i++;
      const delCount = addStart - delStart;
      const addCount = i - addStart;
      const maxLen = Math.max(delCount, addCount);
      for (let j = 0; j < maxLen; j++) {
        const del = j < delCount ? lines[delStart + j] : null;
        const add = j < addCount ? lines[addStart + j] : null;
        const pair: SbsPair = { left: del, right: add };
        // Word-level diff only when both sides exist — compute ONCE
        // and populate both views.
        if (del && add) {
          const wd = wordDiff(del.content, add.content);
          pair.leftHtml = segmentsToHtml(wd.oldSegments);
          pair.rightHtml = segmentsToHtml(wd.newSegments);
          inlineMap.set(`${hIdx}:${delStart + j}`, pair.leftHtml);
          inlineMap.set(`${hIdx}:${addStart + j}`, pair.rightHtml);
        }
        pairs.push(pair);
      }
    }
    sbsByHunk.push(pairs);
  }
  return { sbsByHunk, inlineMap };
});

/** Precomputed paired lines for each hunk (SBS view). */
const pairedHunks = computed(() => _diffPaired.value.sbsByHunk);

/** Line-key → word-diff HTML map for the inline view. */
const inlineWordDiff = computed(() => _diffPaired.value.inlineMap);

/** Get word-diff HTML for a line in inline mode, falling back to syntax highlight */
function hlWord(hunkIdx: number, lineIdx: number, content: string): string {
  const key = `${hunkIdx}:${lineIdx}`;
  return inlineWordDiff.value.get(key) ?? hl(content);
}

// ─── Hunk navigation ────────────────────────────────────
const contentEl = ref<HTMLElement | null>(null);
const hunkEls = ref<HTMLElement[]>([]);
const currentHunkIdx = ref(0);

function setHunkRef(el: any, idx: number) {
  if (el) hunkEls.value[idx] = el as HTMLElement;
}

const hunkCount = computed(() => props.diff?.hunks.length ?? 0);

function goToHunk(idx: number) {
  if (idx < 0 || idx >= hunkCount.value) return;
  currentHunkIdx.value = idx;
  const el = hunkEls.value[idx];
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

function prevHunk() { goToHunk(currentHunkIdx.value - 1); }
function nextHunk() { goToHunk(currentHunkIdx.value + 1); }

// ─── Partial staging: line/hunk selection ───────────────
/**
 * Track which lines are selected: hunkIdx → Set of line indices.
 * Seeded from `initialSelection` prop so hosts that unmount/remount the
 * viewer (SplitCommitModal's collapsible rows) can preserve user picks.
 * We deep-clone so the viewer's internal mutations never leak back into
 * the host's Map via shared references.
 */
function cloneSelection(src: LineSelection | undefined): LineSelection {
  const copy: LineSelection = new Map();
  if (!src) return copy;
  for (const [hunkIdx, lines] of src.entries()) {
    copy.set(hunkIdx, new Set(lines));
  }
  return copy;
}
const lineSelection = ref<LineSelection>(cloneSelection(props.initialSelection));

/** Is a specific line selected? */
function isLineSelected(hunkIdx: number, lineIdx: number): boolean {
  return lineSelection.value.get(hunkIdx)?.has(lineIdx) ?? false;
}

/** Toggle a single line's selection */
function toggleLine(hunkIdx: number, lineIdx: number) {
  const sel = new Map(lineSelection.value);
  if (!sel.has(hunkIdx)) sel.set(hunkIdx, new Set());
  const lines = new Set(sel.get(hunkIdx)!);
  if (lines.has(lineIdx)) lines.delete(lineIdx); else lines.add(lineIdx);
  if (lines.size === 0) sel.delete(hunkIdx); else sel.set(hunkIdx, lines);
  lineSelection.value = sel;
  emit("selection-change", lineSelection.value);
}

/** Toggle all change lines in a hunk */
function toggleHunk(hunkIdx: number) {
  if (!props.diff) return;
  const hunk = props.diff.hunks[hunkIdx];
  const changeIndices: number[] = [];
  for (let i = 0; i < hunk.lines.length; i++) {
    if (hunk.lines[i].type !== "context") changeIndices.push(i);
  }
  const sel = new Map(lineSelection.value);
  const current = sel.get(hunkIdx);
  const allSelected = current && changeIndices.every((i) => current.has(i));
  if (allSelected) {
    sel.delete(hunkIdx);
  } else {
    sel.set(hunkIdx, new Set(changeIndices));
  }
  lineSelection.value = sel;
  emit("selection-change", lineSelection.value);
}

/** Is the whole hunk selected? */
function isHunkSelected(hunkIdx: number): boolean {
  if (!props.diff) return false;
  const hunk = props.diff.hunks[hunkIdx];
  const current = lineSelection.value.get(hunkIdx);
  if (!current) return false;
  return hunk.lines.every((l, i) => l.type === "context" || current.has(i));
}

/** Is the hunk partially selected? */
function isHunkIndeterminate(hunkIdx: number): boolean {
  const current = lineSelection.value.get(hunkIdx);
  if (!current || current.size === 0) return false;
  return !isHunkSelected(hunkIdx);
}

/** Count of selected change lines */
const selectedCount = computed(() => {
  let count = 0;
  for (const lines of lineSelection.value.values()) count += lines.size;
  return count;
});

/** Stage the whole hunk directly */
function stageHunk(hunkIdx: number) {
  if (!props.diff) return;
  const hunk = props.diff.hunks[hunkIdx];
  const sel = selectWholeHunk(hunk, hunkIdx);
  const patch = buildPatch(props.diff, sel);
  if (patch) emit("stage-patch", patch);
}

/** Stage selected lines */
function stageSelected() {
  if (!props.diff || selectedCount.value === 0) return;
  const patch = buildPatch(props.diff, lineSelection.value);
  if (patch) {
    emit("stage-patch", patch);
    lineSelection.value = new Map(); // Clear selection after staging
  }
}

/** Clear selection when diff changes */
watch(() => props.diff, () => {
  lineSelection.value = new Map();
  emit("selection-change", lineSelection.value);
});

// ─── Collapse unchanged: split long context runs ────────
const CONTEXT_VISIBLE = 3; // lines to show before/after changes

interface IndexedLine {
  line: DiffLine;
  origIdx: number; // original index within the hunk's lines array
}
interface CollapsedSection {
  type: "lines";
  lines: IndexedLine[];
}
interface CollapsedPlaceholder {
  type: "collapsed";
  count: number;
  hunkIdx: number;
  sectionIdx: number;
}
type HunkSection = CollapsedSection | CollapsedPlaceholder;

const expandedSections = ref(new Set<string>());

function sectionKey(hunkIdx: number, sectionIdx: number) {
  return `${hunkIdx}:${sectionIdx}`;
}

function toggleSection(hunkIdx: number, sectionIdx: number) {
  const key = sectionKey(hunkIdx, sectionIdx);
  const s = new Set(expandedSections.value);
  if (s.has(key)) s.delete(key); else s.add(key);
  expandedSections.value = s;
}

/** Wrap lines with their original index */
function indexed(lines: DiffLine[], startIdx: number): IndexedLine[] {
  return lines.map((line, i) => ({ line, origIdx: startIdx + i }));
}

/** Split a hunk's lines into sections, collapsing long context runs */
function collapseHunk(hunkIdx: number, lines: DiffLine[]): HunkSection[] {
  if (lines.length <= CONTEXT_VISIBLE * 2 + 2) {
    return [{ type: "lines", lines: indexed(lines, 0) }];
  }

  const sections: HunkSection[] = [];
  let sectionIdx = 0;
  let i = 0;

  while (i < lines.length) {
    // Find runs of context lines
    if (lines[i].type === "context") {
      let runStart = i;
      while (i < lines.length && lines[i].type === "context") i++;
      const runLen = i - runStart;

      if (runLen > CONTEXT_VISIBLE * 2 + 1) {
        const headEnd = CONTEXT_VISIBLE;
        const tailStart = CONTEXT_VISIBLE;

        sections.push({ type: "lines", lines: indexed(lines.slice(runStart, runStart + headEnd), runStart) });
        sectionIdx++;

        const collapsedCount = runLen - headEnd - tailStart;
        const key = sectionKey(hunkIdx, sectionIdx);
        if (expandedSections.value.has(key)) {
          sections.push({ type: "lines", lines: indexed(lines.slice(runStart + headEnd, i - tailStart), runStart + headEnd) });
        } else {
          sections.push({ type: "collapsed", count: collapsedCount, hunkIdx, sectionIdx });
        }
        sectionIdx++;

        sections.push({ type: "lines", lines: indexed(lines.slice(i - tailStart, i), i - tailStart) });
        sectionIdx++;
      } else {
        sections.push({ type: "lines", lines: indexed(lines.slice(runStart, i), runStart) });
        sectionIdx++;
      }
    } else {
      // Non-context: collect until next context
      let runStart = i;
      while (i < lines.length && lines[i].type !== "context") i++;
      sections.push({ type: "lines", lines: indexed(lines.slice(runStart, i), runStart) });
      sectionIdx++;
    }
  }
  return sections;
}

// ─── Minimap ──────────────────────────────────────────
const minimapCanvas = ref<HTMLCanvasElement | null>(null);
const MINIMAP_WIDTH = 48;

/** Flattened list of line types for minimap rendering */
const allLineTypes = computed(() => {
  if (!props.diff) return [];
  const types: Array<"context" | "add" | "delete"> = [];
  for (const hunk of props.diff.hunks) {
    for (const line of hunk.lines) {
      types.push(line.type);
    }
  }
  return types;
});

function drawMinimap() {
  const canvas = minimapCanvas.value;
  if (!canvas) return;
  const types = allLineTypes.value;
  if (types.length === 0) return;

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

  // Each line maps to a vertical slice
  const lineH = Math.max(1, containerHeight / types.length);

  for (let i = 0; i < types.length; i++) {
    const t = types[i];
    if (t === "context") continue; // skip context for cleaner look
    ctx.fillStyle = t === "add" ? "rgba(34, 197, 94, 0.6)" : "rgba(239, 68, 68, 0.6)";
    ctx.fillRect(0, i * lineH, MINIMAP_WIDTH, Math.max(lineH, 2));
  }

  // Draw viewport indicator
  const contentArea = contentEl.value;
  if (contentArea && contentArea.scrollHeight > 0) {
    const ratio = contentArea.scrollTop / contentArea.scrollHeight;
    const visibleRatio = contentArea.clientHeight / contentArea.scrollHeight;
    const vpY = ratio * containerHeight;
    const vpH = Math.max(visibleRatio * containerHeight, 10);
    // Tint with the theme's text color: light over the dark theme, dark over
    // the light one (a white tint vanishes on the light minimap background).
    const tint = getComputedStyle(canvas).getPropertyValue("--color-text").trim() || "#ffffff";
    ctx.fillStyle = tint;
    ctx.strokeStyle = tint;
    ctx.globalAlpha = 0.12;
    ctx.fillRect(0, vpY, MINIMAP_WIDTH, vpH);
    ctx.globalAlpha = 0.2;
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, vpY + 0.5, MINIMAP_WIDTH - 1, vpH - 1);
    ctx.globalAlpha = 1;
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

// Redraw minimap on diff change or scroll
watch(allLineTypes, () => nextTick(drawMinimap));
// The viewport tint follows the theme; repaint when it flips.
watch(useTheme().theme, () => nextTick(drawMinimap));

function onDiffScroll() {
  drawMinimap();
}
</script>

<template>
  <div class="diff-viewer">
    <!-- File header -->
    <div class="diff-header" v-if="filePath">
      <div class="diff-file-info">
        <span class="diff-file-name mono">{{ fileName(filePath) }}</span>
        <span class="diff-file-path muted">{{ filePath }}</span>
      </div>
      <div class="diff-header-right">
        <div class="diff-stats" v-if="hasContent">
          <span class="diff-stat diff-stat--add" v-if="totalStats.additions > 0">
            +{{ totalStats.additions }}
          </span>
          <span class="diff-stat diff-stat--del" v-if="totalStats.deletions > 0">
            -{{ totalStats.deletions }}
          </span>
        </div>
        <!-- Hunk navigation -->
        <div class="diff-hunk-nav" v-if="hasContent && hunkCount > 1">
          <button class="diff-nav-btn" @click="prevHunk" :disabled="currentHunkIdx <= 0" :title="t('diff.prevHunk')">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M6 2L6 10M6 2L3 5M6 2L9 5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <span class="diff-nav-count mono">{{ currentHunkIdx + 1 }}/{{ hunkCount }}</span>
          <button class="diff-nav-btn" @click="nextHunk" :disabled="currentHunkIdx >= hunkCount - 1" :title="t('diff.nextHunk')">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M6 10L6 2M6 10L3 7M6 10L9 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
        <!-- Toggle inline / side-by-side -->
        <div class="diff-mode-toggle" v-if="hasContent">
          <button
            class="diff-mode-btn"
            :class="{ 'diff-mode-btn--active': diffMode === 'inline' }"
            @click="emit('update:diffMode', 'inline')"
            :title="t('diff.modeInline')"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="1" y="2" width="12" height="2" rx="0.5" fill="currentColor" opacity="0.6"/><rect x="1" y="6" width="12" height="2" rx="0.5" fill="currentColor"/><rect x="1" y="10" width="12" height="2" rx="0.5" fill="currentColor" opacity="0.6"/></svg>
          </button>
          <button
            class="diff-mode-btn"
            :class="{ 'diff-mode-btn--active': diffMode === 'side-by-side' }"
            @click="emit('update:diffMode', 'side-by-side')"
            :title="t('diff.modeSideBySide')"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="1" y="1" width="5" height="12" rx="1" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="8" y="1" width="5" height="12" rx="1" stroke="currentColor" stroke-width="1.2" fill="none"/></svg>
          </button>
        </div>
        <!-- Stage selected (partial staging) -->
        <button
          v-if="selectable && selectedCount > 0"
          class="diff-stage-btn"
          @click="stageSelected"
          :title="t('diff.stageSelected', String(selectedCount))"
        >
          {{ t('diff.stageSelected', String(selectedCount)) }}
        </button>
        <!-- File history button -->
        <button
          v-if="filePath && fileHistory"
          class="diff-history-btn"
          @click="emit('open-file-history', filePath!)"
          :title="t('diff.fileHistory')"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.2"/><path d="M7 4.5V7l2 1.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <!-- Open in editor button -->
        <button
          v-if="filePath"
          class="diff-history-btn"
          @click="emit('open-in-editor', filePath!)"
          :title="t('diff.openInEditor')"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="2" y="2" width="10" height="10" rx="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M5 5l4 2-4 2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
    </div>

    <!-- Diff body: content + minimap -->
    <div class="diff-body" v-if="hasContent">

    <!-- Diff content: INLINE mode -->
    <div class="diff-content" ref="contentEl" v-if="diffMode === 'inline'" @scroll="onDiffScroll">
      <div
        v-for="(hunk, hunkIdx) in diff!.hunks"
        :key="hunkIdx"
        class="diff-hunk"
        :ref="(el) => setHunkRef(el, hunkIdx)"
      >
        <div class="hunk-header mono">
          <span class="hunk-header-text">{{ hunk.header }}</span>
          <!-- v3.11: edit this hunk in place. Disabled, not hidden, while
               another hunk is open, so the reason the action is unavailable is
               visible rather than mysterious. -->
          <button
            v-if="canEdit"
            class="hunk-edit-btn"
            :disabled="editingHunkIdx !== null"
            :title="editingHunkIdx !== null ? t('diff.editBusy') : t('diff.editHunk')"
            :aria-label="t('diff.editHunk')"
            @click="startHunkEdit(hunkIdx)"
          >✎</button>
          <button
            v-if="selectable"
            class="hunk-stage-btn"
            @click="stageHunk(hunkIdx)"
            :title="t('diff.stageHunk')"
          >{{ t('diff.stageHunk') }}</button>
          <label
            v-if="selectable"
            class="hunk-check"
            :title="t('diff.selectHunk')"
          >
            <input
              type="checkbox"
              :checked="isHunkSelected(hunkIdx)"
              :indeterminate="isHunkIndeterminate(hunkIdx)"
              @change="toggleHunk(hunkIdx)"
            />
          </label>
        </div>

        <template v-for="(section, sIdx) in collapseHunk(hunkIdx, hunk.lines)" :key="sIdx">
          <!-- Collapsed placeholder -->
          <div
            v-if="section.type === 'collapsed'"
            class="diff-collapsed"
            @click="toggleSection(section.hunkIdx, section.sectionIdx)"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M4 6h4M6 4v4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
            <span>{{ t('diff.collapsedLines', String(section.count)) }}</span>
          </div>
          <!-- Visible lines -->
          <table v-else class="diff-table">
            <tbody>
              <template v-for="(il, lineIdx) in section.lines" :key="lineIdx">
                <tr
                  class="diff-line"
                  :class="[
                    `diff-line--${il.line.type}`,
                    { 'diff-line--selected': selectable && isLineSelected(hunkIdx, il.origIdx) },
                  ]"
                  :data-line-key="lineKeyFor(il.line) ?? undefined"
                >
                  <td v-if="selectable" class="line-check">
                    <input
                      v-if="il.line.type !== 'context'"
                      type="checkbox"
                      :checked="isLineSelected(hunkIdx, il.origIdx)"
                      @change="toggleLine(hunkIdx, il.origIdx)"
                    />
                  </td>
                  <td class="line-no mono">{{ il.line.oldLineNo ?? '' }}</td>
                  <td class="line-no mono">{{ il.line.newLineNo ?? '' }}</td>
                  <td class="line-marker mono">
                    {{ il.line.type === 'add' ? '+' : il.line.type === 'delete' ? '-' : ' ' }}
                  </td>
                  <td class="line-content mono">
                    <span v-html="safeHtml(hlWord(hunkIdx, il.origIdx, il.line.content)) || '\u00a0'"></span>
                  </td>
                </tr>
                <!-- Commit Review (Task 1b, v3.7.0): inline finding rows, plain-text
                     interpolation only (findings come from an LLM, never v-html).
                     The <td> itself stays a plain table-cell box (no display
                     override) so `colspan` actually spans the full diff width;
                     `display: flex` lives on the inner wrapper div instead
                     (a `td` with `display: flex` stops being a table-cell in the
                     CSS box model, which makes the browser silently ignore
                     `colspan` and squeeze the row into column 1). -->
                <tr
                  v-for="f in findingsForLine(il.line)"
                  :key="f.id"
                  class="diff-finding-row"
                >
                  <td class="diff-finding-cell" :colspan="selectable ? 5 : 4">
                    <div class="diff-finding-body">
                      <span class="diff-finding-severity" :class="`diff-finding-severity--${f.severity}`">{{ findingSeverityLabel(f.severity) }}</span>
                      <span class="diff-finding-confidence mono">{{ f.confidence }}%</span>
                      <span class="diff-finding-title">{{ f.title }}</span>
                      <span class="diff-finding-detail">{{ f.message }}</span>
                      <button
                        type="button"
                        class="diff-finding-dismiss"
                        @click="emit('dismiss-finding', f.id!)"
                      >{{ t('commitReview.dismiss') }}</button>
                    </div>
                  </td>
                </tr>
              </template>
              <!-- v3.11 editable diff: a full-width escape row, the same shape
                   as the finding rows above and subject to the same trap. The
                   <td> stays a plain table-cell box (no display override) so
                   `colspan` actually spans the diff; any flex lives on an
                   inner div. A `td` with `display: flex` stops being a
                   table-cell and the browser silently ignores `colspan`. -->
              <tr v-if="editingHunkIdx === hunkIdx" class="diff-edit-row">
                <td class="diff-edit-cell" :colspan="selectable ? 5 : 4">
                  <div class="diff-edit-body">
                    <div class="diff-edit-head">
                      <span class="diff-edit-label">{{ t('diff.editHunk') }}</span>
                      <button type="button" class="diff-edit-btn diff-edit-btn--primary" @click="confirmHunkEdit">
                        {{ t('common.confirm') }}
                      </button>
                      <button type="button" class="diff-edit-btn" @click="cancelHunkEdit">
                        {{ t('common.cancel') }}
                      </button>
                    </div>
                    <p v-if="editError" class="diff-edit-error" role="alert">{{ editError }}</p>
                    <CodeEditor
                      v-model="editDraft"
                      :file-path="filePath"
                      :aria-label="t('diff.editHunk')"
                      :min-lines="4"
                      :max-lines="20"
                      autofocus
                    />
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </div>
    </div>

    <!-- Diff content: SIDE-BY-SIDE mode -->
    <div class="diff-content" ref="contentEl" v-else-if="diffMode === 'side-by-side'" @scroll="onDiffScroll">
      <div
        v-for="(hunk, hunkIdx) in diff!.hunks"
        :key="hunkIdx"
        class="diff-hunk"
      >
        <div class="hunk-header mono">
          <span class="hunk-header-text">{{ hunk.header }}</span>
          <button
            v-if="selectable"
            class="hunk-stage-btn"
            @click="stageHunk(hunkIdx)"
            :title="t('diff.stageHunk')"
          >{{ t('diff.stageHunk') }}</button>
          <label
            v-if="selectable"
            class="hunk-check"
            :title="t('diff.selectHunk')"
          >
            <input
              type="checkbox"
              :checked="isHunkSelected(hunkIdx)"
              :indeterminate="isHunkIndeterminate(hunkIdx)"
              @change="toggleHunk(hunkIdx)"
            />
          </label>
        </div>

        <table class="diff-table diff-table--sbs">
          <tbody>
            <tr
              v-for="(pair, pairIdx) in pairedHunks[hunkIdx]"
              :key="pairIdx"
              class="diff-line"
              :data-line-key-left="pair.left?.oldLineNo != null ? `LEFT:${pair.left.oldLineNo}` : undefined"
              :data-line-key-right="pair.right?.newLineNo != null ? `RIGHT:${pair.right.newLineNo}` : undefined"
            >
              <!-- Left side (old) -->
              <td
                class="line-no mono"
                :class="[pair.left ? `sbs-cell--${pair.left.type}` : 'sbs-cell--empty', sbsMarkerClass(pair.left, 'LEFT')]"
                :title="sbsMarkerTitle(pair.left, 'LEFT')"
              >
                {{ pair.left?.oldLineNo ?? '' }}
              </td>
              <td class="line-marker mono" :class="pair.left ? `sbs-cell--${pair.left.type}` : 'sbs-cell--empty'">
                {{ pair.left?.type === 'delete' ? '-' : pair.left?.type === 'context' ? ' ' : '' }}
              </td>
              <td class="line-content mono sbs-content" :class="pair.left ? `sbs-cell--${pair.left.type}` : 'sbs-cell--empty'">
                <span v-html="safeHtml(pair.leftHtml ?? (pair.left ? hl(pair.left.content) : '')) || '\u00a0'"></span>
              </td>
              <!-- Separator -->
              <td class="sbs-gutter"></td>
              <!-- Right side (new) -->
              <td
                class="line-no mono"
                :class="[pair.right ? `sbs-cell--${pair.right.type}` : 'sbs-cell--empty', sbsMarkerClass(pair.right, 'RIGHT')]"
                :title="sbsMarkerTitle(pair.right, 'RIGHT')"
              >
                {{ pair.right?.newLineNo ?? '' }}
              </td>
              <td class="line-marker mono" :class="pair.right ? `sbs-cell--${pair.right.type}` : 'sbs-cell--empty'">
                {{ pair.right?.type === 'add' ? '+' : pair.right?.type === 'context' ? ' ' : '' }}
              </td>
              <td class="line-content mono sbs-content" :class="pair.right ? `sbs-cell--${pair.right.type}` : 'sbs-cell--empty'">
                <span v-html="safeHtml(pair.rightHtml ?? (pair.right ? hl(pair.right.content) : '')) || '\u00a0'"></span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Minimap -->
    <div class="diff-minimap" @mousedown="onMinimapMouseDown">
      <canvas ref="minimapCanvas"></canvas>
    </div>

    </div><!-- /diff-body -->

    <!-- New untracked directory: list its files -->
    <div class="diff-new-dir" v-else-if="diff?.isDirectory">
      <!--
        A directory carrying its own .git: git never looks inside it, so there
        is no file list to show and none of the usual staging actions apply.
        Name the situation and offer the two things the app can actually do
        about it (issue #183).
      -->
      <div class="diff-nested-repo" v-if="diff.nestedRepo">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
            stroke="var(--color-accent)" stroke-width="1.5" fill="rgba(139,92,246,0.08)"/>
          <circle cx="12" cy="13" r="2.2" stroke="var(--color-accent)" stroke-width="1.5"/>
        </svg>
        <span class="diff-nested-repo-title">{{ t('diff.nestedRepo') }}</span>
        <span class="mono diff-nested-repo-path">{{ diff.path }}</span>
        <p class="diff-nested-repo-hint muted">{{ t('diff.nestedRepoHint') }}</p>
        <div class="diff-nested-repo-actions">
          <button type="button" class="diff-nested-repo-open" @click="emit('open-repo-tab', diff.path)">
            {{ t('diff.nestedRepoOpen') }}
          </button>
          <button type="button" class="diff-nested-repo-ignore" @click="emit('add-to-gitignore', diff.path)">
            {{ t('diff.nestedRepoIgnore') }}
          </button>
        </div>
      </div>
      <!-- Dir header -->
      <div class="diff-dir-header" v-if="!diff.nestedRepo">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
            stroke="var(--color-accent)" stroke-width="1.5" fill="rgba(139,92,246,0.08)"/>
        </svg>
        <span class="diff-dir-header-title">{{ t('diff.newFolder') }}</span>
        <span class="diff-dir-header-count muted">{{ t('diff.newFolderCount', diff.newFiles?.length ?? 0) }}</span>
      </div>
      <!-- File list -->
      <ul class="diff-dir-files" v-if="!diff.nestedRepo && diff.newFiles?.length">
        <li
          v-for="f in diff.newFiles"
          :key="f"
          class="diff-dir-file"
          :class="{ 'diff-dir-file--active': filePath === f }"
          tabindex="0"
          role="button"
          @click="emit('select-dir-file', f)"
          @dblclick="onFileItemDblClick"
          @keydown.enter="emit('select-dir-file', f)"
        >
          <span class="diff-dir-badge">A</span>
          <div class="diff-dir-info">
            <span class="mono diff-dir-name">{{ f.split('/').pop() }}</span>
            <span class="diff-dir-path muted">{{ f }}</span>
          </div>
          <svg class="diff-dir-arrow" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M5 3l4 4-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </li>
      </ul>
    </div>

    <!-- Empty / no diff (binary or truly empty file) -->
    <div class="diff-empty" v-else-if="filePath">
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" stroke="var(--color-text-muted)" stroke-width="1.5" opacity="0.4"/>
        <polyline points="14,2 14,8 20,8" stroke="var(--color-text-muted)" stroke-width="1.5" opacity="0.4"/>
      </svg>
      <span class="diff-empty-text">{{ t('diff.noDiff') }}</span>
      <span class="diff-empty-hint muted">{{ t('diff.noDiffHint') }}</span>
    </div>

    <!-- No file selected -->
    <div class="diff-empty" v-else>
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M15 15l-2 5L9 9l11 4-5 2zm0 0l5 5" stroke="var(--color-text-muted)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.4"/>
      </svg>
      <span class="diff-empty-text">{{ t('diff.selectFile') }}</span>
    </div>
  </div>
</template>

<style scoped>
/* ─── v3.11 editable diff ─────────────────────────────── */
.hunk-edit-btn {
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--color-text-secondary);
  padding: 0 6px;
  font-size: 12px;
}
.hunk-edit-btn:disabled { opacity: 0.4; cursor: default; }
.hunk-edit-btn:hover:not(:disabled) { color: var(--color-accent); }

/* No display override here: see the template comment. */
.diff-edit-cell {
  padding: 0;
  background: var(--color-bg-secondary);
  border-top: 1px solid var(--color-border);
  border-bottom: 1px solid var(--color-border);
}
.diff-edit-body { padding: 8px 12px; }
.diff-edit-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.diff-edit-label {
  font-size: 11px;
  color: var(--color-text-secondary);
  margin-right: auto;
}
.diff-edit-btn {
  border: 1px solid var(--color-border);
  background: transparent;
  border-radius: var(--radius-sm);
  padding: 2px 10px;
  font-size: 11px;
  cursor: pointer;
  color: var(--color-text);
}
.diff-edit-btn--primary {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-accent-text);
}
.diff-edit-error {
  margin: 0 0 6px;
  font-size: 11px;
  color: var(--color-danger);
}

.diff-viewer {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.diff-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 16px;
  background: var(--color-bg-secondary);
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
}

.diff-file-info {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.diff-file-name {
  font-size: var(--text-md);
  font-weight: var(--font-semibold);
  flex-shrink: 0;
}

.diff-file-path {
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-header-right {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.diff-stats {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.diff-stat {
  font-size: var(--text-base);
  font-weight: var(--font-semibold);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.diff-stat--add {
  color: var(--color-success);
}

.diff-stat--del {
  color: var(--color-danger);
}

/* ─── Mode toggle ────────────────────────────────────── */
.diff-mode-toggle {
  display: flex;
  gap: 2px;
  background: var(--color-bg-tertiary);
  border-radius: 6px;
  padding: 2px;
}

.diff-mode-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 24px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}

.diff-mode-btn:hover {
  color: var(--color-text);
}

.diff-mode-btn--active {
  background: var(--color-bg-secondary);
  color: var(--color-accent);
  box-shadow: var(--shadow-xs);
}

/* ─── Diff body (content + minimap) ───────────────────── */
.diff-body {
  flex: 1;
  display: flex;
  overflow: hidden;
  position: relative;
}

.diff-content {
  flex: 1;
  overflow: auto;
}

/* ─── Minimap ────────────────────────────────────────── */
.diff-minimap {
  width: 48px;
  flex-shrink: 0;
  background: var(--color-bg-secondary);
  border-left: 1px solid var(--color-border);
  cursor: pointer;
  position: relative;
}

.diff-minimap canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.diff-hunk {
  margin-bottom: 2px;
}

.hunk-header {
  padding: 6px 16px;
  font-size: var(--text-xs);
  color: var(--color-text-subtle);
  background: var(--color-bg-tertiary);
  border-bottom: 1px solid var(--color-border);
  position: sticky;
  top: 0;
  z-index: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.diff-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
}

/* ─── Inline mode lines ──────────────────────────────── */
.diff-line {
  line-height: 1.5;
}

.diff-line--context {
  background: var(--color-bg);
}

.diff-line--add {
  background: var(--color-success-soft);
}

.diff-line--delete {
  background: var(--color-danger-soft);
}

/* Commit Review (Task 1b, v3.7.0) — inline finding row. */
.diff-finding-row {
  background: var(--color-bg-secondary);
}

/* Plain table-cell box on purpose (no display override) — this is what
   makes `colspan` on the <td> actually span the full diff width. Flex
   layout lives on `.diff-finding-body` (the inner div) instead: a `td`
   with `display: flex` stops being a table-cell in the CSS box model, so
   the browser silently ignores `colspan` and the row collapses into
   column 1 (the 48px `.line-no` column). */
.diff-finding-cell {
  padding: 0;
  border-top: 1px dashed var(--color-border);
  border-bottom: 1px dashed var(--color-border);
}

.diff-finding-body {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-3);
  padding: var(--space-2) 12px;
}

.diff-finding-severity {
  flex-shrink: 0;
  padding: 1px var(--space-2);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
  border-radius: var(--radius-sm);
  color: #fff;
}
.diff-finding-severity--risk { background: var(--color-danger, #dc2626); }
.diff-finding-severity--suggestion { background: var(--color-warning, #d97706); }
.diff-finding-severity--nit { background: var(--color-text-muted, #6e7681); }

.diff-finding-confidence {
  flex-shrink: 0;
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
}

.diff-finding-title {
  font-weight: var(--font-weight-semibold);
  color: var(--color-text);
}

.diff-finding-detail {
  color: var(--color-text-muted);
  flex: 1 1 100%;
}

.diff-finding-dismiss {
  flex-shrink: 0;
  margin-left: auto;
  padding: 1px var(--space-3);
  font-size: var(--font-size-xs);
  background: transparent;
  color: var(--color-text-muted);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background var(--transition-hover), color var(--transition-hover);
}

.diff-finding-dismiss:hover {
  background: var(--color-bg-tertiary);
  color: var(--color-text);
}

/* Side-by-side mode (decision D4): a gutter severity marker only, no card. */
.sbs-finding-marker {
  box-shadow: inset 2px 0 0 0 var(--color-text-muted);
}
.sbs-finding-marker--risk { box-shadow: inset 2px 0 0 0 var(--color-danger, #dc2626); }
.sbs-finding-marker--suggestion { box-shadow: inset 2px 0 0 0 var(--color-warning, #d97706); }
.sbs-finding-marker--nit { box-shadow: inset 2px 0 0 0 var(--color-text-muted, #6e7681); }

.line-no {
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
}

.diff-line--add .line-no:nth-child(2) {
  color: var(--color-success);
  opacity: 0.7;
}

.diff-line--delete .line-no:first-child {
  color: var(--color-danger);
  opacity: 0.7;
}

.line-marker {
  width: 20px;
  min-width: 20px;
  padding: 0 4px;
  text-align: center;
  font-size: var(--text-base);
  color: var(--color-text-muted);
  user-select: none;
  vertical-align: top;
}

.diff-line--add .line-marker {
  color: var(--color-success);
  font-weight: var(--font-bold);
}

.diff-line--delete .line-marker {
  color: var(--color-danger);
  font-weight: var(--font-bold);
}

.line-content {
  vertical-align: top;
  padding: 0 12px;
  font-size: var(--text-base);
  /* Never truncate code: soft-wrap long lines, keep indentation. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.diff-line--add .line-content {
  color: var(--color-text);
}

.diff-line--delete .line-content {
  color: var(--color-text);
  opacity: 0.8;
}

/* ─── Side-by-side mode ──────────────────────────────── */
.diff-table--sbs {
  table-layout: fixed;
}

.diff-table--sbs .line-no {
  width: 40px;
  min-width: 40px;
  padding: 0 6px;
}

.diff-table--sbs .line-marker {
  width: 18px;
  min-width: 18px;
  padding: 0 2px;
}

.diff-table--sbs .sbs-content {
  width: calc(50% - 60px);
  padding: 0 8px;
  font-size: var(--text-base);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.sbs-gutter {
  width: 4px;
  min-width: 4px;
  background: var(--color-border);
  padding: 0;
}

.sbs-cell--context {
  background: var(--color-bg);
}

.sbs-cell--delete {
  background: var(--color-danger-soft);
}

.sbs-cell--add {
  background: var(--color-success-soft);
}

.sbs-cell--empty {
  background: var(--color-bg-tertiary);
  opacity: 0.5;
}

.sbs-cell--delete.line-marker,
.sbs-cell--add.line-marker {
  font-weight: var(--font-bold);
}

.sbs-cell--delete.line-marker {
  color: var(--color-danger);
}

.sbs-cell--add.line-marker {
  color: var(--color-success);
}

.sbs-cell--delete.line-no {
  color: var(--color-danger);
  opacity: 0.7;
}

.sbs-cell--add.line-no {
  color: var(--color-success);
  opacity: 0.7;
}

/* ─── File history button ────────────────────────────── */
.diff-history-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 24px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-bg-tertiary);
  color: var(--color-text-muted);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}

.diff-history-btn:hover {
  background: var(--color-border);
  color: var(--color-accent);
}

/* ─── Hunk navigation ────────────────────────────────── */
.diff-hunk-nav {
  display: flex;
  align-items: center;
  gap: 4px;
}

.diff-nav-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-bg-tertiary);
  color: var(--color-text-muted);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}

.diff-nav-btn:hover:not(:disabled) {
  background: var(--color-border);
  color: var(--color-text);
}

.diff-nav-btn:disabled {
  opacity: 0.3;
  cursor: default;
}

.diff-nav-count {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  min-width: 28px;
  text-align: center;
}

/* ─── Collapsed context ──────────────────────────────── */
.diff-collapsed {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 4px 16px;
  font-size: var(--text-xs);
  color: var(--color-accent);
  background: var(--color-bg-tertiary);
  cursor: pointer;
  user-select: none;
  border-top: 1px dashed var(--color-border);
  border-bottom: 1px dashed var(--color-border);
  transition: background var(--transition-fast);
}

.diff-collapsed:hover {
  background: var(--color-bg-secondary);
}

/* ─── Empty states ───────────────────────────────────── */
.diff-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 40px;
}

.diff-empty-text {
  font-size: var(--text-lg);
  color: var(--color-text-muted);
}

.diff-empty-hint {
  font-size: var(--text-base);
}

/* New directory listing */
.diff-new-dir {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

/*
 * Nested repository panel (issue #183). A directory carrying its own .git has
 * no file list and no staging actions, so this replaces both with the two
 * things the app can do about it.
 */
.diff-nested-repo {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  margin: auto;
  padding: 24px 28px;
  max-width: 460px;
  text-align: center;
}

.diff-nested-repo-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text);
}

.diff-nested-repo-path {
  font-size: 12px;
  color: var(--color-text-muted);
  word-break: break-all;
}

.diff-nested-repo-hint {
  font-size: 12px;
  line-height: 1.5;
  margin: 4px 0 0;
}

.diff-nested-repo-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}

.diff-nested-repo-actions button {
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 500;
  color: var(--color-text);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.diff-nested-repo-actions button:hover {
  border-color: var(--color-accent);
}

.diff-dir-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 20px 10px;
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
  background: var(--color-bg-secondary);
}

.diff-dir-header-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text);
}

.diff-dir-header-count {
  font-size: 11px;
  margin-left: 4px;
}

.diff-dir-files {
  list-style: none;
  flex: 1;
  overflow-y: auto;
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.diff-dir-file {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 12px;
  border-radius: 6px;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  cursor: pointer;
  /* inset shadow = no layout shift */
  box-shadow: inset 3px 0 0 transparent;
  transition: background 0.1s, box-shadow 0.1s;
}

.diff-dir-file:hover {
  background: var(--color-bg-tertiary);
}

.diff-dir-file:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: -2px;
}

.diff-dir-file--active {
  background: var(--color-bg-tertiary);
  box-shadow: inset 3px 0 0 var(--color-accent);
}

.diff-dir-badge {
  font-size: var(--text-xs);
  font-weight: var(--font-bold);
  color: var(--color-success);
  width: 14px;
  text-align: center;
  flex-shrink: 0;
  font-family: var(--font-mono);
}

.diff-dir-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.diff-dir-name {
  font-size: var(--text-base);
  font-weight: var(--font-medium);
  color: var(--color-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-dir-path {
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-dir-arrow {
  color: var(--color-text-muted);
  flex-shrink: 0;
  opacity: 0;
  transition: opacity var(--transition-fast);
}

.diff-dir-file:hover .diff-dir-arrow,
.diff-dir-file--active .diff-dir-arrow {
  opacity: 1;
}

/* ─── Partial staging controls ──────────────────────── */
.diff-stage-btn {
  padding: 3px 10px;
  font-size: var(--text-xs);
  font-weight: var(--font-semibold);
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-accent);
  color: var(--color-accent-text);
  cursor: pointer;
  transition: opacity var(--transition-fast);
  white-space: nowrap;
}

.diff-stage-btn:hover {
  opacity: 0.85;
}

.hunk-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.hunk-header-text {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hunk-stage-btn {
  padding: 1px 8px;
  font-size: var(--text-xs);
  font-weight: var(--font-semibold);
  border: 1px solid var(--color-accent);
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--color-accent);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast), color var(--transition-fast);
}

.hunk-stage-btn:hover {
  background: var(--color-accent);
  color: var(--color-accent-text);
}

.hunk-check {
  display: flex;
  align-items: center;
  cursor: pointer;
  flex-shrink: 0;
}

.hunk-check input[type="checkbox"] {
  width: 13px;
  height: 13px;
  accent-color: var(--color-accent);
  cursor: pointer;
}

.line-check {
  width: 22px;
  min-width: 22px;
  padding: 0 2px;
  text-align: center;
  vertical-align: top;
}

.line-check input[type="checkbox"] {
  width: 12px;
  height: 12px;
  accent-color: var(--color-accent);
  cursor: pointer;
}

.diff-line--selected {
  background: var(--color-accent-soft) !important;
}
</style>
