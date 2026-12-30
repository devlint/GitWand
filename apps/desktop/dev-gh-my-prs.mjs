// Dev-server mirror of the pure parts of `gh_my_prs` (commands/gh.rs):
// `parse_gh_search_prs`, `hits_by_repo`, the empty `MyPrsRepo`, and
// `parse_gh_pr_json` with `gh_pr_raw_to_pr` and `rollup_status_checks`
// (git/parse.rs) for the full rows. Same rules; a row serde would refuse is
// skipped. Kept in its own module so the unit test
// (`src/__tests__/ghMyPrs.devserver.test.ts`) imports it without the server.

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v) => typeof v === "string";
/** An `Option<String>` serde field: a string, null or absent. */
const optString = (v) => v === undefined || v === null || isString(v);
/** A defaulted `Vec` serde field: absent, or an array (null is refused). */
const list = (v, ok) => v === undefined || (Array.isArray(v) && v.every(ok));
const logins = (v) => (v ?? []).map((x) => x.login).filter(isString);
const hasLogin = (v) => isObject(v) && optString(v.login);

/** The fields `GhSearchRaw` and `GhPrRaw` share. */
function isPrBase(v) {
  return (
    isObject(v) &&
    Number.isInteger(v.number) &&
    [v.title, v.state, v.url, v.createdAt, v.updatedAt].every(isString) &&
    typeof v.isDraft === "boolean" &&
    (v.author === undefined || v.author === null || hasLogin(v.author)) &&
    list(v.labels, (l) => isObject(l) && isString(l.name)) &&
    list(v.assignees, hasLogin)
  );
}

function prArray(json, what) {
  const trimmed = json.trim();
  if (!trimmed) return [];
  let v;
  try {
    v = JSON.parse(trimmed);
  } catch (e) {
    throw new Error(`Failed to parse ${what} output: ${e.message}`);
  }
  if (!Array.isArray(v)) throw new Error(`Failed to parse ${what} output: not a list`);
  return v;
}

/** A `PullRequest` in the shape `/api/gh-list-prs` returns. */
function toPr(v, more) {
  return {
    number: v.number,
    title: v.title,
    state: v.state,
    author: v.author?.login ?? "",
    branch: "",
    base: "",
    draft: v.isDraft,
    created_at: v.createdAt,
    updated_at: v.updatedAt,
    url: v.url,
    additions: 0,
    deletions: 0,
    labels: (v.labels ?? []).map((l) => l.name),
    assignees: logins(v.assignees),
    review_requested: [],
    review_decision: "",
    merge_state_status: "",
    checks_rollup: "",
    comment_count: 0,
    autoMerge: { armed: false, available: false, reason: null },
    crossRepo: false,
    ...more,
  };
}

/** The hits of one `gh search prs --json`: `{ nwo, pr }`, `pr` a light row. */
export function devParseGhSearchPrs(json) {
  return prArray(json, "gh search prs")
    .filter((v) => isPrBase(v) && isString(v.repository?.nameWithOwner))
    // `gh pr list` gives the state upper-cased, `gh search` does not.
    .map((v) => ({ nwo: v.repository.nameWithOwner, pr: toPr(v, { state: v.state.toUpperCase() }) }));
}

/** Hits of one host, matched to its `[cwd, nwo]` repos by nwo (ASCII
 *  case-insensitive); a repo without a hit has no entry. */
export function devHitsByRepo(repos, hits) {
  const lower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const byRepo = new Map();
  for (const [cwd, nwo] of repos) {
    const rows = hits.filter((h) => lower(h.nwo) === lower(nwo)).map((h) => h.pr);
    if (rows.length) byRepo.set(cwd, rows);
  }
  return byRepo;
}

/** An empty `MyPrsRepo` row. */
export function devMyPrsRow(repoPath) {
  return { repoPath, authored: [], reviewRequested: [], assigned: [], detailed: false, error: null };
}

/** `rollup_status_checks`: "FAILURE", "PENDING", "SUCCESS", or "" without checks. */
function rollup(checks) {
  if (!checks.length) return "";
  let pending = false;
  for (const c of checks) {
    const outcome = (c.conclusion ?? c.state ?? "").toUpperCase();
    if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(outcome)) {
      return "FAILURE";
    }
    if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(outcome)) pending = true;
    if (isString(c.status) && c.status.toUpperCase() !== "COMPLETED" && !isString(c.conclusion)) pending = true;
  }
  return pending ? "PENDING" : "SUCCESS";
}

/** The full rows of one `gh pr list --json`. */
export function devParseGhPrList(json) {
  const count = (v) => v === undefined || Number.isInteger(v);
  return prArray(json, "gh pr list")
    .filter(
      (v) =>
        isPrBase(v) &&
        isString(v.headRefName) &&
        isString(v.baseRefName) &&
        count(v.additions) &&
        count(v.deletions) &&
        list(v.reviewRequests, hasLogin) &&
        optString(v.reviewDecision) &&
        optString(v.mergeStateStatus) &&
        list(v.statusCheckRollup, (c) => isObject(c) && [c.conclusion, c.state, c.status].every(optString)) &&
        list(v.comments, () => true) &&
        (v.isCrossRepository === undefined || typeof v.isCrossRepository === "boolean"),
    )
    .map((v) =>
      toPr(v, {
        branch: v.headRefName,
        base: v.baseRefName,
        additions: v.additions ?? 0,
        deletions: v.deletions ?? 0,
        review_requested: logins(v.reviewRequests),
        review_decision: v.reviewDecision ?? "",
        merge_state_status: v.mergeStateStatus ?? "",
        checks_rollup: rollup(v.statusCheckRollup ?? []),
        comment_count: (v.comments ?? []).length,
        autoMerge: { armed: (v.autoMergeRequest ?? null) !== null, available: true, reason: null },
        crossRepo: v.isCrossRepository ?? false,
      }),
    );
}
