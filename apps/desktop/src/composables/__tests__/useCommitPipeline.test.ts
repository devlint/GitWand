/**
 * v4 (Files-mode commit) — `useCommitPipeline`: the secrets gate and the
 * Commit Review decision gate, extracted from App.vue so a second host (the
 * workspace) runs the exact same code. The scanner and the review engine are
 * faked; the pure gate helpers (`resolveCommitReviewGate`,
 * `buildReviewTrailer`, …) run for real.
 */
import { describe, it, expect, vi } from "vitest";
import { ref, computed, nextTick } from "vue";
import { useCommitPipeline, type CommitPipelineOptions } from "../useCommitPipeline";
import type { UseSecretsScannerResult } from "../useSecretsScanner";
import type { CommitReviewResult } from "../useCommitReview";
import type { ReviewFinding } from "../usePrPreReview";
import type { SecretFinding } from "../../utils/backend";
import type { AppSettings } from "../useSettings";

function fakeScanner(initial: SecretFinding[] = []) {
  const findings = ref<SecretFinding[]>(initial);
  const scanner = {
    findings,
    scanning: ref(false),
    activeFindings: computed(() => findings.value),
    scan: vi.fn(),
    scanNow: vi.fn(async () => {}),
    ignorePattern: vi.fn(async () => {}),
    filesForPattern: vi.fn(() => ["a.env"]),
    dismiss: vi.fn(),
    findingKey: vi.fn(() => ""),
    resolveConfig: vi.fn(),
  };
  return scanner;
}

function fakeReview(opts: { enabled?: boolean; iterations?: number } = {}) {
  const findings = ref<ReviewFinding[]>([]);
  const review = {
    findings,
    lastError: ref<string | null>(null),
    effectiveEnabled: computed(() => opts.enabled ?? false),
    iterations: ref(opts.iterations ?? 0),
    coverage: ref(0),
    run: vi.fn(async () => true),
    reconcileIterationsForHead: vi.fn(async () => {}),
    computeCurrentCoverage: vi.fn(async () => 100),
    clearReviewState: vi.fn(),
    onStagedSetChanged: vi.fn(),
  };
  return review;
}

function setup(o: {
  scanner?: ReturnType<typeof fakeScanner>;
  review?: ReturnType<typeof fakeReview>;
  confirm?: boolean;
  commitResult?: boolean;
  staged?: number;
} = {}) {
  const scanner = o.scanner ?? fakeScanner();
  const review = o.review ?? fakeReview();
  const cwd = ref<string | null>("/repo/a");
  const commit = vi.fn(async (_cwd: string, _trailers: string) => o.commitResult ?? true);
  const confirm = vi.fn(async () => o.confirm ?? true);
  const onError = vi.fn();
  const onReviewClean = vi.fn();
  const opts: CommitPipelineOptions = {
    cwd: () => cwd.value,
    stagedCount: () => o.staged ?? 1,
    commit,
    confirm,
    onError,
    onReviewClean,
    settings: ref({} as AppSettings),
    locale: ref("en"),
    t: (key: string) => key,
    secretsScanner: scanner as unknown as UseSecretsScannerResult,
    commitReview: review as unknown as CommitReviewResult,
  };
  const pipeline = useCommitPipeline(opts);
  return { pipeline, scanner, review, cwd, commit, confirm, onError, onReviewClean };
}

const secret = { file: "a.env", line: 1, patternId: "aws" } as unknown as SecretFinding;

describe("useCommitPipeline", () => {
  it("commits once with the trailers unchanged when there is nothing to gate", async () => {
    const { pipeline, commit } = setup();
    await pipeline.request("Signed-off-by: A <a@b>");
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith("/repo/a", "Signed-off-by: A <a@b>");
  });

  it("asks before committing over an active secret finding", async () => {
    const refused = setup({ scanner: fakeScanner([secret]), confirm: false });
    await refused.pipeline.request("");
    expect(refused.confirm).toHaveBeenCalledTimes(1);
    expect(refused.commit).not.toHaveBeenCalled();

    const accepted = setup({ scanner: fakeScanner([secret]), confirm: true });
    await accepted.pipeline.request("");
    expect(accepted.commit).toHaveBeenCalledTimes(1);
  });

  it("awaits scanNow before reading the findings", async () => {
    const scanner = fakeScanner();
    scanner.scanNow.mockImplementation(async () => {
      scanner.findings.value = [secret];
    });
    const { pipeline, confirm, commit } = setup({ scanner, confirm: false });
    await pipeline.request("");
    expect(scanner.scanNow).toHaveBeenCalledWith("/repo/a", expect.anything());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it("opens the decision modal, then commits a vouched trailer", async () => {
    const { pipeline, commit } = setup({ review: fakeReview({ enabled: true }) });
    await pipeline.request("");
    expect(pipeline.showDecisionModal.value).toBe(true);
    expect(commit).not.toHaveBeenCalled();

    await pipeline.decisionVouch();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][1]).toContain("GitWand-Review: vouched");
    expect(pipeline.showDecisionModal.value).toBe(false);
    expect(pipeline.decision.value).toBeNull();
  });

  it("records a skipped trailer on Skip", async () => {
    const { pipeline, commit } = setup({ review: fakeReview({ enabled: true }) });
    await pipeline.request("");
    await pipeline.decisionSkip();
    expect(commit.mock.calls[0][1]).toContain("GitWand-Review: skipped");
  });

  it("cancels the commit without recording a decision", async () => {
    const { pipeline, commit } = setup({ review: fakeReview({ enabled: true }) });
    await pipeline.request("");
    pipeline.decisionCancel();
    expect(pipeline.showDecisionModal.value).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(pipeline.decision.value).toBeNull();
  });

  it("reports a missing AI provider when Review now cannot run", async () => {
    const review = fakeReview({ enabled: true });
    review.run.mockResolvedValue(false);
    const { pipeline, commit, onError } = setup({ review });
    await pipeline.request("");
    await pipeline.decisionReviewNow();
    expect(onError).toHaveBeenCalledWith("errors.noAiProviderShort");
    expect(commit).not.toHaveBeenCalled();
    expect(pipeline.showReviewModal.value).toBe(false);
  });

  it("commits the cwd captured when the decision was asked", async () => {
    const { pipeline, commit, cwd, review } = setup({ review: fakeReview({ enabled: true }) });
    await pipeline.request("");
    cwd.value = "/repo/b";
    await pipeline.decisionVouch();
    expect(commit).toHaveBeenCalledWith("/repo/a", expect.any(String));
    expect(review.clearReviewState).toHaveBeenCalledWith("/repo/a");
  });

  it("keeps the review state when commit() returns false", async () => {
    const { pipeline, review } = setup({ review: fakeReview({ enabled: true }), commitResult: false });
    await pipeline.request("");
    await pipeline.decisionVouch();
    expect(review.clearReviewState).not.toHaveBeenCalled();
    expect(pipeline.decision.value).toBe("vouched");
  });

  it("a repo switch cancels an attempt waiting on its decision: nothing recorded for the next repo", async () => {
    const { pipeline, commit, cwd } = setup({ review: fakeReview({ enabled: true }) });
    await pipeline.request("");
    expect(pipeline.showDecisionModal.value).toBe(true);
    cwd.value = "/repo/b";
    pipeline.resetDecision();
    expect(pipeline.showDecisionModal.value).toBe(false);
    // A Vouch that still lands (the click raced the switch) records nothing.
    await pipeline.decisionVouch();
    expect(commit).not.toHaveBeenCalled();
    expect(pipeline.decision.value).toBeNull();
    // The next commit in the new repo asks again, and commits there.
    await pipeline.request("");
    expect(pipeline.showDecisionModal.value).toBe(true);
    await pipeline.decisionSkip();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toBe("/repo/b");
    expect(commit.mock.calls[0][1]).toContain("GitWand-Review: skipped");
  });

  it("clears the review state once after a successful commit", async () => {
    const { pipeline, review } = setup();
    await pipeline.request("");
    expect(review.clearReviewState).toHaveBeenCalledTimes(1);
    expect(review.clearReviewState).toHaveBeenCalledWith("/repo/a");
  });

  it("Commit anyway closes the modal and proceeds with the last attempted trailers", async () => {
    const { pipeline, commit } = setup({ scanner: fakeScanner([secret]), confirm: false });
    await pipeline.request("Signed-off-by: A <a@b>");
    expect(commit).not.toHaveBeenCalled();
    pipeline.showSecretsModal.value = true;
    pipeline.secretsCommitAnyway();
    expect(pipeline.showSecretsModal.value).toBe(false);
    await vi.waitFor(() => expect(commit).toHaveBeenCalledWith("/repo/a", "Signed-off-by: A <a@b>"));
  });

  it("ignores a pattern only once the scope is confirmed, then rescans", async () => {
    const refused = setup({ confirm: false });
    await refused.pipeline.secretsIgnore("aws");
    expect(refused.confirm).toHaveBeenCalledTimes(1);
    expect(refused.scanner.ignorePattern).not.toHaveBeenCalled();
    expect(refused.scanner.scan).not.toHaveBeenCalled();

    const accepted = setup({ confirm: true });
    await accepted.pipeline.secretsIgnore("aws");
    expect(accepted.scanner.ignorePattern).toHaveBeenCalledWith("/repo/a", "aws");
    expect(accepted.scanner.scan).toHaveBeenCalledWith("/repo/a", expect.anything());
    expect(accepted.scanner.ignorePattern.mock.invocationCallOrder[0])
      .toBeLessThan(accepted.scanner.scan.mock.invocationCallOrder[0]);
  });

  it("rescans on a staged-set change, and clears the findings with no repo", () => {
    const { pipeline, scanner, review, cwd } = setup({ scanner: fakeScanner([secret]), staged: 3 });
    pipeline.onStagedSetChanged();
    expect(scanner.scan).toHaveBeenCalledWith("/repo/a", expect.anything());
    expect(review.onStagedSetChanged).toHaveBeenLastCalledWith("/repo/a", "en", 3);

    cwd.value = null;
    pipeline.onStagedSetChanged();
    expect(scanner.findings.value).toEqual([]);
    expect(scanner.scan).toHaveBeenCalledTimes(1);
    expect(review.onStagedSetChanged).toHaveBeenLastCalledWith("", "en", 3);
  });

  it("reports a clean review run, and stays silent when it found something", async () => {
    const clean = setup();
    expect(await clean.pipeline.reviewStaged()).toBe(true);
    expect(clean.onReviewClean).toHaveBeenCalledTimes(1);

    const review = fakeReview();
    review.run.mockImplementation(async () => {
      review.findings.value = [{ id: "f", severity: "nit" } as ReviewFinding];
      return true;
    });
    const found = setup({ review });
    await found.pipeline.reviewStaged();
    expect(found.onReviewClean).not.toHaveBeenCalled();
  });

  it("resetDecision forgets the decision", async () => {
    const { pipeline } = setup({ review: fakeReview({ enabled: true }), commitResult: false });
    await pipeline.request("");
    await pipeline.decisionSkip();
    expect(pipeline.decision.value).toBe("skipped");
    pipeline.resetDecision();
    expect(pipeline.decision.value).toBeNull();
  });

  it("forwards a review error to the host", async () => {
    const { review, onError } = setup();
    review.lastError.value = "boom";
    await nextTick();
    expect(onError).toHaveBeenCalledWith("boom");
  });

  it("is busy from a click until its commit settles, a decision's included", async () => {
    const review = fakeReview({ enabled: true });
    const { pipeline, commit } = setup({ review });
    const asking = pipeline.request("");
    expect(pipeline.busy.value).toBe(true);
    await asking;
    // Waiting on the decision modal is not busy: nothing runs.
    expect(pipeline.showDecisionModal.value).toBe(true);
    expect(pipeline.busy.value).toBe(false);

    let release!: () => void;
    review.reconcileIterationsForHead.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const vouching = pipeline.decisionVouch();
    expect(pipeline.busy.value).toBe(true);
    await nextTick();
    expect(commit).not.toHaveBeenCalled();
    expect(pipeline.busy.value).toBe(true);
    release();
    await vouching;
    expect(commit).toHaveBeenCalledTimes(1);
    expect(pipeline.busy.value).toBe(false);
  });

  it("is busy during the findings modal's Commit anyway", async () => {
    let release!: () => void;
    const { pipeline, review, commit } = setup();
    review.reconcileIterationsForHead.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    pipeline.secretsCommitAnyway();
    expect(pipeline.busy.value).toBe(true);
    release();
    await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    await nextTick();
    expect(pipeline.busy.value).toBe(false);
  });
});

