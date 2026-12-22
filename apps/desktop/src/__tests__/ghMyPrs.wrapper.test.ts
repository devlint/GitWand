// @vitest-environment jsdom
/** `ghMyPrs`: the snake_case rows of both backends become `PullRequest`s. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { ghMyPrs } from "../utils/backend-my-prs";

const RAW = {
  number: 12, title: "Fix", state: "OPEN", author: "me", branch: "task/fix", base: "main", draft: false,
  created_at: "c", updated_at: "u", url: "x", additions: 1, deletions: 2, labels: [], assignees: [],
  review_requested: ["ann"], review_decision: "CHANGES_REQUESTED", merge_state_status: "CLEAN",
  checks_rollup: "FAILURE", comment_count: 0, autoMerge: { armed: true, available: true, reason: null },
  crossRepo: true,
};
const ANSWER = [{ repoPath: "/a", authored: [RAW], reviewRequested: [RAW], assigned: [], detailed: true, error: null }];
const MAPPED = {
  createdAt: "c", updatedAt: "u", reviewRequested: ["ann"], reviewDecision: "CHANGES_REQUESTED",
  mergeStateStatus: "CLEAN", checksRollup: "FAILURE", commentCount: 0, crossRepo: true,
  autoMerge: { armed: true, available: true, reason: null },
};

afterEach(() => {
  delete (window as any).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

describe("ghMyPrs", () => {
  it("maps the rows of the Tauri command", async () => {
    const invoke = vi.fn().mockResolvedValue(ANSWER);
    (window as any).__TAURI_INTERNALS__ = { invoke };
    const [repo] = await ghMyPrs(["/a"], ["/a"]);
    expect(invoke).toHaveBeenCalledWith("gh_my_prs", { repos: ["/a"], taskRepos: ["/a"] });
    expect(repo).toMatchObject({ repoPath: "/a", assigned: [], detailed: true, error: null });
    expect(repo!.authored[0]).toMatchObject(MAPPED);
    expect(repo!.reviewRequested[0]).toMatchObject(MAPPED);
  });

  it("posts to the dev-server and maps its rows", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ANSWER });
    vi.stubGlobal("fetch", fetchMock);
    const [repo] = await ghMyPrs(["/a"], []);
    expect(fetchMock.mock.calls[0]![0]).toMatch(/\/api\/gh-my-prs$/);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ repos: ["/a"], taskRepos: [] });
    expect(repo!.authored[0]).toMatchObject(MAPPED);
  });

  it("throws on a non-OK answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400 }));
    await expect(ghMyPrs(["/a"], [])).rejects.toThrow("400");
  });
});
