/**
 * The sidebar notice's logic: terminal sessions from before a window reload
 * that no tab took (one in a task's subfolder, outside every task, or ended).
 * Close asks first only when it would stop a running agent.
 */
import { computed, type ComputedRef } from "vue";
import { deepestContaining } from "../composables/terminalRestore";
import { defaultTabTitle, type TerminalTabType } from "../composables/useTerminalSessions";
import type { TerminalSessionInfo } from "../utils/backend";
import { tw } from "../utils/workspaceStrings";
import type { ConfirmOptions } from "./useConfirmDialog";

export interface UnclaimedRow {
  info: TerminalSessionInfo;
  /** A running agent: closing it stops work in progress. */
  agent: boolean;
  /** The task path holding the cwd (the deepest one), or null. */
  openIn: string | null;
}

/** Kinds that are not an agent: a plain shell and a run-hook command. */
const NOT_AGENT = new Set(["shell", "command"]);

/** A session's kind as shown: shell and command translated, an agent by its product name. */
export function kindLabel(kind: string): string {
  if (kind === "shell") return tw("unclaimed.kindShell");
  if (kind === "command") return tw("unclaimed.kindCommand");
  // A background run (`run:<agent>`) is named by its agent.
  const name = defaultTabTitle((kind.startsWith("run:") ? kind.slice(4) : kind) as TerminalTabType);
  // An unknown kind falls to "shell" there: show the kind itself rather than a wrong label.
  return name === "shell" ? kind : name;
}

export function useUnclaimedSessions(deps: {
  unclaimed: () => readonly TerminalSessionInfo[];
  taskPaths: () => readonly string[];
  /** terminalClose, then takeUnclaimed. */
  close(id: number): Promise<void>;
  /** Lists the session as a tab of the task at `path` and selects that task. */
  openInTask(path: string, info: TerminalSessionInfo): Promise<void>;
  confirm(o: ConfirmOptions): Promise<boolean>;
}): {
  rows: ComputedRef<UnclaimedRow[]>;
  closeOne(id: number): Promise<void>;
  closeAll(): Promise<void>;
  open(id: number): Promise<void>;
} {
  const rows = computed<UnclaimedRow[]>(() => {
    const paths = deps.taskPaths();
    return deps.unclaimed().map((info) => ({
      info,
      agent: info.alive && !NOT_AGENT.has(info.kind),
      openIn: deepestContaining(info.cwd, paths),
    }));
  });

  function confirmStop(message: string): Promise<boolean> {
    return deps.confirm({
      title: tw("unclaimed.confirmTitle"),
      message,
      confirmLabel: tw("unclaimed.close"),
      danger: true,
    });
  }

  /** An adoption pass or Open in task may have taken a session while the dialog was open. */
  function stillUnclaimed(id: number): boolean {
    return deps.unclaimed().some((i) => i.id === id);
  }

  async function closeOne(id: number): Promise<void> {
    const row = rows.value.find((r) => r.info.id === id);
    if (!row) return;
    if (row.agent && !(await confirmStop(tw("unclaimed.confirmMsg", row.info.cwd)))) return;
    if (!stillUnclaimed(id)) return;
    await deps.close(id);
  }

  async function closeAll(): Promise<void> {
    // The list shrinks as each close lands: the rows asked about are the ones closed.
    const all = rows.value;
    if (all.length === 0) return;
    if (all.some((r) => r.agent) && !(await confirmStop(tw("unclaimed.confirmAllMsg")))) return;
    const ids = all.map((r) => r.info.id).filter(stillUnclaimed);
    const results = await Promise.allSettled(ids.map((id) => deps.close(id)));
    // Every close is tried; the first failure is still reported.
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  }

  async function open(id: number): Promise<void> {
    const row = rows.value.find((r) => r.info.id === id);
    if (!row?.openIn) return;
    await deps.openInTask(row.openIn, row.info);
  }

  return { rows, closeOne, closeAll, open };
}
