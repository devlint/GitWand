import { worktreeRunHook, type TerminalSessionInfo } from "../utils/backend";
import { typeForKind } from "../utils/terminalTabRecord";
import { t } from "./useI18n";
import { useSettings } from "./useSettings";
import {
  useTerminalSessions,
  onTabRemoved,
  defaultTabTitle,
  type TerminalTab,
  type TerminalTabType,
} from "./useTerminalSessions";

/** Output kept per tab while no terminal shows it; the oldest chunks go first. */
export const MAX_BUFFERED_CHARS = 4 * 1024 * 1024;

// `replay`: the chunk is output fed again after a window reload (see VtEmulator.write).
type Sink = (chunk: string, replay: boolean) => void;
const buffers = new Map<number, { chunks: { chunk: string; replay: boolean }[]; size: number }>();
const sinks = new Map<number, Sink>();
// Removed tabs: their late output (last PTY chunk, a hook's exit line) is
// dropped rather than buffered forever. Ids are never reused.
const removed = new Set<number>();

function forget(tabId: number): void {
  buffers.delete(tabId);
  sinks.delete(tabId);
  removed.add(tabId);
}
onTabRemoved(forget);

/** A tab's output: to the terminal attached to it, else buffered. */
export function routeOutput(tabId: number, chunk: string, replay = false): void {
  if (removed.has(tabId)) return;
  const sink = sinks.get(tabId);
  if (sink) return sink(chunk, replay);
  let buf = buffers.get(tabId);
  if (!buf) buffers.set(tabId, (buf = { chunks: [], size: 0 }));
  buf.chunks.push({ chunk, replay });
  buf.size += chunk.length;
  // A single chunk over the cap goes too: the buffer then ends empty.
  while (buf.size > MAX_BUFFERED_CHARS) buf.size -= buf.chunks.shift()!.chunk.length;
}

/** Flushes the tab's buffer to `sink`, then streams to it until detached. */
export function attachTerminal(tabId: number, sink: Sink): () => void {
  const chunks = buffers.get(tabId)?.chunks ?? [];
  // Taken out first: a sink that throws mid-flush gets nothing twice.
  buffers.delete(tabId);
  for (const { chunk, replay } of chunks) sink(chunk, replay);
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

let restoring: Promise<void> | null = null;

/**
 * Puts back the tabs of the page before a window reload, once per page; the
 * planner lives in a lazy chunk. Never rejects: a failed restore just leaves
 * no tabs.
 */
export function restoreTerminalSessions(): Promise<void> {
  if (!restoring) {
    const sessions = useTerminalSessions();
    sessions.beginRestore(
      import("./terminalRestore")
        .then((m) => m.runRestore())
        .catch((err) => console.error("[terminal] restore failed:", err)),
    );
    restoring = sessions.whenRestored();
  }
  return restoring;
}

type TabLook = { type: TerminalTabType; title?: string; titleManual?: boolean; readOnly?: boolean };

/** A tab under `scope` for a session the backend holds; `look` null: from its kind. */
export function attachExisting(
  scope: string,
  info: TerminalSessionInfo,
  look?: TabLook | null,
  opts?: { activate?: boolean },
): Promise<TerminalTab> {
  const sessions = useTerminalSessions();
  const l = look ?? (({ type, readOnly }) => ({ type, readOnly, title: defaultTabTitle(type) }))(typeForKind(info.kind));
  return sessions.attachSession(
    scope,
    info,
    l,
    (id, chunk, replay) => {
      routeOutput(id, chunk, replay);
      // Replayed output changed nothing in the repository since it was seen.
      if (!replay) sessions.notifyOutput(scope);
    },
    opts,
  );
}

/** Takes the unclaimed sessions `pick` accepts and lists them under `scope`. */
export async function adoptUnclaimed(scope: string, pick: (info: TerminalSessionInfo) => boolean): Promise<void> {
  const sessions = useTerminalSessions();
  const picked = sessions.unclaimed.value.filter(pick);
  await Promise.all(
    picked.map((i) => {
      const info = sessions.takeUnclaimed(i.id);
      // A session gone meanwhile leaves no tab (attachSession removes it).
      return info ? attachExisting(scope, info).catch(() => {}) : undefined;
    }),
  );
}

/** Reset all module-level state. Used in tests only. */
export function __resetOutputForTests(): void {
  restoring = null;
  buffers.clear();
  sinks.clear();
  removed.clear();
  // The sessions' test reset drops their listeners; registering twice is harmless.
  onTabRemoved(forget);
}
