import { describe, it, expect, vi, beforeEach } from "vitest";
import type { RemoteInfo, WorkspaceRepo } from "../../utils/backend";

vi.mock("../../utils/backend", () => ({
  workspacePrsAll: vi.fn(),
  workspaceWipAll: vi.fn(),
  ghCurrentUser: vi.fn(),
  ghPrFiles: vi.fn(),
  gitRemoteInfo: vi.fn(),
}));

import {
  workspacePrsAll,
  workspaceWipAll,
  ghCurrentUser,
  ghPrFiles,
  gitRemoteInfo,
} from "../../utils/backend";
import { useLaunchpadTeam, _resetTeamForTesting } from "../useLaunchpadTeam";

const mockPrsAll = vi.mocked(workspacePrsAll);
const mockWipAll = vi.mocked(workspaceWipAll);
const mockCurrentUser = vi.mocked(ghCurrentUser);
const mockPrFiles = vi.mocked(ghPrFiles);
const mockRemote = vi.mocked(gitRemoteInfo);

const REPOS: WorkspaceRepo[] = [{ path: "/repo/a", name: "alpha" }];

const BASE_PR = {
  number: 1,
  title: "PR title",
  state: "OPEN",
  branch: "feat/x",
  base: "main",
  draft: false,
  createdAt: "2026-05-01T10:00:00Z",
  updatedAt: "2026-05-02T10:00:00Z",
  url: "https://github.com/org/alpha/pull/1",
  additions: 5,
  deletions: 2,
  labels: [],
  assignees: [],
  reviewRequested: [],
  reviewDecision: "",
  mergeStateStatus: "CLEAN",
  checksRollup: "SUCCESS",
  commentCount: 0,
  // Not imported from "../../utils/backend" (mocked above): inline the same
  // closed-descriptor shape as CLOSED_AUTO_MERGE.
  autoMerge: { armed: false, available: false, reason: null },
};

const remote = (provider: string, url = `git@${provider}.example:org/alpha.git`) =>
  ({ name: "origin", url, provider, owner: "org", repo: "alpha" }) as RemoteInfo;

const EMPTY_WIP = [
  {
    path: "/repo/a",
    name: "alpha",
    branch: "main",
    ahead: 0,
    behind: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    lastCommitAt: "2026-05-01T10:00:00Z",
    hasNoUpstream: false,
    error: null,
    changedFiles: [],
  },
];

beforeEach(() => {
  _resetTeamForTesting();
  mockCurrentUser.mockResolvedValue("me");
  mockWipAll.mockResolvedValue(EMPTY_WIP);
  mockPrsAll.mockResolvedValue([]);
  mockPrFiles.mockResolvedValue([]);
  mockRemote.mockReset().mockImplementation(async () => remote("github"));
});

describe("useLaunchpadTeam", () => {
  it("names each repository that was not read once, and forgets it when it is", async () => {
    mockPrsAll.mockResolvedValue([
      { repoPath: "/repo/a", repoName: "alpha", prs: [], error: "not opened /repo/a" },
      { repoPath: "/repo/b", repoName: "beta", prs: [], error: null },
    ]);
    mockWipAll.mockResolvedValue([
      { ...EMPTY_WIP[0], error: "not opened /repo/a" },
      { ...EMPTY_WIP[0], path: "/repo/b", name: "beta", error: "no HEAD" },
    ]);
    const { unread, error, refresh } = useLaunchpadTeam();
    await refresh(REPOS);
    expect(error.value).toBeNull();
    expect(unread.value).toEqual([
      { path: "/repo/a", name: "alpha", error: "not opened /repo/a" },
      { path: "/repo/b", name: "beta", error: "no HEAD" },
    ]);
    mockPrsAll.mockResolvedValue([]);
    mockWipAll.mockResolvedValue(EMPTY_WIP);
    await refresh(REPOS);
    expect(unread.value).toEqual([]);
  });

  it("one the tab does not cover (another forge, no remote) is not unread; what could not be told is", async () => {
    const answers: Record<string, () => RemoteInfo> = {
      "/github": () => remote("github"),
      "/gitlab": () => remote("gitlab"),
      "/no-remote": () => { throw new Error("No remote found"); },
      // The dev-server's answer without a remote.
      "/no-remote-dev": () => remote("unknown", ""),
      "/ssh-alias": () => remote("unknown"),
      "/away": () => { throw new Error("IPC timeout"); },
    };
    mockRemote.mockImplementation(async (cwd) => answers[cwd]());
    const refused = { path: "/refused", name: "/refused", error: "repo-not-opened: /refused" };
    const paths = [...Object.keys(answers), "/fine", refused.path];
    mockPrsAll.mockResolvedValue(paths.map((path) => ({
      repoPath: path, repoName: path, prs: [], error: path === "/fine" ? null : path === refused.path ? refused.error : "gh said no",
    })));
    mockWipAll.mockResolvedValue(paths.map((path) => ({ ...EMPTY_WIP[0], path, name: path, error: path === refused.path ? refused.error : null })));
    const { unread, refresh } = useLaunchpadTeam();
    await refresh(paths.map((path) => ({ path, name: path })));
    expect(unread.value.map((r) => [r.path, r.error])).toEqual([
      ["/github", "gh said no"],
      ["/ssh-alias", "gh said no"],
      ["/away", "gh said no"],
      ["/refused", refused.error],
    ]);
    // Only what failed is looked at, and nothing in a folder that may not be read.
    expect(mockRemote.mock.calls.map(([cwd]) => cwd)).toEqual(Object.keys(answers));
  });

  it("excludes PRs authored by the current user", async () => {
    mockPrsAll.mockResolvedValue([
      {
        repoPath: "/repo/a",
        repoName: "alpha",
        prs: [
          { ...BASE_PR, number: 1, author: "me", url: "https://github.com/org/alpha/pull/1" },
          { ...BASE_PR, number: 2, author: "alice", url: "https://github.com/org/alpha/pull/2" },
        ],
        error: null,
      },
    ]);

    const { teamActivity, refresh } = useLaunchpadTeam();
    await refresh(REPOS);

    expect(teamActivity.value).toHaveLength(1);
    expect(teamActivity.value[0].login).toBe("alice");
    expect(teamActivity.value[0].prs.every((pr) => pr.author !== "me")).toBe(true);
  });

  it("groups colleague PRs by author login, sorted by createdAt descending", async () => {
    mockPrsAll.mockResolvedValue([
      {
        repoPath: "/repo/a",
        repoName: "alpha",
        prs: [
          {
            ...BASE_PR,
            number: 1,
            author: "alice",
            createdAt: "2026-05-01T10:00:00Z",
            url: "https://github.com/org/alpha/pull/1",
          },
          {
            ...BASE_PR,
            number: 2,
            author: "alice",
            createdAt: "2026-05-03T10:00:00Z",
            url: "https://github.com/org/alpha/pull/2",
          },
          {
            ...BASE_PR,
            number: 3,
            author: "bob",
            createdAt: "2026-05-02T10:00:00Z",
            url: "https://github.com/org/alpha/pull/3",
          },
        ],
        error: null,
      },
    ]);

    const { teamActivity, refresh } = useLaunchpadTeam();
    await refresh(REPOS);

    const alice = teamActivity.value.find((m) => m.login === "alice")!;
    expect(alice.prs).toHaveLength(2);
    // PR#2 (2026-05-03) must come before PR#1 (2026-05-01)
    expect(alice.prs[0].number).toBe(2);
    expect(alice.prs[1].number).toBe(1);
    expect(teamActivity.value.find((m) => m.login === "bob")).toBeDefined();
  });

  it("detects overlap between WIP files and colleague PR files", async () => {
    mockWipAll.mockResolvedValue([
      { ...EMPTY_WIP[0], changedFiles: ["src/auth.ts", "src/utils.ts"] },
    ]);
    mockPrsAll.mockResolvedValue([
      {
        repoPath: "/repo/a",
        repoName: "alpha",
        prs: [
          { ...BASE_PR, number: 1, author: "alice", url: "https://github.com/org/alpha/pull/1" },
        ],
        error: null,
      },
    ]);
    mockPrFiles.mockResolvedValue(["src/auth.ts", "src/login.ts"]);

    const { teamActivity, refresh } = useLaunchpadTeam();
    await refresh(REPOS);

    const alice = teamActivity.value[0];
    expect(alice.overlappingPrs).toHaveLength(1);
    expect(alice.overlappingPrs[0].overlappingFiles).toEqual(["src/auth.ts"]);
    expect(alice.overlappingPrs[0].myContext).toBe("wip");
  });

  it("uses branch files when WIP is empty (myContext: 'branch')", async () => {
    // WIP empty; I have PR#1, colleague alice has PR#2
    mockPrsAll.mockResolvedValue([
      {
        repoPath: "/repo/a",
        repoName: "alpha",
        prs: [
          { ...BASE_PR, number: 1, author: "me", url: "https://github.com/org/alpha/pull/1" },
          { ...BASE_PR, number: 2, author: "alice", url: "https://github.com/org/alpha/pull/2" },
        ],
        error: null,
      },
    ]);
    // First ghPrFiles call = my PR#1, second = alice's PR#2
    mockPrFiles
      .mockResolvedValueOnce(["src/auth.ts"])
      .mockResolvedValueOnce(["src/auth.ts"]);

    const { teamActivity, refresh } = useLaunchpadTeam();
    await refresh(REPOS);

    const alice = teamActivity.value[0];
    expect(alice.overlappingPrs).toHaveLength(1);
    expect(alice.overlappingPrs[0].myContext).toBe("branch");
  });

  it("sorts members with overlaps before members without", async () => {
    mockWipAll.mockResolvedValue([
      { ...EMPTY_WIP[0], changedFiles: ["src/auth.ts"] },
    ]);
    mockPrsAll.mockResolvedValue([
      {
        repoPath: "/repo/a",
        repoName: "alpha",
        prs: [
          { ...BASE_PR, number: 1, author: "alice", url: "https://github.com/org/alpha/pull/1" },
          { ...BASE_PR, number: 2, author: "bob", url: "https://github.com/org/alpha/pull/2" },
        ],
        error: null,
      },
    ]);
    // alice's PR: no overlap; bob's PR: overlap
    mockPrFiles
      .mockResolvedValueOnce([])                // alice PR#1 — no overlap
      .mockResolvedValueOnce(["src/auth.ts"]);  // bob PR#2 — overlap

    const { teamActivity, refresh } = useLaunchpadTeam();
    await refresh(REPOS);

    // bob (overlap) must come before alice (no overlap)
    expect(teamActivity.value[0].login).toBe("bob");
    expect(teamActivity.value[1].login).toBe("alice");
  });

  it("calls ghCurrentUser only once across multiple refresh() calls", async () => {
    const { refresh } = useLaunchpadTeam();
    await refresh(REPOS);
    await refresh(REPOS);
    await refresh(REPOS);

    expect(mockCurrentUser).toHaveBeenCalledTimes(1);
  });

  it("populates error and resets loading when workspacePrsAll throws", async () => {
    mockPrsAll.mockRejectedValue(new Error("network failure"));
    const { teamActivity, loading, error, refresh } = useLaunchpadTeam();
    await refresh(REPOS);
    expect(error.value).toBe("network failure");
    expect(loading.value).toBe(false);
    expect(teamActivity.value).toHaveLength(0);
  });
});
