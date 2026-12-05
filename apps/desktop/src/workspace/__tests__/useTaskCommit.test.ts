/**
 * useTaskCommit — the draft per task, and the order of the calls a stage,
 * discard or commit makes. The backend is replaced (the git commands are the
 * existing ones, covered by the Rust and parity tests): this checks call order
 * and state.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import type { RepoFileEntry } from "../../composables/useGitRepo";
import { COMMIT_SIGNATURE } from "../../utils/commitSignature";
import { tw } from "../../utils/workspaceStrings";

const { calls, settingsState } = vi.hoisted(() => ({
  calls: [] as string[],
  settingsState: { commitSignature: true, snapshotsEnabled: true },
}));

vi.mock("../../utils/backend", () => ({
  gitStage: vi.fn(async (_c: string, p: string[]) => void calls.push(`stage:${p}`)),
  gitUnstage: vi.fn(async (_c: string, p: string[]) => void calls.push(`unstage:${p}`)),
  gitDiscard: vi.fn(async (_c: string, p: string[], untracked: boolean, snaps: boolean) => {
    calls.push(`${untracked ? "clean" : "checkout"}:${p}:${snaps}`);
    return null;
  }),
  gitCommit: vi.fn(async () => "abc123"),
}));
vi.mock("../../composables/useIdentity", () => ({
  commitIdentityFor: (cwd: string) => ({ name: `n-${cwd}`, email: "e@x" }),
}));
vi.mock("../../composables/useSettings", async () => {
  const { reactive } = await import("vue");
  const settings = reactive(settingsState);
  return { useSettings: () => ({ settings: { value: settings } }) };
});

import { gitCommit } from "../../utils/backend";
import { buildCommitMessage, commitBlocker, resetTaskCommitDrafts, useTaskCommit } from "../useTaskCommit";

function entry(path: string, section: RepoFileEntry["section"], status = "modified"): RepoFileEntry {
  return { path, section, status } as RepoFileEntry;
}

function make(path = "/repo/a", confirm = vi.fn(async () => true)) {
  const refresh = vi.fn();
  const onError = vi.fn();
  const tc = useTaskCommit(ref(path), { refresh, confirm, onError });
  return { tc, refresh, onError, confirm };
}

beforeEach(() => {
  resetTaskCommitDrafts();
  calls.length = 0;
  settingsState.commitSignature = true;
  settingsState.snapshotsEnabled = true;
  vi.mocked(gitCommit).mockReset().mockResolvedValue("abc123");
});

describe("buildCommitMessage", () => {
  it("trims the summary and drops an empty description", () => {
    expect(buildCommitMessage("  fix  ", "", "")).toBe("fix");
  });
  it("separates summary, description and trailers by a blank line", () => {
    expect(buildCommitMessage("fix", "body", "Signed-off-by: a <b>")).toBe("fix\n\nbody\n\nSigned-off-by: a <b>");
  });
});

describe("commitBlocker", () => {
  const ready = { staged: 1, conflicted: 0, summary: "x", committing: false };
  it("gives each reason, conflicts first", () => {
    const all = { staged: 0, conflicted: 1, summary: "", committing: true };
    expect(commitBlocker(all)).toBe("conflicts");
    expect(commitBlocker({ ...all, conflicted: 0 })).toBe("committing");
    expect(commitBlocker({ ...all, conflicted: 0, committing: false })).toBe("nothingStaged");
    expect(commitBlocker({ ...ready, summary: "  " })).toBe("noSummary");
  });
  it("is null when ready", () => {
    expect(commitBlocker(ready)).toBeNull();
  });
});

describe("the draft", () => {
  it("is kept per task path, and seen by a later instance", () => {
    const a = make("/repo/a").tc;
    const b = make("/repo/b").tc;
    a.summary.value = "for a";
    b.summary.value = "for b";
    expect(a.summary.value).toBe("for a");
    expect(make("/repo/a").tc.summary.value).toBe("for a");
    expect(make("/repo/b").tc.summary.value).toBe("for b");
  });
  it("follows the task path", () => {
    const path = ref("/repo/a");
    const tc = useTaskCommit(path, { refresh: vi.fn(), confirm: vi.fn(async () => true), onError: vi.fn() });
    tc.summary.value = "for a";
    path.value = "/repo/b";
    expect(tc.summary.value).toBe("");
    tc.summary.value = "for b";
    path.value = "/repo/a";
    expect(tc.summary.value).toBe("for a");
  });
  it("starts with the signature, or empty when the setting is off", () => {
    expect(make("/repo/a").tc.description.value).toBe(COMMIT_SIGNATURE);
    settingsState.commitSignature = false;
    expect(make("/repo/b").tc.description.value).toBe("");
  });
});

describe("commit", () => {
  it("commits the draft with the identity, clears it and refreshes", async () => {
    const { tc, refresh } = make("/repo/a");
    tc.summary.value = "feat: x";
    tc.description.value = "why";
    expect(await tc.commit("Signed-off-by: a")).toBe(true);
    expect(gitCommit).toHaveBeenCalledWith("/repo/a", "feat: x\n\nwhy\n\nSigned-off-by: a", {
      name: "n-/repo/a",
      email: "e@x",
    });
    expect(tc.summary.value).toBe("");
    expect(tc.description.value).toBe(COMMIT_SIGNATURE);
    expect(tc.committing.value).toBe(false);
    expect(refresh).toHaveBeenCalled();
  });

  it("keeps text typed while the commit runs", async () => {
    let release!: () => void;
    vi.mocked(gitCommit).mockReturnValue(new Promise((r) => (release = () => r("h"))));
    const { tc } = make();
    tc.summary.value = "sent";
    const p = tc.commit("");
    tc.summary.value = "sent and more";
    tc.description.value = "typed meanwhile";
    release();
    expect(await p).toBe(true);
    expect(tc.summary.value).toBe("sent and more");
    expect(tc.description.value).toBe("typed meanwhile");
  });

  it("keeps the draft when gitCommit throws", async () => {
    vi.mocked(gitCommit).mockRejectedValue(new Error("hook failed"));
    const { tc, onError, refresh } = make();
    tc.summary.value = "keep me";
    expect(await tc.commit("")).toBe(false);
    expect(onError).toHaveBeenCalledWith("hook failed");
    expect(tc.summary.value).toBe("keep me");
    expect(tc.committing.value).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("ignores a second commit while one runs", async () => {
    let release!: () => void;
    vi.mocked(gitCommit).mockReturnValue(new Promise((r) => (release = () => r("h"))));
    const { tc } = make();
    tc.summary.value = "once";
    const first = tc.commit("");
    expect(await tc.commit("")).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(gitCommit).toHaveBeenCalledTimes(1);
  });
});

describe("stage and unstage", () => {
  it("call the backend, then refresh", async () => {
    const { tc, refresh } = make();
    await tc.stage(["x.ts"]);
    await tc.unstage(["y.ts"]);
    expect(calls).toEqual(["stage:x.ts", "unstage:y.ts"]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("discard", () => {
  it("does nothing when the confirmation is declined", async () => {
    const { tc, refresh } = make("/repo/a", vi.fn(async () => false));
    expect(await tc.discard([entry("u.ts", "unstaged")], "changes", ["u.ts"])).toBe(false);
    expect(calls).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does nothing for an empty paths list", async () => {
    const { tc, confirm } = make();
    expect(await tc.discard([entry("u.ts", "unstaged")], "changes", [])).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("unstages, checks out, then cleans, and refreshes", async () => {
    const { tc, refresh } = make();
    const entries = [entry("new.ts", "staged", "added"), entry("u.ts", "unstaged"), entry("t.ts", "untracked")];
    // "changes" covers unstaged + untracked; run staged and changes separately.
    expect(await tc.discard(entries, "staged", ["new.ts"])).toBe(true);
    expect(calls).toEqual(["unstage:new.ts", "clean:new.ts:true"]);
    calls.length = 0;
    expect(await tc.discard(entries, "changes", ["u.ts", "t.ts"])).toBe(true);
    expect(calls).toEqual(["checkout:u.ts:true", "clean:t.ts:true"]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("runs the three steps in order for a mixed plan", async () => {
    const { tc } = make();
    const entries = [entry("m.ts", "staged"), entry("new.ts", "staged", "added")];
    await tc.discard(entries, "staged", ["m.ts", "new.ts"]);
    expect(calls).toEqual(["unstage:m.ts,new.ts", "checkout:m.ts:true", "clean:new.ts:true"]);
  });

  it("tells the user a staged discard also loses the unstaged changes", async () => {
    const { tc, confirm } = make();
    const entries = [entry("p.ts", "staged"), entry("p.ts", "unstaged")];
    await tc.discard(entries, "staged", ["p.ts"]);
    const arg = (confirm.mock.calls as unknown as Array<[{ message: string }]>)[0][0];
    expect(arg.message).toContain(tw("filesCommitDiscardAlsoUnstaged", 1));
  });

  it("names the files that go and says which new ones leave the disk", async () => {
    const { tc, confirm } = make();
    const entries = [entry("src/m.ts", "unstaged"), entry("t.ts", "untracked", "added")];
    await tc.discard(entries, "changes", ["src/m.ts", "t.ts"]);
    const arg = (confirm.mock.calls as unknown as Array<[{ message: string }]>)[0][0];
    expect(arg.message).toBe(
      `${tw("filesCommitDiscardMsgOther", 2)} ${tw("filesCommitDiscardList", "src/m.ts, t.ts")} ${tw("filesCommitDiscardDeletesOne", 1)}`,
    );
  });

  it("lists the first five files, then how many more, and says nothing of the disk for tracked files", async () => {
    const { tc, confirm } = make();
    const paths = ["a", "b", "c", "d", "e", "f", "g"].map((n) => `${n}.ts`);
    await tc.discard(paths.map((p) => entry(p, "unstaged")), "changes", paths);
    const arg = (confirm.mock.calls as unknown as Array<[{ message: string }]>)[0][0];
    expect(arg.message).toBe(
      `${tw("filesCommitDiscardMsgOther", 7)} ${tw("filesCommitDiscardListMore", "a.ts, b.ts, c.ts, d.ts, e.ts", 2)}`,
    );
  });

  it("reports a failed step and still refreshes", async () => {
    const { gitUnstage } = await import("../../utils/backend");
    vi.mocked(gitUnstage).mockRejectedValueOnce(new Error("boom"));
    const { tc, onError, refresh } = make();
    expect(await tc.discard([entry("m.ts", "staged")], "staged", ["m.ts"])).toBe(false);
    expect(onError).toHaveBeenCalledWith("boom");
    expect(refresh).toHaveBeenCalled();
  });
});
