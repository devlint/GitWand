import { describe, expect, it } from "vitest";
import { groupRestorePoints, restoreBusyReason, restoreConfirmMessage, restorePointCount, undoesSummary } from "../restorePoints";
import type { SnapshotCompare, SnapshotMeta } from "../../utils/backend";

function turn(id: string, ts: number, key: string, n: number, path = "/repo/wt", agent = "claude"): SnapshotMeta {
  return {
    id, commit: "c" + id, kind: "agent-turn", label: `turn ${n}`, timestampMs: ts, headSha: "h", headRef: "main", mergeHead: null,
    worktree: { path, branch: "main", name: "wt" },
    session: { key, ptySession: 1, agent, startedAtMs: key === "a" ? 100 : 200, turn: n },
  };
}

describe("groupRestorePoints", () => {
  it("groups two interleaved sessions, newest first, and keeps only this worktree's turns", () => {
    const list: SnapshotMeta[] = [
      turn("a0", 100, "a", 0),
      turn("b0", 200, "b", 0, "/repo/wt", "codex"),
      turn("a1", 300, "a", 1),
      turn("b1", 400, "b", 1, "/repo/wt", "codex"),
      turn("a2", 500, "a", 2),
      turn("x1", 600, "x", 1, "/repo/other"),
      { ...turn("d", 700, "a", 3), kind: "discard", session: undefined },
    ];
    const g = groupRestorePoints(list, "/repo/wt");
    expect(g.map((s) => s.key)).toEqual(["a", "b"]);
    expect(g[0]).toMatchObject({ agent: "claude", startedAtMs: 100 });
    expect(g[0].points.map((p) => p.id)).toEqual(["a2", "a1", "a0"]);
    expect(g[1]).toMatchObject({ agent: "codex", startedAtMs: 200 });
    expect(g[1].points.map((p) => p.id)).toEqual(["b1", "b0"]);
  });

  it("a session whose newest point is newer comes first", () => {
    const g = groupRestorePoints([turn("a0", 100, "a", 0), turn("b0", 200, "b", 0), turn("a1", 300, "a", 1)], "/repo/wt");
    expect(g.map((s) => s.key)).toEqual(["a", "b"]);
  });

  it("matches a Windows path spelled with a trailing separator", () => {
    const g = groupRestorePoints([turn("a0", 100, "a", 0, "C:\\Users\\me\\wt\\")], "c:/Users/me/wt");
    expect(g).toHaveLength(1);
    expect(g[0].points[0].id).toBe("a0");
  });

  it("a turn without session or worktree is left out", () => {
    const t = turn("a0", 100, "a", 0);
    expect(groupRestorePoints([{ ...t, session: undefined }, { ...t, id: "z", worktree: undefined }], "/repo/wt")).toEqual([]);
  });
});

describe("restoreConfirmMessage", () => {
  const base: SnapshotCompare = { files: [], fileCount: 0, commits: [], commitCount: 0, branchChange: null };
  it("lists files and commit subjects, capped with 'and N more'", () => {
    const commits = Array.from({ length: 20 }, (_, i) => ({ sha: "s" + i, subject: "subject " + i }));
    const files = Array.from({ length: 25 }, (_, i) => `f${i}.ts`);
    const msg = restoreConfirmMessage({ ...base, files, fileCount: 25, commits, commitCount: 23 });
    expect(msg).toContain("f0.ts");
    expect(msg).toContain("f19.ts");
    expect(msg).not.toContain("f20.ts");
    expect(msg).toContain("and 5 more");
    expect(msg).toContain("subject 0");
    expect(msg).toContain("subject 19");
    expect(msg).toContain("and 3 more");
  });
  it("says the branch the task is put back on", () => {
    expect(restoreConfirmMessage({ ...base, branchChange: { from: "feat", to: "main" } })).toContain("main");
    expect(restoreConfirmMessage({ ...base, branchChange: { from: "feat", to: null } })).toMatch(/detached/i);
    expect(restoreConfirmMessage(base)).not.toMatch(/branch|detached/i);
  });
  it("no compare: says what it could not read", () => {
    expect(restoreConfirmMessage(null)).toMatch(/could not/i);
  });
});

describe("undoesSummary", () => {
  const base: SnapshotCompare = { files: [], fileCount: 0, commits: [], commitCount: 0, branchChange: null };
  it("undoesSummary is null when nothing would be undone", () => {
    expect(undoesSummary(base)).toBeNull();
  });
  it("files and commits, either alone or both", () => {
    expect(undoesSummary({ ...base, fileCount: 2, commitCount: 1 })).toBe("undoes 2 files, 1 commit");
    expect(undoesSummary({ ...base, fileCount: 1 })).toBe("undoes 1 file");
    expect(undoesSummary({ ...base, commitCount: 3 })).toBe("undoes 3 commits");
  });
});

describe("restoreBusyReason", () => {
  it("a working or blocked tab refuses; idle, yourTurn, unknown, exited do not", () => {
    expect(restoreBusyReason([{ status: "idle" }, { status: "working" }])).toMatch(/working or waiting/);
    expect(restoreBusyReason([{ status: "blocked" }])).toMatch(/working or waiting/);
    expect(restoreBusyReason([{ status: "idle" }, { status: "yourTurn" }, { status: "unknown" }, { status: "exited" }])).toBeNull();
    expect(restoreBusyReason([])).toBeNull();
  });
});

describe("restorePointCount", () => {
  it("restorePointCount counts this worktree's agent-turn points only", () => {
    const other = turn("o", 5, "k2", 1, "/elsewhere");
    const pre: SnapshotMeta = { ...turn("p", 6, "k", 1), kind: "pre-restore", session: undefined, worktree: undefined };
    const list = [turn("a", 1, "k", 1), turn("b", 2, "k", 2), turn("c", 3, "k3", 1), other, pre];
    expect(restorePointCount(list, "/repo/wt")).toBe(3);
    expect(restorePointCount(list, "/nowhere")).toBe(0);
    expect(restorePointCount([], "/repo/wt")).toBe(0);
  });
});
