/** The pure parts of `/api/gh-task-prs`, on the cases and literals of `task_prs_tests` (commands/gh.rs). */
import { describe, expect, it } from "vitest";

// @ts-expect-error — plain .mjs module, no type declarations
import { devParseTaskPrs, devTaskPrsQuery } from "../../dev-gh-task-prs.mjs";

const ANSWER = `{"data":{"repository":{
  "a0":{"nodes":[
    {"number":12,"title":"Fix","state":"OPEN","isDraft":true,"url":"u12","author":{"login":"ann"},
     "createdAt":"c","updatedAt":"d","mergedAt":null,"headRefName":"task/fix","headRefOid":"abc",
     "isCrossRepository":true,"baseRefName":"main","reviewDecision":"REVIEW_REQUIRED",
     "mergeStateStatus":"BLOCKED","autoMergeRequest":{"enabledAt":"e"},
     "reviewRequests":{"nodes":[{"requestedReviewer":{"login":"bob"}},{"requestedReviewer":{}},{"requestedReviewer":null}]},
     "commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"ERROR"}}}]}},
    {"number":9,"title":"Old","state":"MERGED","isDraft":false,"url":"u9","author":null,
     "createdAt":"c","updatedAt":"d","mergedAt":"m","headRefName":"task/fix","headRefOid":"0ld",
     "isCrossRepository":false,"baseRefName":"main","reviewDecision":null,
     "mergeStateStatus":"UNKNOWN","autoMergeRequest":null,"reviewRequests":null,
     "commits":{"nodes":[{"commit":{"statusCheckRollup":null}}]}},
    {"number":"bad"}
  ]},
  "a1":{"nodes":[]}
}}}`;

describe("dev-gh-task-prs", () => {
  it("reads open and merged rows and skips a malformed one", () => {
    const prs = devParseTaskPrs(ANSWER, 2);
    expect(prs).toHaveLength(2);
    expect(prs[0]).toMatchObject({
      number: 12, state: "OPEN", author: "ann", draft: true, branch: "task/fix", base: "main", review_requested: ["bob"],
      review_decision: "REVIEW_REQUIRED", merge_state_status: "BLOCKED", checks_rollup: "FAILURE", crossRepo: true,
      head_ref_oid: "abc", merged_at: null, autoMerge: { armed: true },
    });
    expect(prs[1]).toMatchObject({
      number: 9, state: "MERGED", author: "", checks_rollup: "", review_requested: [], merged_at: "m", autoMerge: { armed: false },
    });
  });

  it("an answer missing a branch or the repository is an error", () => {
    expect(() => devParseTaskPrs(ANSWER, 3)).toThrow("a branch is missing");
    expect(() => devParseTaskPrs('{"data":{"repository":null}}', 1)).toThrow();
    expect(() => devParseTaskPrs("", 1)).toThrow();
  });

  it("rollup states", () => {
    const rollup = (state: string) => devParseTaskPrs(ANSWER.replace('"ERROR"', `"${state}"`), 1)[0].checks_rollup;
    expect(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED", "NEW"].map(rollup)).toEqual(
      ["SUCCESS", "FAILURE", "FAILURE", "PENDING", "PENDING", ""],
    );
  });

  it("the query names each branch by its variable", () => {
    const query = devTaskPrsQuery(11);
    expect(query.startsWith("query($o:String!,$r:String!,$b0:String!,")).toBe(true);
    expect(query).toContain(" a1:pullRequests(headRefName:$b1,");
    expect(query).toContain(" a10:pullRequests(headRefName:$b10,");
  });
});
