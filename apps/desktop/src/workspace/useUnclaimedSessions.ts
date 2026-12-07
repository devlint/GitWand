/**
 * The sidebar notice's logic: terminal sessions from before a window reload
 * that no tab took (one in a task's subfolder, outside every task, or ended).
 * Close asks first only when it would stop a running agent.
 */
import { computed, type ComputedRef } from "vue";
import { deepestContaining } from "../composables/terminalRestore";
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

  async function closeOne(id: number): Promise<void> {
    const row = rows.value.find((r) => r.info.id === id);
    if (!row) return;
    if (row.agent && !(await confirmStop(tw("unclaimed.confirmMsg", row.info.cwd)))) return;
    await deps.close(id);
  }

  async function closeAll(): Promise<void> {
    // The list shrinks as each close lands: the rows asked about are the ones closed.
    const all = rows.value;
    if (all.length === 0) return;
    if (all.some((r) => r.agent) && !(await confirmStop(tw("unclaimed.confirmAllMsg")))) return;
    const results = await Promise.allSettled(all.map((r) => deps.close(r.info.id)));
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
