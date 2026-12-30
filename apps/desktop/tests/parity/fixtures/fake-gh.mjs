#!/usr/bin/env node
/**
 * Stand-in `gh` for gh-my-prs and gh-task-prs parity. Appends its argv to $FAKE_GH_ARGV.
 *  - $FAKE_GH_FAIL: comma-separated calls that exit 1 — `search-review`,
 *    `search-assigned`, `list-authored`, `list-review`, `list-assigned`, `graphql`;
 *  - $FAKE_GH_NO_REVIEW=1: the review-requested search has no hit.
 * A call with the wrong GH_HOST / GH_REPO is unexpected, like a wrong argv.
 */
import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_GH_ARGV, `${JSON.stringify(argv)}\n`);

const answer = (value) => {
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
};
const unexpected = () => {
  process.stderr.write("unexpected");
  process.exit(1);
};
const failIf = (name) => {
  if ((process.env.FAKE_GH_FAIL ?? "").split(",").includes(name)) {
    process.stderr.write(`boom ${name}`);
    process.exit(1);
  }
};

const hit = (number, nwo) => ({
  number, title: `PR ${number}`, state: "open", author: { login: "bob" },
  url: `https://github.com/${nwo}/pull/${number}`,
  createdAt: "2026-12-19T09:00:00Z", updatedAt: "2026-12-20T09:00:00Z",
  isDraft: false, labels: [], assignees: [], repository: { nameWithOwner: nwo },
});
const heavy = (number, headRefName, more) => ({
  number, title: `PR ${number}`, state: "OPEN", author: { login: "bob" }, headRefName, baseRefName: "main",
  isDraft: false, createdAt: "2026-12-19T09:00:00Z", updatedAt: "2026-12-20T09:00:00Z",
  url: `https://github.com/acme/widgets/pull/${number}`, labels: [], assignees: [], reviewRequests: [],
  reviewDecision: "", mergeStateStatus: "CLEAN", statusCheckRollup: [], autoMergeRequest: null,
  isCrossRepository: false, ...more,
});

if (process.env.GH_HOST !== "github.com") unexpected();
const [a, b] = argv;
if (a === "api" && b === "graphql") {
  const fields = argv.filter((_, i) => argv[i - 1] === "-f").map((f) => [f.slice(0, f.indexOf("=")), f.slice(f.indexOf("=") + 1)]);
  const { o, r, query, ...branches } = Object.fromEntries(fields);
  if (o !== "acme" || r !== "widgets" || !query?.startsWith("query(")) unexpected();
  failIf("graphql");
  const node = (number, state, more) => ({
    number, title: `PR ${number}`, state, isDraft: false, url: `https://github.com/acme/widgets/pull/${number}`,
    author: { login: "bot" }, createdAt: "2026-12-19T09:00:00Z", updatedAt: "2026-12-20T09:00:00Z", mergedAt: null,
    headRefName: "task/fix", headRefOid: "abc", isCrossRepository: false, baseRefName: "main", reviewDecision: null,
    mergeStateStatus: "CLEAN", autoMergeRequest: null, reviewRequests: { nodes: [{ requestedReviewer: { login: "ann" } }, { requestedReviewer: {} }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] }, ...more,
  });
  const repository = Object.fromEntries(Object.entries(branches).map(([key, branch]) => [`a${key.slice(1)}`, {
    nodes: branch === "task/fix"
      ? [node(12, "OPEN", { isCrossRepository: true, autoMergeRequest: { enabledAt: "e" } }), node(9, "MERGED", { author: null, mergedAt: "2026-12-20T09:00:00Z", commits: { nodes: [] } }), { number: "bad" }]
      : branch === "last" ? [node(60, "OPEN", { headRefName: "last" })] : [],
  }]));
  answer({ data: { repository } });
}
if (a === "repo" && b === "view") answer({ isFork: false, parent: null });
if (a === "search" && b === "prs") {
  if (argv.includes("--review-requested")) {
    failIf("search-review");
    answer(process.env.FAKE_GH_NO_REVIEW ? [] : [hit(812, "acme/widgets"), hit(5, "other/x")]);
  }
  if (argv.includes("--assignee")) {
    failIf("search-assigned");
    answer([]);
  }
}
if (a === "pr" && b === "list" && process.env.GH_REPO === "acme/widgets") {
  if (argv.includes("--author")) {
    failIf("list-authored");
    answer([heavy(12, "task/fix", {
      statusCheckRollup: [{ conclusion: "FAILURE", status: "COMPLETED" }],
      reviewDecision: "CHANGES_REQUESTED",
    })]);
  }
  if (argv.includes("review-requested:@me")) {
    failIf("list-review");
    answer([heavy(812, "feature/colleague")]);
  }
  if (argv.includes("--assignee")) failIf("list-assigned");
}
unexpected();
