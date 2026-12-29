// Dev-server mirror of the pure parts of `gh_task_prs` (commands/gh.rs): the
// query (`task_prs_query`) and its answer (`parse_task_prs`). Same rules; a
// pull request serde would refuse is skipped. Kept in its own module so the
// unit test (`src/__tests__/ghTaskPrs.devserver.test.ts`) imports it without
// the server.

/** `TASK_PRS_CHUNK`. */
export const DEV_TASK_PRS_CHUNK = 50;

/** `TASK_PRS_FIELDS`. */
const FIELDS = "(headRefName:$b,states:[OPEN,MERGED],first:5,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title state isDraft url author{login} createdAt updatedAt mergedAt headRefName headRefOid isCrossRepository baseRefName reviewDecision mergeStateStatus autoMergeRequest{enabledAt} reviewRequests(first:20){nodes{requestedReviewer{... on User{login}}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}";

/** `task_prs_query`: the branches are variables, never in the text. */
export function devTaskPrsQuery(n) {
  const each = (f) => Array.from({ length: n }, (_, i) => f(i)).join("");
  const vars = each((i) => `,$b${i}:String!`);
  const fields = each((i) => ` a${i}:pullRequests${FIELDS.replace("$b", () => `$b${i}`)}`);
  return `query($o:String!,$r:String!${vars}){repository(owner:$o,name:$r){${fields}}}`;
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v) => typeof v === "string";
const absent = (v) => v === undefined || v === null;
const optString = (v) => absent(v) || isString(v);
const optLogin = (v) => absent(v) || (isObject(v) && optString(v.login));
const nodes = (v, ok) => isObject(v) && Array.isArray(v.nodes) && v.nodes.every((n) => isObject(n) && ok(n));

/** What `TaskPrRaw` accepts. */
function isTaskPr(v) {
  return (
    isObject(v) &&
    Number.isInteger(v.number) &&
    [v.title, v.state, v.url, v.createdAt, v.updatedAt, v.headRefName, v.headRefOid, v.baseRefName].every(isString) &&
    typeof v.isDraft === "boolean" &&
    typeof v.isCrossRepository === "boolean" &&
    [v.mergedAt, v.reviewDecision, v.mergeStateStatus].every(optString) &&
    optLogin(v.author) &&
    (absent(v.reviewRequests) || nodes(v.reviewRequests, (n) => optLogin(n.requestedReviewer))) &&
    nodes(v.commits, ({ commit }) => isObject(commit) && (absent(commit.statusCheckRollup) || isString(commit.statusCheckRollup.state)))
  );
}

const ROLLUP = { SUCCESS: "SUCCESS", FAILURE: "FAILURE", ERROR: "FAILURE", PENDING: "PENDING", EXPECTED: "PENDING" };

function toTaskPr(v) {
  return {
    number: v.number,
    title: v.title,
    state: v.state,
    author: v.author?.login ?? "",
    branch: v.headRefName,
    base: v.baseRefName,
    draft: v.isDraft,
    created_at: v.createdAt,
    updated_at: v.updatedAt,
    url: v.url,
    additions: 0,
    deletions: 0,
    labels: [],
    assignees: [],
    review_requested: (v.reviewRequests?.nodes ?? []).map((n) => n.requestedReviewer?.login).filter(isString),
    review_decision: v.reviewDecision ?? "",
    merge_state_status: v.mergeStateStatus ?? "",
    checks_rollup: ROLLUP[v.commits.nodes[0]?.commit.statusCheckRollup?.state] ?? "",
    comment_count: 0,
    autoMerge: { armed: !absent(v.autoMergeRequest), available: true, reason: null },
    crossRepo: v.isCrossRepository,
    head_ref_oid: v.headRefOid,
    merged_at: v.mergedAt ?? null,
  };
}

/** `parse_task_prs`: the pull requests of `n` aliases, in their order. An
 *  answer without the repository or an alias is an error, never "none". */
export function devParseTaskPrs(json, n) {
  const what = "Failed to parse the pull requests of the branches";
  let v;
  try {
    v = JSON.parse(json.trim());
  } catch (e) {
    throw new Error(`${what}: ${e.message}`);
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const found = v?.data?.repository?.[`a${i}`]?.nodes;
    if (!Array.isArray(found)) throw new Error(`${what}: a branch is missing`);
    out.push(...found.filter(isTaskPr).map(toTaskPr));
  }
  return out;
}
