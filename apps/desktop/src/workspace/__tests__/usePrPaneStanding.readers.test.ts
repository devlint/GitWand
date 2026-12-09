// @vitest-environment jsdom
/**
 * The default readers of `usePrPaneStanding` are wired to the right backend calls. The backend
 * modules are mocked here, at the module boundary only, because the real ones need the
 * dev-server under vitest (no Tauri, no server); what is asserted is which call feeds what.
 */
import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const { status, getGitStatus, gitRemoteInfo, gitAheadBehind, branchPublished, ghBranchPr } = vi.hoisted(() => ({
  status: { branch: "task/a", remote: null, remoteBranchExists: false, pushRemote: null },
  getGitStatus: vi.fn(async (_cwd: string) => ({ branch: "task/a", remote: null, remoteBranchExists: false, pushRemote: null })),
  gitRemoteInfo: vi.fn(async (_cwd: string) => ({ provider: "github" })),
  gitAheadBehind: vi.fn(async (_cwd: string, _ref: string) => ({ headOid: "h123" })),
  branchPublished: vi.fn(async (_cwd: string, _s: unknown) => false),
  ghBranchPr: vi.fn(async (_c: string, _b: string, state: string) =>
    state === "open" ? { number: 1, url: "u", base: "main", head_ref_oid: "h123", merged_at: null, merge_commit_oid: null, is_draft: false } : null),
}));

vi.mock("../../utils/backend", () => ({ getGitStatus, gitRemoteInfo }));
vi.mock("../../utils/backend-integration", () => ({ gitAheadBehind }));
vi.mock("../pushStanding", () => ({ branchPublished }));
vi.mock("../../utils/backend-pr", () => ({ ghBranchPr, ghPrChecks: async () => [], ghPrDetail: async () => null }));

import { usePrPaneStanding } from "../usePrPaneStanding";

describe("usePrPaneStanding default readers", () => {
  it("read status, HEAD oid and publication through the backend functions", async () => {
    const p = usePrPaneStanding({ taskPath: () => "/t/a", repoPath: () => "/repo", branch: () => "x", shown: ref(true) });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect(getGitStatus).toHaveBeenCalledWith("/t/a");
    expect(gitAheadBehind).toHaveBeenCalledWith("/t/a", "task/a");
    expect(branchPublished).toHaveBeenCalledWith("/t/a", await getGitStatus.mock.results[0].value);
    expect(gitRemoteInfo).toHaveBeenCalledWith("/repo");
    expect(ghBranchPr).toHaveBeenCalledWith("/repo", "task/a", "open");
    expect(p.standing.value.kind).toBe("pr");
    p.stop();
  });
});
