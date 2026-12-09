<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { GitLogEntry, GitBranch } from "../utils/backend";
import { buildLaneIndex, computeDagLayout, mergeLaneIsClear, parseRefs, type DagEdge, type DagLayout, type DagNode } from "../utils/dagLayout";
import { EMPTY_PIN, TRUNK_NAMES, layoutFingerprint, nextTrunkPin, refsSignature, type TrunkPin } from "../utils/graphLayoutPin";
import { useI18n } from "../composables/useI18n";
import Avatar from "./Avatar.vue";
import AiSparkle from "./AiSparkle.vue";
import { useCommitMessage } from "../composables/useCommitMessage";
import { filterCommitsLocal } from "../composables/useCommitSearch";
import { useWorkspaceScope } from "../composables/useWorkspaceScope";
import { PR_PANEL_KEY, type PrPanelState } from "../composables/usePrPanel";
import { useBranchPrSearch } from "../composables/useBranchPrSearch";
import { useResizeObserver } from "../composables/useResizeObserver";
import { useStickyWidth } from "../composables/useStickyWidth";
import { useTheme } from "../composables/useTheme";
import { useStacks } from "../composables/useStacks";
import { stackMenuFor, type StackMenuItems } from "../composables/useStackActions";
import { clampMenuToWindow } from "../utils/contextMenu";
import { useCommitSelection, orderSelection, COMBINE_MAX } from "../composables/useCommitSelection";
import { bisectEndpoints } from "../utils/bisectEndpoints";
import { isToggleModifier } from "../utils/platform";
import { preventShiftSelect } from "../composables/useLineRange";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const { activeScope, clearScope } = useWorkspaceScope();

const props = defineProps<{
  /** A merge, rebase, bisect… is in progress: no bisect can start. */
  operationInProgress?: boolean;
  commits: GitLogEntry[];
  selectedHash?: string | null;
  /** Current branch name for highlighting */
  currentBranch?: string;
  /**
   * SHA of the fork-point commit (from `git merge-base HEAD <upstream>`).
   * Commits at or "below" this SHA (older commits, shared history) are
   * rendered with reduced opacity so branch-specific commits stand out.
   * Optional — no dimming when absent or empty.
   */
  forkPointSha?: string;
  /** The repository can take a new GitHub issue (#301): offer it in the menu. */
  canCreateIssue?: boolean;
  repoStats?: { staged: number; unstaged: number; untracked: number; conflicted: number; added: number; modified: number; deleted: number; renamed: number };
  branches?: GitBranch[];
  worktreeBranches?: Set<string>;
  /** Branches of registered AI tasks (v3.13: `task/<name>`), which can merge back. */
  aiTaskBranches?: Set<string>;
  stashes?: any[];
  /** Map of commit SHA → submodule pointer changes, for the Git Tree badge (v2.15.1). */
  submoduleChanges?: Record<string, Array<{ path: string; pointedSha: string }>>;
  /** Map of head-branch name → its open PR, for the "#<number>" ref badge. */
  branchPrs?: Record<string, { number: number; title: string }>;
  /** Repo path — lets the `#<number>` graph search fall back to a forge lookup. */
  cwd?: string;
  hasMore?: boolean;
  loadingMore?: boolean;
  /** Number of commits hidden by the active monorepo scope (v2.21.0). */
  hiddenCommitCount?: number;
  /** User-pinned local branch names for the active repo. Pinned branches get a star in the tree. */
  pinnedBranches?: string[];
  /** Filter commits to current branch only when set to "current". */
  logBranchFilter?: "all" | "current";
  /** Filter commits to the current user's commits when set to "mine". */
  logAuthorFilter?: "all" | "mine";
  /** Commit-draft summary, previewed on the WIP row ("// WIP: <summary>"). */
  wipSummary?: string;
  /**
   * v4 workspace pane: no writing affordance (context menus, double-click
   * checkout, scope chip, WIP and submodule inline actions). Selection,
   * multi-selection, filters, search and paging stay. Default false (v3).
   */
  readOnly?: boolean;
}>();

type CommitEvent =
  | "select-commit"
  | "change-view"
  | "edit-commit"
  | "split-commit"
  | "checkout-commit"
  | "checkout-branch"
  | "reset-to-commit"
  | "revert-commit"
  | "create-branch-from-commit"
  | "tag-commit"
  | "cherry-pick-commit"
  | "cherry-pick-commit-wip"
  | "bisect-from-here"
  | "view-on-forge"
  | "create-issue"
  | "delete-tag"
  | "merge-into-current"
  | "rebase-onto-current"
  | "force-push-branch"
  | "pin-branch"
  | "unpin-branch"
  | "view-submodule"
  | "apply-stash"
  | "pop-stash"
  | "drop-stash";

const emit = defineEmits<{
  "select-commit": [hash: string];
  /** Open the combined diff of a multi-selection (hashes in graph row order). */
  "open-combined": [hashes: string[]];
  "change-view": [mode: "changes" | "history"];
  "edit-commit": [entry: GitLogEntry];
  "split-commit": [entry: GitLogEntry];
  "checkout-commit": [entry: GitLogEntry];
  "checkout-branch": [name: string, isRemote?: boolean];
  "reset-to-commit": [entry: GitLogEntry, mode?: "soft" | "mixed" | "hard" | "keep"];
  "revert-commit": [entry: GitLogEntry];
  "create-branch-from-commit": [entry: GitLogEntry];
  "tag-commit": [entry: GitLogEntry];
  "cherry-pick-commit": [entry: GitLogEntry];
  "cherry-pick-commit-wip": [entry: GitLogEntry];
  /** Guided bisect: this commit is good, HEAD is bad. */
  "bisect-from-here": [entry: GitLogEntry];
  /** Guided bisect between two selected commits (full hashes). */
  "bisect-between": [good: string, bad: string];
  "view-on-forge": [entry: GitLogEntry];
  /** "Create issue from commit" (#301). */
  "create-issue": [entry: GitLogEntry];
  "delete-branch": [name: string, hasLocal: boolean, hasRemote: boolean, remoteName?: string];
  "delete-worktree": [branch: string];
  "merge-delete-worktree": [branch: string];
  "delete-tag": [name: string, hasLocal: boolean, hasRemote: boolean];
  "merge-into-current": [name: string];
  "rebase-onto-current": [name: string];
  "force-push-branch": [];
  "pin-branch": [name: string];
  "unpin-branch": [name: string];
  /** Stacked branches (v3.14): "Stack on…", "Unstack", "Restack…" of a local branch. */
  "stack-on": [name: string];
  "unstack": [name: string];
  "restack": [name: string];
  "view-submodule": [path: string];
  "apply-stash": [index: number];
  "pop-stash": [index: number];
  "drop-stash": [index: number];
  "wip-discard-all": [];
  "wip-stash": [];
  "wip-quick-stash": [];
  "wip-quick-stash-ai": [];
  "load-more": [];
  /** Hash of the deepest visible row — lets a forced log reload keep that depth. */
  "view-anchor": [hash: string | null];
  /** Asks the parent to lazy-load branches — fired on search focus so the
   * branch autocomplete has data even when the graph is the first view. */
  "load-branches": [];
  "set-log-branch-filter": [filter: "all" | "current"];
  "set-log-author-filter": [filter: "all" | "mine"];
}>();

// ─── Context menu (v1.9) ─────────────────────────────
interface CommitCtxMenu {
  visible: boolean;
  x: number;
  y: number;
  entry: GitLogEntry | null;
  /** Index in the displayed list — used to restrict some actions to HEAD. */
  idx: number;
  /** The specific branch name that was right-clicked (if any). */
  clickedBranch?: string;
  /** The type of ref that was right-clicked (if any). */
  clickedBranchType?: "head" | "branch" | "remote" | "tag" | "stash";
  /** The specific tag name that was right-clicked (if any). */
  clickedTag?: string;
  /** The specific stash index that was right-clicked (if any). */
  clickedStashIndex?: number;
}
const ctxMenu = ref<CommitCtxMenu>({ visible: false, x: 0, y: 0, entry: null, idx: -1 });

/** True when a local branch is user-pinned in the active repo. */
function isBranchPinned(name: string): boolean {
  return (props.pinnedBranches ?? []).includes(name);
}

/** Toggle the pin state of the right-clicked local branch. */
function onCtxTogglePin() {
  const name = ctxMenu.value.clickedBranch;
  if (!name) return;
  if (isBranchPinned(name)) emit("unpin-branch", name);
  else emit("pin-branch", name);
  closeCommitContextMenu();
}

// ─── Stacked branches (v3.14) ─────────────────────────
const stacks = useStacks();
const NO_STACK_ITEMS: StackMenuItems = { stackOn: false, unstack: false, restack: false };
/** The stack items of the right-clicked ref: local branches only. */
const ctxStackItems = computed<StackMenuItems>(() => {
  const name = ctxMenu.value.clickedBranch;
  if (!name || ctxMenu.value.clickedBranchType !== "branch") return NO_STACK_ITEMS;
  return stackMenuFor(stacks, name);
});
const hasCtxStackItems = computed(
  () => ctxStackItems.value.stackOn || ctxStackItems.value.unstack || ctxStackItems.value.restack,
);
function onCtxStack(event: "stack-on" | "unstack" | "restack") {
  const name = ctxMenu.value.clickedBranch;
  closeCommitContextMenu();
  if (!name) return;
  if (event === "stack-on") emit("stack-on", name);
  else if (event === "unstack") emit("unstack", name);
  else emit("restack", name);
}

// Sub-menu collision detection (v2.14)
const resetSubMenuPos = ref({ flipLeft: false, flipUp: false });
const copySubMenuPos = ref({ flipLeft: false, flipUp: false });

function onResetSubMenuEnter(e: MouseEvent) {
  const item = e.currentTarget as HTMLElement;
  const rect = item.getBoundingClientRect();
  const { innerWidth: windowWidth, innerHeight: windowHeight } = window;
  const subMenuWidth = 280; // Should match min-width in CSS
  const subMenuHeight = 120; // Approx height for 3 items + padding

  resetSubMenuPos.value = {
    flipLeft: rect.right + subMenuWidth > windowWidth,
    flipUp: rect.top + subMenuHeight > windowHeight,
  };
}

function onCopySubMenuEnter(e: MouseEvent) {
  const item = e.currentTarget as HTMLElement;
  const rect = item.getBoundingClientRect();
  const { innerWidth: windowWidth, innerHeight: windowHeight } = window;
  const subMenuWidth = 280;
  const subMenuHeight = 200;

  copySubMenuPos.value = {
    flipLeft: rect.right + subMenuWidth > windowWidth,
    flipUp: rect.top + subMenuHeight > windowHeight,
  };
}

function openCommitContextMenu(e: MouseEvent, entry: GitLogEntry, idx: number, branchName?: string, branchType?: any) {
  // Read-only: no menu, not even the webview's native one.
  if (props.readOnly) { e.preventDefault(); return; }
  if (entry.hashFull === "WIP") return;
  e.preventDefault();
  e.stopPropagation();
  // Without a multi-selection, select the commit first (as before v3.15).
  // With one, a right-click never changes it: on a member the menu acts on
  // the selection, on any other row on that row only (`ctxMenu.entry`); the
  // selection and the right rail stay as they are.
  if (multiSet.value.size < 2) {
    selection.clear();
    emit("select-commit", entry.hashFull);
  }
  const tag = branchType === "tag" ? branchName : undefined;

  // Identify if this is a stash commit
  const refs = commitRefs(entry);
  let stashIdx: number | undefined;
  if (branchType === "stash" || refs.some(r => r.type === "stash")) {
    const stash = props.stashes?.find((s) => s.hash === entry.hashFull);
    if (stash) {
      stashIdx = stash.index;
    } else if (entry.refs.includes("refs/stash") || entry.refs.includes("(stash)")) {
      // Fallback: if it has the tip-of-stash ref, it's stash@{0}
      stashIdx = 0;
    }
  }

  // If we right-clicked the row (no branchName) but there are tags,
  // we could potentially pick one, but it's ambiguous.
  // For now, we only show tag deletion if a specific tag badge was right-clicked.

  // If no branchName provided, pick a candidate branch from the commit refs if any
  let finalBranchName = branchName;
  let finalBranchType = branchType;

  if (!finalBranchName && !tag && stashIdx === undefined) {
    const branchesAtCommit = refs.filter(r => r.type === 'branch' || r.type === 'remote');
    if (branchesAtCommit.length > 0) {
      // Prioritize branches that are NOT the current one (v2.14)
      const notCurrent = branchesAtCommit.find(r => r.name !== props.currentBranch);
      const candidate = notCurrent || branchesAtCommit[0];
      finalBranchName = candidate.name;
      finalBranchType = candidate.type;
    }
  }

  ctxMenu.value = {
    visible: true,
    x: e.clientX,
    y: e.clientY,
    entry,
    idx,
    clickedBranch: finalBranchName,
    clickedBranchType: finalBranchType || (stashIdx !== undefined ? "stash" : undefined),
    clickedTag: tag,
    clickedStashIndex: stashIdx,
  };

  // Keep menu within window bounds (v2.14)
  nextTick(() => {
    const menu = document.querySelector('.commit-ctx-menu') as HTMLElement;
    if (!menu) return;
    Object.assign(ctxMenu.value, clampMenuToWindow(ctxMenu.value, menu));
  });
}

/**
 * True when the checkout action should be disabled:
 * - We are already on the branch being clicked
 * - Or we are checking out a commit that is already HEAD (and no specific branch was clicked)
 */
const isCheckoutDisabled = computed(() => {
  if (!ctxMenu.value.entry) return true;
  if (ctxMenu.value.clickedBranch) {
    return ctxMenu.value.clickedBranch === props.currentBranch;
  }
  return isCtxEntryHead.value;
});

function closeCommitContextMenu() {
  ctxMenu.value.visible = false;
}

function onBranchDblClick(branch: { name: string, type: string }) {
  if (props.readOnly) return;
  window.getSelection()?.removeAllRanges();
  const name = branch.type === 'remote'
    ? branch.name.slice(branch.name.indexOf('/') + 1)
    : branch.name;
  emit('checkout-branch', name, branch.type === 'remote');
}

function onRowDblClick(e: MouseEvent, entry: GitLogEntry) {
  // Two quick modifier clicks build a multi-selection: never a checkout.
  if (isToggleModifier(e) || e.shiftKey) return;
  if (entry.hashFull === 'WIP') return;
  if (isCurrent(entry)) return;
  const refs = commitRefs(entry);
  const branch = refs.find(r => r.type === 'branch') ?? refs.find(r => r.type === 'remote');
  if (!branch) return;
  onBranchDblClick(branch);
}

function onCtxEmit(event: CommitEvent, mode?: "soft" | "mixed" | "hard" | "keep", branchName?: string, branchType?: any) {
  const entry = ctxMenu.value.entry;
  if (!entry) return;
  if (event === "reset-to-commit") {
    (emit as any)(event, entry, mode);
  } else if (event === "checkout-commit") {
    (emit as any)(event, entry, branchName, branchType);
  } else {
    (emit as any)(event, entry);
  }
  closeCommitContextMenu();
}

async function onCtxCopySha(full: boolean) {
  const sha = full ? ctxMenu.value.entry?.hashFull : ctxMenu.value.entry?.hash;
  if (sha) await navigator.clipboard.writeText(sha);
  closeCommitContextMenu();
}

async function onCtxCopyBranchName() {
  if (ctxMenu.value.clickedBranch) {
    await navigator.clipboard.writeText(ctxMenu.value.clickedBranch);
  }
  closeCommitContextMenu();
}

async function onCtxCopySummary() {
  const entry = ctxMenu.value.entry;
  if (entry) await navigator.clipboard.writeText(entry.message);
  closeCommitContextMenu();
}

async function onCtxCopyDescription() {
  const entry = ctxMenu.value.entry;
  if (entry?.body) await navigator.clipboard.writeText(entry.body);
  closeCommitContextMenu();
}

const branchToDelete = computed(() => {
  if (!ctxMenu.value.clickedBranch || !props.branches) return null;
  const name = ctxMenu.value.clickedBranch;
  const type = ctxMenu.value.clickedBranchType;

  if (type === "branch" || type === "head") {
    // Standard local branch (or current branch HEAD -> ...)
    const local = props.branches.find((b) => b.name === name && !b.isRemote);
    if (!local) {
      // Fallback: if we can't find it in props.branches, but the graph says it's a branch,
      // it's likely a local branch we just created or haven't loaded yet.
      return { name, localName: name, hasLocal: true, hasRemote: false };
    }
    const remote = props.branches.find(
      (b) => b.isRemote && (b.name === `origin/${name}` || b.name === local.upstream),
    );
    return { name, localName: name, remoteName: remote?.name, hasLocal: true, hasRemote: !!remote };
  } else if (type === "remote") {
    // Remote tracking branch (e.g. origin/main). `type === "remote"` is only
    // ever set by commitRefs() after confirming a match against
    // props.branches with isRemote: true (#137) — it is never a guess from
    // the presence of `/` in the display name, so slicing off the first `/`
    // here is safe: git *remote names* (the "origin" in "origin/main") never
    // contain `/`, even when the branch itself does (`origin/feature/foo` ->
    // base name `feature/foo`, only the first segment is stripped).
    const remote = props.branches.find((b) => b.name === name && b.isRemote);
    // Extract base name from remote name (e.g. origin/main -> main)
    const slashIdx = name.indexOf("/");
    const baseName = slashIdx !== -1 ? name.slice(slashIdx + 1) : name;

    if (!remote) {
      // Fallback: assume it's a remote branch even if not in props.branches
      return { name: baseName, remoteName: name, hasLocal: false, hasRemote: true };
    }

    const local = props.branches.find((b) => !b.isRemote && (b.name === baseName || b.upstream === name));
    return {
      name: baseName,
      localName: local?.name,
      remoteName: name,
      hasLocal: !!local,
      hasRemote: true,
    };
  }
  return null;
});

function onCtxDeleteBranch() {
  const b = branchToDelete.value;
  if (!b) return;
  emit("delete-branch", b.name, b.hasLocal, b.hasRemote, b.remoteName);
  closeCommitContextMenu();
}

/**
 * The git-facing name to pass to `checkout-branch` for the right-clicked
 * ref. Only a CONFIRMED remote-tracking ref (`clickedBranchType === "remote"`,
 * set by commitRefs() after matching props.branches — never a guess from the
 * presence of `/` in the display name) has its remote prefix stripped here.
 * For every other type — including a local branch whose name itself
 * contains `/`, e.g. `test/some_experiment` — the display name IS the
 * git-facing name; blindly slicing off the first `/` regardless of a
 * confirmed match used to truncate such local branches (#137).
 */
const clickedBranchCheckoutName = computed(() => {
  const name = ctxMenu.value.clickedBranch;
  if (!name) return undefined;
  if (ctxMenu.value.clickedBranchType !== "remote") return name;
  const slashIdx = name.indexOf("/");
  return slashIdx !== -1 ? name.slice(slashIdx + 1) : name;
});

/**
 * A right-clicked local branch that is checked out in a worktree. Plain
 * `git branch -d` fails for these (the ref is checked out elsewhere), so we
 * offer worktree-aware actions instead of the standard delete. Excludes the
 * current branch — that's the active checkout, removed via the project tab.
 */
const clickedBranchIsWorktree = computed(() => {
  const b = ctxMenu.value.clickedBranch;
  if (!b || ctxMenu.value.clickedBranchType === "remote") return false;
  if (b === props.currentBranch) return false;
  return props.worktreeBranches?.has(b) ?? false;
});

/** A `gitwand-scratch-*` or AI-task worktree branch can also merge its work back. */
const clickedBranchIsScratch = computed(() => {
  const b = ctxMenu.value.clickedBranch;
  if (!b) return false;
  return b.startsWith("gitwand-scratch-") || (props.aiTaskBranches?.has(b) ?? false);
});

function onCtxDeleteWorktree() {
  if (ctxMenu.value.clickedBranch) emit("delete-worktree", ctxMenu.value.clickedBranch);
  closeCommitContextMenu();
}

function onCtxMergeDeleteWorktree() {
  if (ctxMenu.value.clickedBranch) emit("merge-delete-worktree", ctxMenu.value.clickedBranch);
  closeCommitContextMenu();
}

const tagToDelete = computed(() => {
  if (!ctxMenu.value.clickedTag) return null;
  return { name: ctxMenu.value.clickedTag, hasLocal: true, hasRemote: true };
});

const clickedBranchData = computed(() => {
  if (!ctxMenu.value.clickedBranch || !props.branches) return null;
  const name = ctxMenu.value.clickedBranch;
  return props.branches.find((b) => b.name === name) || null;
});

const isClickedBranchEmpty = computed(() => {
  return clickedBranchData.value?.mainCommitCount === 0;
});

const isCurrentBranchEmpty = computed(() => {
  if (!props.currentBranch || !props.branches) return false;
  const current = props.branches.find((b) => b.name === props.currentBranch);
  return current?.mainCommitCount === 0;
});

/**
 * Force push is offered only for the current branch when it has an upstream
 * and local commits to push (ahead > 0). The typical trigger is a rewritten
 * history after a reset/rebase, where a plain push is rejected (non-fast-forward).
 */
const clickedBranchForcePushable = computed(() => {
  if (!ctxMenu.value.clickedBranch || ctxMenu.value.clickedBranchType === "remote") return false;
  if (ctxMenu.value.clickedBranch !== props.currentBranch) return false;
  const b = clickedBranchData.value;
  return !!b && !!b.upstream && b.ahead > 0;
});

/** Submodule pointer changes introduced by a given commit (v2.15.1). */
function submoduleChangesFor(sha: string): Array<{ path: string; pointedSha: string }> {
  return props.submoduleChanges?.[sha] ?? [];
}

/**
 * The open PR for a branch/remote ref, or null. Remote refs (`origin/foo`) are
 * matched against the head-branch name by stripping the remote prefix — the
 * same rule the branch-selector popover uses.
 */
function prForRef(r: { type: string; name: string }): { number: number; title: string } | null {
  if (!props.branchPrs) return null;
  if (r.type === "branch") return props.branchPrs[r.name] ?? null;
  if (r.type === "remote") {
    const slash = r.name.indexOf("/");
    const base = slash !== -1 ? r.name.slice(slash + 1) : r.name;
    return props.branchPrs[base] ?? null;
  }
  return null;
}

function onCtxDeleteTag() {
  const t = tagToDelete.value;
  if (!t) return;
  emit("delete-tag", t.name, t.hasLocal, t.hasRemote);
  closeCommitContextMenu();
}

/** True when the commit under the context menu is a merge (>1 parent). */
const isCtxEntryMerge = computed(
  () => (ctxMenu.value.entry?.parents?.length ?? 0) > 1,
);

/** True when the commit under the context menu is the topmost commit (HEAD). */
const isCtxEntryHead = computed(() => {
  const entry = ctxMenu.value.entry;
  if (!entry) return false;
  return isCurrent(entry);
});

/**
 * Guided bisect between the two selected commits, when that is offered.
 * Stash and WIP rows are not in `logOrder` (`isJoinable`): `bisectEndpoints`
 * refuses a pair with one of them.
 */
const bisectPair = computed(() =>
  props.operationInProgress ? null : bisectEndpoints(orderedSelection.value, logOrder.value),
);

/** The menu was opened on a row of a multi-selection of 2+ commits. */
const ctxInMulti = computed(() => {
  const e = ctxMenu.value.entry;
  return ctxMenu.value.visible && !!e && orderedSelection.value.length >= 2 && multiSet.value.has(e.hashFull);
});

onMounted(() => {
  window.addEventListener("click", closeCommitContextMenu);
  window.addEventListener("click", closeWipContextMenu);
  window.addEventListener("contextmenu", closeCommitContextMenu, { capture: false });
  window.addEventListener("keydown", onCtxKey);
});
onUnmounted(() => {
  window.removeEventListener("click", closeCommitContextMenu);
  window.removeEventListener("click", closeWipContextMenu);
  window.removeEventListener("contextmenu", closeCommitContextMenu, { capture: false } as EventListenerOptions);
  window.removeEventListener("keydown", onCtxKey);
});

/**
 * Esc/Enter act on the selection only for a key the graph owns: not already
 * handled, not typed in a field, not while a modal is open, and from the
 * graph itself or the bare page (focus on nothing).
 */
function selectionKeyAllowed(e: KeyboardEvent): boolean {
  if (e.defaultPrevented) return false;
  const t = e.target as HTMLElement | null;
  if (t && t !== document.body && t.nodeType === 1) {
    if (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return false;
    if (!cgRoot.value?.contains(t)) return false;
  }
  return !document.querySelector('[aria-modal="true"]');
}

function onCtxKey(e: KeyboardEvent) {
  if (e.key === "Escape") {
    // A first Esc closes an open menu; the multi-selection goes on the next one.
    if (ctxMenu.value.visible || wipCtxMenu.value.visible) { closeCommitContextMenu(); closeWipContextMenu(); return; }
    if (selectionKeyAllowed(e) && multiSet.value.size > 0) selection.clear();
  } else if (e.key === "Enter" && canCombine.value && selectionKeyAllowed(e)) {
    // Enter in an open menu is the menu's, not the selection's.
    if (ctxMenu.value.visible || wipCtxMenu.value.visible) return;
    const t = e.target as HTMLElement | null;
    if (t && ["BUTTON", "A"].includes(t.tagName)) return;
    openCombined();
  }
}

// ─── WIP context menu ────────────────────────────────
const wipCtxMenu = ref<{ visible: boolean; x: number; y: number }>({ visible: false, x: 0, y: 0 });

function openWipContextMenu(e: MouseEvent) {
  // Read-only: no menu, not even the webview's native one.
  if (props.readOnly) { e.preventDefault(); return; }
  e.preventDefault();
  wipCtxMenu.value = { visible: true, x: e.clientX, y: e.clientY };

  // Keep menu within window bounds (v2.14)
  nextTick(() => {
    const menu = document.querySelector('.commit-ctx-menu') as HTMLElement;
    if (!menu) return;
    Object.assign(wipCtxMenu.value, clampMenuToWindow(wipCtxMenu.value, menu));
  });
}

function closeWipContextMenu() {
  wipCtxMenu.value.visible = false;
}

// ─── WIP commit (v2.14) ──────────────────────────────
// If there are uncommitted changes, we prepend a virtual "WIP" commit to
// the top of the graph, connected to the current HEAD.
const totalChanges = computed(() => {
  if (!props.repoStats) return 0;
  return props.repoStats.added + props.repoStats.modified + props.repoStats.deleted + props.repoStats.renamed;
});
const hasChanges = computed(() => totalChanges.value > 0);

// WIP row preview: the draft summary, or an AI indicator while one is generated.
// The generation state is app-global: only show it on the repo it runs for.
const { isGenerating, generatingCwd } = useCommitMessage();
const isGeneratingCommitMsg = computed(() =>
  isGenerating.value && (generatingCwd.value === null || generatingCwd.value === (props.cwd ?? "")),
);
const wipSummaryPreview = computed(() => props.wipSummary?.trim() ?? "");

const displayCommits = computed(() => {
  if (!hasChanges.value) return props.commits;

  // Find the HEAD commit to attach WIP to.
  // Priority 1: Commit that actually has the current branch label (most reliable for WIP)
  // Priority 2: Commit that has the HEAD decoration
  let headCommit: GitLogEntry | undefined;

  if (props.currentBranch) {
    // Include "ambiguous" (a slash-containing name parseRefs() couldn't
    // classify on its own, see #137) — the name equality check below is
    // the actual discriminator here, not the type.
    headCommit = props.commits.find((e) =>
      parseRefs(e.refs).some(
        (r) => (r.type === "branch" || r.type === "remote" || r.type === "ambiguous") && r.name === props.currentBranch,
      )
    );
  }

  if (!headCommit) {
    headCommit = props.commits.find(isCurrent);
  }

  if (!headCommit) return props.commits;

  const wip: GitLogEntry = {
    hash: "WIP",
    hashFull: "WIP",
    message: "// WIP",
    author: "",
    email: "",
    date: new Date().toISOString(),
    refs: "",
    parents: [headCommit.hashFull],
    body: "",
  };
  return [wip, ...props.commits];
});

// ─── DAG layout ──────────────────────────────────────
// R6 — fingerprint cache: bounds (count, first/last hash), current branch,
// WIP state and the rows' decorations. When getGitLog() returns a new array
// with the same content (e.g. after `.map()` in the parent), we avoid
// recomputing the full O(N*L) layout. Decorations are part of it (#266): a ref
// moving without the top commit changing must recompute lanes and colors.
let _prevFingerprint = "";
let _cachedLayout: DagLayout | null = null;

// Stable pin config — kept across infinite-scroll appends so they never change
// lanesAllocated or pinnedLane entries for already-rendered rows. Re-detected
// when the real HEAD hash changes, rows go away, or a ref moves among the rows
// the pin was set on (see nextTrunkPin in utils/graphLayoutPin.ts).
let _pin: TrunkPin = EMPTY_PIN;

const layout = computed<DagLayout>(() => {
  const commits = renderedCommits.value;
  // Include currentBranch + hasChanges in fingerprint: branch change or WIP
  // state change must recompute layout even when commit hashes are identical.
  // We also include the parent of the WIP node (if present) to detect HEAD
  // movement that doesn't change the overall log bounds (v2.16).
  const wipParent = hasChanges.value && commits[0]?.hashFull === "WIP" ? commits[0].parents[0] : "";
  // One pass: decorations of every row, and of the rows the pin covers.
  const sig = refsSignature(commits, _pin.rowCount);
  const fp = layoutFingerprint(commits, props.currentBranch ?? "", hasChanges.value, wipParent, sig.full);
  if (fp === _prevFingerprint && _cachedLayout) return _cachedLayout;
  _prevFingerprint = fp;

  // Real HEAD hash: skip the virtual WIP node.
  const headHash = wipParent !== "" ? wipParent : (commits[0]?.hashFull ?? "");
  // Trunk = the main/master lineage (local or remote) pinned on lane 0,
  // regardless of the current branch.
  _pin = nextTrunkPin(_pin, commits, headHash, sig);

  // WIP sitting directly on the trunk head (user is on main/master) starts the
  // trunk chain itself — otherwise lane 0 is pre-claimed by the trunk head and
  // the WIP node gets pushed onto a fresh lane beside it.
  const trunkForLayout =
    wipParent !== "" && wipParent === _pin.trunkHash ? "WIP" : _pin.trunkHash;

  _cachedLayout = computeDagLayout(commits, trunkForLayout);
  return _cachedLayout;
});

// ─── Commit search / highlight ───────────────────────
const searchQuery = ref("");
const currentMatchIdx = ref(-1);
const filterMode = ref(false);

// ─── `#<number>` PR search ───────────────────────────
// Typing "#97" in the graph search box resolves the PR's head branch (cache
// first via the loaded PR list, then a debounced forge lookup) and highlights
// the commits carrying that branch's ref — same resolver the branch popover uses.
const prPanel = inject<PrPanelState | null>(PR_PANEL_KEY, null);
const prSearch = prPanel
  ? useBranchPrSearch({
      cwd: computed(() => props.cwd ?? ""),
      filterText: searchQuery,
      prs: prPanel.prs,
      forge: prPanel.forge,
    })
  : null;
const prNumberQuery = computed(() => prSearch?.prNumberQuery.value ?? null);
const prLookupLoading = computed(() => prSearch?.lookupLoading.value ?? false);

/** True when a commit carries the branch resolved from the `#<number>` query. */
function commitMatchesPrQuery(entry: GitLogEntry): boolean {
  if (!prSearch || prNumberQuery.value === null) return false;
  return commitRefs(entry).some(
    (r) =>
      (r.type === "branch" || r.type === "remote") &&
      prSearch.matchesResolvedBranch(r.name, r.type === "remote"),
  );
}

const searchBarEl = ref<HTMLElement | null>(null);
const showSuggestions = ref(false);
const activeSuggestionIdx = ref(-1);

const dropdownRect = computed(() => {
  if (!showSuggestions.value || !searchBarEl.value) return null;
  const r = searchBarEl.value.getBoundingClientRect();
  return { top: r.bottom + 2, left: r.left, width: r.width };
});

const branchSuggestions = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q || !props.branches?.length) return [];
  return props.branches
    .filter((b) => b.name.toLowerCase().includes(q))
    .slice(0, 8);
});

watch(branchSuggestions, () => {
  activeSuggestionIdx.value = -1;
});

function selectSuggestion(name: string) {
  searchQuery.value = name;
  showSuggestions.value = false;
  activeSuggestionIdx.value = -1;
}

function onSearchFocus() {
  showSuggestions.value = true;
  // Branches are lazy-loaded by the parent and may be empty when the graph
  // is the first view opened. Ask for them so the autocomplete has data.
  if (!props.branches?.length) emit("load-branches");
}

function onSearchKeydown(e: KeyboardEvent) {
  if (showSuggestions.value && branchSuggestions.value.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeSuggestionIdx.value = Math.min(
        activeSuggestionIdx.value + 1,
        branchSuggestions.value.length - 1,
      );
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      activeSuggestionIdx.value = Math.max(activeSuggestionIdx.value - 1, -1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const idx = activeSuggestionIdx.value >= 0 ? activeSuggestionIdx.value : 0;
      selectSuggestion(branchSuggestions.value[idx].name);
      return;
    }
    if (e.key === "Escape") {
      showSuggestions.value = false;
      return;
    }
  }
  if (e.key === "Enter") navigateSearch(1);
  if (e.key === "Escape") searchQuery.value = "";
}

const renderedCommits = computed(() => {
  if (!filterMode.value || !searchQuery.value.trim()) return displayCommits.value;
  if (prNumberQuery.value !== null) return displayCommits.value.filter(commitMatchesPrQuery);
  return filterCommitsLocal(displayCommits.value, searchQuery.value);
});

// ─── Multi-selection for the combined diff (v3.15) ───
const cgRoot = ref<HTMLElement | null>(null);
const selection = useCommitSelection(computed(() => props.cwd ?? ""));
const multiSet = computed(() => new Set(selection.selected.value));
/** WIP and stash rows never join a multi-selection. */
function isJoinable(entry: GitLogEntry | undefined): entry is GitLogEntry {
  if (!entry || entry.hashFull === "WIP") return false;
  return !commitRefs(entry).some((r) => r.type === "stash");
}
/** Rows as the graph lists them now (filters/search applied), joinable ones only: the ⇧ range. */
const joinableOrder = computed(() =>
  renderedCommits.value.filter(isJoinable).map((e) => e.hashFull),
);
/**
 * The whole loaded log, unfiltered, joinable rows only — computed only while
 * a multi-selection exists: `isJoinable` parses every row's refs, which a
 * refresh with nothing selected must not pay for. Empty otherwise, which the
 * prune watcher below reads as "nothing to prune".
 */
const logOrder = computed(() =>
  multiSet.value.size === 0 ? [] : displayCommits.value.filter(isJoinable).map((e) => e.hashFull),
);
/**
 * THE selection list: selected hashes in the loaded log (full log order),
 * then those beyond the loaded depth (selection order). A search that only
 * hides a selected row keeps it; chip, Enter, disabled state and the
 * emitted hashes all read this one list.
 */
const orderedSelection = computed(() => orderSelection(selection.selected.value, logOrder.value));
const tooMany = computed(() => orderedSelection.value.length > COMBINE_MAX);
const canCombine = computed(
  () => orderedSelection.value.length >= 2 && orderedSelection.value.length <= COMBINE_MAX,
);

function openCombined() {
  if (!canCombine.value) return;
  emit("open-combined", [...orderedSelection.value]);
}

/** Row click: plain = single selection (unchanged), Cmd/Ctrl = toggle, Shift = range. */
function onRowClick(e: MouseEvent, index: number) {
  const entry = renderedCommits.value[index];
  if (!entry) return;
  if (isToggleModifier(e) || e.shiftKey) {
    // A stash or WIP row cannot join: a modifier slip on it must not wipe
    // the multi-selection (nor open the stash or the changes view).
    if (!isJoinable(entry)) return;
    const cur = props.selectedHash ?? null;
    const current = cur && joinableOrder.value.includes(cur) ? cur : null;
    if (e.shiftKey) selection.range(entry.hashFull, joinableOrder.value, current);
    else selection.toggle(entry.hashFull, current);
    return;
  }
  if (entry.hashFull === "WIP") { emit("change-view", "changes"); return; }
  selection.clear();
  selection.setAnchor(entry.hashFull);
  emit("select-commit", entry.hashFull);
}

const matchedIndices = computed<number[]>(() => {
  const q = searchQuery.value.trim();
  if (!q) return [];
  // `#<number>` PR query: match by the resolved head branch's ref, not text.
  if (prNumberQuery.value !== null) {
    const indices: number[] = [];
    renderedCommits.value.forEach((e, i) => { if (commitMatchesPrQuery(e)) indices.push(i); });
    return indices;
  }
  const matched = filterCommitsLocal(renderedCommits.value, q);
  const matchSet = new Set(matched.map((e) => e.hashFull));
  const indices: number[] = [];
  renderedCommits.value.forEach((e, i) => { if (matchSet.has(e.hashFull)) indices.push(i); });
  return indices;
});

watch(matchedIndices, (indices) => {
  if (indices.length === 0) {
    currentMatchIdx.value = -1;
  } else if (currentMatchIdx.value < 0 || currentMatchIdx.value >= indices.length) {
    currentMatchIdx.value = 0;
    scrollToIndex(indices[0]);
  }
});

watch(searchQuery, (q) => {
  if (!q.trim()) {
    currentMatchIdx.value = -1;
    filterMode.value = false;
  }
});

function scrollToIndex(index: number) {
  const el = scrollContainer.value;
  if (!el) return;
  const top = index * ROW_H;
  const bottom = top + ROW_H;
  if (top < el.scrollTop) {
    el.scrollTop = top - ROW_H;
  } else if (bottom > el.scrollTop + el.clientHeight) {
    el.scrollTop = bottom - el.clientHeight + ROW_H;
  }
}

function navigateSearch(dir: 1 | -1) {
  const count = matchedIndices.value.length;
  if (count === 0) return;
  let next = currentMatchIdx.value + dir;
  if (next < 0) next = count - 1;
  if (next >= count) next = 0;
  currentMatchIdx.value = next;
  scrollToIndex(matchedIndices.value[next]);
}

function toggleFilterMode() {
  if (!searchQuery.value.trim()) return;
  filterMode.value = !filterMode.value;
  if (filterMode.value) {
    if (scrollContainer.value) scrollContainer.value.scrollTop = 0;
    currentMatchIdx.value = -1;
  }
}

const matchedHashSet = computed<Set<string>>(() => {
  return new Set(matchedIndices.value.map((i) => renderedCommits.value[i]?.hashFull ?? ""));
});

const activeMatchHash = computed<string | null>(() => {
  const idx = matchedIndices.value[currentMatchIdx.value];
  return idx !== undefined ? (renderedCommits.value[idx]?.hashFull ?? null) : null;
});

// ─── Rendering constants ─────────────────────────────
const ROW_H = 32; // height per commit row
const LIST_PAD_TOP = 1; // space above the first row
const LANE_W = 18; // width per lane
const NODE_R = 4; // node circle radius
const GRAPH_PAD = 12; // left padding before first lane
const SVG_MIN_W = 60; // minimum graph column width

const graphWidthRaw = computed(() => {
  return Math.max(SVG_MIN_W, GRAPH_PAD + (layout.value.maxLane + 1) * LANE_W + GRAPH_PAD);
});

const totalHeight = computed(() => renderedCommits.value.length * ROW_H);

// ─── Lane colours — rainbow spectrum left-to-right ───────
// 45° hue steps: purple → pink → red → orange → yellow → green → cyan → blue
// Cycles every 8 lanes; each branch gets a visually distinct color.
function laneHue(lane: number): number {
  return (280 + lane * 45) % 360;
}

function laneColor(lane: number, opacity?: number): string {
  if (lane === 0) {
    if (opacity === undefined) return "var(--color-accent)";
    return `color-mix(in srgb, var(--color-accent), transparent ${Math.round((1 - opacity) * 100)}%)`;
  }
  const hue = laneHue(lane);
  if (opacity === undefined) return solidLaneColor(hue);
  return `hsla(${hue}, 80%, 55%, ${opacity})`;
}

// Yellow, green and aqua hues lack contrast on the light background, so their
// solid color (nodes, edges, ref chips) is darkened in light mode, with full
// saturation to keep them vivid.
const LIGHT_DARKENED_HUES = new Set([55, 100, 145, 190]);

function solidLaneColor(hue: number): string {
  if (isLight.value && LIGHT_DARKENED_HUES.has(hue)) return `hsl(${hue}, 100%, 40%)`;
  return `hsl(${hue}, 80%, 55%)`;
}

// Nodes and the band's right border are filled shapes, not thin lines, so in
// light mode yellow and the two greens can be brighter there than the
// darkened color their edges and ref chips need for contrast.
const LIGHT_VIVID_NODE_HUES = new Set([55, 100, 145]);

/** Color of a commit node (and, via `borderColor`, its band's right border). */
function nodeColor(lane: number): string {
  if (lane !== 0 && isLight.value) {
    const hue = laneHue(lane);
    if (LIGHT_VIVID_NODE_HUES.has(hue)) return `hsl(${hue}, 100%, 47%)`;
  }
  return laneColor(lane);
}

/**
 * Color of the band's right border: the node color, except yellow and the
 * greens in light mode, whose border is darker than their fade so the edge
 * stays crisp.
 */
function borderColor(lane: number): string {
  if (lane !== 0 && isLight.value) {
    const hue = laneHue(lane);
    if (hue === 55) return "hsl(55, 100%, 40%)";
    if (LIGHT_VIVID_NODE_HUES.has(hue)) return `hsl(${hue}, 100%, 28%)`;
  }
  return nodeColor(lane);
}

/**
 * Color of the light-mode band's right-side fade. For the vivid-node hues it
 * sits between the bright node color and the darker right border (see
 * `borderColor`), so the border reads as a distinct edge instead of melting
 * into the fade. Yellow turns brown when deepened, so its fade stays brighter.
 */
function rampColor(lane: number): string {
  if (lane !== 0 && isLight.value) {
    const hue = laneHue(lane);
    if (hue === 55) return `hsl(${hue}, 100%, 50%)`;
    if (LIGHT_VIVID_NODE_HUES.has(hue)) return `hsl(${hue}, 100%, 33%)`;
  }
  return laneColor(lane);
}

// Row band colors read weaker on the light background, so light mode scales
// their opacity up. Light mode also inverts the strengths: default rows get
// the strong band, while selected / current rows drop back to the soft one
// (passed as `active`) with no extra highlight on top.
const { theme } = useTheme();
const isLight = computed(() => theme.value === "light");

function bandAlpha(alpha: number): number {
  return Math.min(1, alpha * (isLight.value ? 1.75 : 1));
}

// Light mode bands use a deeper hue so they don't read as pastel over the
// white background.
function bandHsla(hue: number, alpha: number): string {
  if (!isLight.value) return `hsla(${hue}, 80%, 55%, ${alpha})`;
  // Yellow and the greens turn olive at 50% on white: lift and saturate them,
  // yellow most of all.
  if (hue === 55) return `hsla(${hue}, 100%, 58%, ${alpha})`;
  if (LIGHT_VIVID_NODE_HUES.has(hue)) return `hsla(${hue}, 95%, 62%, ${alpha})`;
  return `hsla(${hue}, 80%, 50%, ${alpha})`;
}

/** Tint for the trunk / lane 0 band. */
function accentTint(active = false): string {
  if (!isLight.value) return laneColor(0, 0.26);
  return laneColor(0, active ? 0.52 : bandAlpha(0.2));
}

/** Middle stops of the trunk rainbow tint. */
function trunkMidAlpha(active = false): number {
  if (!isLight.value) return 0.25;
  return bandAlpha(active ? 0.17 : 0.2);
}

// The magenta lane (hue 325) reads dull on dark mode at the regular tint, so
// its default band takes roughly what selected rows used to look like, and its
// selected / current highlight is pushed further (see activeHighlight).
function isMagentaLane(lane: number): boolean {
  return lane !== 0 && laneHue(lane) === 325;
}

function laneColorTint(lane: number, active = false): string {
  if (lane === 0) return accentTint(active);
  if (!isLight.value) return laneColor(lane, isMagentaLane(lane) ? 0.25 : 0.155);
  return bandHsla(laneHue(lane), bandAlpha(active ? 0.12 : 0.2));
}

function bandFill(node: DagNode): string {
  const active = isActiveRow(node.index);
  if (nodeKind(node) === 'trunk') {
    return isLight.value && active ? 'url(#trunk-gradient-tint-active)' : 'url(#trunk-gradient-tint)';
  }
  return laneColorTint(node.lane, active);
}

const indexToNode = computed(() => {
  const map = new Map<number, DagNode>();
  for (const node of layout.value.nodes) map.set(node.index, node);
  return map;
});

function laneAt(index: number): number {
  return indexToNode.value.get(index)?.lane ?? 0;
}

/** Trunk rainbow stops, shared by the SVG gradients and the commit row. */
function trunkStops(active: boolean): [string, number][] {
  const accent = accentTint(active);
  const mid = trunkMidAlpha(active);
  return [[accent, 0], [bandHsla(35, mid), 100 / 3], [bandHsla(140, mid), 200 / 3], [accent, 100]];
}

/** Trunk tint gradients: the regular one, and light mode's softer active one. */
const trunkGradients = computed(() => [
  { id: 'trunk-gradient-tint', stops: trunkStops(false) },
  { id: 'trunk-gradient-tint-active', stops: trunkStops(true) },
]);

/** Shared geometry of a row band (tint, highlight, hover and shade rects). */
function bandRect(node: DagNode) {
  return {
    x: cx(node.lane) - 11,
    y: node.index * ROW_H + 1,
    width: graphWidth.value - cx(node.lane) + 11 + 20,
    height: ROW_H - 2,
    rx: 8,
  };
}

// ─── SVG path helpers ────────────────────────────────
function cx(lane: number): number {
  return GRAPH_PAD + lane * LANE_W + LANE_W / 2;
}

function cy(index: number): number {
  return index * ROW_H + ROW_H / 2;
}

/** Build an SVG path for an edge — elbow style.
 * Straight down in child lane, then a rounded corner into the parent lane
 * at the parent row level. Creates a visible horizontal segment exactly at
 * the commit where branches connect. */
// The WIP node is a hollow circle: edges leaving it start just past its rim
// (radius + half the stroke + a small gap) instead of its center, so the line
// doesn't show inside it.
const WIP_RIM = NODE_R + 1.5 + 0.75 + 2;

function edgePath(e: DagEdge): string {
  const x1 = cx(e.fromLane);
  const y1 = cy(e.fromIndex);
  const x2 = cx(e.toLane);
  const y2 = cy(e.toIndex);
  const yFrom = renderedCommits.value[e.fromIndex]?.hashFull === 'WIP' ? y1 + WIP_RIM : y1;

  if (x1 === x2) return `M${x1},${yFrom} L${x2},${y2}`;

  // Merge edge whose parent lane is free down to the parent: S-curve over one
  // row into the merged branch's lane, then run straight down to the parent.
  // Otherwise keep the elbow, so the line doesn't run through other commits.
  if (curvedMerges.value.has(e)) {
    const yStart = y1 - NODE_R;
    const yEnd = Math.min(y2, y1 + ROW_H);
    const yMid = (yStart + yEnd) / 2;
    const s = `M${x1},${yStart} C${x1},${yMid} ${x2},${yMid} ${x2},${yEnd}`;
    return yEnd < y2 ? `${s} L${x2},${y2}` : s;
  }

  const r = Math.min(LANE_W * 0.6, (y2 - y1) * 0.35);
  const xSign = x2 < x1 ? -1 : 1;
  return `M${x1},${yFrom} L${x1},${y2 - r} Q${x1},${y2} ${x1 + xSign * r},${y2} L${x2},${y2}`;
}

// ─── Helpers ─────────────────────────────────────────
function truncate(str: string, limit = 20) {
  if (str.length <= limit) return str;
  return str.slice(0, limit - 1) + "…";
}

function formatDate(raw: string): string {
  try {
    const d = new Date(raw);
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 60) return t("date.minutesAgo", String(diffMin));
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return t("date.hoursAgo", String(diffH));
    const diffD = Math.floor(diffH / 24);
    if (diffD < 30) return t("date.daysAgo", String(diffD));
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  } catch { return raw; }
}

// stash@{1+} have no regular ref decoration (%D empty). Build a hash→index
// map from props.stashes so we can inject a synthetic stash ref for them.
const stashByHash = computed(() => {
  const map = new Map<string, number>();
  for (const s of (props.stashes ?? [])) {
    map.set(s.hash, s.index);
  }
  return map;
});

function commitRefs(entry: GitLogEntry) {
  const refs = parseRefs(entry.refs);
  if (!refs.some(r => r.type === 'stash') && stashByHash.value.has(entry.hashFull)) {
    refs.push({ type: 'stash' as const, name: 'stash' });
  }

  // Re-classify refs using props.branches (v2.14).
  // parseRefs() cannot tell a genuine remote ref (`origin/main`) apart from a
  // local branch whose name happens to contain a `/` (`test/some_experiment`)
  // — both decorate identically once not checked out — so it tags any
  // slash-containing name "ambiguous" rather than guessing. This function is
  // the SOLE authority that resolves "ambiguous" (and double-checks
  // "branch"/"remote") against the ground-truth branch list.
  //
  // #137: when no match is found (e.g. props.branches is empty/stale right
  // after a repo/tab switch), an unresolved "ambiguous" ref now defaults to
  // "branch" (a local branch), NOT "remote" — an unmatched slash-containing
  // name is far more likely to be a local branch GitWand hasn't loaded yet
  // than a genuine remote ref. Getting this wrong used to make downstream
  // context-menu actions strip everything up to the first `/`, truncating
  // local branch names like `test/some_experiment` to `some_experiment` for
  // both checkout and delete.
  const reclassified = refs.map(r => {
    if (r.type === 'branch' || r.type === 'remote' || r.type === 'ambiguous') {
      const match = props.branches?.find(b => b.name === r.name);
      if (match) {
        return { ...r, type: (match.isRemote ? 'remote' : 'branch') as 'remote' | 'branch' };
      }
      if (r.type === 'ambiguous') {
        // Unresolved `<remote>/<name>` sitting on the same commit as a local
        // `<name>` is its remote-tracking twin — classify it as remote so the
        // dedup below hides it even while props.branches is still loading.
        const slashIdx = r.name.indexOf('/');
        const baseName = r.name.slice(slashIdx + 1);
        if (refs.some(o => (o.type === 'branch' || o.type === 'ambiguous') && o.name === baseName)) {
          return { ...r, type: 'remote' as const };
        }
        return { ...r, type: 'branch' as const };
      }
    }
    return r as { type: 'head' | 'branch' | 'remote' | 'tag' | 'stash'; name: string };
  });

  // Filter out redundant remote tracking branches and noise (v2.14)
  const localBranchNames = new Set(reclassified.filter(r => r.type === 'branch').map(r => r.name));
  const filtered = reclassified.filter(r => {
    // Hide origin/HEAD (noise)
    if (r.name === 'origin/HEAD') return false;

    if (r.type === 'remote') {
      const slashIdx = r.name.indexOf('/');
      if (slashIdx !== -1) {
        const baseName = r.name.slice(slashIdx + 1);
        if (localBranchNames.has(baseName)) return false;
      }
      // Also check against local branches that might have the same name as upstream
      const match = props.branches?.find(b => b.name === r.name && b.isRemote);
      if (match) {
        // Find if any local branch has this remote as its upstream
        const hasLocalUpstream = props.branches?.some(b => !b.isRemote && b.upstream === r.name && localBranchNames.has(b.name));
        if (hasLocalUpstream) return false;
      }
    }
    return true;
  });

  // Sort: tag → current branch → other branches → remote → stash → head
  filtered.sort((a, b) => {
    const rank = (r: { type: string; name: string }) => {
      if (r.type === 'tag') return 0;
      if (r.type === 'branch' && r.name === props.currentBranch) return 1;
      if (r.type === 'branch') return 2;
      if (r.type === 'remote') return 3;
      if (r.type === 'stash') return 4;
      return 5;
    };
    return rank(a) - rank(b);
  });
  return filtered;
}

function isCurrent(entry: GitLogEntry): boolean {
  if (!entry.refs) return false;
  return entry.refs.split(",").some((r) => {
    const trimmed = r.trim().replace(/^\(|\)$/g, "");
    return trimmed === "HEAD" || trimmed.startsWith("HEAD -> ");
  });
}

type NodeKind = 'stash' | 'trunk' | 'merge' | 'normal';

function nodeKind(node: DagNode): NodeKind {
  const entry = renderedCommits.value[node.index];
  if (!entry) return 'normal';
  const refs = commitRefs(entry);
  if (refs.some(r => r.type === 'stash')) return 'stash';
  if (refs.some(r =>
    (r.type === 'branch' || r.type === 'remote') &&
    TRUNK_NAMES.has(r.name.includes('/') ? r.name.split('/').pop()! : r.name)
  )) return 'trunk';
  if (node.parents.length > 1) return 'merge';
  return 'normal';
}

// ─── R6 viewport culling ─────────────────────────────
// For repos with hundreds of commits, the SVG used to render every edge +
// node + info row at once. We now track the scroll position and only
// render the rows visible (plus an overscan margin for smooth scrolling).
//
// Effects:
//   - SVG <path> for edges and <g> for nodes only emit visible items
//   - <div class="cg-row"> only emits visible rows, positioned via their
//     original `index * ROW_H` so the scrollbar / total height stay correct
//   - On 1000-commit repos, DOM nodes drop from 3*N to ~3*(visibleRows + 2*overscan)
const OVERSCAN_ROWS = 8;
const scrollContainer = ref<HTMLDivElement | null>(null);
const scrollTop = ref(0);
const clientHeight = ref(0);

let _loadMorePending = false;

// Hovered row index, tracked over the whole scroll area so the hover
// highlight spans both the SVG graph column and the commit row.
const hoveredIndex = ref<number | null>(null);
// Last pointer Y over the scroll area: a wheel scroll moves rows under a still
// pointer without any mousemove, so onScroll recomputes the hover from it.
let pointerClientY: number | null = null;

function updateHoveredIndex() {
  const el = scrollContainer.value;
  if (!el || pointerClientY === null) return;
  const y = pointerClientY - el.getBoundingClientRect().top + el.scrollTop - LIST_PAD_TOP;
  const index = Math.floor(y / ROW_H);
  hoveredIndex.value = index >= 0 && index < renderedCommits.value.length ? index : null;
}

function onScrollMouseMove(e: MouseEvent) {
  pointerClientY = e.clientY;
  updateHoveredIndex();
}

function onScrollMouseLeave() {
  pointerClientY = null;
  hoveredIndex.value = null;
}

function isActiveRow(index: number): boolean {
  const entry = renderedCommits.value[index];
  return !!entry && (entry.hashFull === props.selectedHash || isCurrent(entry));
}

// Branch-colored highlight for the selected (0.2) or current (0.25) row.
function activeHighlight(index: number): string | undefined {
  // Light mode marks active rows through a softer band instead (see bandFill).
  if (isLight.value) return undefined;
  const entry = renderedCommits.value[index];
  if (!entry) return undefined;
  const lane = laneAt(index);
  const magenta = isMagentaLane(lane);
  if (entry.hashFull === props.selectedHash) return laneColor(lane, magenta ? 0.3 : 0.2);
  if (isCurrent(entry)) return laneColor(lane, magenta ? 0.35 : 0.25);
  return undefined;
}

// Band highlight color: the active search match wins over selected/current,
// which win over a plain search match.
function rowHighlight(index: number): string | undefined {
  const hash = renderedCommits.value[index]?.hashFull;
  if (!hash) return undefined;
  if (hash === activeMatchHash.value) return `rgba(245, 158, 11, ${bandAlpha(0.4)})`;
  return activeHighlight(index)
    ?? (matchedHashSet.value.has(hash) ? `rgba(245, 158, 11, ${bandAlpha(0.2)})` : undefined);
}

// Commit-row highlight. Light mode has no active overlay on the graph band
// (active rows use the softer band there), so the commit row of an active row
// gets a light wash of its lane color instead.
function commitRowHighlight(index: number): string | undefined {
  const hl = rowHighlight(index);
  if (hl || !isLight.value || !isActiveRow(index)) return hl;
  const lane = laneAt(index);
  return lane === 0 ? laneColor(0, 0.22) : bandHsla(laneHue(lane), 0.22);
}


function onScroll() {
  const el = scrollContainer.value;
  if (!el) return;
  scrollTop.value = el.scrollTop;
  updateHoveredIndex();
  if (props.hasMore && !props.loadingMore && !_loadMorePending) {
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (remaining < 1000) {
      _loadMorePending = true;
      emit("load-more");
    }
  }
}

watch(() => props.commits.length, () => {
  _loadMorePending = false;
});

// Branches are lazy-loaded by the parent and reset on every repo switch.
// Without them commitRefs() cannot tell `origin/release/9.0.0` from a local
// branch, so the remote twin of a local branch stays visible on the same row
// until something else reloads the list. Ask once per repo as soon as the
// graph has commits to decorate.
let _branchesRequestedFor: string | null = null;
watch(
  () => [props.cwd, props.commits.length > 0, props.branches?.length ?? 0] as const,
  ([cwd, hasCommits, branchCount]) => {
    if (!cwd || !hasCommits || branchCount > 0) return;
    if (_branchesRequestedFor === cwd) return;
    _branchesRequestedFor = cwd;
    emit("load-branches");
  },
  { immediate: true },
);

// Pagination loads pages in short bursts, so `loadingMore` flickers off between
// consecutive pages — binding the spinner to it directly makes it remount (and
// its rotation restart) on every page. Keep it visible across those gaps and
// hide it only once no new page has started for a beat, or nothing is left.
const showLoadingMore = ref(false);
let _loadingHideTimer: ReturnType<typeof setTimeout> | null = null;
function clearLoadingHideTimer() {
  if (_loadingHideTimer !== null) {
    clearTimeout(_loadingHideTimer);
    _loadingHideTimer = null;
  }
}
watch(() => props.loadingMore, (loading) => {
  if (loading) {
    clearLoadingHideTimer();
    showLoadingMore.value = true;
  } else if (showLoadingMore.value) {
    clearLoadingHideTimer();
    _loadingHideTimer = setTimeout(() => {
      _loadingHideTimer = null;
      showLoadingMore.value = false;
    }, 600);
  }
});
watch(() => props.hasMore, (has) => {
  if (!has) {
    clearLoadingHideTimer();
    showLoadingMore.value = false;
  }
});
onUnmounted(clearLoadingHideTimer);

// The raw width is transient: a pagination burst cuts the DAG mid-history
// (branches whose merge-base is on a page not loaded yet hold extra lanes),
// and a periodic refresh or branch switch briefly reloads only the first page
// (fewer lanes) before pagination fills it back in — both visible as the left
// column twitching. Grow immediately, but only shrink once the raw width has
// held still for 1.5 s with no page loading.
const graphWidth = useStickyWidth(graphWidthRaw, showLoadingMore, 1500);

function measureViewport() {
  if (!scrollContainer.value) return;
  clientHeight.value = scrollContainer.value.clientHeight;
}

// The whole component (including `.cg-scroll`) is behind `v-if="displayCommits.length > 0"`,
// so the scroll container only enters the DOM once commits are loaded. If the graph view
// mounts before commits arrive, `scrollContainer` is null and a mount-only observer would
// never attach — clientHeight would stay 0, fall back to 600, and the rows below that never
// render nor recalculate on resize. The helper (re)attaches every time the element appears
// (initial load, repo switch, filter-mode toggle) and measures once on each attach.
useResizeObserver(scrollContainer, measureViewport);

const visibleRange = computed(() => {
  const total = renderedCommits.value.length;
  if (total === 0) return { first: 0, last: -1 };
  // Before mount or during a 0-height layout, clientHeight is 0 and we'd
  // render only the overscan. Fall back to a safe minimum so first paint
  // shows something meaningful even before ResizeObserver fires.
  const ch = clientHeight.value > 0 ? clientHeight.value : 600;
  const first = Math.max(0, Math.floor(scrollTop.value / ROW_H) - OVERSCAN_ROWS);
  const visibleRows = Math.ceil(ch / ROW_H);
  const last = Math.min(total - 1, first + visibleRows + 2 * OVERSCAN_ROWS);
  return { first, last };
});

// A reload that drops a commit (rebase, amend) prunes it from the selection.
// With the whole log loaded, any selected commit absent from it goes. With
// more pages, only one the previous log had loaded (index < its length) and
// that a reload at least that deep no longer lists (an amended commit stays
// resolvable through the reflog, so absence from the log is the signal); a
// commit beyond the loaded depth is kept — a shorter reload may just stop
// before it. An empty log is a reload in progress. And only on the
// unfiltered log (the canonical view of `useGitRepo`), before and after: a
// branch, author or monorepo-scope filter hides commits that still exist.
// The filter is read, not watched: it flips back to "all" before the
// unfiltered log arrives, and the log still shown then is the filtered one.
// Read-only (the workspace pane), the classic scope is not this log's: its
// instance ignores it.
const unfilteredLog = () =>
  (props.logBranchFilter ?? "all") === "all" &&
  (props.logAuthorFilter ?? "all") === "all" &&
  (props.readOnly || !activeScope.value);
// `logOrder` is empty while nothing is selected: no refs parsed, no prune.
let prevOrder: string[] | null = null;
watch([logOrder, () => props.hasMore], ([order, more]) => {
  if (order.length === 0) return;
  if (!unfilteredLog()) {
    prevOrder = null;
    return;
  }
  if (!more) selection.prune(order);
  else if (prevOrder) {
    const before = new Map(prevOrder.map((h, i) => [h, i]));
    const now = new Set(order);
    const gone = (h: string) => {
      const i = before.get(h);
      return i !== undefined && i < order.length && !now.has(h);
    };
    const held = [...selection.selected.value, ...(selection.anchor.value ? [selection.anchor.value] : [])];
    if (held.some(gone)) selection.prune([...order, ...held.filter((h) => !gone(h))]);
  }
  prevOrder = order;
});

watch(() => visibleRange.value.last, (last) => {
  emit("view-anchor", renderedCommits.value[last]?.hashFull ?? null);
});

const visibleNodes = computed(() => {
  const { first, last } = visibleRange.value;
  return layout.value.nodes.filter((n) => n.index >= first && n.index <= last);
});

const visibleEdges = computed(() => {
  const { first, last } = visibleRange.value;
  return layout.value.edges.filter((e) => {
    const lo = Math.min(e.fromIndex, e.toIndex);
    const hi = Math.max(e.fromIndex, e.toIndex);
    // Render any edge that overlaps the visible window — partial overlaps
    // still need the path drawn so the user sees lines entering/leaving
    // the viewport.
    return lo <= last && hi >= first;
  });
});

const laneIndex = computed(() => buildLaneIndex(layout.value));
/** Visible merge edges drawn as an S-curve down their parent's lane. */
const curvedMerges = computed(() => {
  const out = new Set<DagEdge>();
  for (const e of visibleEdges.value) {
    if (e.isMerge && e.fromLane !== e.toLane && mergeLaneIsClear(laneIndex.value, e)) out.add(e);
  }
  return out;
});

interface VisibleCommit { entry: GitLogEntry; index: number }
const visibleCommits = computed<VisibleCommit[]>(() => {
  const { first, last } = visibleRange.value;
  const out: VisibleCommit[] = [];
  const commits = renderedCommits.value;
  for (let i = first; i <= last; i++) {
    const entry = commits[i];
    if (entry) out.push({ entry, index: i });
  }
  return out;
});
</script>

<template>
  <div class="cg" ref="cgRoot" v-if="displayCommits.length > 0" v-bind="$attrs">
    <div class="cg-search-bar" ref="searchBarEl">
      <!-- Branch filter toggle -->
      <button
        class="cg-filter-icon-btn"
        :class="{ 'cg-filter-icon-btn--active': props.logBranchFilter === 'current' }"
        v-tooltip="t('log.filterCurrentBranch')"
        :aria-label="t('log.filterCurrentBranch')"
        :aria-pressed="props.logBranchFilter === 'current'"
        @click="emit('set-log-branch-filter', props.logBranchFilter === 'current' ? 'all' : 'current')"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="6" y1="3" x2="6" y2="15"/>
          <circle cx="18" cy="6" r="3"/>
          <circle cx="6" cy="18" r="3"/>
          <path d="M18 9a9 9 0 0 1-9 9"/>
        </svg>
      </button>
      <!-- Author filter toggle -->
      <button
        class="cg-filter-icon-btn"
        :class="{ 'cg-filter-icon-btn--active': props.logAuthorFilter === 'mine' }"
        v-tooltip="t('log.filterMineCommits')"
        :aria-label="t('log.filterMineCommits')"
        :aria-pressed="props.logAuthorFilter === 'mine'"
        @click="emit('set-log-author-filter', props.logAuthorFilter === 'mine' ? 'all' : 'mine')"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="8" r="4"/>
          <path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/>
        </svg>
      </button>
      <!-- Active-scope chip (v2.21.0) — click ✕ to clear -->
      <button
        v-if="activeScope && !readOnly"
        class="cg-scope-chip"
        :title="t('scope.active', activeScope)"
        @click="clearScope()"
      >
        <span class="cg-scope-chip-label">{{ t('scope.active', activeScope) }}</span>
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
      <!-- Hidden-commit badge — only when commits are masked by the scope -->
      <button
        v-if="(hiddenCommitCount ?? 0) > 0 && !readOnly"
        class="cg-scope-badge"
        :title="t('scope.hidden', hiddenCommitCount ?? 0)"
        @click="clearScope()"
      >
        {{ t('scope.hidden', hiddenCommitCount ?? 0) }}
      </button>
      <input
        v-model="searchQuery"
        class="cg-search-input"
        type="search"
        :placeholder="t('log.graphSearchPlaceholder')"
        @keydown="onSearchKeydown"
        @focus="onSearchFocus"
        @blur="showSuggestions = false"
      />
      <!-- Branch autocomplete dropdown — teleported to body to escape overflow:hidden ancestors -->
      <Teleport to="body">
        <div
          v-if="showSuggestions && branchSuggestions.length > 0 && dropdownRect"
          class="cg-branch-dropdown"
          :style="{ top: dropdownRect.top + 'px', left: dropdownRect.left + 'px', width: dropdownRect.width + 'px' }"
        >
          <button
            v-for="(branch, idx) in branchSuggestions"
            :key="branch.name"
            class="cg-branch-item"
            :class="{ 'cg-branch-item--active': activeSuggestionIdx === idx }"
            @mousedown.prevent="selectSuggestion(branch.name)"
          >
            <svg
              class="cg-branch-item-icon"
              :class="branch.isRemote ? 'cg-branch-remote' : 'cg-branch-local'"
              width="10" height="10" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
            >
              <line x1="6" y1="3" x2="6" y2="15"/>
              <circle cx="18" cy="6" r="3"/>
              <circle cx="6" cy="18" r="3"/>
              <path d="M18 9a9 9 0 0 1-9 9"/>
            </svg>
            <span class="cg-branch-item-name">{{ branch.name }}</span>
            <span v-if="branch.isRemote" class="cg-branch-item-remote-tag">{{ t('branches.remote') }}</span>
          </button>
        </div>
      </Teleport>
      <span v-if="matchedIndices.length > 0" class="cg-search-count">
        {{ t('log.graphSearchCount', currentMatchIdx + 1, matchedIndices.length) }}
      </span>
      <!-- `#<number>` PR-lookup status (only while resolving or when nothing matched) -->
      <span
        v-else-if="prNumberQuery !== null && prLookupLoading"
        class="cg-search-count cg-search-count--pr"
      >{{ t('branches.prLookupLoading', prNumberQuery) }}</span>
      <span
        v-else-if="prNumberQuery !== null && !prLookupLoading"
        class="cg-search-count cg-search-count--pr"
      >{{ t('branches.prLookupNotFound', prNumberQuery) }}</span>
      <button
        class="cg-search-nav"
        :disabled="matchedIndices.length === 0"
        v-tooltip="t('log.graphSearchPrev')"
        :aria-label="t('log.graphSearchPrev')"
        @click="navigateSearch(-1)"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="18 15 12 9 6 15"/>
        </svg>
      </button>
      <button
        class="cg-search-nav"
        :disabled="matchedIndices.length === 0"
        v-tooltip="t('log.graphSearchNext')"
        :aria-label="t('log.graphSearchNext')"
        @click="navigateSearch(1)"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="6 9 12 15 18 9"/>
        </svg>
      </button>
      <!-- Filter mode toggle (turns accent when active) -->
      <button
        class="cg-search-nav cg-filter-btn"
        :class="{ 'cg-filter-btn--active': filterMode }"
        :disabled="!searchQuery.trim()"
        v-tooltip="t('log.graphSearchFilterTitle')"
        :aria-label="t('log.graphSearchFilterTitle')"
        @click="toggleFilterMode"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>
        </svg>
      </button>
      <button
        v-if="searchQuery"
        class="cg-search-nav"
        v-tooltip="t('log.graphSearchClear')"
        :aria-label="t('log.graphSearchClear')"
        @click="searchQuery = ''"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"/>
          <line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>
    <div
      class="cg-scroll"
      ref="scrollContainer"
      :style="{ paddingTop: LIST_PAD_TOP + 'px' }"
      @scroll="onScroll"
      @mousemove="onScrollMouseMove"
      @mouseleave="onScrollMouseLeave"
    >
      <!-- SVG graph column -->
      <!-- No viewBox: it was identity (0 0 w h) so coordinates are plain px;
           with a viewBox the CSS width transition would stretch the drawing
           instead of just revealing/clipping the extra lane space. -->
      <svg
        class="cg-svg"
        :height="totalHeight"
        :style="{ width: graphWidth + 'px' }"
      >
        <defs>
          <!-- Trunk lane multi-color gradient (vibrant for nodes/edges) -->
          <linearGradient id="trunk-gradient-stroke" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" style="stop-color: var(--color-accent);" />
            <stop offset="33%" style="stop-color: #ffaa3e;" />
            <stop offset="66%" style="stop-color: #3eff88;" />
            <stop offset="100%" style="stop-color: var(--color-accent);" />
          </linearGradient>
          <!-- Trunk lane multi-color gradients (subtle for row tints). Span the
               trunk band, from its start to the graph's right edge. The
               "-active" one is light mode's softer tint for selected / current
               rows. -->
          <linearGradient
            v-for="g in trunkGradients"
            :id="g.id"
            :key="g.id"
            gradientUnits="userSpaceOnUse"
            :x1="cx(0) - 11"
            y1="0"
            :x2="graphWidth"
            y2="0"
          >
            <stop
              v-for="[color, offset] in g.stops"
              :key="offset"
              :offset="offset + '%'"
              :style="{ stopColor: color }"
            />
          </linearGradient>
          <!-- Left-to-right shade over the graph bands. Dark mode: dark on the
               left, lightest at the graph's right edge. Light mode: inverted. -->
          <linearGradient
            id="row-shade"
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1="0"
            :x2="graphWidth"
            y2="0"
          >
            <!-- Light mode: white lift on the left fading out by 40%, then a
                 light darkening to the right edge — the lane-colored ramp
                 (#vibrant-ramp) carries the right side instead. Split stops at
                 40% keep the two colors from mixing into gray. -->
            <template v-if="isLight">
              <stop offset="0%" style="stop-color: #fff; stop-opacity: 0.35;" />
              <stop offset="40%" style="stop-color: #fff; stop-opacity: 0;" />
              <stop offset="40%" style="stop-color: #000; stop-opacity: 0;" />
              <stop offset="100%" style="stop-color: #000; stop-opacity: 0.12;" />
            </template>
            <template v-else>
              <stop offset="0%" style="stop-color: #000; stop-opacity: 0.4;" />
              <stop offset="100%" style="stop-color: #000; stop-opacity: 0;" />
            </template>
          </linearGradient>
          <!-- Light mode: alpha ramp for the lane-colored band overlay — none up
               to 40%, then rising to the graph's right edge. -->
          <template v-if="isLight">
            <linearGradient
              id="vibrant-ramp-alpha"
              gradientUnits="userSpaceOnUse"
              x1="0"
              y1="0"
              :x2="graphWidth"
              y2="0"
            >
              <stop offset="0%" style="stop-color: #fff; stop-opacity: 0;" />
              <stop offset="40%" style="stop-color: #fff; stop-opacity: 0;" />
              <stop offset="100%" style="stop-color: #fff; stop-opacity: 0.45;" />
            </linearGradient>
            <mask id="vibrant-ramp" maskUnits="userSpaceOnUse" x="0" y="0" :width="graphWidth + 40" :height="totalHeight">
              <rect x="0" y="0" :width="graphWidth + 40" :height="totalHeight" fill="url(#vibrant-ramp-alpha)" />
            </mask>
          </template>
        </defs>

        <!-- Row tints: colored band from the commit node to the SVG right edge -->
        <rect
          v-for="node in visibleNodes"
          :key="'t' + node.index"
          class="cg-row-tint"
          v-bind="bandRect(node)"
          :style="{ fill: bandFill(node) }"
          @mousedown="preventShiftSelect"
          @click="onRowClick($event, node.index)"
          @contextmenu="openCommitContextMenu($event, renderedCommits[node.index], node.index)"
        />
        <!-- Selected / current / search highlight over the row tint band,
             continued on the commit row by --cg-row-hl. Always rendered
             (transparent when off) so color changes animate. -->
        <rect
          v-for="node in visibleNodes"
          :key="'h' + node.index"
          class="cg-row-overlay"
          v-bind="bandRect(node)"
          :style="{ fill: rowHighlight(node.index) ?? 'transparent' }"
        />
        <!-- Hover highlight over the row tint band, continued on the commit
             row by .cg-row--hover. One per row, faded in / out by opacity. -->
        <rect
          v-for="node in visibleNodes"
          :key="'v' + node.index"
          class="cg-row-overlay cg-row-hover"
          :class="{ 'cg-row-hover--on': node.index === hoveredIndex && !isActiveRow(node.index) }"
          v-bind="bandRect(node)"
        />
        <!-- Light mode: the band's own lane color (the rainbow for the trunk),
             faded in toward the right edge so it ends vibrant, not dark. -->
        <template v-if="isLight">
          <rect
            v-for="node in visibleNodes"
            :key="'c' + node.index"
            class="cg-row-overlay"
            v-bind="bandRect(node)"
            mask="url(#vibrant-ramp)"
            :style="{ fill: nodeKind(node) === 'trunk' ? 'url(#trunk-gradient-stroke)' : rampColor(node.lane) }"
          />
        </template>
        <!-- Shade over each band (tint + highlights). Drawn under edges and nodes. -->
        <rect
          v-for="node in visibleNodes"
          :key="'s' + node.index"
          class="cg-row-overlay"
          v-bind="bandRect(node)"
          fill="url(#row-shade)"
        />
        <!-- Right border closing each band at the graph's edge, in the node's
             lane color. -->
        <rect
          v-for="node in visibleNodes"
          :key="'r' + node.index"
          class="cg-row-overlay"
          :x="graphWidth - 2"
          :y="node.index * ROW_H + 1"
          width="2"
          :height="ROW_H - 2"
          :style="{ fill: borderColor(node.lane) }"
        />
        <!-- Edges first (behind nodes). R6: only visible edges are emitted.
             Key uses content (lanes + indices) so Vue can re-use DOM nodes
             stably across scrolls without stale-key collisions. -->
        <path
          v-for="edge in visibleEdges"
          :key="'e-' + edge.fromIndex + '-' + edge.toIndex + '-' + edge.fromLane + '-' + edge.toLane"
          :d="edgePath(edge)"
          :stroke="laneColor(curvedMerges.has(edge) ? edge.toLane : edge.fromLane)"
          :stroke-width="edge.isMerge ? 1.2 : 1.6"
          :stroke-dasharray="edge.isMerge || (hasChanges && edge.fromIndex === 0) || stashByHash.has(renderedCommits[edge.fromIndex]?.hashFull) ? '3,3' : 'none'"
          fill="none"
          stroke-linecap="round"
        />
        <!-- Nodes (R6: visible only). Always fully opaque — dots never fade. -->
        <g
          v-for="node in visibleNodes"
          :key="'n' + node.index"
          class="cg-node"
          @mousedown="preventShiftSelect"
          @click="onRowClick($event, node.index)"
          @contextmenu="openCommitContextMenu($event, renderedCommits[node.index], node.index)"
        >
          <!-- WIP Node: dashed circle -->
          <circle
            v-if="node.hash === 'WIP'"
            :cx="cx(node.lane)"
            :cy="cy(node.index)"
            :r="NODE_R + 1.5"
            fill="none"
            :stroke="nodeColor(node.lane)"
            stroke-width="1.5"
            stroke-dasharray="3,3"
          />
          <!-- WIP Node: tiny center dot -->
          <circle
            v-if="node.hash === 'WIP'"
            :cx="cx(node.lane)"
            :cy="cy(node.index)"
            r="1.75"
            :fill="nodeColor(node.lane)"
          />

          <!-- Current commit indicator: outer ring -->
          <circle
            v-else-if="isCurrent(renderedCommits[node.index])"
            :cx="cx(node.lane)"
            :cy="cy(node.index)"
            :r="nodeKind(node) === 'trunk' ? NODE_R + 4 : (nodeKind(node) === 'merge' ? NODE_R + 3.5 : NODE_R + 2.5)"
            fill="none"
            :stroke="nodeKind(node) === 'trunk' ? 'url(#trunk-gradient-stroke)' : nodeColor(node.lane)"
            stroke-width="1.2"
          />

          <!-- Stash commit: dashed square outline, no fill -->
          <rect
            v-if="nodeKind(node) === 'stash'"
            :x="cx(node.lane) - NODE_R"
            :y="cy(node.index) - NODE_R"
            :width="NODE_R * 2"
            :height="NODE_R * 2"
            fill="none"
            :stroke="nodeColor(node.lane)"
            stroke-width="1.5"
            stroke-dasharray="2,2"
          />
          <!-- Trunk commit (main/master): circle icon with branch-colored core (v2.16) -->
          <template v-else-if="nodeKind(node) === 'trunk' && node.hash !== 'WIP'">
            <!-- The Shadow: larger, offset, and semi-transparent with blur -->
            <circle
              :cx="cx(node.lane)"
              :cy="cy(node.index) + 0.6"
              :r="NODE_R + 2.2"
              fill="rgba(0,0,0,0.35)"
              style="filter: blur(1.2px);"
            />

            <!-- The Rainbow Border -->
            <circle
              :cx="cx(node.lane)"
              :cy="cy(node.index)"
              :r="NODE_R + 1.8"
              fill="url(#trunk-gradient-stroke)"
            />

            <!-- The Branch-colored Core -->
            <circle
              :cx="cx(node.lane)"
              :cy="cy(node.index)"
              :r="NODE_R + 0.4"
              :fill="nodeColor(node.lane)"
            />
          </template>
          <!-- Merge commit: solid filled, slightly larger circle -->
          <circle
            v-else-if="nodeKind(node) === 'merge'"
            :cx="cx(node.lane)"
            :cy="cy(node.index)"
            :r="NODE_R + 1"
            :fill="nodeColor(node.lane)"
          />
          <!-- Normal commit: solid filled circle -->
          <circle
            v-else-if="node.hash !== 'WIP'"
            :cx="cx(node.lane)"
            :cy="cy(node.index)"
            :r="NODE_R"
            :fill="nodeColor(node.lane)"
          />
        </g>
      </svg>

      <!-- Commit info rows — R6: visible-only with original index for
           positioning. The wrapper keeps `height: totalHeight` so the
           scrollbar matches the full commit list. -->
      <div class="cg-info" :style="{ height: totalHeight + 'px' }">
        <div
          v-for="vc in visibleCommits"
          :key="vc.entry.hashFull"
          class="cg-row"
          :class="{
            'cg-row--selected': vc.entry.hashFull === selectedHash,
            'cg-row--multi': multiSet.has(vc.entry.hashFull),
            'cg-row--current': isCurrent(vc.entry),
            'cg-row--wip': vc.entry.hashFull === 'WIP',
            'cg-row--hover': vc.index === hoveredIndex,
          }"
           :style="{
             top: vc.index * ROW_H + 'px',
             height: ROW_H + 'px',
             '--cg-row-hl': commitRowHighlight(vc.index)
           }"
          @mousedown="preventShiftSelect"
          @click="onRowClick($event, vc.index)"
          @dblclick="onRowDblClick($event, vc.entry)"
          @contextmenu="vc.entry.hashFull === 'WIP' ? openWipContextMenu($event) : openCommitContextMenu($event, vc.entry, vc.index)"
        >
          <template v-if="vc.entry.hashFull === 'WIP'">
            <span class="cg-msg wip-msg">{{ vc.entry.message }}<template v-if="isGeneratingCommitMsg">: <span class="wip-ai ai-loading"><AiSparkle :size="11" />{{ t('sidebar.aiGeneratingTooltip') }}</span></template><template v-else-if="wipSummaryPreview">: <span class="wip-summary">{{ wipSummaryPreview }}</span></template></span>
            <span class="cg-meta wip-meta" v-if="props.repoStats">
              <span v-if="props.repoStats.added > 0" class="wip-stat wip-stat--added" v-tooltip="t('log.wipAdded', props.repoStats.added)">+{{ props.repoStats.added }}</span>
              <span v-if="props.repoStats.modified > 0" class="wip-stat wip-stat--modified" v-tooltip="t('log.wipModified', props.repoStats.modified)">~{{ props.repoStats.modified }}</span>
              <span v-if="props.repoStats.deleted > 0" class="wip-stat wip-stat--deleted" v-tooltip="t('log.wipDeleted', props.repoStats.deleted)">-{{ props.repoStats.deleted }}</span>
              <span v-if="props.repoStats.renamed > 0" class="wip-stat wip-stat--renamed" v-tooltip="t('log.wipRenamed', props.repoStats.renamed)">→{{ props.repoStats.renamed }}</span>
              <button
                v-if="!readOnly"
                class="wip-discard-inline"
                v-tooltip="t('sidebar.discardAll')"
                @click.stop="emit('wip-discard-all')"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M2 4h12M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M3 4v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              <span
                v-if="(props.stashes?.length ?? 0) > 0"
                class="wip-stash-badge"
                v-tooltip="t('stash.pendingBadge', props.stashes!.length)"
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path>
                </svg>
                {{ props.stashes!.length }}
              </span>
            </span>
          </template>
          <template v-else>
            <!-- Ref badges -->
            <template v-for="(branchList, r_key) in { list: commitRefs(vc.entry) }" :key="r_key">
              <span
                v-for="r in branchList"
                :key="r.name"
                class="cg-ref"
                :class="[`cg-ref--${r.type}`, r.type === 'branch' && r.name === props.currentBranch ? 'cg-ref--branch-current' : '']"
                :style="(r.type === 'branch' || r.type === 'tag' || r.type === 'remote') ? { '--ref-lane-color': laneColor(laneAt(vc.index)) } : {}"
                :title="r.name"
                @contextmenu.stop="openCommitContextMenu($event, vc.entry, vc.index, r.name, r.type)"
                @dblclick.stop="onBranchDblClick(r)"
              >
                <svg v-if="r.type === 'branch' && isBranchPinned(r.name)" class="cg-ref-pin" width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M8 1.5l1.9 3.9 4.3.6-3.1 3 0.7 4.3L8 11.3 4.2 13.3l0.7-4.3-3.1-3 4.3-.6L8 1.5z"/>
                </svg>
                <svg v-if="r.type === 'branch' && props.worktreeBranches?.has(r.name)" class="branch-wt-icon" width="10" height="10" viewBox="0 0 16 16" fill="currentColor" style="margin-right: 3px; vertical-align: middle; margin-top: -2px;">
                  <circle cx="8" cy="4.5" r="2.5" />
                  <circle cx="4.5" cy="8.5" r="2.5" />
                  <circle cx="11.5" cy="8.5" r="2.5" />
                  <rect x="7.5" y="8" width="1" height="6" />
                </svg>
                {{ branchList.length > 1 ? truncate(r.name) : r.name }}<span
                  v-if="prForRef(r)"
                  class="cg-ref-pr"
                  :title="t('branches.prBadgeTitle', prForRef(r)!.number, prForRef(r)!.title)"
                >#{{ prForRef(r)!.number }}</span>
              </span>
            </template>
            <!-- Submodule pointer badges (v2.15.1) — click navigates into the submodule's Git Tree -->
            <button
              v-for="sc in readOnly ? [] : submoduleChangesFor(vc.entry.hashFull)"
              :key="sc.path"
              class="cg-submodule-badge"
              :title="t('submodule.viewTree')"
              @click.stop="emit('view-submodule', sc.path)"
            >
              <svg width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="3" y="3" width="10" height="10" rx="1.5" stroke="currentColor" stroke-width="1.3" fill="none" />
                <rect x="6" y="6" width="4" height="4" rx="0.5" stroke="currentColor" stroke-width="1.3" fill="none" />
              </svg>
              {{ sc.path }}@{{ sc.pointedSha.slice(0, 7) }}
            </button>
            <!-- Message -->
            <span class="cg-msg">{{ vc.entry.message }}</span>
            <!-- Author + date -->
            <span class="cg-meta muted">
              <Avatar class="avatar avatar--sm" :name="vc.entry.author" :email="vc.entry.email" v-tooltip="vc.entry.author" />
              <span class="cg-sep">&middot;</span>
              <span>{{ formatDate(vc.entry.date) }}</span>
            </span>
          </template>
        </div>
      </div>
    </div>
    <!-- Multi-selection chip (v3.15): at the bottom of the graph, above the dock -->
    <div v-if="orderedSelection.length >= 2" class="cg-multi-chip" role="status">
      <span class="cg-multi-chip__label">{{ tooMany ? t('combined.tooMany', COMBINE_MAX) : t('combined.chip', orderedSelection.length) }}</span>
      <button
        type="button"
        class="cg-multi-chip__open"
        :disabled="!canCombine"
        @click.stop="openCombined"
      >{{ t('combined.open') }}</button>
      <button
        type="button"
        class="cg-multi-chip__clear"
        :aria-label="t('combined.clear')"
        v-tooltip="t('combined.clear')"
        @click.stop="selection.clear()"
      >&times;</button>
    </div>
    <!-- Load-more indicator: overlaid bottom-right so it never reflows the graph.
         Must NOT live inside .cg-scroll (flex row) — as a flex child it becomes
         a phantom right column that shifts the whole tree when it appears. -->
    <div v-if="showLoadingMore" class="cg-load-more">
      <span class="cg-load-more__spinner" aria-label="Loading more commits"></span>
    </div>
  </div>
  <div v-else class="cg-empty muted">
    {{ t('log.noCommit') }}
  </div>

  <!-- Context menu for commit items (right-click) -->
  <Teleport to="body">
    <ul
      v-if="ctxMenu.visible"
      class="commit-ctx-menu"
      :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
      role="menu"
      @click.stop
      @contextmenu.prevent
    >
      <!-- Combined diff of the multi-selection (v3.15) — first entry -->
      <template v-if="ctxInMulti">
        <li
          class="commit-ctx-menu-item"
          :class="{ 'commit-ctx-menu-item--disabled': !canCombine }"
          role="menuitem"
          :title="tooMany ? t('combined.tooMany', COMBINE_MAX) : undefined"
          @click="canCombine && (openCombined(), closeCommitContextMenu())"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 3h10M3 8h10M3 13h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
          <span>{{ t('combined.ctxOpen', orderedSelection.length) }}</span>
        </li>
        <li
          v-if="bisectPair"
          class="commit-ctx-menu-item"
          role="menuitem"
          @click="emit('bisect-between', bisectPair.good, bisectPair.bad); closeCommitContextMenu()"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 1v14M3 4h10M3 12h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
          <span>{{ t('bisect.menuBetween') }}</span>
        </li>
        <li class="commit-ctx-menu-sep" role="separator"></li>
      </template>
      <!-- Stash actions (v2.12) — shown ONLY for stash commits -->
      <template v-if="ctxMenu.clickedBranchType === 'stash' && ctxMenu.clickedStashIndex !== undefined">
        <li
          class="commit-ctx-menu-item"
          role="menuitem"
          @click="emit('apply-stash', ctxMenu.clickedStashIndex!); closeCommitContextMenu()"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="9 11 12 14 22 4"></polyline>
            <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path>
          </svg>
          <span>{{ t('stash.applyStash') }}</span>
        </li>
        <li
          class="commit-ctx-menu-item"
          role="menuitem"
          @click="emit('pop-stash', ctxMenu.clickedStashIndex!); closeCommitContextMenu()"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
          </svg>
          <span>{{ t('stash.popStash') }}</span>
        </li>
        <li
          class="commit-ctx-menu-item commit-ctx-menu-item--danger"
          role="menuitem"
          @click="emit('drop-stash', ctxMenu.clickedStashIndex!); closeCommitContextMenu()"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2 4h12M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M3 4v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4M6 7v5M10 7v5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span>{{ t('stash.dropStash') }}</span>
        </li>
      </template>

      <!-- Standard git actions — hidden for stashes -->
      <template v-else>
        <!-- Navigation -->
        <li
          class="commit-ctx-menu-item"
          :class="{ 'commit-ctx-menu-item--disabled': isCheckoutDisabled }"
          role="menuitem"
          :title="isCheckoutDisabled ? t('commitCtx.checkoutHeadDisabled') : t('commitCtx.checkoutHint')"
          @click="!isCheckoutDisabled && (ctxMenu.clickedBranch ? (emit('checkout-branch', clickedBranchCheckoutName!, ctxMenu.clickedBranchType === 'remote'), closeCommitContextMenu()) : onCtxEmit('checkout-commit'))"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.4"/>
            <path d="M8 1v3M8 12v3M1 8h3M12 8h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
          <span>{{ ctxMenu.clickedBranch ? t('commitCtx.checkoutBranch') : t('commitCtx.checkout') }}</span>
        </li>

        <li
          v-if="ctxMenu.clickedBranch"
          class="commit-ctx-menu-item"
          :class="{ 'commit-ctx-menu-item--disabled': isCtxEntryHead }"
          role="menuitem"
          :title="isCtxEntryHead ? t('commitCtx.checkoutHeadDisabled') : t('commitCtx.checkoutHint')"
          @click="!isCtxEntryHead && onCtxEmit('checkout-commit')"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.4"/>
            <path d="M8 1v3M8 12v3M1 8h3M12 8h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
          <span>{{ t('commitCtx.checkout') }}</span>
        </li>

        <!-- Pin / Unpin branch (mirrors the sidebar pinned-branches feature) -->
        <li
          v-if="ctxMenu.clickedBranch && ctxMenu.clickedBranchType === 'branch'"
          class="commit-ctx-menu-item"
          role="menuitem"
          @click="onCtxTogglePin"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" :fill="isBranchPinned(ctxMenu.clickedBranch) ? 'currentColor' : 'none'" aria-hidden="true">
            <path d="M8 1.5l1.9 3.9 4.3.6-3.1 3 0.7 4.3L8 11.3 4.2 13.3l0.7-4.3-3.1-3 4.3-.6L8 1.5z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
          </svg>
          <span>{{ isBranchPinned(ctxMenu.clickedBranch) ? t('branch.unpin') : t('branch.pin') }}</span>
        </li>

        <!-- Stacked branches (v3.14) — local branches only -->
        <template v-if="hasCtxStackItems">
          <li class="commit-ctx-menu-sep" role="separator"></li>
          <li v-if="ctxStackItems.stackOn" class="commit-ctx-menu-item" role="menuitem" @click="onCtxStack('stack-on')">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="3" y="2.5" width="10" height="4" rx="1" stroke="currentColor" stroke-width="1.3" />
              <rect x="3" y="9.5" width="10" height="4" rx="1" stroke="currentColor" stroke-width="1.3" />
            </svg>
            <span>{{ t('stacks.menu.stackOn') }}</span>
          </li>
          <li v-if="ctxStackItems.unstack" class="commit-ctx-menu-item" role="menuitem" @click="onCtxStack('unstack')">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="3" y="2.5" width="10" height="4" rx="1" stroke="currentColor" stroke-width="1.3" />
              <path d="M3 11.5h10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-dasharray="2 2" />
            </svg>
            <span>{{ t('stacks.menu.unstack') }}</span>
          </li>
          <li v-if="ctxStackItems.restack" class="commit-ctx-menu-item" role="menuitem" @click="onCtxStack('restack')">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M12.5 6A5 5 0 0 0 3.5 5M3.5 10a5 5 0 0 0 9 1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
              <path d="M3.5 2.5V5H6M12.5 13.5V11H10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>{{ t('stacks.menu.restack') }}</span>
          </li>
        </template>

        <template v-if="ctxMenu.clickedBranch && ctxMenu.clickedBranch !== props.currentBranch">
          <li class="commit-ctx-menu-sep" role="separator"></li>
          <li
            class="commit-ctx-menu-item"
            :class="{ 'commit-ctx-menu-item--disabled': isCurrentBranchEmpty }"
            role="menuitem"
            @click="!isCurrentBranchEmpty && (emit('merge-into-current', ctxMenu.clickedBranch!), closeCommitContextMenu())"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="5" cy="4" r="2" stroke="currentColor" stroke-width="1.3" />
              <circle cx="5" cy="12" r="2" stroke="currentColor" stroke-width="1.3" />
              <circle cx="12" cy="8" r="2" stroke="currentColor" stroke-width="1.3" />
              <path d="M5 6v4M10 8H7c-1.1 0-2-.9-2-2" stroke="currentColor" stroke-width="1.3" />
            </svg>
            <span>{{ t('branchMenu.mergeBranchIntoCurrent', ctxMenu.clickedBranch!) }}</span>
          </li>
          <li
            class="commit-ctx-menu-item"
            :class="{ 'commit-ctx-menu-item--disabled': isCurrentBranchEmpty }"
            role="menuitem"
            @click="!isCurrentBranchEmpty && (emit('rebase-onto-current', ctxMenu.clickedBranch!), closeCommitContextMenu())"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4 3v6a3 3 0 003 3h5M9 9l3 3-3 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>{{ t('branchMenu.rebaseCurrentOntoBranch', ctxMenu.clickedBranch!) }}</span>
          </li>

          <!-- Worktree branch actions (v3.1) — `git branch -d` can't delete a
               branch checked out in a worktree, so offer worktree-aware actions.
               Kept in this same list; the delete sits at the end. -->
          <li
            v-if="clickedBranchIsWorktree && clickedBranchIsScratch"
            class="commit-ctx-menu-item"
            role="menuitem"
            @click="onCtxMergeDeleteWorktree"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="5" cy="4" r="2" stroke="currentColor" stroke-width="1.3" />
              <circle cx="5" cy="12" r="2" stroke="currentColor" stroke-width="1.3" />
              <circle cx="12" cy="8" r="2" stroke="currentColor" stroke-width="1.3" />
              <path d="M5 6v4M10 8H7c-1.1 0-2-.9-2-2" stroke="currentColor" stroke-width="1.3" />
            </svg>
            <span>{{ t('worktree.menuMergeDelete') }}</span>
          </li>
          <li
            v-if="clickedBranchIsWorktree"
            class="commit-ctx-menu-item commit-ctx-menu-item--danger"
            role="menuitem"
            @click="onCtxDeleteWorktree"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2 4h12M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M3 4v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <span>{{ t('worktree.menuDelete') }}</span>
          </li>
        </template>

        <!-- Force push (v2.15.1) — current branch with upstream & local commits ahead -->
        <template v-if="clickedBranchForcePushable">
          <li class="commit-ctx-menu-sep" role="separator"></li>
          <li
            class="commit-ctx-menu-item commit-ctx-menu-item--danger"
            role="menuitem"
            @click="emit('force-push-branch'); closeCommitContextMenu()"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 13V4M8 4L4.5 7.5M8 4l3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M3 2.5h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            </svg>
            <span>{{ t('syncAction.forcePush') }}</span>
          </li>
        </template>

      <li class="commit-ctx-menu-sep" role="separator"></li>

      <!-- Reset options -->
      <li
        class="commit-ctx-menu-item commit-ctx-menu-item--has-sub"
        role="menuitem"
        @click.stop
        @mouseenter="onResetSubMenuEnter"
      >
        <div style="display: flex; align-items: center; gap: 8px;">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 8a5 5 0 1 0 1.5-3.5L2 2v4h4L4.5 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span>{{ t('commitCtx.reset') }}</span>
        </div>
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="opacity: 0.5;">
          <path d="M6 12l4-4-4-4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>

        <!-- Sub-menu -->
        <ul
          class="commit-ctx-menu-sub"
          :class="{
            'commit-ctx-menu-sub--flip-left': resetSubMenuPos.flipLeft,
            'commit-ctx-menu-sub--flip-up': resetSubMenuPos.flipUp
          }"
          role="menu"
        >
          <li class="commit-ctx-menu-item" role="menuitem" @click="onCtxEmit('reset-to-commit', 'soft')">
            <span>{{ t('commitCtx.resetSoft') }}</span>
          </li>
          <li class="commit-ctx-menu-item" role="menuitem" @click="onCtxEmit('reset-to-commit', 'mixed')">
            <span>{{ t('commitCtx.resetMixed') }}</span>
          </li>
          <li class="commit-ctx-menu-item" role="menuitem" @click="onCtxEmit('reset-to-commit', 'keep')">
            <span>{{ t('commitCtx.resetKeep') }}</span>
          </li>
          <li class="commit-ctx-menu-item" role="menuitem" @click="onCtxEmit('reset-to-commit', 'hard')">
            <span>{{ t('commitCtx.resetHard') }}</span>
          </li>
        </ul>
      </li>

      <li class="commit-ctx-menu-sep" role="separator"></li>

      <!-- Branching -->
      <li
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="onCtxEmit('create-branch-from-commit')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 2v8m0 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm8-4a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm0 0v2a2 2 0 0 1-2 2H6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span>{{ t('commitCtx.createBranch') }}</span>
      </li>
      <li
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="onCtxEmit('tag-commit')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 2h6l6 6-6 6-6-6V2z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
          <circle cx="5.5" cy="5.5" r="1" fill="currentColor"/>
        </svg>
        <span>{{ t('commitCtx.tag') }}</span>
      </li>
      <li
        class="commit-ctx-menu-item"
        :class="{ 'commit-ctx-menu-item--disabled': isCtxEntryHead }"
        role="menuitem"
        :title="isCtxEntryHead ? t('commitCtx.cherryPickHeadDisabled') : undefined"
        @click="!isCtxEntryHead && onCtxEmit('cherry-pick-commit')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="5" cy="13" r="2" stroke="currentColor" stroke-width="1.4"/>
          <circle cx="11" cy="13" r="2" stroke="currentColor" stroke-width="1.4"/>
          <path d="M5 11V7a3 3 0 0 1 3-3h0a3 3 0 0 1 3 3v4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          <path d="M8 4V1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span>{{ t('commitCtx.cherryPick') }}</span>
      </li>
      <li
        class="commit-ctx-menu-item"
        :class="{ 'commit-ctx-menu-item--disabled': isCtxEntryHead }"
        role="menuitem"
        :title="isCtxEntryHead ? t('commitCtx.cherryPickHeadDisabled') : t('commitCtx.cherryPickWipHint')"
        @click="!isCtxEntryHead && onCtxEmit('cherry-pick-commit-wip')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="5" cy="13" r="2" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2 1.5"/>
          <circle cx="11" cy="13" r="2" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2 1.5"/>
          <path d="M5 11V7a3 3 0 0 1 3-3h0a3 3 0 0 1 3 3v4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          <path d="M8 4V1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span>{{ t('commitCtx.cherryPickWip') }}</span>
      </li>
      <li
        v-if="!ctxInMulti && !isCtxEntryHead && !operationInProgress && ctxMenu.clickedBranchType !== 'stash'"
        class="commit-ctx-menu-item"
        role="menuitem"
        :title="t('bisect.menuFromHereHint')"
        @click="onCtxEmit('bisect-from-here')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 1v14M3 4h10M3 12h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span>{{ t('bisect.menuFromHere') }}</span>
      </li>

      <!-- Branch Deletion (v2.12) — standard branches only -->
      <template v-if="branchToDelete && !clickedBranchIsWorktree">
        <li class="commit-ctx-menu-sep" role="separator"></li>
        <li
          class="commit-ctx-menu-item commit-ctx-menu-item--danger"
          role="menuitem"
          @click="onCtxDeleteBranch"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2 4h12M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M3 4v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span>{{ t('branchMenu.deleteLabel') }}</span>
        </li>
      </template>

      <!-- Tag Deletion (v2.12) -->
      <template v-if="tagToDelete">
        <li class="commit-ctx-menu-sep" role="separator"></li>
        <li
          class="commit-ctx-menu-item commit-ctx-menu-item--danger"
          role="menuitem"
          @click="onCtxDeleteTag"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2 4h12M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M3 4v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span>{{ t('tags.deleteTag') }}</span>
        </li>
      </template>

      <li class="commit-ctx-menu-sep" role="separator"></li>

      <!-- History operations -->
      <li
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="onCtxEmit('revert-commit')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 4h10a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          <path d="M5 1L2 4l3 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span>{{ t('commitCtx.revert') }}</span>
      </li>
      <li
        class="commit-ctx-menu-item"
        :class="{ 'commit-ctx-menu-item--disabled': !isCtxEntryHead }"
        role="menuitem"
        :title="!isCtxEntryHead ? t('commitCtx.amendHeadOnly') : undefined"
        @click="isCtxEntryHead && onCtxEmit('edit-commit')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M11 2l3 3-8 8H3v-3l8-8z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
        </svg>
        <span>{{ t('commitCtx.amend') }}</span>
      </li>
      <li
        class="commit-ctx-menu-item"
        :class="{ 'commit-ctx-menu-item--disabled': isCtxEntryMerge || !isCtxEntryHead }"
        role="menuitem"
        :title="isCtxEntryMerge ? t('splitCommit.errorMergeCommit') : !isCtxEntryHead ? t('commitCtx.splitHeadOnly') : undefined"
        @click="!isCtxEntryMerge && isCtxEntryHead && onCtxEmit('split-commit')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 2v5m0 0l-3-3m3 3l3-3M3 10h10M5 14h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span>{{ t('splitCommit.contextMenuAction') }}</span>
      </li>

      <li class="commit-ctx-menu-sep" role="separator"></li>

      <!-- Clipboard -->
      <li
        class="commit-ctx-menu-item commit-ctx-menu-item--has-sub"
        role="menuitem"
        @click.stop
        @mouseenter="onCopySubMenuEnter"
      >
        <div style="display: flex; align-items: center; gap: 8px;">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="5" y="4" width="9" height="10" rx="1.5" stroke="currentColor" stroke-width="1.4"/>
            <path d="M3 11H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
          <span>{{ t('commitCtx.copySubmenu') }}</span>
        </div>
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="opacity: 0.5;">
          <path d="M6 12l4-4-4-4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>

        <ul
          class="commit-ctx-menu-sub"
          :class="{
            'commit-ctx-menu-sub--flip-left': copySubMenuPos.flipLeft,
            'commit-ctx-menu-sub--flip-up': copySubMenuPos.flipUp
          }"
          role="menu"
        >
          <li class="commit-ctx-menu-item" role="menuitem" @click="onCtxCopySha(false)">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="5" y="4" width="9" height="10" rx="1.5" stroke="currentColor" stroke-width="1.4"/>
              <path d="M3 11H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            </svg>
            <span>{{ t('commitCtx.copyShortSha') }}</span>
          </li>
          <li class="commit-ctx-menu-item" role="menuitem" @click="onCtxCopySha(true)">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="5" y="4" width="9" height="10" rx="1.5" stroke="currentColor" stroke-width="1.4"/>
              <path d="M3 11H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
              <path d="M8 8h3M8 11h2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
            </svg>
            <span>{{ t('commitCtx.copyFullSha') }}</span>
          </li>
          <li
            v-if="ctxMenu.clickedBranch"
            class="commit-ctx-menu-item"
            role="menuitem"
            @click="onCtxCopyBranchName"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4 2v8m0 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm8-4a2 2 0 1 1 0-4 2 2 0 0 1 0 4z" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <span>{{ t('commitCtx.copyBranchName') }}</span>
          </li>
          <li class="commit-ctx-menu-item" role="menuitem" @click="onCtxCopySummary">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2 4h12v8H2z" rx="1" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
              <path d="M5 7h6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
            </svg>
            <span>{{ t('commitCtx.copySummary') }}</span>
          </li>
          <li
            v-if="ctxMenu.entry?.body"
            class="commit-ctx-menu-item"
            role="menuitem"
            @click="onCtxCopyDescription"
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2 4h12v8H2z" rx="1" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
              <path d="M5 7h6M5 10h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
            </svg>
            <span>{{ t('commitCtx.copyDescription') }}</span>
          </li>
        </ul>
      </li>

      <li class="commit-ctx-menu-sep" role="separator"></li>

      <!-- Forge -->
      <li
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="onCtxEmit('view-on-forge')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M7 3H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M10 2h4v4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M14 2L8 8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span>{{ t('commitCtx.viewOnForge') }}</span>
      </li>
      <li
        v-if="canCreateIssue"
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="onCtxEmit('create-issue')"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/>
          <circle cx="8" cy="8" r="1.3" fill="currentColor"/>
        </svg>
        <span>{{ t('commitCtx.createIssue') }}</span>
      </li>
      </template>
    </ul>
  </Teleport>

  <!-- WIP context menu -->
  <Teleport to="body">
    <ul
      v-if="wipCtxMenu.visible"
      class="commit-ctx-menu"
      :style="{ left: wipCtxMenu.x + 'px', top: wipCtxMenu.y + 'px' }"
      role="menu"
      @click.stop
      @contextmenu.prevent
    >
      <li
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="emit('wip-stash'); closeWipContextMenu()"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 5h12v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
          <path d="M1 2h14v3H1z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
          <path d="M6 8h4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span>{{ t('sidebar.footerStash') }}</span>
      </li>
      <li
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="emit('wip-quick-stash'); closeWipContextMenu()"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M13 8L9 4M13 8L9 12M13 8H3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span>{{ t('sidebar.quickStash') }}</span>
      </li>
      <li
        class="commit-ctx-menu-item"
        role="menuitem"
        @click="emit('wip-quick-stash-ai'); closeWipContextMenu()"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 2v12M2 8h12M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span class="commit-ctx-menu-item__ai">
          {{ t('sidebar.quickStashAi') }}
          <span class="ai-badge">{{ t('common.ai') }}</span>
        </span>
      </li>
      <li class="commit-ctx-menu-sep" role="separator"></li>
      <li
        class="commit-ctx-menu-item commit-ctx-menu-item--danger"
        role="menuitem"
        @click="emit('wip-discard-all'); closeWipContextMenu()"
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 4h12M5 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1M3 4v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span>{{ t('sidebar.discardAll') }}</span>
      </li>
    </ul>
  </Teleport>
</template>

<style scoped>
/* Teleported menu — unscoped so the styles apply after mounting to <body>. */
.commit-ctx-menu {
  position: fixed;
  z-index: 9999;
  min-width: 180px;
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg, 0 8px 20px rgba(0, 0, 0, 0.18));
  font-size: var(--font-size-sm);
}

.commit-ctx-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  color: var(--color-text);
  cursor: pointer;
  user-select: none;
}

.commit-ctx-menu-item:hover {
  background: var(--color-bg-tertiary);
}

.commit-ctx-menu-item svg {
  color: var(--color-text-muted);
  flex-shrink: 0;
}

.commit-ctx-menu-item--danger:hover {
  background: var(--color-danger-soft, rgba(220, 38, 38, 0.12));
  color: var(--color-danger, #dc2626);
}

.commit-ctx-menu-item--danger:hover svg {
  color: var(--color-danger, #dc2626);
}

.commit-ctx-menu-item--disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.commit-ctx-menu-item--disabled:hover {
  background: transparent;
}

/* Sub-menu support (v2.14) */
.commit-ctx-menu-item--has-sub {
  position: relative;
  justify-content: space-between;
}

.commit-ctx-menu-sub {
  position: absolute;
  left: 100%;
  top: -4px;
  min-width: 280px;
  display: none;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: 4px;
  box-shadow: var(--shadow-lg);
  z-index: 10000;
}

.commit-ctx-menu-item--has-sub:hover > .commit-ctx-menu-sub {
  display: block;
}

.commit-ctx-menu-item__ai {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: 1;
}

.ai-badge {
  background: var(--color-accent-soft, rgba(63, 131, 248, 0.1));
  color: var(--color-accent, #3f83f8);
  font-size: 9px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 4px;
  text-transform: uppercase;
  margin-left: 8px;
}

.commit-ctx-menu-sub--flip-left {
  left: auto !important;
  right: 100% !important;
}

.commit-ctx-menu-sub--flip-up {
  top: auto !important;
  bottom: -4px !important;
}

.commit-ctx-menu-sep {
  height: 1px;
  background: var(--color-border);
  margin: 3px 6px;
  list-style: none;
}

.cg-search-bar {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
}

.cg-scope-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 200px;
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  background: var(--color-accent-soft);
  border: 1px solid var(--color-accent);
  border-radius: var(--radius-pill);
  color: var(--color-accent);
  cursor: pointer;
  flex-shrink: 0;
}

.cg-scope-chip-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cg-scope-badge {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  color: var(--color-text-muted);
  cursor: pointer;
  flex-shrink: 0;
}

.cg-scope-badge:hover {
  color: var(--color-text);
  border-color: var(--color-accent);
}

.cg-search-input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  font-size: 11px;
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: 4px;
  color: var(--color-text);
  outline: none;
}

.cg-search-input:focus {
  border-color: var(--color-accent);
}

.cg-search-input::-webkit-search-cancel-button {
  cursor: pointer;
}

.cg-search-count {
  font-size: 10px;
  color: var(--color-text-muted);
  padding: 0 4px;
  flex-shrink: 0;
  white-space: nowrap;
}
.cg-search-count--pr {
  font-style: italic;
  opacity: 0.85;
}

.cg-search-nav {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  color: var(--color-text-muted);
  cursor: pointer;
  flex-shrink: 0;
}

.cg-search-nav:hover:not(:disabled) {
  background: var(--color-bg-tertiary);
  border-color: var(--color-border);
  color: var(--color-text);
}

.cg-search-nav:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.cg-filter-icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-muted);
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}

.cg-filter-icon-btn:hover {
  color: var(--color-fg);
  background: var(--color-surface-hover);
}

.cg-filter-icon-btn--active {
  color: var(--color-accent);
  background: var(--color-accent-soft);
}

.cg-filter-icon-btn--active:hover {
  color: var(--color-accent);
  background: var(--color-accent-soft);
}

.cg-branch-dropdown {
  position: fixed;
  z-index: 9999;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: 6px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
  overflow: hidden;
}

.cg-branch-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 8px;
  font-size: 11px;
  text-align: left;
  background: transparent;
  border: none;
  color: var(--color-text);
  cursor: pointer;
}

.cg-branch-item:hover,
.cg-branch-item--active {
  background: var(--color-bg-tertiary);
}

.cg-branch-item-icon {
  flex-shrink: 0;
}

.cg-branch-local {
  color: var(--color-accent);
}

.cg-branch-remote {
  color: var(--color-text-muted);
}

.cg-branch-item-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cg-branch-item-remote-tag {
  font-size: 9px;
  color: var(--color-text-muted);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: 3px;
  padding: 1px 4px;
  flex-shrink: 0;
}

.cg-filter-btn--active {
  background: var(--color-accent-soft);
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.cg-filter-btn--active:hover:not(:disabled) {
  background: var(--color-accent-soft);
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.cg {
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
}

.cg-scroll {
  /* Hover wash over a row band: lighten on dark, darken on light. */
  --cg-hover-wash: rgba(255, 255, 255, 0.08);
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  position: relative;
}

:root[data-theme="light"] .cg-scroll {
  --cg-hover-wash: rgba(0, 0, 0, 0.05);
}

.cg-svg {
  flex-shrink: 0;
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--color-bg);
  transition: width 0.25s ease;
}

.cg-node,
.cg-row-tint {
  cursor: pointer;
}

.cg-info {
  flex: 1;
  position: relative;
  min-width: 0;
}

.cg-row {
  position: absolute;
  left: 0;
  right: 2px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px 0 5px;
  cursor: pointer;
  font-size: 12px;
  border-bottom: 1px solid var(--color-bg);
  transition: background 0.1s;
  overflow: hidden;
  white-space: nowrap;
  isolation: isolate;
}
/* Selected / current / hover highlight, same band shape as the tint. */
.cg-row::after {
  content: "";
  position: absolute;
  inset: 1px 0 0 0;
  border-radius: 0 8px 8px 0;
  background-color: var(--cg-row-hl, transparent);
  z-index: -1;
  pointer-events: none;
  transition: all 0.15s;
}
/* Wash layered over any search-match color, like the SVG hover rect. An inset
   shadow (not a gradient layer) so it animates. */
.cg-row--hover:not(.cg-row--selected):not(.cg-row--current)::after {
  box-shadow: inset 0 0 0 100vmax var(--cg-hover-wash);
}

/* Multi-selection (combined diff): distinct from the single selected row. */
.cg-row--multi::after {
  background-color: color-mix(in srgb, var(--color-accent), transparent 78%);
  box-shadow: inset 3px 0 0 var(--color-accent);
}

/* Clears the floating AppDock like UndoToast: the dock's own offset and
   height place it, so a change to either moves the chip with it. */
.cg-multi-chip {
  position: absolute;
  left: 50%;
  bottom: calc(var(--space-4, 12px) + var(--app-dock-height, 44px) + 12px);
  transform: translateX(-50%);
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  font-size: var(--font-size-sm, 12px);
  color: var(--color-text);
}
.cg-multi-chip__open {
  padding: 3px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-accent);
  background: var(--color-accent);
  color: var(--color-accent-text, #fff);
  font: inherit;
  cursor: pointer;
}
.cg-multi-chip__open:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.cg-multi-chip__clear {
  padding: 1px 7px;
  border-radius: var(--radius-sm);
  border: none;
  background: transparent;
  color: var(--color-text-muted, inherit);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.cg-multi-chip__clear:hover {
  background: var(--color-bg-hover, rgba(128, 128, 128, 0.2));
}

.cg-row-tint {
  transition: all 0.15s;
}
.cg-row-hover {
  fill: var(--cg-hover-wash);
  opacity: 0;
}
.cg-row-hover--on {
  opacity: 1;
}
/* Decorative rects drawn over the row tint band; clicks reach the tint. */
.cg-row-overlay {
  pointer-events: none;
  transition: all 0.15s;
}

.cg-row--wip {
  color: var(--color-text-muted);
}

.cg-row:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: -2px;
  background: rgba(255, 255, 255, 0.04);
}

.wip-msg {
  font-family: var(--font-mono);
  font-weight: 500;
  font-size: 11px;
  white-space: nowrap;
}

.wip-summary {
  font-weight: 400;
  color: var(--color-text-muted);
}

.wip-ai {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-weight: 400;
  color: var(--color-ai);
  vertical-align: middle;
}

.wip-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}

.wip-discard-inline {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: transparent;
  border: 0;
  color: var(--color-danger);
  cursor: pointer;
  opacity: 0.8;
  transition: all var(--transition-fast);
  margin-left: auto;
  margin-right: -5px;
}

.wip-discard-inline:hover {
  background: var(--color-danger-soft);
  transform: scale(1.1);
  opacity: 1;
}

.wip-stash-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  font-weight: 600;
  color: var(--color-text-muted);
  opacity: 0.75;
  padding: 1px 5px;
  border-radius: 9px;
  background: var(--color-bg-subtle, rgba(127, 127, 127, 0.12));
}

.wip-stat {
  font-weight: 700;
  font-size: 11px;
}

.wip-stat--added {
  color: var(--color-success);
}

.wip-stat--modified {
  color: var(--color-warning);
}

.wip-stat--deleted {
  color: var(--color-danger);
}

.wip-stat--renamed {
  color: var(--color-info);
}


.cg-ref {
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 600;
  border-radius: var(--radius-sm);
  flex-shrink: 0;
  line-height: 1.5;
}

.cg-ref-pin {
  color: currentColor;
  margin-right: -1px;
  margin-left: -2px;
  vertical-align: middle;
}
.cg-ref--branch-current .cg-ref-pin {
  color: #fff;
}

/* "#<number>" PR chip appended after the branch/remote name. */
.cg-ref-pr {
  margin-left: 5px;
  padding-left: 5px;
  font-size: 9px;
  font-weight: 700;
  opacity: 0.85;
  border-left: 1px solid currentColor;
}

.cg-submodule-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 600;
  font-family: var(--font-mono, monospace);
  border-radius: var(--radius-sm);
  border: 1.2px dashed var(--color-border-strong, var(--color-border));
  background: var(--color-bg);
  color: var(--color-text-muted);
  flex-shrink: 0;
  line-height: 1.5;
  cursor: pointer;
  transition: color var(--transition-fast), border-color var(--transition-fast);
}
.cg-submodule-badge:hover {
  color: var(--color-accent);
  border-color: var(--color-accent);
}

.cg-ref--branch {
  background: var(--color-bg);
  color: var(--ref-lane-color, var(--color-accent));
  border: 1.2px solid var(--ref-lane-color, var(--color-accent));
  font-size: 11px;
}
.cg-ref--branch-current {
  background: var(--ref-lane-color, var(--color-accent));
  color: #fff;
  border: 1.2px solid var(--ref-lane-color, var(--color-accent));
}
/* Light mode: deepen the lane color so branch and remote chips hold up on
   the light bands. */
:root[data-theme="light"] .cg-ref--branch,
:root[data-theme="light"] .cg-ref--remote {
  --ref-branch-color: color-mix(in srgb, var(--ref-lane-color, var(--color-accent)), #000 40%);
  color: var(--ref-branch-color);
  border-color: var(--ref-branch-color);
}
:root[data-theme="light"] .cg-ref--branch-current {
  background: var(--ref-branch-color);
  color: #fff;
}
.cg-ref--head {
  background: var(--color-accent);
  color: var(--color-accent-text);
  font-size: 11px;
  font-weight: 700;
}

.cg-ref--remote {
  background: var(--color-bg);
  color: var(--ref-lane-color, var(--color-text-muted));
  border: 1px solid var(--ref-lane-color, var(--color-border));
}

.cg-ref--tag {
  background: #ffffff;
  color: #000000;
  border: 1.2px solid #ffffff;
  font-size: 11px;
  font-weight: 700;
  text-shadow: none;
}

.cg-ref--stash {
  background: var(--color-warning-soft, rgba(245, 158, 11, 0.12));
  color: var(--color-warning, #f59e0b);
  border: 1px dashed var(--color-warning, #f59e0b);
  font-size: 11px;
  font-weight: 700;
}

.cg-msg {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
  color: var(--color-text);
}

.cg-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  flex-shrink: 0;
}

.cg-sep {
  opacity: 0.4;
}

.cg-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px;
  font-size: 13px;
}

/* ───────── Avatar ───────── */
.avatar {
  width: 28px; height: 28px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
  border: 1.5px solid currentColor;
}
.avatar--sm {
  width: 18px; height: 18px;
  font-size: 8px;
}

.cg-load-more {
  position: absolute;
  bottom: 10px;
  right: 14px;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 5px;
  border-radius: var(--radius-sm);
  background: var(--color-bg);
  pointer-events: none;
}

.cg-load-more__spinner {
  display: inline-block;
  width: 10px;
  height: 10px;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: cg-spin 0.7s linear infinite;
  opacity: 0.5;
}

@keyframes cg-spin { to { transform: rotate(360deg); } }

</style>

