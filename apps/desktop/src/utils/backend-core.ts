/**
 * @file backend-core.ts
 *
 * Internal infrastructure shared by all backend sub-modules.
 *
 * Extracted from backend.ts (v2.11) so that per-domain modules
 * (backend-pr, backend-gitlab, backend-bitbucket, backend-ai) can
 * import these helpers without creating circular dependencies with backend.ts.
 *
 * NOT part of the public API surface — consumers should import from backend.ts.
 * Sub-modules (backend-pr.ts etc.) import from here.
 */

import { repoNotOpenedPath, wordRefusal } from "./repoRefusal";
import type { OnTerminalExit } from "./terminalEvents";

export const DEV_SERVER = "http://localhost:3001";

/**
 * Lightweight circuit-breaker for dev-server fetches.
 *
 * After THRESHOLD consecutive "Failed to fetch" (connection refused / server
 * down), all outgoing fetches are blocked for BACKOFF_MS milliseconds so the
 * browser doesn't spray thousands of failed requests into the Network tab.
 */
export const _cb = {
  failures:   0,
  openUntil:  0,
  THRESHOLD:  3,
  BACKOFF_MS: 15_000,
};

/**
 * Runs a dev-server request. Refused for a folder that is not opened: maybe
 * the server restarted and forgot the page's folders, so they are given back
 * and the request runs once more. A refusal that remains is thrown worded.
 */
async function devAdmitted<T>(run: () => Promise<T>, word = wordRefusal): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (repoNotOpenedPath(err) === null) throw err;
    if (!import.meta.env.DEV) throw word(err);
    await (await import("./devReadmit")).readmitKnownFolders();
    return run().catch((e) => {
      throw word(e);
    });
  }
}

/**
 * Thin wrapper around `fetch` that honours the circuit breaker. Throws on the
 * refusal of a folder; any other failed answer goes to the caller, unread.
 */
export function devFetch(input: RequestInfo, init?: RequestInit, word = wordRefusal): Promise<Response> {
  return devAdmitted(async () => {
    const res = await breakerFetch(input, init);
    if (res.status === 400) {
      const body = await res.clone?.().json().catch(() => null);
      if (repoNotOpenedPath(body?.error) !== null) throw new Error(body.error);
    }
    return res;
  }, word);
}

async function breakerFetch(input: RequestInfo, init?: RequestInit): Promise<Response> {
  if (Date.now() < _cb.openUntil) {
    throw new Error("dev-server unreachable (circuit breaker open)");
  }
  try {
    const res = await fetch(input, init);
    _cb.failures = 0;
    return res;
  } catch (err: any) {
    if (err?.name === "TypeError" && err?.message?.includes("fetch")) {
      _cb.failures += 1;
      if (_cb.failures >= _cb.THRESHOLD) {
        _cb.openUntil = Date.now() + _cb.BACKOFF_MS;
        console.warn(
          `[backend] dev-server unreachable after ${_cb.failures} attempts — ` +
          `polling paused for ${_cb.BACKOFF_MS / 1000}s`,
        );
        _cb.failures = 0;
      }
    }
    throw err;
  }
}

/** Check if we're inside a Tauri webview. */
export function isTauri(): boolean {
  return !!(window as any).__TAURI_INTERNALS__;
}

/**
 * Call a Tauri command via the invoke IPC bridge.
 *
 * `timeoutMs` controls the IPC timeout:
 *   - default 30 000 ms — safe for any read-only command
 *   - pass a higher value (e.g. 300 000) for network operations
 *   - pass `0` to disable the timeout entirely (AI prompts)
 * `word`: what words the refusal of a folder, and reports it.
 */
export async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>, timeoutMs = 30_000, word = wordRefusal): Promise<T> {
  const internals = (window as any).__TAURI_INTERNALS__;
  if (!internals?.invoke) {
    throw new Error("Tauri invoke not available");
  }
  const promise = Promise.resolve(internals.invoke(cmd, args) as Promise<T>).catch((err) => {
    throw word(err);
  });
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.finally(() => { if (timer) clearTimeout(timer); }),
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`IPC timeout after ${timeoutMs}ms: ${cmd}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * GET a dev-server route (`/api/…`) and parse its JSON; an error answer (a
 * failing status, or `{ error }`) throws with the server's message. The one
 * dev GET helper, shared by every backend-*.ts module.
 */
export async function devGet<T>(route: string, params: Record<string, string>, what: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}?${new URLSearchParams(params)}`, { method: "GET" });
  // A failing status may carry no JSON; a successful one must (a truncated or
  // non-JSON answer throws rather than reaching the caller as null).
  const data: unknown = res.ok ? await res.json() : await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `${what} failed: ${res.status}`);
  return data as T;
}

/**
 * Timeout presets for tauriInvoke.
 */
export const IPC_TIMEOUT = {
  /** Default — short read-only commands. */
  DEFAULT: 30_000,
  /** Network git operations: push, pull, fetch, clone. */
  NETWORK: 300_000,
  /** AI prompts — no timeout, can run arbitrarily long. */
  NONE: 0,
} as const;

/**
 * Dev-mode PTY open over Server-Sent Events. First SSE message is
 * `{"id": <number>}`; subsequent messages are raw output chunks (JSON-encoded
 * strings to preserve control bytes).
 */
export async function devTerminalOpen(
  cwd: string,
  opts: {
    shell?: string;
    agent?: string;
    resume?: string;
    guarded?: boolean;
    identity?: object | null;
    cols: number;
    rows: number;
    onExit?: (code: number | null) => void;
  },
  onOutput: (chunk: string) => void,
): Promise<number> {
  const params = new URLSearchParams({
    cwd,
    cols: String(opts.cols),
    rows: String(opts.rows),
  });
  if (opts.shell) params.set("shell", opts.shell);
  if (opts.agent) params.set("agent", opts.agent);
  if (opts.resume) params.set("resume", opts.resume);
  if (opts.guarded) params.set("guarded", "1");
  if (opts.identity) params.set("identity", JSON.stringify(opts.identity));
  return devPtyStream("/api/terminal-open", params, opts.onExit, onOutput);
}

/**
 * Dev-mode `terminal_attach`: the `/api/terminal-attach` SSE stream. The
 * server sends `{id}` first, then the session's buffer as one `{replay}` when
 * it is not empty, then live `{chunk}`s, or `{eof, code}` for a session that
 * already ended. An unknown id answers `{error: "session not found"}`.
 */
export async function devTerminalAttach(
  id: number,
  opts: { onExit?: (code: number | null) => void; onReplay?: (data: string) => void },
  onOutput: (chunk: string) => void,
): Promise<void> {
  const params = new URLSearchParams({ id: String(id) });
  await devPtyStream("/api/terminal-attach", params, opts.onExit, onOutput, opts.onReplay);
}

/**
 * The dev-server's PTY stream protocol, shared by `/api/terminal-open`,
 * `/api/worktree-run-hook` and `/api/terminal-attach`: `{id}` first, then a
 * `{replay}` (attach only), then `{chunk}`s, then `{eof, code}`. An `{error}`
 * before the id rejects (e.g. the hook's trust gate refused). A replay goes to
 * `onReplay`, or to `onOutput` when there is none.
 */
export function devPtyStream(
  route: string,
  params: URLSearchParams,
  onExit: OnTerminalExit | undefined,
  onOutput: (chunk: string) => void,
  onReplay?: (data: string) => void,
): Promise<number> {
  return devAdmitted(() => new Promise((resolve, reject) => {
    const es = new EventSource(`${DEV_SERVER}${route}?${params}`);
    let resolved = false;
    es.onmessage = (ev) => {
      const payload = JSON.parse(ev.data);
      if (!resolved && typeof payload?.error === "string") {
        es.close();
        reject(new Error(payload.error));
      } else if (!resolved && typeof payload?.id === "number") {
        resolved = true;
        resolve(payload.id);
      } else if (typeof payload?.replay === "string") {
        (onReplay ?? onOutput)(payload.replay);
      } else if (typeof payload?.chunk === "string") {
        onOutput(payload.chunk);
      } else if (payload?.eof) {
        const code = typeof payload.code === "number" ? payload.code : null;
        if (typeof payload.timedOutAfter === "number") onExit?.(code, payload.timedOutAfter);
        else onExit?.(code);
        // Fix 5 — Explicitly close the EventSource when the shell exits so that
        // the browser's built-in auto-reconnect logic does not fire and spawn an
        // untracked shell process by hitting /api/terminal-open again.
        es.close();
      }
    };
    es.onerror = () => {
      if (resolved) {
        // The PTY no longer dies with this stream: the dev server only drops
        // its sink and keeps the session for a later /api/terminal-attach. Still
        // close here rather than let EventSource auto-reconnect, which would
        // re-hit the route — /api/terminal-open would spawn a second, untracked
        // shell with an id the frontend can't address. Re-attaching is the
        // caller's choice, by id, after a reload.
        es.close();
      } else {
        // Initial connection failure before the id arrived (dev server down,
        // not yet started, etc.). Reject the Promise so the caller surfaces the
        // error instead of hanging forever with a ghost tab at sessionId=-1.
        es.close();
        reject(new Error(`dev server unreachable: ${route} SSE connection failed`));
      }
    };
  }));
}

/** Open dev-mode watch streams, keyed by subscription id. */
const _devWatchStreams = new Map<number, EventSource>();

/**
 * Dev-mode (`pnpm dev:web`) equivalent of the Tauri `watch_repo_start` Channel:
 * an SSE stream. The server sends `{ id }` first, then one message per
 * coalesced batch. Resolves with the subscription id; an `{ error }` before
 * the id (a folder nobody opened) rejects.
 *
 * `onClose`, if given, fires once if the stream dies *after* the subscription
 * started (dev server killed/restarted mid-session) — distinct from the
 * initial-connection failure, which rejects the returned Promise instead.
 */
export async function devWatchRepoOpen(
  cwd: string,
  onChange: (ev: { kinds: string[]; paths: string[]; truncated: boolean }) => void,
  onClose?: () => void,
): Promise<number> {
  const params = new URLSearchParams({ cwd });
  return devAdmitted(() => new Promise((resolve, reject) => {
    const es = new EventSource(`${DEV_SERVER}/api/watch-repo?${params}`);
    let resolved = false;
    let subscriptionId = -1;
    _devWatchStreams.set(-1, es); // placeholder replaced once the id arrives
    es.onmessage = (ev) => {
      const payload = JSON.parse(ev.data);
      if (!resolved && typeof payload?.id === "number") {
        resolved = true;
        subscriptionId = payload.id;
        _devWatchStreams.delete(-1);
        _devWatchStreams.set(payload.id, es);
        resolve(payload.id);
      } else if (!resolved && typeof payload?.error === "string") {
        es.close();
        _devWatchStreams.delete(-1);
        reject(new Error(payload.error));
      } else if (payload && Array.isArray(payload.kinds)) {
        onChange(payload);
      }
    };
    es.onerror = () => {
      es.close();
      if (!resolved) {
        reject(new Error("dev server unreachable: watch-repo SSE failed"));
        return;
      }
      // The stream died mid-session: the subscription is dead even though
      // nothing ever called devWatchRepoClose for it.
      _devWatchStreams.delete(subscriptionId);
      onClose?.();
    };
  }));
}

export function devWatchRepoClose(id: number): void {
  const es = _devWatchStreams.get(id);
  if (es) {
    es.close();
    _devWatchStreams.delete(id);
  }
}

/** One progress update from `git clone --progress` / `git fetch --progress`. */
interface DevCloneProgress {
  stage: string;
  percent: number;
  message: string;
}

/**
 * Dev-mode (`pnpm dev:web`) equivalent of the Tauri `git_clone` Channel: an
 * SSE stream that forwards `{stage,percent,message}` progress messages,
 * then resolves on `{done: dest}` or rejects on `{error}`.
 */
export async function devGitClone(
  url: string,
  dest: string,
  onProgress?: (p: DevCloneProgress) => void,
): Promise<string> {
  const params = new URLSearchParams({ url, dest });
  return new Promise((resolve, reject) => {
    const es = new EventSource(`${DEV_SERVER}/api/git-clone-stream?${params}`);
    es.onmessage = (ev) => {
      const payload = JSON.parse(ev.data);
      if (typeof payload?.done === "string") {
        es.close();
        resolve(payload.done);
      } else if (typeof payload?.error === "string") {
        es.close();
        reject(new Error(payload.error));
      } else if (typeof payload?.stage === "string") {
        onProgress?.(payload as DevCloneProgress);
      }
    };
    es.onerror = () => {
      es.close();
      reject(new Error("dev server unreachable: git-clone-stream SSE failed"));
    };
  });
}

/**
 * Dev-mode (`pnpm dev:web`) equivalent of the Tauri `git_fetch` Channel: an
 * SSE stream that forwards `{stage,percent,message}` progress messages,
 * then resolves with the final `{result}` (a `GitPushPullResult`-shaped
 * object). Mirrors the Rust command: a failed fetch resolves with
 * `result.success === false` rather than rejecting the promise.
 */
export async function devGitFetch(
  cwd: string,
  onProgress?: (p: DevCloneProgress) => void,
  remote?: string,
): Promise<{ success: boolean; message: string; conflicts?: boolean; refsChanged?: boolean }> {
  const params = new URLSearchParams({ cwd, ...(remote !== undefined ? { remote } : {}) });
  return devAdmitted(() => new Promise((resolve, reject) => {
    const es = new EventSource(`${DEV_SERVER}/api/git-fetch-stream?${params}`);
    es.onmessage = (ev) => {
      const payload = JSON.parse(ev.data);
      if (payload?.result) {
        es.close();
        resolve(payload.result);
      } else if (typeof payload?.error === "string") {
        es.close();
        reject(new Error(payload.error));
      } else if (typeof payload?.stage === "string") {
        onProgress?.(payload as DevCloneProgress);
      }
    };
    es.onerror = () => {
      es.close();
      reject(new Error("dev server unreachable: git-fetch-stream SSE failed"));
    };
  }));
}
