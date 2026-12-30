/**
 * useResidual — the order of the calls a decision makes, and how the session
 * follows git's conflicted set. The session and the git deps are recording
 * fakes (the real git path is `residual.git.test.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { computed, ref } from "vue";
import type { ConflictFile } from "../../composables/useGitWand";
import type { ResolutionMemoryEntry } from "../../composables/useResolutionMemory";
import { tw } from "../../utils/workspaceStrings";
import { createResidual, REOPEN_RETRY_MS, type ResidualSession } from "../useResidual";
import { NO_CONFLICTED_FILES } from "../../composables/useGitWand";

const CWD = "/repo/task";

function file(path: string, conflicts: number, content = `${path} content`): ConflictFile {
  return { path, content, result: { stats: { totalConflicts: conflicts } } } as unknown as ConflictFile;
}

/** Each resolving method takes one conflict off the file (or all, for the whole-file ones). */
function fakeSession(initial: ConflictFile[], calls: string[]) {
  const files = ref<ConflictFile[]>(initial);
  const decide = (p: string, all: boolean) => {
    files.value = files.value.map((f) =>
      f.path === p
        ? { ...f, ...file(p, all ? 0 : Math.max(0, f.result.stats.totalConflicts - 1), `${f.content}+`) }
        : f,
    );
  };
  const selectedPath = ref<string | null>(null);
  const session = {
    files,
    selectedPath,
    selectedFile: computed(() => files.value.find((f) => f.path === selectedPath.value) ?? null),
    error: ref<string | null>(null),
    openPath: vi.fn(async (cwd: string) => {
      calls.push(`open:${cwd}`);
    }),
    resolveHunkManual: vi.fn(async (p: string, i: number, c: string) => {
      calls.push(`hunk:${p}:${i}:${c}`);
      decide(p, false);
    }),
    resolveHunkCustom: vi.fn(async (p: string, i: number, content: string) => {
      calls.push(`custom:${p}:${i}:${content}`);
      decide(p, false);
    }),
    resolveFile: vi.fn(async (p: string) => {
      calls.push(`proposal:${p}`);
      decide(p, true);
    }),
    resolveFileBulk: vi.fn(async (p: string, c: string) => {
      calls.push(`bulk:${p}:${c}`);
      decide(p, true);
      return { applied: 1, total: 1 };
    }),
    applyMemoryToFile: vi.fn(async (p: string, e: ResolutionMemoryEntry) => {
      calls.push(`memory:${p}:${e.strategy}`);
      decide(p, true);
      return { applied: 1, total: 1 };
    }),
    resolveTreeConflictFile: vi.fn(async (p: string, c: string) => {
      calls.push(`tree:${p}:${c}`);
      files.value = files.value.filter((f) => f.path !== p);
    }),
    resolveByStaging: vi.fn(async (p: string) => {
      calls.push(`keep:${p}`);
      files.value = files.value.filter((f) => f.path !== p);
    }),
    reconstructAndResolve: vi.fn(async (p: string) => {
      calls.push(`reconstruct:${p}`);
    }),
    saveFile: vi.fn(async (p: string) => {
      calls.push(`save:${p}`);
      return [] as { path: string; message: string }[];
    }),
    reset: vi.fn(() => {
      calls.push("reset");
      files.value = [];
    }),
    selectFile: vi.fn((p: string) => {
      calls.push(`select:${p}`);
      selectedPath.value = p;
    }),
  };
  return session;
}

function setup(initial: ConflictFile[], over: { confirm?: boolean; stageFails?: boolean; now?: () => number } = {}) {
  const calls: string[] = [];
  const session = fakeSession(initial, calls);
  const predicate = vi.fn(() => true);
  const deps = {
    session: session as unknown as ResidualSession,
    stage: vi.fn(async (cwd: string, paths: string[]) => {
      calls.push(`stage:${cwd}:${paths.join(",")}`);
      if (over.stageFails) throw new Error("index.lock exists");
    }),
    operation: vi.fn(async (cwd: string, action: "continue" | "abort") => {
      calls.push(`${action}:${cwd}`);
    }),
    applyPredicateFor: vi.fn((_p: string) => predicate),
    confirm: vi.fn(async () => {
      calls.push("confirm");
      return over.confirm ?? true;
    }),
    refresh: vi.fn(async () => {
      calls.push("refresh");
    }),
    refreshSnapshot: vi.fn(async () => {
      calls.push("refresh-snapshot");
    }),
  };
  const residual = createResidual(() => CWD, deps, { now: over.now ?? (() => 0) });
  return { residual, session, deps, calls, predicate };
}

describe("createResidual", () => {
  it("a decided file is saved then staged then the snapshot read again, in that order (not the whole state)", async () => {
    const { residual, calls, deps } = setup([file("a.ts", 1)]);
    await residual.resolveHunk("a.ts", 0, "theirs");
    expect(deps.refresh).not.toHaveBeenCalled();
    expect(calls).toEqual(["hunk:a.ts:0:theirs", "save:a.ts", `stage:${CWD}:a.ts`, "refresh-snapshot"]);
    expect(residual.error.value).toBeNull();
    expect(residual.busy.value).toBe(false);
  });

  it("each decision applies the same save rule (custom, bulk)", async () => {
    const { residual, calls } = setup([file("a.ts", 1), file("b.ts", 2)]);
    await residual.resolveHunkCustom("a.ts", 0, "x");
    await residual.resolveFileBulk("b.ts", "both");
    expect(calls).toEqual([
      "custom:a.ts:0:x", "save:a.ts", `stage:${CWD}:a.ts`, "refresh-snapshot",
      "bulk:b.ts:both", "save:b.ts", `stage:${CWD}:b.ts`, "refresh-snapshot",
    ]);
  });

  it("apply memory calls applyMemoryToFile with the entry, then the same save rule", async () => {
    const { residual, session, calls } = setup([file("a.ts", 2)]);
    const entry = { strategy: "theirs" } as ResolutionMemoryEntry;
    await residual.applyMemory("a.ts", entry);
    expect(session.applyMemoryToFile).toHaveBeenCalledWith("a.ts", entry);
    expect(calls).toEqual(["memory:a.ts:theirs", "save:a.ts", `stage:${CWD}:a.ts`, "refresh-snapshot"]);
  });

  it("a hunk decided in a file that still has conflicts is unsaved until the file is done", async () => {
    const { residual } = setup([file("a.ts", 2), file("b.ts", 1)]);
    expect(residual.unsaved.value).toEqual([]);
    await residual.resolveHunk("a.ts", 0, "ours");
    expect(residual.unsaved.value).toEqual(["a.ts"]);
    // b.ts decided whole: saved and staged, never unsaved.
    await residual.resolveHunk("b.ts", 0, "theirs");
    expect(residual.unsaved.value).toEqual(["a.ts"]);
    await residual.resolveHunkCustom("a.ts", 0, "x");
    expect(residual.unsaved.value).toEqual([]);
  });

  it("a decided file whose save failed is unsaved until a later save works; abort forgets it", async () => {
    const { residual, session } = setup([file("a.ts", 1), file("b.ts", 1)]);
    session.saveFile.mockImplementationOnce(async (p: string) => {
      session.error.value = "EACCES";
      return [{ path: p, message: "EACCES" }];
    });
    await residual.resolveHunk("a.ts", 0, "ours");
    expect(residual.error.value).not.toBeNull();
    expect(residual.unsaved.value).toEqual(["a.ts"]);
    // The next decision on the file saves it: no longer unsaved.
    await residual.resolveFileBulk("a.ts", "ours");
    expect(residual.unsaved.value).toEqual([]);
    session.saveFile.mockImplementationOnce(async (p: string) => {
      session.error.value = "EACCES";
      return [{ path: p, message: "EACCES" }];
    });
    await residual.resolveHunk("b.ts", 0, "ours");
    expect(residual.unsaved.value).toEqual(["b.ts"]);
    await residual.abort();
    expect(residual.unsaved.value).toEqual([]);
  });

  it("unsaved decisions are forgotten with the session (reload, a file git no longer reports)", async () => {
    const a = setup([file("a.ts", 2), file("b.ts", 2)]);
    await a.residual.resolveHunk("a.ts", 0, "ours");
    await a.residual.resolveHunk("b.ts", 0, "ours");
    expect(a.residual.unsaved.value).toEqual(["a.ts", "b.ts"]);
    await a.residual.sync(["b.ts"]);
    expect(a.residual.unsaved.value).toEqual(["b.ts"]);
    await a.residual.reload();
    expect(a.residual.unsaved.value).toEqual([]);
  });

  it("an undecided file is neither saved nor staged", async () => {
    const { residual, session, deps, calls } = setup([file("a.ts", 2)]);
    await residual.resolveHunk("a.ts", 0, "ours");
    expect(calls).toEqual(["hunk:a.ts:0:ours"]);
    expect(session.saveFile).not.toHaveBeenCalled();
    expect(deps.stage).not.toHaveBeenCalled();
    expect(deps.refresh).not.toHaveBeenCalled();
  });

  it("a markerless file is not saved by a decision on it: keeping or reconstructing is the user's choice", async () => {
    const markerless = { ...file("m.ts", 0), markerless: { reconstructed: "<<<<<<<" } } as ConflictFile;
    const { residual, session, deps } = setup([markerless]);
    await residual.resolveFileBulk("m.ts", "ours");
    expect(session.saveFile).not.toHaveBeenCalled();
    expect(deps.stage).not.toHaveBeenCalled();
  });

  it("accept proposal passes the selection predicate", async () => {
    const { residual, session, deps, predicate, calls } = setup([file("a.ts", 3)]);
    await residual.acceptProposal("a.ts");
    expect(deps.applyPredicateFor).toHaveBeenCalledWith("a.ts");
    expect(session.resolveFile).toHaveBeenCalledWith("a.ts", { shouldApply: predicate });
    expect(calls).toEqual(["proposal:a.ts", "save:a.ts", `stage:${CWD}:a.ts`, "refresh-snapshot"]);
  });

  it("sync opens the session only for a new conflicted path", async () => {
    const { residual, session } = setup([]);
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(1);
    expect(session.openPath).toHaveBeenCalledWith(CWD);

    session.files.value = [file("a.ts", 1)];
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(1);

    await residual.sync(["a.ts", "new.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(2);
  });

  it("a new conflict keeps the in-memory edits of the files still conflicted", async () => {
    const { residual, session } = setup([file("a.ts", 1, "a edited")]);
    session.openPath.mockImplementation(async () => {
      session.files.value = [file("a.ts", 2, "a from disk"), file("new.ts", 1)];
    });
    await residual.sync(["a.ts", "new.ts"]);
    expect(session.files.value.map((f) => [f.path, f.content])).toEqual([
      ["a.ts", "a edited"],
      ["new.ts", "new.ts content"],
    ]);
  });

  it("catch-up keeps partial edits and drops files resolved elsewhere", async () => {
    const { residual, session } = setup([file("a.ts", 2, "a partly edited"), file("b.ts", 1)]);
    const a = session.files.value[0];
    await residual.sync(["a.ts"]);
    expect(session.files.value.map((f) => f.path)).toEqual(["a.ts"]);
    expect(session.files.value[0]).toBe(a);
    expect(session.files.value[0].content).toBe("a partly edited");
    expect(session.openPath).not.toHaveBeenCalled();
  });

  it("an empty conflicted set leaves no files", async () => {
    const { residual, session } = setup([file("a.ts", 1)]);
    await residual.sync([]);
    expect(session.files.value).toEqual([]);
    expect(session.openPath).not.toHaveBeenCalled();
  });

  it("finish continues the merge, then refreshes", async () => {
    const { residual, calls } = setup([]);
    await residual.finish();
    expect(calls).toEqual([`continue:${CWD}`, "refresh"]);
  });

  it("abort asks first; a no changes nothing", async () => {
    const { residual, deps, calls } = setup([file("a.ts", 1)], { confirm: false });
    await residual.abort();
    expect(deps.confirm).toHaveBeenCalledWith({
      title: tw("integration.abortTitle"),
      message: tw("integration.abortMessage"),
      confirmLabel: tw("integration.abortConfirm"),
      danger: true,
    });
    expect(calls).toEqual(["confirm"]);
  });

  it("abort confirmed: merge --abort, the session reset, then refresh", async () => {
    const { residual, calls } = setup([file("a.ts", 1)]);
    await residual.abort();
    expect(calls).toEqual(["confirm", `abort:${CWD}`, "reset", "refresh"]);
  });

  it("a failing stage sets error, nothing thrown", async () => {
    const { residual, deps } = setup([file("a.ts", 1)], { stageFails: true });
    await expect(residual.resolveHunk("a.ts", 0, "theirs")).resolves.toBeUndefined();
    expect(residual.error.value).toBe(tw("integration.saveFailed", "a.ts", "index.lock exists"));
    expect(deps.refresh).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(residual.busy.value).toBe(false);
  });

  it("a failing finish sets error, nothing thrown, and still refreshes", async () => {
    const { residual, deps, calls } = setup([]);
    deps.operation.mockRejectedValueOnce(new Error("Committing is not possible because you have unmerged files."));
    await expect(residual.finish()).resolves.toBeUndefined();
    expect(residual.error.value).toBe(
      tw("integration.finishFailed", "Committing is not possible because you have unmerged files."),
    );
    expect(calls).toEqual(["refresh"]);
  });

  it("a failed save stages nothing and sets error", async () => {
    const { residual, session, deps, calls } = setup([file("a.ts", 1)]);
    session.error.value = "stale error from an earlier save";
    session.saveFile.mockImplementationOnce(async (p: string) => {
      calls.push(`save:${p}`);
      session.error.value = "Erreur sauvegarde: EACCES";
      return [{ path: p, message: "EACCES" }];
    });
    await expect(residual.resolveHunk("a.ts", 0, "theirs")).resolves.toBeUndefined();
    expect(deps.stage).not.toHaveBeenCalled();
    expect(deps.refresh).not.toHaveBeenCalled();
    expect(deps.refreshSnapshot).not.toHaveBeenCalled();
    expect(residual.error.value).toBe(tw("integration.saveFailed", "a.ts", "EACCES"));
  });

  it("a stale session error does not block a save that succeeds", async () => {
    const { residual, session, deps } = setup([file("a.ts", 1)]);
    session.error.value = "stale error from an earlier save";
    await residual.resolveHunk("a.ts", 0, "theirs");
    expect(deps.stage).toHaveBeenCalledWith(CWD, ["a.ts"]);
    expect(residual.error.value).toBeNull();
  });

  it("a failing abort sets error with git's message; the session is kept", async () => {
    const { residual, deps, session, calls } = setup([file("a.ts", 1)]);
    deps.operation.mockRejectedValueOnce(new Error("fatal: There is no merge to abort"));
    await residual.abort();
    expect(residual.error.value).toBe(tw("integration.abortFailed", "fatal: There is no merge to abort"));
    expect(session.reset).not.toHaveBeenCalled();
    expect(calls).toEqual(["confirm", "refresh"]);
  });

  it("keep working tree, tree choice: the session stages, then the snapshot is read again", async () => {
    const { residual, calls } = setup([file("m.ts", 0), file("t.ts", 0)]);
    await residual.keepWorkingTree("m.ts");
    await residual.resolveTree("t.ts", "delete");
    expect(calls).toEqual(["keep:m.ts", "refresh-snapshot", "tree:t.ts:delete", "refresh-snapshot"]);
  });

  it("reconstruct swaps in the markers, nothing saved", async () => {
    const { residual, calls } = setup([file("m.ts", 1)]);
    await residual.reconstruct("m.ts");
    expect(calls).toEqual(["reconstruct:m.ts"]);
  });

  it("busy while an action runs", async () => {
    const { residual, session } = setup([file("a.ts", 2)]);
    let release!: () => void;
    session.resolveHunkManual.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const p = residual.resolveHunk("a.ts", 0, "ours");
    expect(residual.busy.value).toBe(true);
    await vi.waitFor(() => expect(session.resolveHunkManual).toHaveBeenCalled());
    expect(residual.busy.value).toBe(true);
    release();
    await p;
    expect(residual.busy.value).toBe(false);
  });
  it("sync converges: a path the session never lists is opened for once, then reported", async () => {
    const { residual, session } = setup([file("a.ts", 1)]);
    for (let i = 0; i < 3; i++) await residual.sync(["a.ts", "ghost.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(1);
    expect(residual.unreadable.value).toBe(tw("integration.conflictsUnreadable", "ghost.ts"));

    await residual.sync(["a.ts", "ghost.ts", "new.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(2);
  });

  it("a re-open keeps the selection", async () => {
    const { residual, session } = setup([file("a.ts", 1, "a edited"), file("b.ts", 1)]);
    session.selectedPath.value = "b.ts";
    session.openPath.mockImplementation(async () => {
      session.files.value = [file("a.ts", 1, "a from disk"), file("b.ts", 1), file("new.ts", 1)];
      session.selectedPath.value = "a.ts"; // useGitWand selects the first file it loads
    });
    await residual.sync(["a.ts", "b.ts", "new.ts"]);
    expect(session.selectedFile.value?.path).toBe("b.ts");
    expect(session.files.value.map((f) => f.content)).toEqual(["a edited", "b.ts content", "new.ts content"]);
    expect(residual.error.value).toBeNull();
  });

  it("a failed re-open keeps the files held and reports it", async () => {
    const { residual, session } = setup([file("a.ts", 1, "a edited")]);
    const a = session.files.value[0];
    session.openPath.mockImplementation(async () => {
      session.error.value = "boom";
      session.files.value = [];
    });
    await residual.sync(["a.ts", "new.ts"]);
    expect(session.files.value).toEqual([a]);
    expect(residual.unreadable.value).toBe(tw("integration.conflictsUnreadable", "boom"));
  });

  it("two decisions: the first save fails, only it is reported, the second stages", async () => {
    const { residual, session, deps } = setup([file("a.ts", 1), file("b.ts", 1)]);
    session.saveFile.mockImplementation(async (p: string) => {
      await new Promise((r) => setTimeout(r, 5));
      return p === "a.ts" ? [{ path: p, message: "EACCES" }] : [];
    });
    await Promise.all([residual.resolveHunk("a.ts", 0, "theirs"), residual.resolveHunk("b.ts", 0, "theirs")]);
    expect(deps.stage).toHaveBeenCalledTimes(1);
    expect(deps.stage).toHaveBeenCalledWith(CWD, ["b.ts"]);
    expect(residual.error.value).toBe(tw("integration.saveFailed", "a.ts", "EACCES"));
  });

  it("a decision issued during an in-flight sync is applied after it and survives", async () => {
    const { residual, session } = setup([file("a.ts", 2, "a0")]);
    let release!: () => void;
    session.openPath.mockImplementation(async () => {
      await new Promise<void>((r) => (release = r));
      session.files.value = [file("a.ts", 2, "from disk"), file("new.ts", 1)];
    });
    const syncing = residual.sync(["a.ts", "new.ts"]);
    const deciding = residual.resolveHunk("a.ts", 0, "ours");
    await Promise.resolve();
    expect(session.resolveHunkManual).not.toHaveBeenCalled();
    release();
    await Promise.all([syncing, deciding]);
    expect(session.files.value.find((f) => f.path === "a.ts")?.content).toBe("a0+");
    expect(session.files.value.find((f) => f.path === "a.ts")?.result.stats.totalConflicts).toBe(1);
  });

  it("a second finish while one runs does nothing", async () => {
    const { residual, deps } = setup([]);
    let release!: () => void;
    deps.operation.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const first = residual.finish();
    const second = residual.finish();
    await second;
    await vi.waitFor(() => expect(deps.operation).toHaveBeenCalled());
    release();
    await first;
    expect(deps.operation).toHaveBeenCalledTimes(1);
  });

  it("finish while an abort is being asked does nothing", async () => {
    const { residual, deps } = setup([]);
    let answer!: (ok: boolean) => void;
    deps.confirm.mockImplementationOnce(() => new Promise<boolean>((r) => (answer = r)));
    const aborting = residual.abort();
    await residual.finish();
    answer(false);
    await aborting;
    expect(deps.operation).not.toHaveBeenCalled();
  });
  it("unreadable survives a decision; it clears once the session holds every path", async () => {
    const { residual, session } = setup([file("a.ts", 2)]);
    await residual.sync(["a.ts", "ghost.ts"]);
    const unreadable = tw("integration.conflictsUnreadable", "ghost.ts");
    expect(residual.unreadable.value).toBe(unreadable);
    await residual.resolveHunk("a.ts", 0, "ours");
    expect(residual.unreadable.value).toBe(unreadable);
    expect(residual.error.value).toBeNull();
    await residual.sync(["a.ts"]);
    expect(residual.unreadable.value).toBeNull();
    expect(session.openPath).toHaveBeenCalledTimes(1);
  });

  it("an empty set clears unreadable", async () => {
    const { residual } = setup([]);
    await residual.sync(["ghost.ts"]);
    expect(residual.unreadable.value).not.toBeNull();
    await residual.sync([]);
    expect(residual.unreadable.value).toBeNull();
  });

  it("an open that finds no conflicted file shows nothing: not unreadable, not an error", async () => {
    let t = 0;
    const { residual, session } = setup([], { now: () => t });
    session.openPath.mockImplementation(async () => {
      session.error.value = NO_CONFLICTED_FILES;
      session.files.value = [];
    });
    await residual.sync(["a.ts"]);
    expect(residual.unreadable.value).toBeNull();
    expect(residual.error.value).toBeNull();
    expect(session.files.value).toEqual([]);
    // git still says conflicted (a race): opened again later, quietly.
    t += REOPEN_RETRY_MS;
    session.openPath.mockImplementation(async () => {
      session.files.value = [file("a.ts", 1)];
    });
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(2);
    expect(session.files.value.map((f) => f.path)).toEqual(["a.ts"]);
  });

  it("a failed open is retried for the same set after 30 s, not before", async () => {
    let t = 1_000;
    const { residual, session } = setup([], { now: () => t });
    session.openPath.mockImplementation(async () => {
      session.error.value = "boom";
    });
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(1);
    t += REOPEN_RETRY_MS - 1;
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(1);
    t += 1;
    session.openPath.mockImplementation(async () => {
      session.files.value = [file("a.ts", 1)];
    });
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(2);
    expect(residual.unreadable.value).toBeNull();
  });

  it("a path still missing after a successful open is not retried, even after 30 s", async () => {
    let t = 0;
    const { residual, session } = setup([file("a.ts", 1)], { now: () => t });
    await residual.sync(["a.ts", "ghost.ts"]);
    t += REOPEN_RETRY_MS * 2;
    await residual.sync(["a.ts", "ghost.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(1);
  });

  it("a finish failing after a failed decision keeps the decision's error", async () => {
    const { residual, deps } = setup([file("a.ts", 1)], { stageFails: true });
    deps.operation.mockRejectedValueOnce(new Error("unmerged files"));
    const deciding = residual.resolveHunk("a.ts", 0, "theirs");
    const finishing = residual.finish();
    await Promise.all([deciding, finishing]);
    expect(residual.error.value).toBe(tw("integration.saveFailed", "a.ts", "index.lock exists"));
  });

  it("reload drops the held files: the next sync opens the same set again from disk", async () => {
    const { residual, session, calls } = setup([]);
    session.openPath.mockImplementation(async () => {
      session.files.value = [file("a.ts", 1, "a from disk")];
    });
    await residual.sync(["a.ts"]);
    session.files.value = [file("a.ts", 1, "a edited in memory")];
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(1);

    await residual.reload();
    expect(session.files.value).toEqual([]);
    expect(calls).toContain("reset");
    await residual.sync(["a.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(2);
    expect(session.files.value.map((f) => f.content)).toEqual(["a from disk"]);
  });

  it("reload waits for the queue: a decision in flight is applied before the files are dropped", async () => {
    const { residual, session, calls } = setup([file("a.ts", 2)]);
    let release!: () => void;
    session.resolveHunkManual.mockImplementationOnce(async (p: string, i: number, c: string) => {
      await new Promise<void>((r) => (release = r));
      calls.push(`hunk:${p}:${i}:${c}`);
    });
    const deciding = residual.resolveHunk("a.ts", 0, "ours");
    const reloading = residual.reload();
    await Promise.resolve();
    expect(calls).not.toContain("reset");
    release();
    await Promise.all([deciding, reloading]);
    expect(calls).toEqual(["hunk:a.ts:0:ours", "reset"]);
  });

  it("reload clears unreadable: the next sync says again what it cannot read", async () => {
    const { residual, session } = setup([]);
    await residual.sync(["ghost.ts"]);
    expect(residual.unreadable.value).not.toBeNull();
    await residual.reload();
    expect(residual.unreadable.value).toBeNull();
    await residual.sync(["ghost.ts"]);
    expect(session.openPath).toHaveBeenCalledTimes(2);
  });
});
