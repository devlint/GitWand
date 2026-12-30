/**
 * v4 restore points, pure: the task's agent-turn snapshots grouped by session,
 * and the texts of the restore pane (a point's name, what going back would
 * undo, the confirmation). Lazy: imported by the restore pane's code and, for
 * `restoreBusyReason`, statically by WorkspaceBody, itself lazy (the
 * workspace chunk); never from the main chunk.
 */
import type { SnapshotCompare, SnapshotMeta } from "../utils/backend";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import { samePath } from "./paths";

/** One agent session of the worktree and its restore points, newest first. */
export interface RestoreSession {
  key: string;
  agent: string;
  startedAtMs: number;
  points: SnapshotMeta[];
}

/** At most this many files are listed in the confirmation (commits come capped from the backend). */
export const CONFIRM_FILES_MAX = 20;

/**
 * The `agent-turn` snapshots of the worktree at `worktreePath` (`samePath`),
 * grouped by session key. Sessions newest first by their newest point; inside
 * a session, points newest first (the later turn first on a tie).
 */
export function groupRestorePoints(list: readonly SnapshotMeta[], worktreePath: string): RestoreSession[] {
  const byKey = new Map<string, RestoreSession>();
  for (const m of list) {
    if (m.kind !== "agent-turn" || !m.session || !m.worktree || !samePath(m.worktree.path, worktreePath)) continue;
    let s = byKey.get(m.session.key);
    if (!s) {
      s = { key: m.session.key, agent: m.session.agent, startedAtMs: m.session.startedAtMs, points: [] };
      byKey.set(m.session.key, s);
    }
    s.points.push(m);
  }
  const sessions = [...byKey.values()];
  for (const s of sessions) {
    s.points.sort((a, b) => b.timestampMs - a.timestampMs || (b.session?.turn ?? 0) - (a.session?.turn ?? 0));
  }
  sessions.sort((a, b) => b.points[0].timestampMs - a.points[0].timestampMs);
  return sessions;
}

/** The task's agent-turn points: the sum of `groupRestorePoints`' sessions' points. */
export function restorePointCount(list: readonly SnapshotMeta[], worktreePath: string): number {
  return groupRestorePoints(list, worktreePath).reduce((n, s) => n + s.points.length, 0);
}

/**
 * Why going back is refused now: an agent tab of the task is working or
 * waiting for an answer (checked at the click and again on confirm). Null
 * when none is.
 */
export function restoreBusyReason(tabs: readonly { status: string }[]): string | null {
  return tabs.some((t) => t.status === "working" || t.status === "blocked") ? tw("restore.agentWorking") : null;
}

/** "Before turn N", or "Before the session" for turn 0. */
export function pointName(m: SnapshotMeta): string {
  const n = m.session?.turn ?? 0;
  return n === 0 ? tw("restore.beforeSession") : tw("restore.beforeTurn", n);
}

/** What going back would undo: "undoes 2 files, 1 commit"; null when it would undo nothing (the row says nothing then). */
export function undoesSummary(c: SnapshotCompare): string | null {
  if (c.fileCount === 0 && c.commitCount === 0) return null;
  const parts = [
    c.fileCount > 0 ? twCount(c.fileCount, "restore.filesOne", "restore.filesOther") : "",
    c.commitCount > 0 ? twCount(c.commitCount, "restore.commitsOne", "restore.commitsOther") : "",
  ];
  return tw("restore.undoes", twJoin(parts));
}

/** The confirmation's title: "Go back to before turn N?" (or "…before the session?"). */
export function confirmTitle(m: SnapshotMeta): string {
  const n = m.session?.turn ?? 0;
  return n === 0 ? tw("restore.confirmTitleSession") : tw("restore.confirmTitleTurn", n);
}

/** "Restored to before turn N" (or "…before the session"). */
export function doneLine(m: SnapshotMeta): string {
  const n = m.session?.turn ?? 0;
  return n === 0 ? tw("restore.doneSession") : tw("restore.done", n);
}

function capped(lines: readonly string[], total: number): string[] {
  const out = lines.map((l) => `  ${l}`);
  if (total > lines.length) out.push(`  ${tw("restore.confirmMore", total - lines.length)}`);
  return out;
}

/**
 * The confirmation's text: the files that will change and the commits that
 * will leave the branch (each capped, "and N more"), the branch the task is
 * put back on when it differs, and the undo. Null compare: it says the
 * changes could not be read.
 */
export function restoreConfirmMessage(c: SnapshotCompare | null): string {
  const out: string[] = [];
  if (c === null) {
    out.push(tw("restore.confirmUnknown"));
  } else if (c.fileCount === 0 && c.commitCount === 0 && c.branchChange === null) {
    out.push(tw("restore.confirmNothing"));
  } else {
    if (c.fileCount > 0) {
      out.push(tw("restore.confirmFiles", c.fileCount));
      out.push(...capped(c.files.slice(0, CONFIRM_FILES_MAX), c.fileCount));
    }
    if (c.commitCount > 0) {
      if (out.length) out.push("");
      out.push(tw("restore.confirmCommits", c.commitCount));
      out.push(...capped(c.commits.map((k) => `${k.sha.slice(0, 7)} ${k.subject}`), c.commitCount));
    }
    if (c.branchChange !== null) {
      if (out.length) out.push("");
      out.push(c.branchChange.to === null ? tw("restore.confirmDetached") : tw("restore.confirmBranch", c.branchChange.to));
    }
  }
  out.push("", tw("restore.confirmUndo"));
  return out.join("\n");
}
