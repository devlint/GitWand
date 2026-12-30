/** The pure parts of `/api/gh-my-prs`, on the cases and literals of `my_prs_tests` (commands/gh.rs). */
import { describe, expect, it } from "vitest";

// @ts-expect-error — plain .mjs module, no type declarations
import { devHitsByRepo, devMyPrsRow, devParseGhPrList, devParseGhSearchPrs } from "../../dev-gh-my-prs.mjs";

const HITS = `[
  {"number":1,"title":"One","state":"open","author":{"login":"bob"},
   "url":"https://github.com/acme/widgets/pull/1",
   "createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-02T00:00:00Z",
   "isDraft":false,"labels":[{"name":"bug"}],"assignees":[{"login":"ann"}],
   "repository":{"name":"widgets","nameWithOwner":"acme/widgets"}},
  {"number":2,"title":"Two","state":"open","author":{"login":"bob"},
   "url":"https://github.com/Acme/Gadgets/pull/2",
   "createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-02T00:00:00Z",
   "isDraft":true,"labels":[],"assignees":[],
   "repository":{"name":"Gadgets","nameWithOwner":"Acme/Gadgets"}}
]`;

const hit = (nwo: string, number: number) =>
  devParseGhSearchPrs(
    `[{"number":${number},"title":"T","state":"open","url":"u",
       "createdAt":"c","updatedAt":"u","isDraft":false,
       "repository":{"nameWithOwner":"${nwo}"}}]`,
  )[0]!;

describe("dev-gh-my-prs", () => {
  it("reads the repository and the light fields of a search hit", () => {
    const hits = devParseGhSearchPrs(HITS);
    expect(hits).toHaveLength(2);
    expect(hits[0]!.nwo).toBe("acme/widgets");
    expect(hits[1]!.nwo).toBe("Acme/Gadgets");
    expect(hits[0]!.pr).toMatchObject({
      number: 1,
      state: "OPEN",
      author: "bob",
      branch: "",
      base: "",
      checks_rollup: "",
      labels: ["bug"],
      assignees: ["ann"],
      draft: false,
      autoMerge: { armed: false, available: false, reason: null },
      crossRepo: false,
    });
    expect(hits[1]!.pr.draft).toBe(true);
  });

  it("skips a hit without a repository", () => {
    const hits = devParseGhSearchPrs(`[
      {"number":1,"title":"a","state":"open","url":"u","createdAt":"c",
       "updatedAt":"u","isDraft":false},
      {"number":2,"title":"b","state":"open","url":"u","createdAt":"c",
       "updatedAt":"u","isDraft":false,
       "repository":{"nameWithOwner":"acme/widgets"}}
    ]`);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.pr.number).toBe(2);
  });

  it("accepts an empty answer", () => {
    expect(devParseGhSearchPrs("[]")).toEqual([]);
    expect(devParseGhSearchPrs("")).toEqual([]);
  });

  it("matches hits to the base repo case-insensitively", () => {
    const byRepo = devHitsByRepo(
      [["/a", "acme/widgets"], ["/b", "acme/gadgets"]],
      [hit("ACME/Widgets", 1), hit("other/x", 2)],
    );
    expect(byRepo.size).toBe(1);
    expect(byRepo.get("/a")!.map((pr: { number: number }) => pr.number)).toEqual([1]);
  });

  it("gives a hit to both tabs of one repo", () => {
    const byRepo = devHitsByRepo(
      [["/a", "acme/widgets"], ["/a-wt", "acme/widgets"]],
      [hit("acme/widgets", 7)],
    );
    expect(byRepo.get("/a")![0]!.number).toBe(7);
    expect(byRepo.get("/a-wt")![0]!.number).toBe(7);
  });

  it("names the row keys in camelCase", () => {
    expect(devMyPrsRow("/a")).toEqual({
      repoPath: "/a",
      authored: [],
      reviewRequested: [],
      assigned: [],
      detailed: false,
      error: null,
    });
  });

  // `rollup_status_checks` and `gh_pr_raw_to_pr` (git/parse.rs).
  it("rolls the checks of a full row up like Rust", () => {
    const row = (statusCheckRollup: unknown[]) =>
      devParseGhPrList(
        JSON.stringify([{
          number: 1, title: "t", state: "OPEN", headRefName: "h", baseRefName: "main",
          isDraft: false, createdAt: "c", updatedAt: "u", url: "u", statusCheckRollup,
        }]),
      )[0]!.checks_rollup;
    expect(row([])).toBe("");
    expect(row([{ conclusion: "SUCCESS", status: "COMPLETED" }, { state: "FAILURE" }])).toBe("FAILURE");
    expect(row([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }])).toBe("PENDING");
    expect(row([{ conclusion: "SKIPPED" }, { state: "SUCCESS" }])).toBe("SUCCESS");
  });
});
