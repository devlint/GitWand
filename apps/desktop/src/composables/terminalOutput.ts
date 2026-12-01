import { worktreeRunHook } from "../utils/backend";
import { t } from "./useI18n";
import { useSettings } from "./useSettings";
import { useTerminalSessions, onTabRemoved, type TerminalTab, type TerminalTabType } from "./useTerminalSessions";

/** Output kept per tab while no terminal shows it; the oldest chunks go first. */
export const MAX_BUFFERED_CHARS = 4 * 1024 * 1024;

const buffers = new Map<number, { chunks: string[]; size: number }>();
const sinks = new Map<number, (chunk: string) => void>();

function forget(tabId: number): void {
  buffers.delete(tabId);
  sinks.delete(tabId);
}
onTabRemoved(forget);

/** A tab's output: to the terminal attached to it, else buffered. */
export function routeOutput(tabId: number, chunk: string): void {
  const sink = sinks.get(tabId);
  if (sink) return sink(chunk);
  let buf = buffers.get(tabId);
  if (!buf) buffers.set(tabId, (buf = { chunks: [], size: 0 }));
  buf.chunks.push(chunk);
  buf.size += chunk.length;
  while (buf.size > MAX_BUFFERED_CHARS) buf.size -= buf.chunks.shift()!.length;
}

/** Flushes the tab's buffer to `sink`, then streams to it until detached. */
export function attachTerminal(tabId: number, sink: (chunk: string) => void): () => void {
  for (const chunk of buffers.get(tabId)?.chunks ?? []) sink(chunk);
  buffers.delete(tabId);
  sinks.set(tabId, sink);
  return () => {
    if (sinks.get(tabId) === sink) sinks.delete(tabId);
  };
}

/** Opens a terminal tab listed under `scope`, its output routed by tab id. */
export function openSession(scope: string, cwd: string, type?: TerminalTabType): Promise<TerminalTab> {
  const sessions = useTerminalSessions();
  const shell = useSettings().settings.value.terminalShell || undefined;
  // `type` carries the agent identity; `shell` is always the user's shell.
  const opts: { shell?: string; type?: TerminalTabType } = {};
  if (type) opts.type = type;
  if (shell) opts.shell = shell;
  return sessions.openTab(
    scope,
    cwd,
    (id, chunk) => {
      routeOutput(id, chunk);
      sessions.notifyOutput(scope);
    },
    type || shell ? opts : undefined,
  );
}

/**
 * Runs a worktree hook (`setup` or `teardown`) in a read-only terminal tab
 * listed under `scope`, and resolves with its exit code once it ends; it ends
 * on a ✓/✗ line. Rethrows when the hook cannot start.
 */
export async function runHookTab(
  hook: "setup" | "teardown",
  scope: string,
  cwd: string,
  path: string,
  name: string,
  hash: string,
): Promise<{ code: number | null; tabId: number }> {
  const sessions = useTerminalSessions();
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>((r) => (resolveExit = r));
  let tabId = -1;
  let pendingLine: string | null = null;
  const setup = hook === "setup";
  const tab = await sessions.openTab(
    scope,
    path,
    (id, chunk) => {
      routeOutput(id, chunk);
      sessions.notifyOutput(scope);
    },
    {
      type: "setup",
      title: setup ? t("worktree.setupTabTitle", name) : t("worktree.teardownTabTitle", name),
      readOnly: true,
      spawn: (onChunk, onExit) => worktreeRunHook(cwd, path, hook, hash, { cols: 80, rows: 24, onExit }, onChunk),
      onExit: (code) => {
        const line = code === 0
          ? `\r\n\x1b[32m✓ ${setup ? t("worktree.setupDone") : t("worktree.teardownDone")}\x1b[0m\r\n`
          : code === null
            ? `\r\n\x1b[31m✗ ${setup ? t("worktree.setupStopped") : t("worktree.teardownStopped")}\x1b[0m\r\n`
            : `\r\n\x1b[31m✗ ${setup ? t("worktree.setupFailedCode", code) : t("worktree.teardownFailedCode", code)}\x1b[0m\r\n`;
        if (tabId >= 0) routeOutput(tabId, line);
        else pendingLine = line;
        resolveExit(code);
      },
    },
  );
  tabId = tab.id;
  if (pendingLine) routeOutput(tabId, pendingLine);
  return { code: await exited, tabId };
}

/** Reset all module-level state. Used in tests only. */
export function __resetOutputForTests(): void {
  buffers.clear();
  sinks.clear();
  // The sessions' test reset drops their listeners; registering twice is harmless.
  onTabRemoved(forget);
}
