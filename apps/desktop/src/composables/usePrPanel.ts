/**
 * usePrPanel.ts
 *
 * Singleton composable holding all Pull Request panel state.
 * Instantiated once in App.vue, provided via provide/inject so both
 * PrListSidebar (inside RepoSidebar) and PrDetailView (in <main>)
 * share the same reactive state.
 */
import { ref, shallowRef, computed, watch, onScopeDispose, type Ref } from "vue";
import {
  gitFileCount,
  gitRemoteInfo,
  type PullRequest,
  type PrEdit,
  type PullRequestDetail,
  type CICheck,
  type CIAnnotation,
  type RemoteInfo,
  type GitDiff,
  type PrReviewComment,
  type CreatePrCommentParams,
  type PendingReviewComment,
  type PrReview,
  type PrConflictPreview,
  type PrHotspot,
  type PrFileHistory,
  ghForkInfo,
  type ForkInfo,
  ghPrFreshnessSignal,
  type PrFreshnessSignal,
  type AutoMergeState,
  type AutoMergeSupport,
  CLOSED_AUTO_MERGE,
  UNSUPPORTED_AUTO_MERGE,
} from "../utils/backend";
import { forgeFromRemoteInfo, githubProvider } from "./forge/useForge";
import { FORGE_LABELS } from "../utils/forgeNames";
import { ForgeNotImplementedError, CURSOR_WEB_BASE, forgeSupportsPRs, type ForgeProvider } from "./forge/types";
import { usePrCache, listKey, detailKey } from "./usePrCache";
import { whenIdle } from "../utils/idleSchedule";
import { escapeHtml } from "../utils/escapeHtml";
import { getPersistedDiffMode, type DiffMode } from "../utils/diffMode";
import { requireOnline } from "../utils/networkGuard";
import { formatRelativeAge } from "../utils/relativeTime";
import { blockedLine } from "../utils/repoBlock";
import { repoNotOpenedPath } from "../utils/repoRefusal";
import {
  isCheckRunning, isCheckBlocking, checkIcon, checksIcon, rollupFromDetailStatus, checksCommitMismatch,
} from "../utils/ciChecks";
import { isTyped, useTypedDraft } from "../utils/unsavedWork";
import { t } from "./useI18n";
import { useRepoAdmission, type BlockedState } from "./useRepoAdmission";
import { useReviewIntelligence } from "./useReviewIntelligence";
import { indexDiffFiles, parseFileDiff, parseUnifiedDiff } from "../utils/unifiedDiff";

// Task 0 (v3.7.0) — the three pure diff-parsing helpers below now live in
// `utils/unifiedDiff.ts` (no Vue, no backend import) so a commit-review
// composable never needs to import this (very large) PR panel just to parse
// a diff. Re-exported here verbatim for existing callers
// (`useReviewIntelligence.ts`, `__tests__/usePrPanel-lazy-diff.test.ts`).
export { indexDiffFiles, parseFileDiff, parseUnifiedDiff };

/**
 * The forge of a repository whose remote may not be read: which one it is is
 * not known, so it has no name and every call fails with `why`, asking nobody.
 */
function unknownForge(why: unknown): ForgeProvider {
  return new Proxy({ name: "unknown" } as ForgeProvider, {
    get: (target, key) => {
      if (key in target) return Reflect.get(target, key);
      if (typeof key !== "string" || key === "then" || key.startsWith("__")) return undefined;
      return () => Promise.reject(why);
    },
  });
}

export const PR_PANEL_KEY = Symbol("prPanel");

/** How often the CI tab re-fetches checks while one is still running. */
export const CHECKS_LIVE_INTERVAL_MS = 15_000;
/** Failed refreshes in a row after which the CI tab stops polling. */
export const CHECKS_LIVE_MAX_FAILURES = 3;
/** After this long following one PR's CI, poll at the slow interval: some
 *  "queued" checks wait on a person (Azure reviewer policies, GitHub
 *  environment approvals) and would otherwise be polled every 15 s for good. */
export const CHECKS_LIVE_SLOW_AFTER_MS = 10 * 60_000;
export const CHECKS_LIVE_SLOW_INTERVAL_MS = 60_000;
/** How long the CI tab follows checks of another commit than the head, which
 *  may never get CI of its own (GitLab `[skip ci]`, a manually queued build). */
export const OTHER_COMMIT_FOLLOW_MS = 10 * 60_000;
/** Per (repo, PR, head): when the CI tab first saw checks of another commit
 *  for that head, and whether the detail was reloaded to settle which side
 *  lags. Module-level, so re-opening the PR does not restart the window: a
 *  head that gets no CI (`[skip ci]`) is followed once, not once per visit. */
const OTHER_COMMIT_SEEN = new Map<string, { since: number; revalidated: boolean }>();
export function _resetOtherCommitForTesting(): void {
  OTHER_COMMIT_SEEN.clear();
}

/**
 * CLI name + install URL per forge, used when `loadPrs()` detects the
 * forge's CLI binary is missing (issue #138). Only forges backed by a CLI
 * binary need an entry here — Bitbucket/Azure go through `curl`/OAuth, not
 * a locally-installed CLI, so they fall back to the GitHub entry (which
 * only ever fires if a future CLI-backed forge is added without a mapping).
 */
const CLI_MISSING_INFO: Record<string, { cli: string; url: string }> = {
  github: { cli: "GitHub CLI", url: "cli.github.com" },
  gitlab: { cli: "GitLab CLI", url: "gitlab.com/gitlab-org/cli" },
};

/**
 * Whether a PR's `mergeable` state means the branch has conflicts and cannot
 * merge. Forges spell this differently (GitHub `CONFLICTING`, GitLab
 * `CONFLICTS`, others `DIRTY`), so normalise here and reuse everywhere a
 * conflict needs to be flagged as a hard blocker.
 */
export function isMergeConflict(mergeable: string | null | undefined): boolean {
  return ["CONFLICTING", "CONFLICTS", "DIRTY"].includes((mergeable || "").toUpperCase());
}

/** What the PR detail panel should offer for forge-side auto-merge (v3.11.0). */
export type AutoMergeOffer =
  | { kind: "arm" }
  | { kind: "disarm" }
  | { kind: "explain"; reason: string }
  | { kind: "none" };

/**
 * What the panel should offer for forge-side auto-merge.
 *
 * The load-bearing rule is the second branch: auto-merge is never offered on
 * a PR that is already mergeable. An auto-merge that cannot be armed must
 * never become a merge, and `gh pr merge --auto` against an already-clean PR
 * may merge immediately. Hiding the button there deletes the whole class of
 * problem, and costs nothing, since the immediate merge sits next to it.
 *
 * `canMerge` is gated strictly against `false`: it must never be a loose
 * falsy check, since `null`/`undefined` (what GitLab, Azure and Bitbucket
 * produce, and what any failed `gh` permission lookup also produces) means
 * "unknown", not "no permission", and must not remove the button on its own.
 *
 * Exported as a free function (same precedent as `isMergeConflict` above) so
 * it is unit-testable without instantiating the whole composable.
 */
export function computeAutoMergeOffer(
  support: AutoMergeSupport,
  state: AutoMergeState,
  readiness: { ready: boolean; reason: string } | null,
  canMerge?: boolean | null,
): AutoMergeOffer {
  if (state.armed) return { kind: "disarm" };
  if (canMerge === false) return { kind: "explain", reason: "" };
  if (!support.supported) return { kind: "explain", reason: support.reason ?? "" };
  if (!state.available) return { kind: "explain", reason: state.reason ?? "" };
  if (readiness === null) return { kind: "none" };
  if (readiness.ready) return { kind: "none" };
  return { kind: "arm" };
}

/** Optional host hooks so the panel can notify the app of side effects. */
export interface PrPanelOptions {
  /**
   * Called after an action mutates the local working copy (e.g. `checkoutPr`
   * switches the checked-out branch). The host wires this to its repo-state
   * refresh so the branch indicator / status / log stay in sync — otherwise the
   * checkout happens on disk but the UI keeps showing the previous branch.
   */
  onRepoMutated?: () => void | Promise<void>;
  /**
   * Called on the same `visibilitychange` → visible edge that already
   * resumes the PR pre-review queue (`intel.resumePreReviewQueue()` below).
   * `usePrPanel` is instantiated once, at app root, regardless of whether
   * the PR view is open — reusing its single listener here is how Commit
   * Review's `useCommitReview.resume()` (v3.7.0) gets called without
   * standing up a second `visibilitychange` listener. Without this, a
   * commit review started while the tab is hidden would stay paused on
   * `document.hidden` forever: nothing else ever calls its `resume()`.
   */
  onVisibilityResume?: () => void;
  /**
   * Why the repository may not be used for now, `null` when it may: the
   * background reads then stop, and catch up when it may. Reactive. By default,
   * as the backend says of `cwd`; a caller whose `cwd` is a worktree says it of
   * its repository.
   */
  blocked?: () => BlockedState | null;
}

// ─── Parse unified diff (lazy per-file, A1) ────────────────────────────────
// `getPRDiff` still fetches the whole PR as one string, but we stop parsing
// it all up front: `indexDiffFiles` only splits the raw text by `diff --git`
// headers (cheap), and `parseFileDiff` — the actual hunk/line parse — runs
// only for the file currently selected (see `ensureFileParsed` below), cached
// by path so re-selecting a file never re-parses it. Both are pure (no
// composable state) — moved to `utils/unifiedDiff.ts` (Task 0, v3.7.0) and
// re-exported above.

export function usePrPanel(cwd: Ref<string>, opts: PrPanelOptions = {}) {

  // Disk-persisted SWR cache — paints the list/detail instantly on repo-switch
  // or cold app start, then revalidates in the background. See usePrCache.ts.
  const cache = usePrCache();
  const { blockOf } = useRepoAdmission();
  const blocked = opts.blocked ?? (() => blockOf(cwd.value));

  // ─── Remote / list ─────────────────────────────────────
  const remote = ref<RemoteInfo | null>(null);

  /** Why the remote may not be read, when the backend refused the folder. */
  const remoteRefusal = shallowRef<unknown>(null);

  /** Provider actif dérivé du remote détecté — github par défaut, sauf dossier refusé ou bloqué. */
  const forge = computed(() => {
    if (remote.value) return forgeFromRemoteInfo(remote.value);
    if (remoteRefusal.value !== null) return unknownForge(remoteRefusal.value);
    const why = blocked();
    if (why) return unknownForge(new Error(blockedLine(why)));
    return githubProvider;
  });

  /** Human-facing name of the active forge — used for "Open on …" labels. */
  const forgeLabel = computed(() => FORGE_LABELS[forge.value.name] ?? "Web");

  /**
   * Whether this repo's forge has a PR integration at all. Gates the "New PR"
   * affordances, which would otherwise open a form that can never be submitted.
   */
  const prSupported = computed(() => forgeSupportsPRs(forge.value.name));

  /**
   * Repo URL on the forge's web UI, for the `open-forge-web` error action.
   * `null` for forges with a working PR integration, which never need the
   * escape hatch.
   */
  const forgeWebUrl = computed<string | null>(() => {
    const info = remote.value;
    if (!info?.owner || !info?.repo) return null;
    if (info.provider === "cursor") return `${CURSOR_WEB_BASE}/${info.owner}/${info.repo}`;
    return null;
  });

  const prs = ref<PullRequest[]>([]);
  // ─── Dock badge count (cheap, independent of the badge-path list) ──────
  // Reflects the true total open-PR count via a single cheap forge call,
  // not `prs.value.length` (which only reflects however much of the
  // branch-badge list has been loaded — see usePrCache's SWR list and
  // the background prefetch in this same file). `null` = not yet fetched.
  const dockPrCount = ref<number | null>(null);
  const loading = ref(false);
  // SWR: true while a background revalidation runs over cached data already on
  // screen. Distinct from `loading` (cold load, full-page spinner).
  const refreshing = ref(false);
  const error = ref<string | null>(null);
  // Optional follow-up action surfaced alongside an error. `"open-settings"`
  // is set when the failure is actionable from Settings (e.g. gh CLI missing
  // but the user can add a GitHub account instead). Reset on every reload.
  const errorAction = ref<"open-settings" | "open-forge-web" | null>(null);
  const success = ref<string | null>(null);
  const filterState = ref<"open" | "closed" | "all">("open");
  /** 'all' = no user filter | 'assigned' = assignees | 'reviews' = review_requested */
  const filterMode = ref<'all' | 'assigned' | 'reviews'>('all');
  const currentUser = ref<string | null>(null);
  const currentUserLoading = ref(false);
  const currentUserError = ref<string | null>(null);

  // Create PR form
  const showCreateForm = ref(false);
  const newPrTitle = ref("");
  const newPrBody = ref("");
  /** What the form filled in by itself: the title from the branch, a template, what the AI wrote. */
  const newPrPrefill = ref({ title: "", body: "" });
  // The text outlives its form: it is there again when the form reopens.
  useTypedDraft(() => isTyped(newPrTitle.value, newPrPrefill.value.title) || isTyped(newPrBody.value, newPrPrefill.value.body));
  const newPrBase = ref("");
  const newPrDraft = ref(false);
  const newPrReviewers = ref<string[]>([]);
  const isCreating = ref(false);
  // Fork target — when origin is a fork, the user can open the PR against the
  // upstream parent. `newPrBaseRepo` is "owner/repo" or "" for the origin.
  const forkInfo = ref<ForkInfo | null>(null);
  const newPrBaseRepo = ref("");

  // Merge dialog
  const mergingPr = ref<PullRequest | null>(null);
  const mergeMethod = ref<"merge" | "squash" | "rebase">("merge");

  // ─── Detail ────────────────────────────────────────────
  const selectedPr = ref<PullRequest | null>(null);
  const prDetail = ref<PullRequestDetail | null>(null);
  const prChecks = ref<CICheck[]>([]);
  // ─── CI annotations (v2.18) ─────────────────────────────
  // Lazy-loaded once per PR, when the Diff or Checks tab is opened.
  const prAnnotations = ref<CIAnnotation[]>([]);
  const annotationsLoading = ref(false);
  const annotationsLoaded = ref(false);
  const prDiffFiles = ref<GitDiff[]>([]);
  /** Lightweight per-file index (no hunks) produced by `indexDiffFiles` on
   *  `loadDiff` — the raw slice each shell in `prDiffFiles` is lazily parsed
   *  from (A1). */
  const diffIndex = ref<{ path: string; raw: string }[]>([]);
  const prComments = ref<PrReviewComment[]>([]);
  const prIssueComments = ref<PrReviewComment[]>([]);
  const prReviews = ref<PrReview[]>([]);
  const detailLoading = ref(false);
  // SWR equivalent of `refreshing` for the detail pane: cached detail is shown
  // while the 6-call revalidation runs in the background.
  const detailRefreshing = ref(false);
  const detailError = ref<string | null>(null);
  const detailTab = ref<"info" | "diff" | "checks" | "intelligence">("info");
  const selectedDiffFile = ref<string | null>(null);
  const diffMode = ref<DiffMode>(getPersistedDiffMode());

  // ─── Viewed-file state (B2) ─────────────────────────────
  const viewedPaths = ref<Set<string>>(new Set());
  const hideViewed = ref(false);

  const viewedCount = computed(() => viewedPaths.value.size);

  /** File sidebar list filtered by `hideViewed` (B1 `⇧V`). */
  const visibleDiffFiles = computed<GitDiff[]>(() =>
    hideViewed.value ? prDiffFiles.value.filter((f) => !viewedPaths.value.has(f.path)) : prDiffFiles.value,
  );

  /** `V` — toggle the current file's viewed state, persisted by head SHA. */
  function toggleViewed(path: string) {
    if (!path || !selectedPr.value) return;
    const headSha = prDetail.value?.headSha ?? "";
    const key = detailKey(cwd.value, selectedPr.value.number);
    cache.toggleViewed(key, headSha, path);
    seedViewedFromCache();
  }

  /** Re-read the viewed set for the selected PR at its current head SHA —
   *  a stale-headSha cache entry reads as empty (re-push invalidation). */
  function seedViewedFromCache() {
    if (!selectedPr.value) {
      viewedPaths.value = new Set();
      return;
    }
    const headSha = prDetail.value?.headSha ?? "";
    const stored = cache.getViewed(detailKey(cwd.value, selectedPr.value.number));
    viewedPaths.value = new Set(stored && stored.headSha === headSha ? stored.paths : []);
  }

  // Seed/reset viewed state whenever the selected PR's head SHA is known or
  // changes (cache hit in `selectPr`, fresh fetch in `fetchDetailBundle`, or
  // a re-push while the detail is open).
  watch(() => prDetail.value?.headSha, seedViewedFromCache);

  // ─── Draft review ──────────────────────────────────────
  const draftReviewComments = ref<PendingReviewComment[]>([]);
  /** Named badge value (B3) — same as `.length`, but a stable public name
   *  for the persistent "N in review" chip visible across tabs. */
  const draftCount = computed(() => draftReviewComments.value.length);
  const showReviewModal = ref(false);
  const submittingReview = ref(false);

  // ─── Phase 9.4 Intelligence ────────────────────────────
  const conflictPreview = ref<PrConflictPreview | null>(null);
  const conflictLoading = ref(false);
  const conflictError = ref<string | null>(null);
  const hotspots = ref<PrHotspot[]>([]);
  const hotspotsLoading = ref(false);
  const totalRepoFiles = ref(0);
  const fileHistory = ref<Record<string, PrFileHistory>>({});
  const fileHistoryLoading = ref(false);

  // ─── Boot-perf gating (v2.8.5) ─────────────────────────
  // `panelMounted` flips to true the first time the user opens the PR
  // view (PrListSidebar mounts and calls `init()`). Until then, cwd
  // changes (repo switches, new tab opens, dashboard interactions)
  // must NOT trigger `gh pr list` — at 50 PRs with heavy fields this
  // was a ~30s gh roundtrip happening at every repo open even when
  // the user only wanted to see the dashboard.
  const panelMounted = ref(false);

  // Set once `ensurePrsLoaded()` has fetched the list for the current repo, so
  // the light branch-badge path doesn't refetch on every popover/tree render.
  // Reset on repo switch by the cwd watcher below.
  let _prsEnsured = false;

  // ─── Lazy pagination (v2.8.5 — §E partial) ──────────────
  // First page = 10 PRs (cf. `gh_list_prs` Rust limit default). Each
  // `loadMorePrs()` bumps the offset by PAGE_SIZE and appends.
  // `hasMore` becomes false as soon as a fetched page comes back
  // shorter than PAGE_SIZE — gh has nothing more to give us in this
  // state.
  // TODO Phase 2 (v2.9): replace the naive `fetch offset+limit + slice`
  // strategy with a cursor-based GraphQL `pullRequests(first:N, after:CURSOR)`
  // query so we don't re-walk already-fetched pages on each scroll.
  const PAGE_SIZE = 10;
  const hasMore = ref(true);
  const loadingMore = ref(false);

  // ─── Background prefetch (badge path) ───────────────────────────────────
  // Bigger than PAGE_SIZE so the naive offset+limit Rust pagination
  // (gh_list_prs_inner re-fetches offset+limit items from scratch on every
  // call; rest_list_prs reads from the page holding the offset) issues only
  // a handful of background round trips
  // instead of one per 10 PRs.
  const BG_PAGE = 100;
  // Ceiling on the automatic background drain (both backends page past 100:
  // `list_page_plan` in commands/github_api.rs, mirrored by the dev-server).
  // Beyond this the badge path just has
  // partial coverage for that repo; ensurePrsLoaded() keeps retrying on
  // future calls rather than falsely treating an incomplete list as done.
  const PREFETCH_CEILING = 300;
  let _prPrefetchToken = 0;

  // ─── In-memory list cache (badge path) ──────────────────────────────────
  // Mirrors useGitRepo.ts's LOG_CACHE/prefetchAllPages pattern (PR #113).
  // Declared inside usePrPanel() — a singleton instantiated once in App.vue,
  // same as LOG_CACHE — so its lifetime matches the app session, and each
  // fresh usePrPanel() call (e.g. in a test) starts with an empty cache.
  interface PrListCacheEntry {
    prs: PullRequest[];
    hasMore: boolean;
    topSignal: PrFreshnessSignal | null;
  }
  const PR_LIST_CACHE = new Map<string, PrListCacheEntry>();
  // Throttles the freshness re-probe on repeated ensurePrsLoaded() calls
  // (branch popover reopened, graph mode re-entered) so rapid toggling
  // doesn't fire a GitHub request every time.
  const FRESHNESS_RECHECK_MS = 30_000;
  let _lastFreshnessCheck = 0;

  /**
   * GitHub-only cheap freshness probe (see `ghPrFreshnessSignal`'s doc
   * comment). Other forges have no equivalent yet — `null` here just means
   * "no signal available", which `ensurePrsLoaded()` treats as a cache miss.
   */
  async function fetchPrFreshnessSignal(repo: string): Promise<PrFreshnessSignal | null> {
    if (forge.value.name !== "github") return null;
    try {
      return await ghPrFreshnessSignal(repo);
    } catch {
      return null;
    }
  }

  // ─── Computed ──────────────────────────────────────────
  const commentsForFile = computed<PrReviewComment[]>(() =>
    selectedDiffFile.value
      ? prComments.value.filter((c) => c.path === selectedDiffFile.value)
      : [],
  );

  const commentCount = computed(() => prComments.value.length);

  /** A commit other than the PR's head that some of the CI tab's checks ran
   *  on (see `checksCommitMismatch`): those say nothing about the head. */
  const checksOtherCommit = computed(() => checksCommitMismatch(prChecks.value, prDetail.value?.headSha));

  const mergeReadiness = computed<{ ready: boolean; reason: string } | null>(() => {
    // A merge conflict blocks the PR on its own, even with no checks/reviews.
    const hasConflict = isMergeConflict(prDetail.value?.mergeable);
    if (!prReviews.value.length && !prChecks.value.length && !hasConflict) return null;
    // A check blocks merge only when it is genuinely failing or still pending.
    // Anything else (success, skipped, neutral, or a completed check with an
    // unrecognised/empty conclusion) is treated as fine — so a passing CI run is
    // never mislabelled as "waiting".
    // Expired build (needs a re-queue) — a pending-style warning, still blocks.
    // Running: the same test as the live CI tab (utils/ciChecks.ts), so the
    // banner never says "ready" while that tab still follows a check.
    const isBlocking = isCheckBlocking;
    // Failing / pending checks + branch policies — surfaced by name so
    // forge-specific requirements (e.g. Azure "At least 1 reviewer must approve")
    // read clearly in the banner instead of a generic "checks failing".
    const unmet = prChecks.value.filter(isBlocking);
    const checksOk = unmet.length === 0;
    // Only each reviewer's *latest* verdict counts — a later APPROVED supersedes
    // an earlier CHANGES_REQUESTED (and vice versa). Scanning every historical
    // review would keep flagging "changes requested" after the reviewer has
    // since approved. COMMENTED / PENDING don't change a reviewer's verdict, so
    // they're skipped; DISMISSED clears it (counts as neither).
    const latestVerdictByUser = new Map<string, string>();
    for (const r of [...prReviews.value].sort((a, b) =>
      (a.submitted_at || "").localeCompare(b.submitted_at || ""),
    )) {
      const s = (r.state || "").toUpperCase();
      const login = r.user?.login;
      // Ghost/deleted reviewer has no stable identity to collapse on — skip it
      // rather than treating each of its reviews as a distinct verdict.
      if (!login) continue;
      if (s === "APPROVED" || s === "CHANGES_REQUESTED" || s === "DISMISSED") {
        latestVerdictByUser.set(login, s);
      }
    }
    const verdicts = [...latestVerdictByUser.values()];
    const hasApproval = verdicts.includes("APPROVED");
    const hasChangesRequested = verdicts.includes("CHANGES_REQUESTED");
    if (checksOk && hasApproval && !hasChangesRequested && !hasConflict) {
      return { ready: true, reason: t("pr.ready.ready") };
    }
    const reasons: string[] = [];
    // Merge conflict first — it's the hardest blocker.
    if (hasConflict) reasons.push(t("pr.ready.reasonMergeConflict"));
    // Prefer the concrete policy/check names; fall back to the generic label.
    // De-duplicate identical names (Azure can report the same policy twice, e.g.
    // an inherited + branch-level "At least 1 reviewer must approve").
    const names = [...new Set(unmet.map((c) => c.name).filter(Boolean))];
    if (names.length) reasons.push(...names);
    else if (!checksOk) reasons.push(t("pr.ready.reasonChecksFailing"));
    if (hasChangesRequested) reasons.push(t("pr.ready.reasonChangesRequested"));
    // A missing approval on its own isn't worth a banner — checks are green and
    // nobody requested changes, so we're just waiting for the merge. Hide it
    // rather than nag with "waiting: no approval". (Named reviewer *policies*
    // from `unmet` are still surfaced above.)
    if (reasons.length === 0) return null;
    return { ready: false, reason: t("pr.ready.waitingPrefix", reasons.join(", ")) };
  });

  /**
   * Whether the merge button must be disabled — either the viewer lacks the
   * role to merge (forge reported `canMerge === false`) or the PR has blocking
   * errors (conflict / failing or pending checks / requested changes). An
   * unknown permission (`canMerge` null) never disables on its own.
   */
  const mergeBlocked = computed<boolean>(() => {
    if (prDetail.value?.canMerge === false) return true;
    const r = mergeReadiness.value;
    return !!r && !r.ready;
  });

  /** Human-readable reason for a disabled merge button (tooltip). */
  const mergeBlockedReason = computed<string>(() => {
    if (prDetail.value?.canMerge === false) return t("pr.detail.mergeNoPermission");
    const r = mergeReadiness.value;
    return r && !r.ready ? r.reason : "";
  });

  /**
   * Forge-side auto-merge offer for the selected PR (v3.11.0), see
   * `computeAutoMergeOffer`'s doc comment for the load-bearing rule. Falls
   * back to the closed/unsupported descriptors before the detail bundle
   * (or its repo-level `autoMergeSupport`) has loaded, so the panel never
   * offers to arm something it hasn't confirmed the forge can do.
   */
  const autoMergeOffer = computed<AutoMergeOffer>(() =>
    computeAutoMergeOffer(
      prDetail.value?.autoMergeSupport ?? UNSUPPORTED_AUTO_MERGE,
      prDetail.value?.autoMerge ?? CLOSED_AUTO_MERGE,
      mergeReadiness.value,
      prDetail.value?.canMerge,
    ),
  );

  /**
   * v2.10 — Virtual 'Merge Conflict' check surfaced in the CI tab.
   * If the PR's mergeable state is CONFLICTING, we unshift a hard failure
   * into the checks list so the user sees exactly what's blocking.
   */
  const checksWithConflict = computed(() => {
    const list = [...prChecks.value];
    if (prDetail.value?.mergeable === "CONFLICTING") {
      list.unshift({
        name: "Merge Conflict",
        state: "completed",
        conclusion: "FAILURE",
        detailsUrl: "",
      } as CICheck);
    }
    return list;
  });

  const selectedDiff = computed<GitDiff | null>(() =>
    selectedDiffFile.value
      ? (prDiffFiles.value.find((f) => f.path === selectedDiffFile.value) ?? null)
      : null,
  );

  const displayedPrs = computed<PullRequest[]>(() => {
    if (filterMode.value === 'all') return prs.value;
    const me = currentUser.value;
    // Identity not yet resolved — return empty so the loading/error state is visible
    if (!me) return [];
    const meLower = me.toLowerCase();
    if (filterMode.value === 'assigned') {
      return prs.value.filter((pr) =>
        pr.assignees.some((a) => a.toLowerCase() === meLower),
      );
    }
    // reviews: requested reviewer
    return prs.value.filter((pr) =>
      pr.reviewRequested.some((r) => r.toLowerCase() === meLower),
    );
  });

  // ─── Parse unified diff (lazy per-file, A1) ──────────────
  const parsedDiffPaths = new Set<string>();

  /** Parse (and cache) the hunks for `path` if not already done. Shells in
   *  `prDiffFiles` (empty `hunks`) are replaced in place once parsed. */
  function ensureFileParsed(path: string) {
    if (parsedDiffPaths.has(path)) return;
    const slice = diffIndex.value.find((f) => f.path === path);
    if (!slice) return;
    const parsed = parseFileDiff(slice.raw);
    const idx = prDiffFiles.value.findIndex((f) => f.path === path);
    if (idx !== -1) prDiffFiles.value.splice(idx, 1, parsed);
    parsedDiffPaths.add(path);
  }

  // ─── Data loading ───────────────────────────────────────
  async function loadRemote() {
    // SWR: seed from cache so `forge` resolves on the first paint instead of
    // waiting on `gitRemoteInfo` before `init()` can call `loadPrs()`.
    const repo = cwd.value;
    const cached = cache.getRemote(repo);
    if (cached) remote.value = cached.remote;
    try {
      const fresh = await gitRemoteInfo(repo);
      cache.setRemote(repo, fresh);
      if (cwd.value !== repo) return; // another repository is shown by now
      remote.value = fresh;
      remoteRefusal.value = null;
    } catch (err) {
      if (cwd.value !== repo) return;
      if (!cached) remote.value = null;
      remoteRefusal.value = !cached && repoNotOpenedPath(err) !== null ? err : null;
    }
  }

  /**
   * Detect the GitHub fork relationship so the create view can default the PR
   * target to the upstream parent. GitHub-only; silently no-ops elsewhere.
   * On a fork, pre-select upstream as the target (the common intent).
   */
  async function loadForkInfo() {
    forkInfo.value = null;
    newPrBaseRepo.value = "";
    if (forge.value.name !== "github") return;
    try {
      const info = await ghForkInfo(cwd.value);
      forkInfo.value = info;
      if (info.isFork && info.parent) newPrBaseRepo.value = info.parent;
    } catch {
      forkInfo.value = null;
    }
  }

  /** The latest list read: an older one that ends after it changes nothing. */
  let _listGen = 0;
  /** What the last list read failed with, `null` when it did not. */
  let _listError: unknown = null;

  /** A blocked repository: what is cached of it, under the reason. Asks nothing. */
  function showBlocked(why: BlockedState) {
    ++_listGen;
    remote.value ??= cache.getRemote(cwd.value)?.remote ?? null;
    prs.value = cache.getList(listKey(cwd.value, filterState.value))?.prs ?? [];
    hasMore.value = false;
    loading.value = refreshing.value = false;
    errorAction.value = null;
    error.value = blockedLine(why);
    _listError = new Error(error.value);
  }

  const loadPrs = () => readList(false);

  /** `remoteRead`: the caller just read the remote, it is not asked again. */
  async function readList(remoteRead: boolean) {
    if (!cwd.value) return;
    const why = blocked();
    if (why) return showBlocked(why);
    const gen = ++_listGen;
    const superseded = () => gen !== _listGen;
    _listError = null;
    // SWR: paint cached PRs immediately, then revalidate in the background.
    // A cache hit means `loading` (cold full-page spinner) stays false and we
    // only flip the subtle `refreshing` flag instead.
    const key = listKey(cwd.value, filterState.value);
    const cached = cache.getList(key);
    if (cached) {
      prs.value = cached.prs;
      hasMore.value = cached.hasMore;
    }
    // F1 — Mode hors-ligne: short-circuit before the gh subprocess.
    // `gh pr list` itself would hang on DNS / TCP timeout for the user
    // visible duration of the IPC, leaving the panel stuck on a spinner.
    const online = await requireOnline("gh pr list");
    if (superseded()) return;
    if (!online) {
      _listError = "offline";
      // Keep cached data on screen when offline; only wipe when we have none.
      if (!cached) {
        prs.value = [];
        hasMore.value = false;
      }
      loading.value = false;
      refreshing.value = false;
      error.value = t("connectivity.offline.disabledOp");
      return;
    }
    if (cached) refreshing.value = true; else loading.value = true;
    error.value = null;
    errorAction.value = null;
    // Reset pagination — first page only
    hasMore.value = true;
    try {
      const repo = cwd.value;
      // Refused last time: which forge to ask is still to be read.
      if (!remoteRead && remoteRefusal.value !== null) {
        await loadRemote();
        if (superseded()) return;
      }
      const editsSeen = beginRead();
      const fetched = await readFailsEnd(editsSeen, forge.value.listPRs(cwd.value, { state: filterState.value, limit: PAGE_SIZE, offset: 0 }));
      // List rows carry the title only.
      const page = fetched.map((pr) => withEditsSince(repo, pr.number, editsSeen, pr, ["title"]));
      endRead(editsSeen);
      if (superseded()) return;
      prs.value = page;
      // If gh returned fewer than asked, there's nothing more to fetch.
      hasMore.value = page.length >= PAGE_SIZE;
      cache.setList(key, page, hasMore.value);
    } catch (err: any) {
      if (superseded()) return;
      _listError = err;
      const msg: string = err?.message ?? String(err);
      // §B2 — surface the raw underlying error so users + maintainers can
      // see what `gh` actually returned (auth/scope/remote issue, etc.).
      console.error("[usePrPanel] gh pr list failed:", msg);
      const isGhMissing =
        // Rust os error when binary not found in PATH
        msg.includes("No such file or directory") ||
        msg.includes("program not found") ||
        msg.includes("ENOENT") ||
        // Our own error prefix
        (msg.includes("gh") && msg.includes("installed"));
      if (err instanceof ForgeNotImplementedError) {
        // A forge GitWand detects but has no PR integration for (Cursor Origin).
        // MUST be classified before the substring chain below: `isGhMissing` is
        // loose enough to claim a reworded message, and telling the user to
        // install a CLI would be actively wrong since no install fixes this.
        error.value = t("pr.error.forgeUnsupported", forgeLabel.value);
        errorAction.value = "open-forge-web";
      } else if (isGhMissing) {
        const info = CLI_MISSING_INFO[forge.value.name] ?? CLI_MISSING_INFO.github;
        error.value = t("pr.error.cliNotInstalled", info.cli, info.url);
        errorAction.value = "open-settings";
      } else if (msg.includes("timed out")) {
        // #149 — a killed-on-timeout subprocess (Rust `output_with_timeout`).
        // Must come after the CLI-missing check (a genuine ENOENT still wins)
        // and before the token/auth check below.
        error.value = t("pr.error.timedOut", forgeLabel.value);
      } else if (msg.includes("gh auth") || msg.includes("authentication") || msg.includes("token") || msg.includes("401")) {
        error.value = t("pr.error.noToken");
      } else if (msg.includes("404") || msg.includes("Could not resolve to a Repository")) {
        error.value = t("pr.error.noRemote");
      } else {
        error.value = msg || t("pr.error.unknown");
      }
      // SWR: keep the stale list on screen when revalidation fails — yanking it
      // to an empty error state is more jarring than a soft error banner.
      if (!cached) {
        prs.value = [];
        hasMore.value = false;
      }
    } finally {
      if (!superseded()) {
        loading.value = false;
        refreshing.value = false;
      }
    }
  }

  /**
   * Minimum wall-clock gap between two dock-badge forge calls. The badge is
   * refreshed from watcher `refs` events (v3.10.0), and a rebase or a fetch
   * can move dozens of refs in one batch. v2.8.5 ruled out periodic polling
   * here on boot-perf grounds, so the event path must be at least as cheap.
   */
  const DOCK_PR_COUNT_MIN_GAP_MS = 60_000;
  let _lastDockPrCountAt = 0;
  /** The count was not asked because the repository is blocked or refused: asked once it is opened. */
  let _dockCountDue = false;

  /**
   * Refresh the dock's PR badge count via a single cheap forge call
   * (`getPRCount`, backed by a `/search/issues?...&per_page=1`-style REST
   * call or GraphQL `totalCount` query per forge — no per-PR enrichment).
   * Independent of `loadPrs`/`ensurePrsLoaded`: this can run even if the
   * user has never opened the branch popover, graph mode, or the PR view.
   *
   * Returns whether a forge call actually happened, so the throttle above it
   * only spends its window on real calls.
   */
  async function refreshDockPrCount(): Promise<boolean> {
    if (!cwd.value) return false;
    _dockCountDue = blocked() !== null;
    if (_dockCountDue) return false;
    const repo = cwd.value;
    // Cold badge refresh on a repo with no cached remote yet: `forge`
    // defaults to `githubProvider` until `remote` resolves, so firing here
    // without waiting would misdetect any non-GitHub repo as GitHub on its
    // first open and surface a doomed `gh` call (#149 follow-up).
    if (!remote.value) {
      await loadRemote();
      if (cwd.value !== repo) return false; // repo changed while the remote resolved
      _dockCountDue = remoteRefusal.value !== null;
      if (_dockCountDue) return false; // no forge to ask
    }
    try {
      const count = await forge.value.getPRCount(repo, "open");
      // Discard a stale result if the repo changed while this call was in
      // flight — otherwise a slow response for a repo the user already
      // navigated away from can silently overwrite a newer, correct count
      // with nothing to correct it afterward (no polling on this value).
      if (cwd.value === repo) dockPrCount.value = count;
      return true;
    } catch {
      // Defense-in-depth: ghPrCount's own implementations already swallow
      // failures to 0, but don't assume every forge does.
      if (cwd.value === repo) dockPrCount.value = 0;
      return false;
    }
  }

  /**
   * Refresh the dock badge, skipping the forge call when the last one was
   * less than DOCK_PR_COUNT_MIN_GAP_MS ago. `force` bypasses the throttle
   * (repo open, explicit user refresh).
   *
   * The window is stamped *after* a call that actually reached the forge, not
   * before one that may never happen: `refreshDockPrCount` returns early with
   * no request when there is no repo or no resolvable remote (offline, no
   * token, a fresh folder), and stamping up front would burn the whole 60 s
   * on that no-op and skip the next real `refs` event. The in-flight guard is
   * what keeps the late stamp from letting two calls through at once.
   */
  let _dockPrCountInFlight = false;
  async function refreshDockPrCountThrottled(force = false) {
    if (_dockPrCountInFlight) return;
    if (!force && Date.now() - _lastDockPrCountAt < DOCK_PR_COUNT_MIN_GAP_MS) return;
    _dockPrCountInFlight = true;
    try {
      if (await refreshDockPrCount()) _lastDockPrCountAt = Date.now();
    } finally {
      _dockPrCountInFlight = false;
    }
  }

  /**
   * Append the next page of PRs to the existing list.
   * Idempotent guards:
   *   - `loadingMore` prevents double-fire from rapid IntersectionObserver
   *     callbacks (the same sentinel can enter/leave the viewport several
   *     times during inertial scroll).
   *   - `hasMore` short-circuits once we know `gh` has nothing more to give.
   *   - Result dedup-by-`number` defends against the (rare) case where the
   *     PR list shifts between requests — e.g. a new PR is opened mid-scroll
   *     and the naive `offset+limit` view double-counts the boundary item.
   *
   * Phase 2 (v2.9) will replace this with a cursor-based GraphQL query,
   * making the dedup + slice cost go away.
   */
  async function loadMorePrs(pageSize: number = PAGE_SIZE) {
    // Guard on `refreshing` too: during SWR revalidation the cached list is on
    // screen with `loading` false, so without this the pagination sentinel
    // fires a second `listPRs` (e.g. offset 4) concurrently with the in-flight
    // page-0 refresh — doubling slow forge calls (Azure: ~1.8s each).
    if (!cwd.value || loadingMore.value || !hasMore.value || loading.value || refreshing.value) return;
    if (!(await requireOnline("gh pr list (more)"))) {
      hasMore.value = false;
      return;
    }
    loadingMore.value = true;
    try {
      // #234: a save landing while this page is in flight is laid over it.
      const repo = cwd.value;
      const editsSeen = beginRead();
      const fetched = await readFailsEnd(editsSeen, forge.value.listPRs(cwd.value, { state: filterState.value, limit: pageSize, offset: prs.value.length }));
      const page = fetched.map((pr) => withEditsSince(repo, pr.number, editsSeen, pr, ["title"]));
      endRead(editsSeen);
      if (page.length === 0) {
        hasMore.value = false;
      } else {
        // Dedup by PR number — the underlying `gh pr list` re-fetch can
        // shift the window if PRs are opened/closed concurrently.
        const seen = new Set(prs.value.map((p) => p.number));
        for (const pr of page) {
          if (!seen.has(pr.number)) prs.value.push(pr);
        }
        hasMore.value = page.length >= pageSize;
      }
    } catch (e) {
      // Don't surface scroll-load errors as a banner — silent stop is
      // less intrusive than yanking a half-loaded list to an error state.
      console.warn("[usePrPanel] loadMorePrs failed:", e);
      hasMore.value = false;
    } finally {
      loadingMore.value = false;
    }
  }

  /**
   * Lazily drain the rest of the open-PR list in the background after the
   * first page paints, so branch badges cover more than PAGE_SIZE PRs.
   * Idle-scheduled (never blocks input) and cancellable if the repo changes
   * or the filter leaves "open" mid-drain.
   */
  async function prefetchOpenPrs() {
    if (filterState.value !== "open") return;
    const token = ++_prPrefetchToken;
    const repo = cwd.value;
    if (!repo) return;
    const live = () =>
      cwd.value === repo && token === _prPrefetchToken && filterState.value === "open";
    while (live() && hasMore.value && prs.value.length < PREFETCH_CEILING) {
      await whenIdle();
      if (!live()) return;
      await loadMorePrs(BG_PAGE);
    }
    // Only cache a fully-drained list (reached the true end before the
    // ceiling), and only for GitHub (the only forge with a freshness
    // signal) — a ceiling-capped or signal-less list stays uncached so
    // ensurePrsLoaded() keeps retrying instead of trusting an incomplete or
    // unvalidatable snapshot forever.
    if (live() && !hasMore.value && forge.value.name === "github") {
      const topSignal = await fetchPrFreshnessSignal(repo);
      if (live()) {
        PR_LIST_CACHE.set(repo, { prs: prs.value.slice(), hasMore: false, topSignal });
      }
    }
  }

  function resetDetail() {
    prDetail.value = null;
    prChecks.value = [];
    prAnnotations.value = [];
    annotationsLoaded.value = false;
    checksLoaded.value = false;
    checksLoading.value = false;
    issueCommentsLoaded.value = false;
    issueCommentsLoading.value = false;
    fileCountLoaded.value = false;
    prDiffFiles.value = [];
    diffHeadSha.value = "";
    diffIndex.value = [];
    parsedDiffPaths.clear();
    prComments.value = [];
    prIssueComments.value = [];
    prReviews.value = [];
    draftReviewComments.value = [];
    conflictPreview.value = null;
    conflictError.value = null;
    hotspots.value = [];
    fileHistory.value = {};
    selectedDiffFile.value = null;
    viewedPaths.value = new Set();
    intel.reset();
    detailTab.value = "info";
  }

  async function selectPr(pr: PullRequest) {
    // Selecting a PR exits the create form so the detail view takes over.
    showCreateForm.value = false;
    if (selectedPr.value?.number === pr.number) return;
    selectedPr.value = pr;
    resetDetail();
    // SWR: paint cached detail bundle instantly, revalidate in background.
    const cached = cache.getDetail(detailKey(cwd.value, pr.number));
    if (cached) {
      prDetail.value = cached.detail;
      prChecks.value = cached.checks ?? [];
      prComments.value = cached.comments;
      prIssueComments.value = cached.issueComments ?? [];
      prReviews.value = cached.reviews;
      // A cached checks/issueComments array might just be the [] default
      // above rather than a real prior fetch — leave the loaded flags false
      // either way so the tab's lazy loader still fires once to get the
      // real data (cheap no-op if it turns out to genuinely be empty).
      detailRefreshing.value = true;
    } else {
      detailLoading.value = true;
    }
    // B3 — restore any draft review comments staged before the detail was
    // last closed, so switching PRs never silently drops staged feedback.
    draftReviewComments.value = cache.getDraft(detailKey(cwd.value, pr.number)) ?? [];
    await fetchDetailBundle(pr, { silentError: !!cached });
  }

  /**
   * Fetch (or revalidate) the hot-path detail bundle for `pr` and write it
   * back to the cache. The caller sets `detailLoading` / `detailRefreshing`
   * before awaiting; both are cleared here. `silentError` keeps the stale
   * bundle on screen instead of surfacing an error (used for cache-hit +
   * background revalidation, where there is already content to show).
   *
   * A3 (v3.6.0): only `getPR` + `listComments` + `listReviews` run here —
   * `getCIChecks`/`listIssueComments`/`gitFileCount` are deferred to their
   * tab's lazy loader (`loadChecks`/`loadIssueComments`/`loadRepoFileCount`)
   * below, cutting the hot-path forge calls from 6 to 3.
   */
  /** The last read of the open PR's detail failed. */
  let _detailFailed = false;
  async function fetchDetailBundle(pr: PullRequest, { silentError }: { silentError: boolean }): Promise<boolean> {
    const key = detailKey(cwd.value, pr.number);
    const repo = cwd.value;
    const gen = ++_detailGen;
    const editsSeen = beginRead();
    _lastDetailFetch = { number: pr.number, at: Date.now() };
    detailError.value = null;
    _detailFailed = false;
    try {
      const [detail, comments, reviews] = await Promise.all([
        forge.value.getPR(cwd.value, pr.number),
        forge.value.listComments(cwd.value, pr.number).catch(() => [] as PrReviewComment[]),
        forge.value.listReviews(cwd.value, pr.number).catch(() => [] as PrReview[]),
      ]);
      // Ignore a stale response if the user moved on to another PR, or to
      // another repository (same PR number there), meanwhile; or if a later
      // fetch started since (two can overlap: an older answer landing last
      // would move the head backwards, which reads as another push).
      if (selectedPr.value?.number !== pr.number || cwd.value !== repo || gen !== _detailGen) return true;
      prDetail.value = withEditsSince(repo, pr.number, editsSeen, detail);
      prComments.value = comments;
      prReviews.value = reviews;

      // Azure DevOps API doesn't include comment counts in the PR object.
      // We populate them from the actual comments list we just fetched.
      if (forge.value.name === "azure" && prDetail.value) {
        prDetail.value.reviewComments = comments.length;
        prDetail.value.comments = 0;
      }

      cache.setDetail(key, { detail: prDetail.value!, comments, reviews, checks: prChecks.value, issueComments: prIssueComments.value });
      syncListRollup(pr.number, detail.checksStatus);
    } catch (err: any) {
      if (gen === _detailGen && cwd.value === repo) _detailFailed = true;
      // Keep the cached bundle on screen if revalidation failed.
      if (!silentError) detailError.value = err.message;
      return false;
    } finally {
      detailLoading.value = false;
      detailRefreshing.value = false;
      endRead(editsSeen);
    }
    return true;
  }

  // ─── Lazy detail loaders (A3) — one flight per PR, fired by the tab
  // that actually needs the data (mirrors `loadAnnotations`'s guard pattern).
  const checksLoaded = ref(false);
  const checksLoading = ref(false);
  const issueCommentsLoaded = ref(false);
  const issueCommentsLoading = ref(false);
  const fileCountLoaded = ref(false);
  const fileCountLoading = ref(false);

  async function loadChecks() {
    if (!selectedPr.value || checksLoaded.value || checksLoading.value) return;
    const number = selectedPr.value.number;
    const repo = cwd.value;
    const current = () => selectedPr.value?.number === number && cwd.value === repo;
    // A PR reopened from the cache shows the checks it had then: if they were
    // running and have finished since, revalidate once, like refreshChecks.
    const wasRunning = checksRunning.value;
    const gen = ++_checksGen; // a refresh started before this load must not overwrite it
    checksLoading.value = true;
    try {
      const asked = Date.now();
      const checks = await forge.value.getCIChecks(repo, number);
      // Stale response: the user moved to another PR — don't write PR A's
      // checks into PR B's refs (or cache key via persistDetailCache). Or a
      // push came in meanwhile: this answer is the old head's, and the
      // refetch below (_refetchAfterLoad) brings the new one.
      if (!current() || gen !== _checksGen) return;
      applyChecks(number, checks, wasRunning, asked);
    } catch (err) {
      // Non-fatal: the tab stays empty, or keeps a cached running list, which
      // live polling then retries. A forge without CI checks has none to show.
      // An answer from before a push doesn't count: the refetch decides.
      if (current() && gen === _checksGen && err instanceof ForgeNotImplementedError) {
        checksLoaded.value = true;
      } else if (current() && gen === _checksGen) {
        checksLoaded.value = true;
        // With a cached list on screen, live polling retries it and flags an
        // error only at the limit (refreshChecks); with nothing to show, say so.
        if (prChecks.value.length === 0) checksError.value = true;
        _checksFailures++;
      }
    } finally {
      // `resetDetail()` already cleared the flag for the new PR, whose own
      // flight may now be in progress — leave it alone.
      if (current()) {
        checksLoading.value = false;
        // A push came in while this load was in flight: fetch the new head's.
        if (_refetchAfterLoad) {
          _refetchAfterLoad = false;
          retryChecksLive();
        }
      }
    }
  }

  // ─── Live CI (Checks tab) ───────────────────────────────
  // While the Checks tab is shown, the window is visible and a check is still
  // running (or a push was just seen and its checks may not be registered
  // yet), re-fetch the checks every CHECKS_LIVE_INTERVAL_MS, then every
  // CHECKS_LIVE_SLOW_INTERVAL_MS once that has gone on for
  // CHECKS_LIVE_SLOW_AFTER_MS. A chained timeout, not an interval: a slow forge
  // never stacks requests. Nothing runs once every check has finished (perf
  // rules, apps/desktop/CLAUDE.md), and nothing after CHECKS_LIVE_MAX_FAILURES
  // failed fetches in a row (offline, expired token): re-opening the tab or
  // the window tries again. The backends report a failed fetch as an error
  // and "no checks" as an empty list, so an empty list is always applied.
  let _checksLiveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Refresh in flight, as "<repo>#<PR>:<generation>": PR A's request never
   *  blocks B (in this repo or another), nor an old head's the new head's. */
  let _checksRefreshing: string | null = null;
  let _checksFailures = 0;
  /** Bumped by loadChecks and by a push: an answer from before is stale. */
  let _checksGen = 0;
  /** Last fetch of the open PR's checks (reset when the PR changes). */
  let _lastChecksFetch = 0;
  /** When live polling started; reset whenever it stops (CI finished, another
   *  tab or PR, window hidden), so only continuous following slows it down. */
  let _checksLiveSince = 0;
  /** A push was seen while loadChecks was in flight: fetch again after it. */
  let _refetchAfterLoad = false;
  /** Start of the last detail fetch, for which PR. */
  let _lastDetailFetch: { number: number; at: number } = { number: -1, at: 0 };
  let _detailGen = 0;

  // #234 — edits written by `updatePr`, so a read started before one cannot
  // put the old title or body back when it lands after it. Each edit takes
  // the next sequence number; a read notes the number current when it
  // starts and lays every later edit of its PR over what it got. A read
  // started after an edit is the forge's own answer and is taken as is.
  let _editSeq = 0;
  const _prEdits = new Map<string, { seq: number; edit: PrEdit }[]>();
  const editKey = (repo: string, number: number) => `${repo}#${number}`;
  function withEditsSince<T extends { title?: string; body?: string }>(
    repo: string,
    number: number,
    since: number,
    value: T,
    only?: (keyof PrEdit)[],
  ): T {
    const edits = _prEdits.get(editKey(repo, number));
    if (!edits) return value;
    let out = value;
    for (const e of edits) {
      if (e.seq <= since) continue;
      const edit = only
        ? Object.fromEntries(Object.entries(e.edit).filter(([k]) => (only as string[]).includes(k)))
        : e.edit;
      out = { ...out, ...edit };
    }
    return out;
  }
  // Reads in flight, by the edit sequence they started at: edits no read
  // can still need (at or below the oldest one, or all once none runs) are
  // dropped, so `_prEdits` does not grow for the panel's life.
  const _readsSeen = new Map<number, number>();
  function beginRead(): number {
    const seen = _editSeq;
    _readsSeen.set(seen, (_readsSeen.get(seen) ?? 0) + 1);
    return seen;
  }
  function endRead(seen: number): void {
    const left = (_readsSeen.get(seen) ?? 1) - 1;
    if (left <= 0) _readsSeen.delete(seen);
    else _readsSeen.set(seen, left);
    const floor = _readsSeen.size ? Math.min(..._readsSeen.keys()) : _editSeq;
    for (const [k, list] of _prEdits) {
      const kept = list.filter((e) => e.seq > floor);
      if (kept.length) _prEdits.set(k, kept);
      else _prEdits.delete(k);
    }
  }
  /** `p`, ending the read when it fails (a read that lands ends it itself, once its edits are laid over). */
  function readFailsEnd<T>(seen: number, p: Promise<T>): Promise<T> {
    return p.catch((e) => {
      endRead(seen);
      throw e;
    });
  }
  /** A detail fetch started this close before the checks request (or after it)
   *  sees the same CI state: no need for another when the checks finish. */
  const DETAIL_FRESH_MS = 2_000;
  let _disposed = false;
  /** The last load of the checks failed: the tab says so, and re-opening it
   *  retries (an empty tab would otherwise read as "no CI"). */
  const checksError = ref(false);
  /** Whether the PR detail view is on screen (PrDetailView mounted). The panel
   *  is an app-wide singleton: leaving the PR view keeps a PR selected, and
   *  the CI tab must not be polled for a view nobody sees. */
  const detailVisible = ref(false);
  function setDetailVisible(visible: boolean) {
    detailVisible.value = visible;
  }
  const checksRunning = computed(() => prChecks.value.some(isCheckRunning));

  /** Show a fetched list. When the last running check finished, revalidate. */
  function applyChecks(number: number, checks: CICheck[], wasRunning: boolean, asked: number) {
    _checksFailures = 0;
    _lastChecksFetch = Date.now();
    checksError.value = false;
    checksLoaded.value = true;
    // Polls mostly bring the same list: don't re-serialize the cache for it.
    if (JSON.stringify(checks) !== JSON.stringify(prChecks.value)) {
      prChecks.value = checks;
      persistDetailCache();
    }
    // Both may reload the detail: one reload serves both.
    const reloading = onChecksOtherCommit();
    if (wasRunning && !checksRunning.value && !reloading) onChecksFinished(number, asked);
  }

  /** Some checks ran on a commit that is not the head the detail shows. Either
   *  the checks lag (GitLab, Azure: the CI tab follows them, for
   *  OTHER_COMMIT_FOLLOW_MS at most, since the head may get no CI at all) or
   *  the detail does (a push it has not seen: the backends that read the PR's
   *  head themselves are always on the latest). Revalidate the detail once
   *  per such commit, to settle which, even right after a detail fetch (that
   *  one may predate the push); a failed revalidation is retried at the next
   *  fetch. One window and one revalidation per head (OTHER_COMMIT_SEEN), not
   *  per other commit: a list on two older commits (Azure) changes which it
   *  names as they catch up. True when a revalidation was started here. */
  function otherCommitKey(): string | null {
    const d = prDetail.value;
    return d?.headSha ? `${cwd.value}#${d.number}@${d.headSha}` : null;
  }
  function onChecksOtherCommit(): boolean {
    const key = otherCommitKey();
    if (!checksOtherCommit.value || !key) return false;
    let seen = OTHER_COMMIT_SEEN.get(key);
    if (!seen) {
      seen = { since: Date.now(), revalidated: false };
      OTHER_COMMIT_SEEN.set(key, seen);
    }
    if (seen.revalidated) return false;
    seen.revalidated = true;
    const started = seen;
    void revalidateOpenDetail().then((ok) => {
      if (!ok) started.revalidated = false;
    });
    return true;
  }

  /** Whether the CI tab still follows a list with another commit's checks. */
  function followingOtherCommit(): boolean {
    const key = otherCommitKey();
    if (!checksOtherCommit.value || !key) return false;
    const seen = OTHER_COMMIT_SEEN.get(key);
    return !seen || Date.now() - seen.since < OTHER_COMMIT_FOLLOW_MS;
  }

  /** Re-fetch the open PR's checks in the background, keeping the current list
   *  on error. */
  async function refreshChecks() {
    if (!selectedPr.value || checksLoading.value) return;
    const number = selectedPr.value.number;
    const gen = _checksGen;
    const repo = cwd.value;
    const key = `${repo}#${number}:${gen}`;
    if (_checksRefreshing === key) return;
    const wasRunning = checksRunning.value;
    const current = () =>
      selectedPr.value?.number === number && gen === _checksGen && cwd.value === repo;
    _checksRefreshing = key;
    try {
      const asked = Date.now();
      const checks = await forge.value.getCIChecks(repo, number);
      if (current()) applyChecks(number, checks, wasRunning, asked);
    } catch {
      // Keep the list on screen; the next tick retries, up to the limit,
      // where the tab says it stopped updating.
      if (current() && ++_checksFailures >= CHECKS_LIVE_MAX_FAILURES) checksError.value = true;
    } finally {
      if (_checksRefreshing === key) _checksRefreshing = null;
    }
  }

  /** The last running check finished: revalidate the detail once, so
   *  mergeability, the Merge button and the list dot (syncListRollup) follow.
   *  Skipped when a detail fetch started around the checks request: it reads
   *  the same CI state. */
  function onChecksFinished(number: number, asked: number) {
    const d = _lastDetailFetch;
    if (d.number !== number || d.at < asked - DETAIL_FRESH_MS) void revalidateOpenDetail();
  }

  /** Set PR `number`'s list dot from the backend's own rollup (its detail's
   *  `checksStatus`), in the list and in the caches it is repainted from.
   *  Gitea's list has no dots: left alone. */
  function syncListRollup(number: number, checksStatus: string) {
    if (forge.value.name === "gitea") return;
    // "" is both "no CI" and, on several backends, "the rollup fetch failed":
    // never clear a dot from it; a list reload settles it.
    const rollup = rollupFromDetailStatus(checksStatus);
    if (!rollup) return;
    const patch = (list: PullRequest[]) =>
      list.map((pr) => (pr.number === number && pr.checksRollup !== rollup ? { ...pr, checksRollup: rollup } : pr));
    if (prs.value.some((pr) => pr.number === number && pr.checksRollup !== rollup)) prs.value = patch(prs.value);
    const memo = PR_LIST_CACHE.get(cwd.value);
    if (memo) memo.prs = patch(memo.prs);
    cache.patchListRow(cwd.value, number, { checksRollup: rollup });
  }

  /** A fresh attempt (tab or window re-opened, a push) after giving up. */
  function retryChecksLive() {
    _checksFailures = 0;
    void refreshChecks().then(scheduleChecksLive);
  }

  /** Catch up when the last fetch is a full interval old, or after giving up;
   *  otherwise just resume the cadence. Tab switches and window returns. */
  function resumeChecksLive() {
    const stale = Date.now() - _lastChecksFetch >= CHECKS_LIVE_INTERVAL_MS;
    if (stale || _checksFailures >= CHECKS_LIVE_MAX_FAILURES) retryChecksLive();
    else scheduleChecksLive();
  }

  /** Whether coming back (window, detail view) should resume live checks:
   *  the CI tab with something to follow or retry. */
  function liveResumeWanted(): boolean {
    // Another commit's checks past the follow window: coming back fetches once.
    return detailTab.value === "checks" && checksLoaded.value
      && (checksLiveWanted() || checksError.value || checksOtherCommit.value !== null);
  }

  /** Whether the CI tab should follow the checks right now: a check runs, or
   *  some are another commit's and the head's may still come. */
  const checksLiveWanted = () => checksRunning.value || followingOtherCommit();

  function stopChecksLive() {
    if (_checksLiveTimer) {
      clearTimeout(_checksLiveTimer);
      _checksLiveTimer = null;
    }
  }

  function scheduleChecksLive() {
    stopChecksLive();
    if (_disposed || _checksFailures >= CHECKS_LIVE_MAX_FAILURES) return;
    const hidden = typeof document !== "undefined" && document.hidden;
    const visible = detailVisible.value && !hidden && !blocked() && !!selectedPr.value;
    if (!visible || detailTab.value !== "checks" || !checksLiveWanted()) {
      _checksLiveSince = 0;
      return;
    }
    if (!_checksLiveSince) _checksLiveSince = Date.now();
    const slow = Date.now() - _checksLiveSince >= CHECKS_LIVE_SLOW_AFTER_MS;
    _checksLiveTimer = setTimeout(async () => {
      _checksLiveTimer = null;
      await refreshChecks();
      scheduleChecksLive();
    }, slow ? CHECKS_LIVE_SLOW_INTERVAL_MS : CHECKS_LIVE_INTERVAL_MS);
  }

  // The detail view coming back on screen: catch up like a tab switch.
  watch(detailVisible, (visible) => {
    if (!visible) stopChecksLive();
    else if (liveResumeWanted()) resumeChecksLive();
  });

  watch(
    [detailTab, () => selectedPr.value?.number, checksRunning, checksOtherCommit],
    ([, number], [, prevNumber]) => {
      if (number !== prevNumber) {
        _checksFailures = 0;
        _lastChecksFetch = 0;
        _checksLiveSince = 0;
        _refetchAfterLoad = false;
        checksError.value = false;
      }
      scheduleChecksLive();
    },
  );

  // A push moves the PR's head: the checks shown belong to the old commit, and
  // the merge banner reads them. Fetch them again once, on any tab; the CI tab
  // then follows them as usual, and keeps following a list that is still the
  // old commit's (checksOtherCommit) until the new one's comes.
  watch(
    [() => prDetail.value?.number, () => prDetail.value?.headSha],
    ([number, sha], [prevNumber, prevSha]) => {
      if (!sha || !prevSha || number !== prevNumber || sha === prevSha) return;
      _checksLiveSince = 0;
      // The detail is the fresh side here: a list still the old head's needs
      // no detail reload to settle which lags; its follow window starts now.
      OTHER_COMMIT_SEEN.set(`${cwd.value}#${number}@${sha}`, { since: Date.now(), revalidated: true });
      // A list already the new head's (GitHub: its backend read the head, and
      // the checks revealed the push) has nothing to refetch.
      if (prChecks.value.length > 0 && prChecks.value.every((c) => c.commitSha === sha)) return;
      _checksGen++;
      if (checksLoading.value) _refetchAfterLoad = true;
      else if (checksLoaded.value || prChecks.value.length > 0) retryChecksLive();
      // Nothing loaded nor cached: the next visit of the CI or Diff tab loads them.
    },
  );

  async function loadIssueComments() {
    if (!selectedPr.value || issueCommentsLoaded.value || issueCommentsLoading.value) return;
    const number = selectedPr.value.number;
    const current = () => selectedPr.value?.number === number;
    issueCommentsLoading.value = true;
    try {
      const comments = (await forge.value.listIssueComments?.(cwd.value, number)) ?? [];
      // Same stale-response guard as `loadChecks` / `fetchDetailBundle`.
      if (!current()) return;
      prIssueComments.value = comments;
      issueCommentsLoaded.value = true;
      persistDetailCache();
    } catch {
      if (current()) issueCommentsLoaded.value = true;
    } finally {
      if (current()) issueCommentsLoading.value = false;
    }
  }

  async function loadRepoFileCount() {
    if (fileCountLoaded.value || fileCountLoading.value) return;
    fileCountLoading.value = true;
    try {
      totalRepoFiles.value = await gitFileCount(cwd.value);
      fileCountLoaded.value = true;
    } catch {
      fileCountLoaded.value = true;
    } finally {
      fileCountLoading.value = false;
    }
  }

  /** Re-fetch the open PR's detail in the background. False when it failed. */
  async function revalidateOpenDetail(): Promise<boolean> {
    const pr = selectedPr.value;
    if (!pr) return false;
    detailRefreshing.value = true;
    return fetchDetailBundle(pr, { silentError: true });
  }

  /** Write the current detail refs back to the SWR cache (write-through after
   *  a comment / review mutation so the cached bundle stays fresh). */
  function persistDetailCache() {
    if (!selectedPr.value || !prDetail.value) return;
    cache.setDetail(detailKey(cwd.value, selectedPr.value.number), {
      detail: prDetail.value,
      checks: prChecks.value,
      comments: prComments.value,
      issueComments: prIssueComments.value,
      reviews: prReviews.value,
    });
  }

  async function refreshComments() {
    if (!selectedPr.value) return;
    try {
      prComments.value = await forge.value.listComments(cwd.value, selectedPr.value.number);
      persistDetailCache();
    } catch { /* silent */ }
  }

  /** The head commit the shown diff was loaded at ("" when unknown). */
  const diffHeadSha = ref("");
  /**
   * The head to link the diff's lines at: the detail's, only while it is the
   * one the diff was loaded at. After a push the detail moves on before the
   * diff is reloaded, and its line numbers would point at other code.
   */
  const permalinkHeadSha = computed(() => {
    const head = prDetail.value?.headSha;
    return head && head === diffHeadSha.value ? head : null;
  });

  async function loadDiff() {
    if (!selectedPr.value || prDiffFiles.value.length) return;
    detailLoading.value = true;
    // The head the diff is read at (as far as the detail knows): line numbers
    // in it are that commit's (#301 permalinks).
    const head = prDetail.value?.headSha ?? "";
    try {
      const raw = await forge.value.getPRDiff(cwd.value, selectedPr.value.number);
      diffHeadSha.value = head;
      // A1: index only (cheap) — shells render the file sidebar instantly.
      // Hunks are parsed lazily, per file, by `ensureFileParsed`.
      diffIndex.value = indexDiffFiles(raw);
      parsedDiffPaths.clear();
      prDiffFiles.value = diffIndex.value.map((f) => ({ path: f.path, hunks: [] }));
      if (prDiffFiles.value.length) {
        selectedDiffFile.value = prDiffFiles.value[0].path;
        ensureFileParsed(selectedDiffFile.value);
      }
    } catch (err: any) {
      detailError.value = err.message;
    } finally {
      detailLoading.value = false;
    }
  }

  // A1: parse a newly-selected file's hunks on demand (once, cached by path).
  watch(selectedDiffFile, (path) => {
    if (path) ensureFileParsed(path);
  });

  /**
   * Load check-run annotations (v2.18). Lazy: fired the first time the
   * Diff or Checks tab is opened for the selected PR. One flight max —
   * `annotationsLoaded` stays true even on an empty result, so a CI
   * without annotations doesn't re-trigger the forge call on every
   * tab switch.
   */
  async function loadAnnotations() {
    if (!selectedPr.value || annotationsLoaded.value || annotationsLoading.value) return;
    annotationsLoading.value = true;
    try {
      prAnnotations.value = await forge.value.getCheckAnnotations(
        cwd.value,
        selectedPr.value.number,
      );
      annotationsLoaded.value = true;
    } catch {
      // Non-fatal — gutter and badges simply stay empty.
      annotationsLoaded.value = true;
    } finally {
      annotationsLoading.value = false;
    }
  }

  /** Annotation count per check name — feeds the "N annotations" badge (CI tab). */
  const annotationCountByCheck = computed<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const a of prAnnotations.value) {
      counts[a.checkName] = (counts[a.checkName] ?? 0) + 1;
    }
    return counts;
  });

  /** Annotations grouped by file path — feeds the diff gutter icons. */
  const annotationsByFile = computed<Record<string, CIAnnotation[]>>(() => {
    const map: Record<string, CIAnnotation[]> = {};
    for (const a of prAnnotations.value) {
      (map[a.path] ??= []).push(a);
    }
    return map;
  });

  /**
   * Unified AI + static Intelligence surface (E2) — pre-review findings
   * (C1-C4), PR summary (D1), static heuristic flags, and the merged
   * `LineAnnotation` stream `PrInlineDiff` renders per file. `usePrPanel`
   * composes this rather than owning the AI/static state itself.
   */
  const intel = useReviewIntelligence({
    cwd, selectedPr, prDetail, detailTab, loadDiff, diffIndex, annotationsByFile,
  });

  // Keyed on the PR too: `resetDetail()` forces the tab back to "info", so
  // opening a PR while already on "info" would never change `detailTab` and
  // the info tab's lazy loaders (issue comments, summary) would never fire.
  watch([detailTab, () => selectedPr.value?.number], async ([tab]) => {
    if (tab === "diff") {
      loadDiff();
      loadAnnotations();
      loadChecks(); // A3: checks gutter/badges on the Diff tab too, not just Checks
    }
    if (tab === "checks") {
      loadAnnotations();
      // Already loaded: re-fetch only if a check was still running, or some
      // were another commit's (a finished list of the head's doesn't change,
      // A3); not loaded yet: the lazy first load.
      if (checksLoaded.value) {
        if (liveResumeWanted()) resumeChecksLive();
      } else {
        loadChecks();
      }
    }
    if (tab === "info") {
      loadIssueComments();
      void intel.loadSummary();
    }
    if (tab === "intelligence") {
      if (prDiffFiles.value.length === 0) await loadDiff();
      if (!hotspots.value.length) loadHotspots();
      if (!Object.keys(fileHistory.value).length) loadFileHistory();
      loadRepoFileCount();
    }
  });

  // Reset + reload when repo changes.
  // v2.8.5 boot-perf: previously `init()` was called unconditionally on
  // every cwd change, which would trigger `gh pr list` (50 PRs × heavy
  // fields × per-PR roundtrips) even when the user never opened the PR
  // view. Now we only reload when the panel has actually been mounted
  // at least once during this session. The flag flips inside `init()`
  // (called from PrListSidebar.onMounted) so the first user-driven
  // open is the trigger.
  watch(cwd, (newCwd) => {
    selectedPr.value = null;
    prs.value = [];
    remote.value = cache.getRemote(newCwd)?.remote ?? null;
    remoteRefusal.value = null;
    // What was read, or still to read again, in the old repo is not the new one's.
    ++_listGen;
    loading.value = false;
    refreshing.value = false;
    _listError = null;
    _detailFailed = false;
    _initDue = false;
    _readAgain = false;
    _dockCountDue = false;
    _ensureDue = false;
    _prsEnsured = false;
    _lastFreshnessCheck = 0;
    ++_prPrefetchToken; // invalidate any in-flight background prefetch for the old repo
    dockPrCount.value = null;
    _lastDockPrCountAt = 0;
    resetDetail();
    if (newCwd) void refreshDockPrCountThrottled(true);
    if (newCwd && panelMounted.value) init();
  });

  // ─── PR actions ─────────────────────────────────────────
  /** True once the pull request exists, whatever reading the list again says. */
  async function createPr(): Promise<boolean> {
    let created = false;
    if (!cwd.value || !newPrTitle.value.trim()) return false;
    if (!(await requireOnline("gh pr create"))) {
      error.value = t("connectivity.offline.disabledOp");
      return false;
    }
    isCreating.value = true;
    error.value = null;
    try {
      // Only treat baseRepo as cross-fork when it differs from origin.
      const target = newPrBaseRepo.value.trim();
      const baseRepo = target && target !== forkInfo.value?.origin ? target : "";
      const pr = await forge.value.createPR(cwd.value, {
        title: newPrTitle.value.trim(),
        body: newPrBody.value.trim(),
        base: newPrBase.value.trim(),
        baseRepo,
        draft: newPrDraft.value,
        reviewers: newPrReviewers.value.slice(),
      });
      created = true;
      success.value = t("pr.success.prCreated", pr.number);
      showCreateForm.value = false;
      newPrTitle.value = ""; newPrBody.value = ""; newPrDraft.value = false;
      newPrReviewers.value = [];
      cache.invalidateLists(cwd.value);
      PR_LIST_CACHE.delete(cwd.value);
      _prsEnsured = false;
      await loadPrs();
    } catch (err: any) { error.value = err.message; }
    finally { isCreating.value = false; }
    return created;
  }

  async function checkoutPr(pr: PullRequest) {
    if (!(await requireOnline("gh pr checkout"))) {
      error.value = t("connectivity.offline.disabledOp");
      return;
    }
    try {
      await forge.value.checkoutPR(cwd.value, pr.number);
      success.value = t("pr.success.checkoutDone", pr.number);
      // The branch changed on disk — let the host refresh repo state so the
      // current-branch indicator / status / log reflect the checkout.
      await opts.onRepoMutated?.();
    } catch (err: any) { error.value = err.message; }
  }

  /**
   * Convert a draft PR to ready-for-review.
   * Silently ignored for forges that don't support it (ForgeNotImplementedError).
   * On success, refreshes the PR detail so the draft badge disappears.
   */
  async function convertDraftToReady(pr: PullRequest) {
    if (!(await requireOnline("pr ready"))) {
      error.value = t("connectivity.offline.disabledOp");
      return;
    }
    try {
      await forge.value.convertDraftToReady(cwd.value, pr.number);
      // Optimistic update — flip the draft flag locally so the button hides immediately.
      if (selectedPr.value?.number === pr.number) {
        selectedPr.value = { ...selectedPr.value, draft: false };
      }
      if (prDetail.value?.number === pr.number) {
        prDetail.value = { ...prDetail.value, draft: false };
      }
      success.value = t("pr.success.markedAsReady", pr.number);
    } catch (err: any) {
      // ForgeNotImplementedError (e.g. Bitbucket) — don't surface as an error.
      if (err.message?.includes("ForgeNotImplementedError") || err.message?.includes("deferred")) return;
      error.value = err.message;
    }
  }

  /** True when the active forge can edit a PR's title and description. */
  const forgeSupportsEdit = computed(() => typeof forge.value.updatePR === "function");

  /**
   * Edit a PR's title and/or description on the forge. Returns whether it was
   * written so the caller can keep its editor open on failure. On success the
   * open detail and the list row are patched in place — no refetch, the forge
   * just stored what we sent.
   */
  async function updatePr(number: number, edit: PrEdit): Promise<boolean> {
    if (!forge.value.updatePR) return false;
    if (!(await requireOnline("pr edit"))) {
      error.value = t("connectivity.offline.disabledOp");
      return false;
    }
    try {
      const repo = cwd.value;
      await forge.value.updatePR(cwd.value, number, edit);
      const k = editKey(repo, number);
      _prEdits.set(k, [...(_prEdits.get(k) ?? []), { seq: ++_editSeq, edit: { ...edit } }]);
      if (prDetail.value?.number === number) {
        prDetail.value = { ...prDetail.value, ...edit };
        persistDetailCache();
      }
      if (edit.title !== undefined) {
        const title = edit.title;
        prs.value = prs.value.map((pr) => (pr.number === number ? { ...pr, title } : pr));
        if (selectedPr.value?.number === number) selectedPr.value = { ...selectedPr.value, title };
        // Lists are cached with titles in them; drop them so the next load is fresh.
        cache.invalidateLists(cwd.value);
        PR_LIST_CACHE.delete(cwd.value);
      }
      success.value = t("pr.success.prUpdated", number);
      return true;
    } catch (err: any) {
      error.value = err.message;
      return false;
    }
  }

  async function mergePr() {
    if (!mergingPr.value) return;
    if (!(await requireOnline("gh pr merge"))) {
      error.value = t("connectivity.offline.disabledOp");
      return;
    }
    try {
      await forge.value.mergePR(cwd.value, mergingPr.value.number, mergeMethod.value);
      success.value = t("pr.success.prMerged", mergingPr.value.number);
      cache.invalidateDetail(cwd.value, mergingPr.value.number);
      cache.invalidateLists(cwd.value);
      PR_LIST_CACHE.delete(cwd.value);
      _prsEnsured = false;
      mergingPr.value = null;
      await loadPrs();
    } catch (err: any) { error.value = err.message; }
  }

  /**
   * Arm forge-side auto-merge on the selected PR (v3.11.0), through the
   * `ForgeProvider` abstraction: this composable never branches on which
   * forge is active. `method` defaults to whatever the merge dialog's radio
   * is set to, so a user who already picked squash/rebase there gets the
   * same method here.
   *
   * On failure the forge's message is surfaced as-is (not translated, it is
   * the forge's own text, not GitWand copy) and the PR is re-fetched either
   * way, so a stale `autoMerge` descriptor corrects itself instead of the app
   * remembering a refusal that may no longer hold.
   */
  async function armAutoMerge(method?: "merge" | "squash" | "rebase") {
    if (!selectedPr.value) return;
    try {
      await forge.value.enableAutoMerge(cwd.value, selectedPr.value.number, method ?? mergeMethod.value);
      error.value = null;
    } catch (err: any) {
      error.value = err.message;
    } finally {
      await revalidateOpenDetail();
    }
  }

  /** Cancel a previously armed auto-merge. Same refetch-either-way contract
   *  as `armAutoMerge`. */
  async function disarmAutoMerge() {
    if (!selectedPr.value) return;
    try {
      await forge.value.disableAutoMerge(cwd.value, selectedPr.value.number);
      error.value = null;
    } catch (err: any) {
      error.value = err.message;
    } finally {
      await revalidateOpenDetail();
    }
  }

  // ─── Comment actions ────────────────────────────────────
  async function handleCreateComment(params: CreatePrCommentParams & { path: string }) {
    if (!selectedPr.value) return;
    try {
      await forge.value.createComment(cwd.value, selectedPr.value.number, params);
      await refreshComments();
      if (prDetail.value) prDetail.value.reviewComments++;
      persistDetailCache();
    } catch (err: any) { error.value = err.message; }
  }

  /** Resolves `true` once the reply is posted and appended, `false` on
   *  failure (surfaced via `error`) — lets the caller keep the draft. The
   *  reply inherits its parent's thread state, so no refetch is needed. */
  async function handleReplyComment(inReplyToId: number, body: string): Promise<boolean> {
    if (!selectedPr.value) return false;
    try {
      const reply = await forge.value.createComment(cwd.value, selectedPr.value.number, { body, in_reply_to_id: inReplyToId });
      const parent = prComments.value.find((c) => c.id === inReplyToId);
      prComments.value = [...prComments.value, { ...reply, thread_id: parent?.thread_id, resolved: parent?.resolved }];
      if (prDetail.value) prDetail.value.reviewComments++;
      persistDetailCache();
      return true;
    } catch (err: any) { error.value = err.message; return false; }
  }

  /** True when the active forge supports editing a review comment (F2) — the
   *  thread hides the edit affordance rather than calling into a forge that
   *  throws `ForgeNotImplementedError`. Azure has no edit endpoint wired yet. */
  const forgeSupportsCommentEdit = computed(() => forge.value.name !== "azure");
  /** Same contract as `forgeSupportsCommentEdit`, for delete (F2). */
  const forgeSupportsCommentDelete = computed(() => forge.value.name !== "azure");

  /** Same unsupported-is-silent contract as `handleDismissReview` — a forge
   *  that throws `ForgeNotImplementedError` (e.g. Azure) is treated as
   *  unsupported rather than surfaced as an error banner. `forgeSupports*`
   *  hides the action before this can even be called, so this guard is
   *  defense-in-depth, not the primary UX. */
  async function handleEditComment(id: number, body: string): Promise<boolean> {
    try {
      await forge.value.updateComment(cwd.value, id, body, selectedPr.value?.number);
      const idx = prComments.value.findIndex((c) => c.id === id);
      if (idx !== -1) prComments.value[idx] = { ...prComments.value[idx], body, updated_at: new Date().toISOString() };
      persistDetailCache();
      return true;
    } catch (err: any) {
      if (!(err instanceof ForgeNotImplementedError)) error.value = err.message;
      return false;
    }
  }

  async function handleDeleteComment(id: number) {
    try {
      await forge.value.deleteComment(cwd.value, id, selectedPr.value?.number);
      // Only the comment itself: deleting a thread's root leaves its replies
      // on the forge, where they show as top-level comments after a refetch
      // (`nestReplies` keeps a reply whose root is gone top-level).
      prComments.value = prComments.value.filter((c) => c.id !== id);
      if (prDetail.value && prDetail.value.reviewComments > 0) prDetail.value.reviewComments--;
      persistDetailCache();
    } catch (err: any) {
      if (err instanceof ForgeNotImplementedError) return;
      error.value = err.message;
    }
  }

  function handleApplySuggestion(suggestion: string, startLine: number | null, endLine: number | null) {
    navigator.clipboard?.writeText(suggestion).catch(() => {});
    success.value = t("pr.success.suggestionCopied", startLine ?? "?", endLine ?? "?");
  }

  /** Write the current draft back to the SWR cache (B3) — survives detail
   *  close/reopen. No-op when no PR is selected (shouldn't happen in
   *  practice, since only the open detail's compose box can call this). */
  function persistDraft() {
    if (!selectedPr.value) return;
    cache.setDraft(detailKey(cwd.value, selectedPr.value.number), draftReviewComments.value);
  }

  function handleAddToReview(params: {
    path: string; line: number; side: "LEFT" | "RIGHT";
    start_line?: number; start_side?: "LEFT" | "RIGHT"; body: string;
  }) {
    draftReviewComments.value.push({
      path: params.path, line: params.line, side: params.side,
      ...(params.start_line !== undefined ? { start_line: params.start_line } : {}),
      ...(params.start_side !== undefined ? { start_side: params.start_side } : {}),
      body: params.body,
    });
    persistDraft();
    success.value = t("pr.success.commentAddedToReview", draftReviewComments.value.length);
  }

  async function handleSubmitReview(opts: {
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
    body: string;
    comments: PendingReviewComment[];
  }) {
    if (!selectedPr.value) return;
    submittingReview.value = true;
    try {
      await forge.value.submitReview(cwd.value, selectedPr.value.number, {
        ...opts,
        viewedFiles: [...viewedPaths.value],
      });
      showReviewModal.value = false;
      draftReviewComments.value = [];
      cache.clearDraft(detailKey(cwd.value, selectedPr.value.number));
      const [reviews, comments] = await Promise.all([
        forge.value.listReviews(cwd.value, selectedPr.value.number).catch(() => [] as PrReview[]),
        forge.value.listComments(cwd.value, selectedPr.value.number).catch(() => [] as PrReviewComment[]),
      ]);
      prReviews.value = reviews;
      prComments.value = comments;
      persistDetailCache();
      success.value = t("pr.success.reviewSubmitted", opts.event);
    } catch (err: any) {
      error.value = err.message;
    } finally {
      submittingReview.value = false;
    }
  }

  /** True when the active forge implements `dismissReview` (B4) — the Info
   *  tab uses this to hide the action rather than show one that throws. */
  const forgeSupportsDismissReview = computed(() => typeof forge.value.dismissReview === "function");
  /** True when the active forge implements `requestReviewers` (B4). */
  const forgeSupportsRequestReviewers = computed(() => typeof forge.value.requestReviewers === "function");

  /** Dismiss a submitted review (B4). Forges that don't support it
   *  (`ForgeNotImplementedError`, or simply omitting the method) are
   *  treated as unsupported — the Info tab hides the action via
   *  `forgeSupportsDismissReview` before this can even be called, so this
   *  guard is defense-in-depth, not the primary UX. */
  async function handleDismissReview(reviewId: number, message?: string) {
    if (!selectedPr.value || !forge.value.dismissReview) return;
    try {
      await forge.value.dismissReview(cwd.value, selectedPr.value.number, reviewId, message);
      prReviews.value = await forge.value.listReviews(cwd.value, selectedPr.value.number).catch(() => prReviews.value);
      persistDetailCache();
      success.value = t("pr.reviews.dismissed");
    } catch (err: any) {
      if (err instanceof ForgeNotImplementedError) return;
      error.value = err.message;
    }
  }

  /** True when the active forge can resolve review threads. */
  const forgeSupportsResolveThread = computed(() => typeof forge.value.setThreadResolved === "function");

  /** Resolve / unresolve the review thread opened by `root` ("Resolve
   *  conversation"). Every comment of the thread is updated in place, so the
   *  timeline reflects it without refetching. Same unsupported-is-silent
   *  contract as `handleDismissReview`. */
  async function handleSetThreadResolved(root: PrReviewComment, resolved: boolean) {
    const threadId = root.thread_id;
    if (!forge.value.setThreadResolved || !threadId) return;
    try {
      await forge.value.setThreadResolved(cwd.value, threadId, resolved);
      prComments.value = prComments.value.map((c) =>
        c.thread_id === threadId ? { ...c, resolved } : c,
      );
      persistDetailCache();
    } catch (err: any) {
      if (err instanceof ForgeNotImplementedError) return;
      error.value = err.message;
    }
  }

  /** Request reviewers on the open PR (B4). Same unsupported-is-silent
   *  contract as `handleDismissReview`. */
  async function handleRequestReviewers(logins: string[]) {
    if (!selectedPr.value || !forge.value.requestReviewers || !logins.length) return;
    try {
      await forge.value.requestReviewers(cwd.value, selectedPr.value.number, logins);
      const repo = cwd.value;
      const number = selectedPr.value.number;
      const editsSeen = beginRead();
      const detail = await forge.value.getPR(repo, number).catch(() => null);
      // #234: a title or description saved meanwhile is laid over it.
      if (detail && selectedPr.value?.number === number && cwd.value === repo) {
        prDetail.value = withEditsSince(repo, number, editsSeen, detail);
        persistDetailCache();
      }
      endRead(editsSeen);
      success.value = t("pr.reviews.reviewersRequested");
    } catch (err: any) {
      if (err instanceof ForgeNotImplementedError) return;
      error.value = err.message;
    }
  }

  // ─── Intelligence handlers ──────────────────────────────
  async function loadConflictPreview() {
    if (!selectedPr.value || conflictLoading.value) return;
    conflictLoading.value = true;
    conflictError.value = null;
    try {
      conflictPreview.value = await forge.value.getConflictPreview(cwd.value, selectedPr.value.number);
    } catch (err: any) {
      conflictError.value = err.message;
    } finally {
      conflictLoading.value = false;
    }
  }

  async function loadHotspots() {
    if (!prDiffFiles.value.length || hotspotsLoading.value) return;
    hotspotsLoading.value = true;
    try {
      hotspots.value = await forge.value.getHotspots(cwd.value, prDiffFiles.value.map((f) => f.path));
    } catch { /* silent */ } finally { hotspotsLoading.value = false; }
  }

  async function loadFileHistory() {
    if (!prDiffFiles.value.length || fileHistoryLoading.value) return;
    fileHistoryLoading.value = true;
    try {
      fileHistory.value = await forge.value.getFileHistory(cwd.value, prDiffFiles.value.map((f) => f.path));
    } catch { /* silent */ } finally { fileHistoryLoading.value = false; }
  }

  // ─── Helpers ────────────────────────────────────────────
  function timeAgo(dateStr: string): string {
    return formatRelativeAge(dateStr, t);
  }

  function mergeableIcon(s: string) {
    switch (s.toUpperCase()) {
      case "MERGEABLE": return "✅";
      case "CONFLICTING": return "⚠️";
      default: return "—";
    }
  }

  function renderBody(body: string): string {
    return escapeHtml(body)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/`(.+?)`/g, '<code class="pr-code">$1</code>')
      .replace(/\n/g, "<br />");
  }

  // ─── Init ───────────────────────────────────────────────
  async function loadCurrentUser() {
    if (currentUserLoading.value) return;
    currentUserLoading.value = true;
    currentUserError.value = null;
    try {
      const login = await forge.value.getCurrentUser(cwd.value);
      currentUser.value = login;
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      currentUserError.value = msg;
      console.error('[usePrPanel] ghCurrentUser failed:', msg);
    } finally {
      currentUserLoading.value = false;
    }
  }

  // ─── Visibility-gated background revalidation (5 min) ──────────
  // SWR is otherwise event-driven only (open list / select PR / actions). This
  // refreshes the active view on a slow cadence so a long-open panel doesn't go
  // stale. Perf discipline (apps/desktop/CLAUDE.md): the interval is cleared on
  // `document.hidden` and restarted on return — never runs in the background.
  const REVALIDATE_INTERVAL_MS = 5 * 60 * 1000;
  let _pollTimer: ReturnType<typeof setInterval> | null = null;
  let _lastPoll = 0;
  let _visibilityHandler: (() => void) | null = null;
  /** The window came back while the repository was blocked: caught up with when it no longer is. */
  let _returnMissed = false;
  /** `init()` found the repository blocked or refused: all of it is still to be done. */
  let _initDue = false;
  /** The repository was opened after a failed read: the next tick reads again what failed. */
  let _readAgain = false;
  /** `ensurePrsLoaded()` found the repository blocked: asked again once it is opened. */
  let _ensureDue = false;

  async function pollTick() {
    if (typeof document !== "undefined" && document.hidden) return;
    if (!cwd.value || blocked()) return;
    _lastPoll = Date.now();
    const repo = cwd.value;
    const listToo = _readAgain && _listError !== null;
    const initToo = _readAgain && _initDue;
    _readAgain = false;
    if (initToo) await init();
    else if (remoteRefusal.value !== null) await loadRemote();
    if (cwd.value !== repo) return;
    // Revalidate whichever view is active — the open detail, else the list.
    if (selectedPr.value) void revalidateOpenDetail();
    if (!initToo && (listToo || !selectedPr.value)) void readList(true);
  }

  /** Only a panel in use reads again by itself: one never opened reads nothing. */
  const inUse = () => panelMounted.value || selectedPr.value !== null;

  /** One after the other: the first one reads the remote, the next ones do not ask for it again. */
  async function catchUpReads(poll: boolean, dockCount: boolean) {
    const repo = cwd.value;
    if (poll) await pollTick();
    if (cwd.value !== repo) return;
    if (_ensureDue && !inUse()) await ensurePrsLoaded();
    if (cwd.value === repo && dockCount) await refreshDockPrCountThrottled();
  }

  function startPoll() {
    if (_pollTimer) return;
    _pollTimer = setInterval(pollTick, REVALIDATE_INTERVAL_MS);
  }

  function stopPoll() {
    if (_pollTimer) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
  }

  /** `catchUp`: read again what a long absence left stale (not for a repository just shown, which is being read). */
  function handleVisibilityChange(catchUp = true) {
    if (document.hidden) {
      stopPoll();
      stopChecksLive();
    } else if (blocked()) {
      _returnMissed = true;
    } else {
      _returnMissed = false;
      startPoll();
      // Live CI: catch up on return if the last fetch is a full interval old,
      // then resume the 15 s cadence. A brief alt-tab costs no extra call.
      if (detailVisible.value && liveResumeWanted()) {
        resumeChecksLive();
      }
      // Catch up immediately if a full interval elapsed while hidden, but don't
      // refetch on every brief alt-tab.
      const poll = catchUp && (_readAgain || Date.now() - _lastPoll >= REVALIDATE_INTERVAL_MS);
      // C3 — resume the pre-review queue (reuses this listener rather than
      // adding a second `visibilitychange` handler).
      intel.resumePreReviewQueue();
      // v3.7.0 — same reuse for Commit Review's queue (a different queue
      // instance entirely — see `PrPanelOptions.onVisibilityResume`).
      opts.onVisibilityResume?.();
      // v3.10.0: the watcher-driven badge refresh is skipped while the tab
      // is hidden (App.vue's `refs` handler), so a ref that moved in the
      // background left the count stale with nothing to correct it. Throttled,
      // so a brief alt-tab costs nothing.
      void catchUpReads(poll, true);
    }
  }

  watch([cwd, blocked], ([repo, now], [previous]) => {
    if (now) {
      if (_initDue) showBlocked(now);
      return stopChecksLive();
    }
    // Another repository is shown: the watcher above reads it, nothing in it was missed.
    const opened = repo === previous;
    if (opened && inUse() && (_initDue || _detailFailed || _listError !== null)) _readAgain = true;
    if (typeof document !== "undefined" && document.hidden) return;
    if (_returnMissed) return handleVisibilityChange(opened);
    if (!opened) return;
    if (detailVisible.value && liveResumeWanted()) resumeChecksLive();
    const poll = _readAgain || (_pollTimer !== null && Date.now() - _lastPoll >= REVALIDATE_INTERVAL_MS);
    void catchUpReads(poll, _dockCountDue);
  });

  if (typeof document !== "undefined") {
    _visibilityHandler = () => handleVisibilityChange();
    document.addEventListener("visibilitychange", _visibilityHandler);
  }

  // onScopeDispose, not onUnmounted: same moment in a component, and it also
  // runs when a test's effect scope stops.
  onScopeDispose(() => {
    _disposed = true;
    stopPoll();
    stopChecksLive();
    if (typeof document !== "undefined" && _visibilityHandler) {
      document.removeEventListener("visibilitychange", _visibilityHandler);
    }
  }, true); // silent outside a scope (most tests)

  async function init() {
    // Flip the mounted flag — see `panelMounted` declaration for rationale.
    // From now on, cwd changes will auto-reload the PR list because the
    // user has expressed intent by opening the PR view at least once.
    panelMounted.value = true;
    const why = blocked();
    _initDue = why !== null;
    if (why) showBlocked(why);
    else await readRepo();
    // Start the 5-min visibility-gated revalidation loop (no-op if hidden).
    _lastPoll = Date.now();
    if (typeof document === "undefined" || !document.hidden) startPoll();
  }

  /** All the panel shows of the repository, for `init()`. */
  async function readRepo() {
    const repo = cwd.value;
    // SWR: with a cached remote we resolve `forge` synchronously and revalidate
    // in the background, so `loadPrs()` paints from its own cache without first
    // waiting on the `gitRemoteInfo` roundtrip. Cold (no cache) still awaits so
    // the correct forge is known before listing a non-GitHub repo.
    const cachedRemote = cache.getRemote(cwd.value);
    if (cachedRemote) {
      remote.value = cachedRemote.remote;
      loadRemote();
    } else {
      await loadRemote();
    }
    // Left meanwhile: the repository shown now has its own `init()`.
    if (cwd.value !== repo) return;
    await readList(true);
    if (cwd.value !== repo) return;
    if (repoNotOpenedPath(_listError) !== null) {
      _initDue = true;
      return;
    }
    // Load current user in background for "assigned / reviews" filter
    loadCurrentUser();
    // Fork detection in background — only affects the create view.
    loadForkInfo();
  }

  /**
   * Populate `prs` for the branch-badge / `#<number>`-search consumers (Git
   * Tree, branch popover) WITHOUT opening the PR view. Unlike `init()` this
   * doesn't flip `panelMounted` and starts no polling — it's a one-shot,
   * SWR-cached list fetch. No-op once done for the current repo (until switch).
   */
  async function ensurePrsLoaded() {
    if (!cwd.value || filterState.value !== "open") return;
    _ensureDue = blocked() !== null;
    if (_ensureDue) return;
    const repo = cwd.value;
    const cached = PR_LIST_CACHE.get(repo);
    if (cached) {
      const now = Date.now();
      if (now - _lastFreshnessCheck < FRESHNESS_RECHECK_MS) return; // recently confirmed fresh
      _lastFreshnessCheck = now;
      const signal = await fetchPrFreshnessSignal(repo);
      if (cwd.value !== repo) return; // repo changed while the probe was in flight
      const unchanged =
        (signal === null && cached.topSignal === null) ||
        (signal !== null &&
          cached.topSignal !== null &&
          signal.number === cached.topSignal.number &&
          signal.updatedAt === cached.topSignal.updatedAt &&
          signal.openCount === cached.topSignal.openCount);
      if (unchanged) {
        prs.value = cached.prs;
        hasMore.value = false;
        return;
      }
      // Stale (or the probe errored) — drop the cache and fall through to a
      // full redrain below, UNCONDITIONALLY: this branch must not be gated
      // by the `_prsEnsured`/`prs.value.length` check below, or a repo whose
      // cache just went stale would keep showing the stale list forever
      // (`_prsEnsured` stays true and `prs.value` stays non-empty even
      // though nothing is being redrained).
      PR_LIST_CACHE.delete(repo);
    } else if (_prsEnsured && prs.value.length > 0) {
      // No cache yet, but this session already loaded (or is loading/
      // draining) this repo's open PRs — matches the original one-shot
      // guard for the "mid-drain, not yet cached" window.
      return;
    }
    _prsEnsured = true;
    const cachedRemote = cache.getRemote(cwd.value);
    if (cachedRemote) {
      remote.value = cachedRemote.remote;
      loadRemote();
    } else {
      await loadRemote();
    }
    if (cwd.value !== repo) return;
    await readList(true);
    void prefetchOpenPrs();
  }

  return {
    // State
    cwd,
    remote, prs, loading, refreshing, error, errorAction, forgeWebUrl, prSupported, success, filterState, filterMode,
    currentUser, currentUserLoading, currentUserError,
    showCreateForm, newPrTitle, newPrBody, newPrPrefill, newPrBase, newPrDraft, newPrReviewers, isCreating,
    forkInfo, newPrBaseRepo,
    mergingPr, mergeMethod,
    selectedPr, prDetail, prChecks, checksLoaded, checksWithConflict, checksError, checksOtherCommit, setDetailVisible, prDiffFiles, permalinkHeadSha, prComments, prIssueComments, prReviews,
    detailLoading, detailRefreshing, detailError, detailTab, selectedDiffFile, diffMode,
    // Viewed-file state (B2)
    viewedPaths, viewedCount, hideViewed, visibleDiffFiles, toggleViewed,
    // CI annotations (v2.18)
    prAnnotations, annotationsLoading, annotationsLoaded,
    annotationCountByCheck, annotationsByFile, loadAnnotations,
    draftReviewComments, draftCount, showReviewModal, submittingReview,
    conflictPreview, conflictLoading, conflictError,
    hotspots, hotspotsLoading, totalRepoFiles, fileHistory, fileHistoryLoading,
    // Unified AI + static Intelligence (E2) — composed, not owned
    lineAnnotationsByFile: intel.lineAnnotationsByFile,
    mergedAnnotationsByFile: intel.mergedAnnotationsByFile,
    staticFlags: intel.staticFlags,
    preReviewFindings: intel.preReviewFindings,
    preReviewProgress: intel.preReviewProgress,
    preReviewRunning: intel.preReviewRunning,
    dismissFinding: intel.dismissFinding,
    prSummary: intel.prSummary,
    prSummaryLoading: intel.prSummaryLoading,
    loadSummary: intel.loadSummary,
    regenerateSummary: intel.regenerateSummary,
    // Pagination (v2.8.5)
    hasMore, loadingMore,
    // Dock badge count
    dockPrCount, refreshDockPrCount, refreshDockPrCountThrottled,
    // Computed
    forge, forgeLabel,
    commentsForFile, commentCount, mergeReadiness, mergeBlocked, mergeBlockedReason, selectedDiff, displayedPrs,
    autoMergeOffer,
    // Actions
    init, ensurePrsLoaded, loadRemote, loadPrs, loadMorePrs, loadCurrentUser, selectPr, loadDiff, loadChecks,
    revalidateOpenDetail,
    /** Background re-fetch of the open PR's checks (live CI; exposed for tests). */
    refreshChecks,
    createPr, checkoutPr, mergePr, armAutoMerge, disarmAutoMerge, convertDraftToReady,
    updatePr, forgeSupportsEdit,
    handleCreateComment, handleReplyComment, handleEditComment,
    handleDeleteComment, handleApplySuggestion, handleAddToReview, handleSubmitReview,
    handleDismissReview, handleRequestReviewers, forgeSupportsDismissReview, forgeSupportsRequestReviewers,
    handleSetThreadResolved, forgeSupportsResolveThread,
    forgeSupportsCommentEdit, forgeSupportsCommentDelete,
    loadConflictPreview, loadHotspots, loadFileHistory,
    // Helpers
    timeAgo, checkIcon, checksIcon, mergeableIcon, renderBody,
  };
}

export type PrPanelState = ReturnType<typeof usePrPanel>;
