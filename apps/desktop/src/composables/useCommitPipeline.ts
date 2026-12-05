/**
 * useCommitPipeline.ts
 *
 * v4 — the commit gates (secrets scanner, then the Commit Review decision)
 * that sit between a "Commit" click and the actual commit. Extracted from
 * App.vue so a second host (the workspace's Files mode) runs the exact same
 * code; the host supplies the commit itself and its own error/toast surface.
 */
import { ref, computed, watch, type Ref, type ComputedRef } from "vue";
import { useSecretsScanner, type UseSecretsScannerResult } from "./useSecretsScanner";
import { useCommitReview, type CommitReviewResult } from "./useCommitReview";
import {
  buildReviewTrailer,
  resolveCommitReviewGate,
  effectiveReviewDecision,
  appendReviewTrailer,
  type ReviewDecision,
} from "./commitReviewState";
import type { AppSettings } from "./useSettings";
import type { LocaleKey } from "../locales";

export interface CommitPipelineOptions {
  cwd: () => string | null;
  stagedCount: () => number;
  /** Runs the commit with the final trailer block; true when a commit was made. */
  commit: (cwd: string, trailers: string) => Promise<boolean>;
  confirm: (o: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;
  /** A message for the host's error surface (App: repoError; workspace: pushLog). */
  onError: (msg: string) => void;
  /** Shown after a review that ran clean (App: the existing toast). */
  onReviewClean: () => void;
  settings: Ref<AppSettings>;
  locale: Ref<string>;
  /** The app's typed `t` (a plain `(key: string, …)` signature would not
   *  accept it: its key parameter is the locale key union). */
  t: (key: LocaleKey, ...args: Array<string | number>) => string;
  secretsScanner?: UseSecretsScannerResult;
  commitReview?: CommitReviewResult;
}

/** Differs from the plan's interface by one member: `proceed` is not
 *  returned. No host calls it (both go through `request`), and every
 *  returned member costs its unmangled name in the main bundle. */
export interface CommitPipeline {
  secretsScanner: UseSecretsScannerResult;
  commitReview: CommitReviewResult;
  decision: Ref<ReviewDecision | null>;
  unresolvedRisks: ComputedRef<number>;
  showSecretsModal: Ref<boolean>;
  showReviewModal: Ref<boolean>;
  showDecisionModal: Ref<boolean>;
  /** A commit attempt is between its click (Commit, Vouch, Skip, "Commit
   *  anyway") and its end: the scan, the gate's reads and the commit itself. */
  busy: Ref<boolean>;
  request(trailers: string): Promise<void>;
  reviewStaged(): Promise<boolean>;
  decisionReviewNow(): Promise<void>;
  decisionVouch(): Promise<void>;
  decisionSkip(): Promise<void>;
  decisionCancel(): void;
  secretsCommitAnyway(): void;
  secretsIgnore(patternId: string): Promise<void>;
  /** Call on repo/task switch and on staged-set change (the body of App's watcher). */
  onStagedSetChanged(): void;
  /** Repo switch: forget the decision and cancel an attempt waiting on it (as Cancel does). */
  resetDecision(): void;
}

export function useCommitPipeline(opts: CommitPipelineOptions): CommitPipeline {
  const { settings, locale, t } = opts;
  const secretsScanner = opts.secretsScanner ?? useSecretsScanner();
  const commitReview = opts.commitReview ?? useCommitReview();
  const showSecretsModal = ref(false);
  const showReviewModal = ref(false);
  const showDecisionModal = ref(false);
  const busy = ref(false);
  // Attempts can overlap (a decision clicked while a scan still runs): busy
  // until the last one settles.
  let inFlight = 0;
  async function tracked<T>(p: () => Promise<T>): Promise<T> {
    inFlight++;
    busy.value = true;
    try {
      return await p();
    } finally {
      busy.value = --inFlight > 0;
    }
  }
  // The Review/Vouch/Skip decision recorded for the CURRENT commit cycle.
  // Reset on repo switch and after a successful commit (a new commit starts
  // a new cycle).
  const decision = ref<ReviewDecision | null>(null);
  /** Trailers of the last commit attempt — reused by the findings modal's
   *  "Commit anyway" so it doesn't need its own copy of the host's
   *  Signed-off-by trailer logic. */
  let lastAttemptedTrailers = "";
  /** Trailers and repo captured when the decision modal opens — re-applied
   *  once the user picks Vouch/Skip (Review now leaves the commit un-issued).
   *  The repo is kept so the commit lands where it was asked for, even if the
   *  host's active repo changed while the modal was open. */
  let pending: { cwd: string; trailers: string } = { cwd: "", trailers: "" };

  const cwdNow = () => opts.cwd() ?? "";

  // The count of LIVE, undismissed risk-severity findings. Shared by the
  // gate and the decision modal's `riskCount` so both read the same number.
  const unresolvedRisks = computed(
    () => commitReview.findings.value.filter((f) => f.severity === "risk").length,
  );

  // A failed review must never fail silently: hand it to the host's error
  // surface.
  watch(commitReview.lastError, (val) => {
    if (val) opts.onError(val);
  });

  /**
   * Intercepts the commit when the secrets scanner has active findings: a
   * non-blocking confirm (never a hard stop) before `proceed`. The findings
   * modal's "Commit anyway" funnels into the same post-secrets-gate path, so
   * the Commit Review decision gate applies either way.
   */
  function request(trailers: string) {
    return tracked(() => requestIn(trailers));
  }

  async function requestIn(trailers: string) {
    lastAttemptedTrailers = trailers;
    // Rescan the staged diff right now rather than trusting the last
    // poll-driven scan(): editing and restaging an already-staged file
    // (staged count and fingerprint unchanged) never re-triggers scan(), so
    // a secret introduced that way would otherwise never be caught. Session
    // dismissals survive: scanNow never touches dismissedKeys.
    await secretsScanner.scanNow(cwdNow(), settings.value);
    if (secretsScanner.activeFindings.value.length > 0) {
      const confirmed = await opts.confirm({
        danger: true,
        title: t("secrets.confirmTitle"),
        message: t("secrets.confirmMessage", secretsScanner.activeFindings.value.length),
        confirmLabel: t("secrets.commitAnyway"),
      });
      if (!confirmed) return;
    }
    await proceed(trailers);
  }

  function proceed(trailers: string) {
    return proceedIn(cwdNow(), trailers);
  }

  /**
   * The single place that assembles the final trailer block and commits,
   * after any secrets gate has been cleared. `resolveCommitReviewGate` /
   * `effectiveReviewDecision` (pure, tested in `commitReviewState.test.ts`)
   * decide whether the decision modal opens first — never a hard stop;
   * cancelling it cancels the commit (decision D8), it never records
   * "skipped".
   *
   * The review trailer is appended HERE: the host's trailers are built
   * before this runs, so recomputing the review trailer for the CURRENT
   * decision on every call (including the second pass after a decision) is
   * the only correct ordering.
   *
   * `reconcileIterationsForHead` is awaited FIRST, before the gate reads
   * `iterations`: a commit made outside the app since the last review (an
   * amend, a terminal commit) must reset that count to 0, not let the gate
   * skip the modal and write `GitWand-Review: ran` for a review that never
   * happened against what is about to be committed.
   *
   * `computeCurrentCoverage` is awaited right before `buildReviewTrailer`,
   * against the FULL current staged diff: a restage of an already-reviewed
   * file doesn't change the staged count (so the snapshot goes stale), and a
   * review truncated by the file/byte cap only recorded the subset it saw.
   */
  async function proceedIn(cwd: string, trailers: string) {
    await commitReview.reconcileIterationsForHead(cwd);

    // `effectiveEnabled` resolves .gitwandrc's commitReview.enabled override
    // against the raw app setting, so a repo-level opt-out is honoured.
    const gate = resolveCommitReviewGate({
      enabled: commitReview.effectiveEnabled.value,
      staged: opts.stagedCount(),
      decision: decision.value,
      iterations: commitReview.iterations.value,
      // A live, undismissed risk-level finding always earns one explicit
      // decision, even when a review already ran this cycle.
      unresolvedRiskCount: unresolvedRisks.value,
    });
    if (gate === "prompt") {
      pending = { cwd, trailers };
      showDecisionModal.value = true;
      return;
    }

    const effective = effectiveReviewDecision(decision.value, commitReview.iterations.value);
    const coverageNow = effective
      ? await commitReview.computeCurrentCoverage(cwd)
      : commitReview.coverage.value;
    const reviewTrailerLine = effective
      ? buildReviewTrailer(effective, commitReview.iterations.value, coverageNow)
      : "";
    const fullTrailers = appendReviewTrailer(trailers, reviewTrailerLine);

    // A new commit starts a new review cycle; a failed one keeps the state.
    if (await opts.commit(cwd, fullTrailers)) {
      commitReview.clearReviewState(cwd);
      decision.value = null;
    }
  }

  /** "Review staged changes": a run that completed with no error and zero
   *  findings gets a clean-pass confirmation — otherwise a clean review is
   *  indistinguishable from "didn't run" or "failed". A failed run reaches
   *  the host through the `lastError` watcher. Returns whether the run was
   *  attempted. */
  async function reviewStaged(): Promise<boolean> {
    const ran = await commitReview.run(cwdNow(), locale.value);
    if (ran && !commitReview.lastError.value && commitReview.findings.value.length === 0) {
      opts.onReviewClean();
    }
    return ran;
  }

  /**
   * "Review now" in the decision modal: runs the pass and leaves the commit
   * un-issued, so the user looks at findings and commits again; the gate then
   * sees `iterations > 0` and proceeds. Reuses `reviewStaged`'s branching.
   * The one case the `lastError` watcher can't cover is "never attempted"
   * (`ran === false`), which here can only mean no AI provider.
   */
  async function decisionReviewNow() {
    showDecisionModal.value = false;
    const ran = await reviewStaged();
    if (!ran) {
      opts.onError(t("errors.noAiProviderShort"));
      return;
    }
    if (!commitReview.lastError.value) showReviewModal.value = true;
  }

  async function decide(d: ReviewDecision) {
    // The attempt this modal was opened for is gone (a repo/task switch
    // cancelled it, `resetDecision`): a decision clicked anyway must not be
    // recorded, or the next commit would carry it unasked (D8).
    if (!pending.cwd) {
      showDecisionModal.value = false;
      return;
    }
    decision.value = d;
    showDecisionModal.value = false;
    await tracked(() => proceedIn(pending.cwd, pending.trailers));
  }

  /** Decision D8 — cancelling cancels the commit outright. It must NEVER
   *  record "skipped": that only comes from an explicit click on Skip. */
  function decisionCancel() {
    showDecisionModal.value = false;
    pending = { cwd: "", trailers: "" };
  }

  /**
   * Ignoring a pattern writes every file it currently appears in to
   * `.gitwandrc` `secrets.ignore[]` — that suppresses ALL patterns in those
   * files, permanently. Always confirm with the true scope spelled out.
   */
  async function secretsIgnore(patternId: string) {
    const cwd = opts.cwd();
    if (!cwd) return;
    const files = secretsScanner.filesForPattern(patternId);
    if (files.length === 0) return;

    const confirmed = await opts.confirm({
      danger: true,
      title: t("secrets.ignoreConfirmTitle"),
      message: t("secrets.ignoreConfirmMessage", files.join(", ")),
      confirmLabel: t("secrets.ignorePattern"),
    });
    if (!confirmed) return;

    await secretsScanner.ignorePattern(cwd, patternId);
    const after = opts.cwd();
    if (after) secretsScanner.scan(after, settings.value);
  }

  function secretsCommitAnyway() {
    showSecretsModal.value = false;
    void tracked(() => proceed(lastAttemptedTrailers));
  }

  function onStagedSetChanged() {
    const cwd = opts.cwd();
    if (cwd) {
      secretsScanner.scan(cwd, settings.value);
    } else {
      secretsScanner.findings.value = [];
    }
    // A staged-set/repo change invalidates the findings on screen (the diff
    // they reviewed no longer exists — D5, no auto-run on a plain staging
    // change). It is also the trigger for the one re-review armed by
    // "Fix with agent" (`armReReview()`); a no-op otherwise.
    commitReview.onStagedSetChanged(cwd ?? "", locale.value, opts.stagedCount());
  }

  return {
    secretsScanner,
    commitReview,
    decision,
    unresolvedRisks,
    showSecretsModal,
    showReviewModal,
    showDecisionModal,
    busy,
    request,
    reviewStaged,
    decisionReviewNow,
    decisionVouch: () => decide("vouched"),
    decisionSkip: () => decide("skipped"),
    decisionCancel,
    secretsCommitAnyway,
    secretsIgnore,
    onStagedSetChanged,
    resetDecision: () => {
      decision.value = null;
      decisionCancel();
    },
  };
}
