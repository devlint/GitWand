/**
 * PR-number helpers for the dev-server routes, as pure functions so they are
 * unit-tested (src/__tests__/devPrRepo.devserver.test.ts).
 */

/** A PR number from a request (query string or JSON body), or null unless it
 *  is a positive integer: an empty or malformed value must not resolve as PR
 *  #0 or #NaN. */
export function devPrNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Mirror of `github_api::rest_pr_task_start`: where a v4 task on PR `number`
 * works, as the `source` `worktree_create` records. A head branch of `origin`
 * itself is "work on origin/<branch>" (tracked: a push goes to the PR);
 * anything else (a fork, or the parent's PR when origin is a fork) is fetched
 * by `pull/<n>/head` into the local `pr-<n>` through `prepare(fetchTarget,
 * number)`, with no upstream.
 */
export function devPrTaskSource({ origin, prRepo, headRef, headRepo, number, prepare }) {
  const same = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
  if (headRef && same(prRepo, origin) && same(headRepo, prRepo)) {
    return { kind: "pr", ref: `origin/${headRef}`, number, fork: false };
  }
  const target = same(prRepo, origin) ? "origin" : `https://github.com/${prRepo}.git`;
  return { kind: "pr", ref: prepare(target, number), number, fork: true };
}
