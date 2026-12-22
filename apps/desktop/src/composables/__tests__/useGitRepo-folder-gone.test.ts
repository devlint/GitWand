// @vitest-environment jsdom
/** A folder that goes away, or a repository closed, while it is read. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";

vi.mock("../../utils/backend");
vi.mock("../../utils/networkGuard", () => ({ requireOnline: vi.fn(async () => false) }));
import { useGitRepo } from "../useGitRepo";
import { getGitDiff, getGitStatus } from "../../utils/backend";

const status = { staged: [], unstaged: [], untracked: [], conflicted: [], branch: "main", remote: null, ahead: 0, behind: 0 } as never;
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
};
let scope: EffectScope;
beforeEach(() => {
  scope = effectScope();
  vi.mocked(getGitStatus).mockReset().mockResolvedValue(status);
});
afterEach(() => scope.stop());

describe("useGitRepo", () => {
  it.each(["an answer", "a failure"])("closed while its status is read: %s writes nothing", async (kind) => {
    let end!: () => void;
    vi.mocked(getGitStatus).mockReturnValue(
      new Promise((ok, no) => (end = () => (kind === "an answer" ? ok(status) : no(new Error("gone"))))),
    );
    const repo = scope.run(() => useGitRepo())!;
    void repo.openRepo("/a");
    await settle();
    repo.closeRepo();
    end();
    await settle();
    expect([repo.status.value, repo.error.value, repo.folderPath.value]).toEqual([null, null, null]);
  });

  it("the diff on screen stays when it cannot be read again; another file's is emptied", async () => {
    const repo = scope.run(() => useGitRepo())!;
    await repo.openRepo("/a");
    const diff = { path: "f", hunks: [{ lines: [] }] } as never;
    vi.mocked(getGitDiff).mockResolvedValueOnce(diff);
    await repo.selectFile("f", false);
    vi.mocked(getGitDiff).mockRejectedValue(new Error("gone"));
    await repo.refresh();
    expect(repo.diff.value).toEqual(diff);
    await repo.selectFile("g", false);
    expect(repo.diff.value).toEqual({ path: "g", hunks: [] });
  });

  it("the other side of the same file is not the diff on screen", async () => {
    const repo = scope.run(() => useGitRepo())!;
    await repo.openRepo("/a");
    vi.mocked(getGitDiff).mockResolvedValueOnce({ path: "f", hunks: [{ lines: [] }] } as never);
    await repo.selectFile("f", false);
    vi.mocked(getGitDiff).mockRejectedValue(new Error("gone"));
    await repo.selectFile("f", true);
    expect(repo.diff.value).toEqual({ path: "f", hunks: [] });
  });
});
