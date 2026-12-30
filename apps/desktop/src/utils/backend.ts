/**
 * Backend abstraction layer.
 *
 * Provides the same API whether running inside Tauri (native) or
 * in a browser with the dev server (Node HTTP on port 3001).
 *
 * No static import of @tauri-apps/* — we access Tauri internals
 * at runtime via window.__TAURI_INTERNALS__ to avoid Vite resolution errors.
 *
 * v2.11 — Per-domain split for Vite chunk splitting:
 *   infrastructure → backend-core.ts
 *   GitHub PR + forge types + credentials → backend-pr.ts
 *   GitLab → backend-gitlab.ts
 *   Bitbucket → backend-bitbucket.ts
 *   AI providers → backend-ai.ts
 *
 * All 77 existing importers continue to use `import { ... } from './utils/backend'`
 * — this module re-exports the entire public API for backward compatibility.
 * Vite tree-shakes the re-exports so only functions reachable from each chunk
 * (main or lazy) are included in that chunk's output.
 */

// ─── Infrastructure (shared with sub-modules via backend-core.ts) ────────────
import type { Update } from "@tauri-apps/plugin-updater";
import { dispatchTerminalEvent, type OnTerminalExit, type TerminalEvent } from "./terminalEvents";
import { isTauri, tauriInvoke, devFetch, devGet, DEV_SERVER, IPC_TIMEOUT, devTerminalOpen, devTerminalAttach, devPtyStream, devWatchRepoOpen, devWatchRepoClose, devGitClone, devGitFetch } from './backend-core';
export { isTauri };
// ─── Cross-module type imports for workspace helpers ─────────────────────────
// PullRequest is defined in backend-pr.ts but used by workspacePrsAll here.
import type { PullRequest, AutoMergeState } from './backend-pr';
import { CLOSED_AUTO_MERGE } from './backend-pr';
import { repoNotOpenedPath, wordQuietly, wordRefusal, wordRows } from './repoRefusal';
// v3.5.0 — Secrets scanner IPC shapes, imported from @gitwand/core to avoid drift
// between the frontend, the Rust command, and the dev-server route.
import type { SecretFinding, SecretsScanConfig } from '@gitwand/core';
export type { SecretFinding, SecretsScanConfig };
// Detection layer 2 for Gitea (self-hosted, neutral hostname): resolved by
// matching configured account hosts rather than the URL. Static import is
// safe here: forge/types.ts only imports types from backend.ts, so there is
// no runtime cycle. useAccounts' module body does read localStorage at
// import time (it initialises a module-level ref via loadAccounts()), which
// is safe in every environment this code runs in: the Tauri webview and
// every browser provide localStorage synchronously, and src/test-setup.ts
// shims it for the node test environment.
import { useAccounts } from '../composables/useAccounts';
// It imports this module back, and calls it only once an identity is asked for.
import { commitIdentityFor } from '../composables/useIdentity';
// For the lazy wrappers of the same rule (`backend-integration.ts`, `backend-runs.ts`).
export { commitIdentityFor };
import { useI18n } from '../composables/useI18n';
import { reportSessionOnly } from './sessionOnly';

// ─── Folder picker callback ─────────────────────────────

/**
 * In browser mode, the UI layer (App.vue) registers a callback
 * that opens the FolderPicker modal and resolves with the selected path.
 * This avoids coupling backend.ts to any Vue component.
 */
let _browserFolderPicker: ((startDir?: string) => Promise<string | null>) | null = null;

/** Register the browser folder picker (called once from App.vue). */
export function registerBrowserFolderPicker(
  fn: (startDir?: string) => Promise<string | null>,
): void {
  _browserFolderPicker = fn;
}

// ─── Public API ──────────────────────────────────────────

export type PickPurpose = RepoOpenPurpose | "parent";

/**
 * Pick a folder, for one purpose: `repo` opens it for the backend, `scope`
 * opens nothing, `parent` allows a clone or a fork into it until the app quits.
 * The backend shows the native window; in the browser it is the FolderPicker
 * modal. `null` when cancelled; throws when the folder could not be opened.
 */
export async function pickFolder(purpose: PickPurpose, startDir?: string): Promise<string | null> {
  const locale = useI18n().locale.value;
  if (purpose === "parent") return repoPickParentDialog(locale, startDir);
  const picked = await repoOpenDialog(purpose, locale, startDir);
  if (!picked) return null;
  reportSessionOnly(picked.sessionOnly);
  return picked.path;
}

/** The FolderPicker modal, `dev:web`'s stand-in for the native dialog. */
async function pickFolderInBrowser(startDir?: string): Promise<string | null> {
  if (_browserFolderPicker) {
    return _browserFolderPicker(startDir);
  }
  // Fallback if no picker registered (shouldn't happen in practice)
  return window.prompt(
    "Chemin du repo avec des conflits Git :",
    startDir ?? "~/Documents/GitHub/Dendreo",
  );
}

// ─── Opened repositories ─────────────────────────────────
//
// The backend works only in folders the user opened through a native window.
// These commands show those windows and read the list; none lets the page add
// a folder by itself. In `dev:web` there is no native window: the page's own
// picker stands in for it, and a listed folder is opened without a question.

/** `scope`: a sub-folder of an opened repository, registers nothing. */
export type RepoOpenPurpose = "repo" | "scope";

export interface PickedFolder {
  path: string;
  /** `false`: no repository there (or a `scope`), so nothing was opened. */
  registered: boolean;
  /** Why access ends when the app quits; `null` when it was saved. */
  sessionOnly: string | null;
}

export interface ListedAnswer {
  admitted: string[];
  /** Missing, no repository, home-level, not displayable, replaced since, or declined. */
  leftOut: string[];
  /** Those whose disk did not answer in time: in no question. */
  noAnswer: string[];
  /** Why this ends when the app quits: the grants, or the fact that the migration ran. */
  sessionOnly: string | null;
}

export interface AdmissionReport {
  path: string;
  /** `not-a-repository`: no `.git` there or above. A broken one is `not-opened`. */
  state: "admitted" | "not-opened" | "not-a-repository" | "missing";
  /** Why access ends when the app quits; absent or `null` when it was saved. */
  sessionOnly?: string | null;
  /** Whether it is admitted for itself, and not as part of an opened repository. */
  isRoot?: boolean;
  /** The folder `path` leads to, whichever way it is written; `null` when it is missing. */
  folder?: string | null;
  /** Only in the answer to `without`: the opened folder that still covers this one. */
  coveredBy?: string | null;
}

export interface RegistryRow {
  path: string;
  /** `workspace-dir`, and `via` `workspace-file`: from an older version, opens nothing by itself. */
  kind: "repo" | "workspace-dir";
  /** Home-level: raw file access is limited to the files git tracks. */
  broad: boolean;
  via: "dialog" | "clone" | "migration" | "workspace-file";
  /** Seconds since the Unix epoch. */
  addedAt: number;
}

export interface RegistryList {
  repos: RegistryRow[];
  /** Where a list that could not be read was moved: an empty one is not all there was. */
  setAside: string | null;
}

/** POST to a registry route; an error answer throws with its message. */
async function devRegistryPost<T>(route: string, body: Record<string, unknown>): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? `Dev server error: ${res.status}`);
  return data as T;
}

/**
 * Show the folder picker and open what the user picks. `null` when they
 * cancel. `locale` is the language of the second question a home-level
 * repository asks.
 */
export async function repoOpenDialog(
  purpose: RepoOpenPurpose,
  locale?: string,
  startDir?: string,
): Promise<PickedFolder | null> {
  if (isTauri()) {
    return tauriInvoke<PickedFolder | null>(
      "repo_open_dialog",
      { purpose, locale, startDir },
      IPC_TIMEOUT.NONE,
    );
  }
  const path = await pickFolderInBrowser(startDir);
  return path ? devRegistryPost<PickedFolder>("/api/repo-open", { purpose, path }) : null;
}

/**
 * Show the folder picker for the folder a clone or a fork goes into. The
 * backend remembers it until the app quits, and refuses any other.
 */
export async function repoPickParentDialog(locale?: string, startDir?: string): Promise<string | null> {
  if (isTauri()) {
    return tauriInvoke<string | null>(
      "repo_pick_parent_dialog",
      { locale, startDir },
      IPC_TIMEOUT.NONE,
    );
  }
  const path = await pickFolderInBrowser(startDir);
  return path ? devRegistryPost<string>("/api/repo-pick-parent", { path }) : null;
}

/**
 * Ask to open the folders known before the registry existed: accepted a single
 * time, at most 25; a long list takes several questions in a row.
 */
export async function repoAdmitListed(
  request: { reason: "migration"; paths: string[] },
  locale?: string,
): Promise<ListedAnswer> {
  if (isTauri()) {
    return tauriInvoke<ListedAnswer>("repo_admit_listed", { ...request, locale }, IPC_TIMEOUT.NONE);
  }
  return devRegistryPost<ListedAnswer>("/api/repo-admit-listed", request);
}

/**
 * Whether the backend may work in each of `paths`. Asks and changes nothing.
 * Without a limit of its own, as a dead disk never answers: `useRepoAdmission`
 * gives up in time, and hears of a disk that comes back.
 * `without`: the answers had that folder been forgotten (`repoRegistryForget`).
 */
export async function repoAdmissionCheck(paths: string[], without?: string): Promise<AdmissionReport[]> {
  if (isTauri()) {
    return tauriInvoke<AdmissionReport[]>("repo_admission_check", { paths, without }, IPC_TIMEOUT.NONE);
  }
  const ask = () => devRegistryPost<AdmissionReport[]>("/api/repo-admission-check", { paths, without });
  const reports = await ask();
  if (import.meta.env.DEV && without === undefined && reports.some((r) => r.state === "not-opened")) {
    // Maybe the dev-server restarted, and forgot them.
    if (await (await import("./devReadmit")).readmitKnownFolders()) return ask();
  }
  return reports;
}

/**
 * The folders the user opened, as they are stored: one that is gone, or whose
 * disk does not answer, is there too. Throws when the list cannot be read.
 */
export async function repoRegistryList(): Promise<RegistryList> {
  if (isTauri()) {
    return tauriInvoke<RegistryList>("repo_registry_list");
  }
  const res = await devFetch(`${DEV_SERVER}/api/repo-registry`);
  if (!res.ok) throw new Error(`Dev server error: ${res.status}`);
  return res.json();
}

/**
 * Remove access to a folder, spelled as `repoRegistryList` gives it. `false`
 * when it was not in the list; throws when the removal could not be saved.
 */
export async function repoRegistryForget(path: string): Promise<boolean> {
  if (isTauri()) {
    return tauriInvoke<boolean>("repo_registry_forget", { path });
  }
  return devRegistryPost<boolean>("/api/repo-registry-forget", { path });
}

/**
 * List conflicted files in a Git repository.
 */
export async function getConflictedFiles(cwd: string): Promise<string[]> {
  if (isTauri()) {
    return tauriInvoke<string[]>("get_conflicted_files", { cwd });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/conflicted-files?cwd=${encodeURIComponent(cwd)}`,
  );
  if (!res.ok) throw new Error(`Dev server error: ${res.status}`);
  const data = await res.json();
  return data.files;
}

export interface TreeConflict {
  path: string;
  /** git short-status code, e.g. "UD", "DU", "DD", "AU", "UA" */
  code: string;
  hasBase: boolean;
  hasOurs: boolean;
  hasTheirs: boolean;
  /** Set when a side is one: listed with both sides too, since there is no text to merge. */
  kind?: "symlink" | "submodule" | null;
}

/**
 * Return unmerged paths settled by choosing a side, not by merging text:
 * modify/delete, both-deleted, and any link or submodule (`kind`). Content
 * conflicts of ordinary files are excluded, the conflict flow handles them.
 */
export async function getTreeConflicts(cwd: string): Promise<TreeConflict[]> {
  if (isTauri()) {
    return tauriInvoke<TreeConflict[]>("get_tree_conflicts", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/tree-conflicts?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Dev server error: ${res.status}`);
  const data = await res.json();
  return data.conflicts;
}

export async function resolveTreeConflict(
  cwd: string,
  path: string,
  choice: "ours" | "theirs" | "delete",
): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("resolve_tree_conflict", { cwd, path, choice });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/resolve-tree-conflict`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path, choice }),
  });
  if (!res.ok) throw new Error(`Failed to resolve tree conflict: ${res.status}`);
}

/**
 * Those of `paths`, named from the root of the checkout as `getConflictedFiles`
 * does, whose file on disk still holds conflict markers, looked for in its
 * bytes, whatever its encoding, at the lengths git uses for it. Absent
 * files, links and submodules hold none; a file that cannot be read throws.
 */
export async function leftoverConflictMarkers(cwd: string, paths: string[]): Promise<string[]> {
  if (isTauri()) {
    return tauriInvoke<string[]>("leftover_conflict_markers", { cwd, paths });
  }
  const res = await devFetch(`${DEV_SERVER}/api/leftover-conflict-markers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

export interface ReconstructedConflict {
  content: string;
  wtMatchesSide: boolean;
  /** Declared `binary` in .gitattributes: git keeps our side, without markers. */
  declaredBinary?: boolean;
}

export async function reconstructConflict(
  cwd: string,
  path: string,
): Promise<ReconstructedConflict> {
  if (isTauri()) {
    return tauriInvoke<ReconstructedConflict>("reconstruct_conflict", { cwd, path });
  }
  const res = await devFetch(`${DEV_SERVER}/api/reconstruct-conflict`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path }),
  });
  if (!res.ok) throw new Error(`Failed to reconstruct conflict: ${res.status}`);
  return res.json();
}

/**
 * Read a file's content.
 */
export async function readFile(cwd: string, path: string): Promise<string> {
  if (isTauri()) {
    // Rust backend validates that `path`, resolved under `cwd`, stays inside cwd.
    return tauriInvoke<string>("read_file", { cwd, path });
  }
  const res = await devFetch(`${DEV_SERVER}/api/read-file`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path }),
  });
  if (!res.ok) {
    // Surface the server's reason instead of a generic message: the Rust
    // backend rejects a non-UTF-8 file with "…: stream did not contain valid
    // UTF-8", and callers (and the parity suite) need the two paths to fail
    // the same way, not merely to succeed the same way (issue #188).
    const reason = await res.json().then((d) => d?.error).catch(() => null);
    throw new Error(reason || `Failed to read ${path}`);
  }
  const data = await res.json();
  return data.content;
}

/**
 * Write a file's content back to disk.
 */
/** `noFollow`: refuse a path that is, or goes through, a symlink, instead of writing its target. */
export async function writeFile(
  cwd: string,
  path: string,
  content: string,
  { noFollow = false }: { noFollow?: boolean } = {},
): Promise<void> {
  if (isTauri()) {
    // Rust backend validates that `path`, resolved under `cwd`, stays inside cwd.
    await tauriInvoke("write_file", { cwd, path, content, noFollow });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/write-file`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path, content, noFollow }),
  });
  if (!res.ok) {
    const reason = await res.json().then((d) => d?.error).catch(() => null);
    throw new Error(reason || `Failed to write ${path}`);
  }
}

/**
 * Shape returned by `readFileAtRevision`. Bytes are base64-encoded to cross
 * the IPC boundary without lossy JSON number-array serialization.
 */
export interface FileAtRevision {
  /** Base64-encoded file bytes. Empty string when `absent` is true. */
  bytesBase64: string;
  /** Length in bytes of the decoded payload. */
  byteLength: number;
  /** MIME type guessed from the path extension. */
  mime: string;
  /** True when the file does not exist at the requested revision. */
  absent: boolean;
}

/**
 * Read the raw bytes of a file at a specific git revision (or the working tree).
 *
 * Introduced for the v1.6.2 image-diff pipeline. Accepts any file type — the
 * caller decides how to decode. The path is always relative to `cwd`.
 *
 * - `rev === ""`  → read from disk (working tree, including modified/untracked)
 * - `rev === ":0"` → staged version (index)
 * - otherwise     → `git show <rev>:<path>` (HEAD, HEAD^, hash, branch, tag…)
 *
 * Returns `{ absent: true, bytesBase64: "" }` when the file does not exist at
 * the requested revision (e.g. an added file that is absent from HEAD).
 */
export async function readFileAtRevision(
  cwd: string,
  rev: string,
  path: string,
): Promise<FileAtRevision> {
  if (isTauri()) {
    const raw = await tauriInvoke<{
      bytes_base64: string;
      byte_length: number;
      mime: string;
      absent: boolean;
    }>("read_file_at_revision", { cwd, rev, path });
    return {
      bytesBase64: raw.bytes_base64,
      byteLength: raw.byte_length,
      mime: raw.mime,
      absent: raw.absent,
    };
  }
  const res = await devFetch(`${DEV_SERVER}/api/read-file-at-revision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, rev, path }),
  });
  if (!res.ok) throw new Error(`Failed to read ${path} at rev ${rev || "(working tree)"}`);
  return res.json();
}

// ─── Folder diff (v1.6.3) ────────────────────────────────

/**
 * One node in the folder diff tree. The root is a synthetic folder whose
 * `children` are the top-level changed paths (folders or files) — callers
 * render `root.children` directly.
 */
export interface FolderDiffNode {
  /** Repo-relative path, "" for the root. */
  path: string;
  /** Last path segment, "" for the root. */
  name: string;
  /** "folder" or "file". */
  kind: "folder" | "file";
  /** Status letter for files (A/M/D/R/C/T). `null` for folders and the root. */
  status: string | null;
  /** For renamed/copied files: original path before the rename. */
  oldPath: string | null;
  /** Aggregate changed-file count (1 for a file, sum of descendants for a folder). */
  filesChanged: number;
  /** Aggregate added lines (0 for binary files). */
  additions: number;
  /** Aggregate deleted lines (0 for binary files). */
  deletions: number;
  /** True when the file reports as binary in `git diff --numstat`. */
  binary: boolean;
  /** Child entries, pre-sorted folders-first then alphabetical by name. */
  children: FolderDiffNode[];
}

/**
 * Get the folder-aggregated diff tree between two git revisions.
 *
 * Ref semantics:
 * - `refA === "" && refB === ""` → working tree vs HEAD (default diff flow)
 * - `refA` set, `refB === ""`    → working tree vs refA
 * - both set                     → refB relative to refA (`git diff refA refB`)
 *
 * The returned tree has stats (additions, deletions, filesChanged) propagated
 * up from each changed file to every ancestor folder. Renames are detected
 * via `--find-renames` and attached to the new path's node with `oldPath` set.
 */
export async function folderDiff(
  cwd: string,
  refA: string,
  refB: string,
): Promise<FolderDiffNode> {
  if (isTauri()) {
    // Rust struct already serializes with rename_all = "camelCase", so no
    // field translation is needed here — the shape matches FolderDiffNode.
    return await tauriInvoke<FolderDiffNode>("folder_diff", { cwd, refA, refB });
  }
  const res = await devFetch(`${DEV_SERVER}/api/folder-diff`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, refA, refB }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`folder_diff failed: ${body || res.statusText}`);
  }
  return res.json();
}

// ─── Directory listing (for FolderPicker) ────────────────

export interface DirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface ListDirResult {
  current: string;
  parent: string | null;
  home: string;
  dirs: DirEntry[];
}

/**
 * List directories in a given path. Used by FolderPicker, which stands in for
 * the native folder dialogs in a browser: the app has no such command, the
 * page may not look at folders nobody opened.
 */
export async function listDir(dirPath?: string): Promise<ListDirResult> {
  const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
  const res = await devFetch(`${DEV_SERVER}/api/list-dir${qs}`);
  if (!res.ok) throw new Error(`Failed to list directory: ${res.status}`);
  return res.json();
}

// ─── One working-tree directory (Files view, v3.11.2) ────────────────

/** One entry of `listRepoDir`. `path` is repo-relative with `/` separators. */
export interface RepoDirEntry {
  name: string;
  path: string;
  /** Symlinks are reported, never followed. */
  kind: "file" | "dir" | "symlink";
  /** Matched by an ignore rule and not tracked. Only returned when requested. */
  ignored: boolean;
  /** Byte length for files; 0 for directories and symlinks. */
  size: number;
}

export interface RepoDirListing {
  entries: RepoDirEntry[];
  /** More than 5,000 listable entries: only the first 5,000 are returned. */
  truncated: boolean;
}

/**
 * List one directory of the working tree (`dir` is repo-relative, "" for the
 * root). `.git` is never listed. Ignored entries are dropped unless
 * `includeIgnored`, in which case they come back with `ignored: true`.
 */
export async function listRepoDir(
  cwd: string,
  dir: string,
  includeIgnored: boolean,
): Promise<RepoDirListing> {
  if (isTauri()) {
    return tauriInvoke<RepoDirListing>("list_repo_dir", { cwd, dir, includeIgnored });
  }
  const res = await devFetch(`${DEV_SERVER}/api/list-repo-dir`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, dir, includeIgnored }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `list_repo_dir failed: ${res.status}`);
  }
  return res.json();
}

// ─── Git status ────────────────────────────────────────────

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  oldPath?: string;
}

export interface GitStatus {
  branch: string;
  remote: string | null;
  /**
   * True when a remote-tracking branch matching the current branch exists,
   * even without a configured upstream (`@{u}`). Lets the UI distinguish
   * "never pushed" (offer Publish) from "pushed but not tracked" (offer Push).
   */
  remoteBranchExists: boolean;
  ahead: number;
  behind: number;
  mainCommitCount: number;
  /** Push remote when it differs from upstream (fork / triangular workflow). */
  pushRemote: string | null;
  /**
   * The branch pushes to an address instead of a remote (`gh pr checkout` of a
   * fork), or its remotes could not be read: what it has there is not known.
   */
  pushToAddress?: boolean;
  /** Commits ahead of the push remote (relevant when pushRemote differs from remote). */
  aheadPush: number;
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: string[];
  conflicted: string[];
}

/**
 * Get the full status of a Git repository.
 *
 * @param cwd  Repository path.
 * @param pathspec  When set, scope the status to this sub-tree (passed as
 *                  `-- <path>`). Used by the monorepo scope feature (v2.21.0).
 *                  When set, the Rust side skips the libgit2 fast path and uses
 *                  the CLI with the pathspec.
 */
export async function getGitStatus(cwd: string, pathspec?: string): Promise<GitStatus> {
  if (isTauri()) {
    const raw = await tauriInvoke<{
      branch: string;
      remote: string | null;
      remote_branch_exists: boolean;
      ahead: number;
      behind: number;
      main_commit_count: number;
      push_remote: string | null;
      push_to_address: boolean;
      ahead_push: number;
      staged: Array<{ path: string; status: string; old_path?: string }>;
      unstaged: Array<{ path: string; status: string; old_path?: string }>;
      untracked: string[];
      conflicted: string[];
    }>("git_status", { cwd, pathspec: pathspec ?? null });

    return {
      branch: raw.branch,
      remote: raw.remote,
      remoteBranchExists: raw.remote_branch_exists ?? raw.remote != null,
      ahead: raw.ahead,
      behind: raw.behind,
      mainCommitCount: raw.main_commit_count,
      pushRemote: raw.push_remote ?? null,
      pushToAddress: raw.push_to_address,
      aheadPush: raw.ahead_push ?? 0,
      staged: raw.staged.map((f) => ({
        path: f.path,
        status: f.status as "added" | "modified" | "deleted" | "renamed",
        oldPath: f.old_path,
      })),
      unstaged: raw.unstaged.map((f) => ({
        path: f.path,
        status: f.status as "added" | "modified" | "deleted" | "renamed",
        oldPath: f.old_path,
      })),
      untracked: raw.untracked,
      conflicted: raw.conflicted,
    };
    }

    const res = await devFetch(`${DEV_SERVER}/api/git-status?cwd=${encodeURIComponent(cwd)}${pathspec ? `&pathspec=${encodeURIComponent(pathspec)}` : ""}`);
    if (!res.ok) throw new Error(`Failed to get git status: ${res.status}`);
    const data = await res.json();
    // dev-server doesn't compute push remote — fill defaults
    return { pushRemote: null, aheadPush: 0, mainCommitCount: 1, remoteBranchExists: data.remote != null, ...data };}

// ─── Git diff ──────────────────────────────────────────────

export interface DiffLine {
  type: "context" | "add" | "delete";
  content: string;
  oldLineNo?: number;
  newLineNo?: number;
  /** The line ends with `\r\n` (`content` leaves the `\r` out). */
  cr?: boolean;
  /** Last line of a file with no final newline. */
  noNewline?: boolean;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface GitDiff {
  path: string;
  hunks: DiffHunk[];
  /**
   * File-level status as reported by the diff's extended header
   * (`new file mode`, `deleted file mode`, `rename from/to`). Absent for a
   * plain in-place modification. Used by `patchBuilder` to emit the correct
   * `--- a/<path>` vs `--- /dev/null` header — a new file's patch must use
   * `/dev/null` as source or `git apply --cached` fails with "does not
   * exist in index" during a commit split.
   */
  status?: "added" | "modified" | "deleted" | "renamed";
  /** Original path for renames. */
  oldPath?: string;
  /** True when the "file" is actually a new untracked directory */
  isDirectory?: boolean;
  /** List of new files inside the directory (when isDirectory=true) */
  newFiles?: string[];
  /**
   * True when the directory carries its own `.git`. Git never looks inside
   * one, so `newFiles` is empty and the UI shows a dedicated panel rather
   * than a file list that leads back to this same directory (issue #183).
   */
  nestedRepo?: boolean;
  /**
   * P2.4 — When set, the raw `git diff` output exceeded the backend's
   * truncation threshold (5 MB). Hunks were parsed from the truncated
   * prefix. The value is the *original* byte size, suitable for showing
   * a "diff truncated at X MB" banner.
   */
  truncatedFromBytes?: number;
  /** Set when git printed `Binary files … differ`: a content change no hunk
   *  describes (multi-file diffs: `git_show`, the combined diff). */
  binary?: true;
}

/**
 * Get the diff for a specific file.
 */
export async function getGitDiff(
  cwd: string,
  path: string,
  staged: boolean,
): Promise<GitDiff> {
  if (isTauri()) {
    const raw = await tauriInvoke<{
      path: string;
      status?: GitDiff["status"];
      oldPath?: string;
      truncatedFromBytes?: number;
      isDirectory?: boolean;
      newFiles?: string[];
      nestedRepo?: boolean;
      hunks: Array<{
        header: string;
        old_start: number;
        old_count: number;
        new_start: number;
        new_count: number;
        lines: Array<{
          type: string;
          content: string;
          old_line_no?: number;
          new_line_no?: number;
        }>;
      }>;
    }>("git_diff", { cwd, path, staged });

    return {
      path: raw.path,
      // Already camelCase on the wire (explicit serde renames in types.rs).
      // Dropping them hid the 5 MB truncation banner and the untracked-
      // directory / nested-repo panel (issue #183) in the packaged app only.
      status: raw.status,
      oldPath: raw.oldPath,
      truncatedFromBytes: raw.truncatedFromBytes,
      isDirectory: raw.isDirectory,
      newFiles: raw.newFiles,
      nestedRepo: raw.nestedRepo,
      hunks: raw.hunks.map((h) => ({
        header: h.header,
        oldStart: h.old_start,
        oldCount: h.old_count,
        newStart: h.new_start,
        newCount: h.new_count,
        lines: h.lines.map((l) => ({
          type: l.type as "context" | "add" | "delete",
          content: l.content,
          oldLineNo: l.old_line_no,
          newLineNo: l.new_line_no,
        })),
      })),
    };
  }

  const qs = `?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}&staged=${staged}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-diff${qs}`);
  if (!res.ok) throw new Error(`Failed to get git diff: ${res.status}`);
  return res.json();
}

// ─── Git user ─────────────────────────────────────────────

export interface GitUser {
  name: string;
  email: string;
}

/**
 * Get the current git user from `git config user.name` / `git config user.email`.
 */
export async function getGitUser(cwd: string): Promise<GitUser> {
  if (isTauri()) {
    const raw = await tauriInvoke<{ name: string; email: string }>("git_get_user", { cwd });
    return { name: raw.name, email: raw.email };
  }
  const qs = `?cwd=${encodeURIComponent(cwd)}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-get-user${qs}`);
  if (!res.ok) return { name: "", email: "" };
  return res.json();
}

// ─── Git log ───────────────────────────────────────────────

export interface GitLogEntry {
  hash: string;
  hashFull: string;
  author: string;
  email: string;
  date: string;
  message: string;
  body: string;
  /** Parent commit full hashes */
  parents: string[];
  /** Ref decorations (branches, tags) */
  refs: string;
}

/**
 * Get recent commits from a Git repository.
 *
 * @param cwd  Repository path.
 * @param count  Max number of commits to return (default 50).
 * @param all  When `true`, include commits from all refs (`git log --all`).
 *             Default `true` → show commits from all branches.
 * @param author  When set, only show commits matching this author (passed as `--author`).
 * @param pathspec  When set, only show commits touching this sub-tree (passed as `-- <path>`).
 *                  Used by the monorepo scope feature (v2.21.0).
 */
export async function getGitLog(
  cwd: string,
  count?: number,
  all?: boolean,
  author?: string,
  offset?: number,
  branch?: string,
  pathspec?: string,
  since?: string,
): Promise<GitLogEntry[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<
      Array<{
        hash: string;
        hash_full: string;
        author: string;
        email: string;
        date: string;
        message: string;
        body: string;
        parents: string[];
        refs: string;
      }>
    >("git_log", { cwd, count: count ?? 100, all: all ?? true, author: author ?? null, offset: offset ?? 0, branch: branch ?? null, pathspec: pathspec ?? null, since: since ?? null });

    return raw.map((e) => ({
      hash: e.hash,
      hashFull: e.hash_full,
      author: e.author,
      email: e.email,
      date: e.date,
      message: e.message,
      body: e.body,
      parents: e.parents,
      refs: e.refs,
    }));
  }

  const qs = `?cwd=${encodeURIComponent(cwd)}&count=${count ?? 100}&all=${(all ?? true) ? "true" : "false"}${author ? `&author=${encodeURIComponent(author)}` : ""}${offset ? `&offset=${offset}` : ""}${branch ? `&branch=${encodeURIComponent(branch)}` : ""}${pathspec ? `&pathspec=${encodeURIComponent(pathspec)}` : ""}${since ? `&since=${encodeURIComponent(since)}` : ""}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-log${qs}`);
  if (!res.ok) throw new Error(`Failed to get git log: ${res.status}`);
  return res.json();
}

/**
 * Count reachable commits, mirroring `getGitLog`'s ref selection.
 *
 * Used by the monorepo scope feature (v2.21.0) to compute the hidden-commit
 * badge: `getGitRevCount(cwd)` (unscoped total) minus
 * `getGitRevCount(cwd, undefined, undefined, scope)` (scoped total).
 *
 * @param cwd  Repository path.
 * @param branch  Specific ref to count from; defaults to HEAD when `all` is falsy.
 * @param all  When `true`, count across all refs (`--all`).
 * @param pathspec  When set, only count commits touching this sub-tree.
 */
export async function getGitRevCount(
  cwd: string,
  branch?: string,
  all?: boolean,
  pathspec?: string,
): Promise<number> {
  if (isTauri()) {
    return tauriInvoke<number>("git_rev_count", {
      cwd,
      branch: branch ?? null,
      all: all ?? false,
      pathspec: pathspec ?? null,
    });
  }

  const qs = `?cwd=${encodeURIComponent(cwd)}${branch ? `&branch=${encodeURIComponent(branch)}` : ""}&all=${(all ?? false) ? "true" : "false"}${pathspec ? `&pathspec=${encodeURIComponent(pathspec)}` : ""}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-rev-count${qs}`);
  if (!res.ok) throw new Error(`Failed to get git rev count: ${res.status}`);
  const data = await res.json();
  return typeof data === "number" ? data : (data.count ?? 0);
}

/**
 * Fingerprint of what the Git Tree's all-refs log starts from and decorates:
 * refs, every worktree's HEAD and branch, stash entries
 * (`git_refs_fingerprint`). Compare for equality only.
 */
export async function getGitRefsFingerprint(cwd: string): Promise<string> {
  if (isTauri()) {
    return tauriInvoke<string>("git_refs_fingerprint", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-refs-fingerprint?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to get the refs fingerprint: ${res.status}`);
  return (await res.json()) as string;
}

// ─── Git stage / unstage ──────────────────────────────────────

/**
 * Stage files (git add).
 */
export async function gitStage(cwd: string, paths: string[]): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_stage", { cwd, paths });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths }),
  });
  if (!res.ok) throw new Error(`Failed to stage files: ${res.status}`);
}

/** Tracked paths that match an ignore rule (`git ls-files -ci --exclude-standard`). */
export interface TrackedIgnored {
  /** At most 500 repo-relative paths. */
  paths: string[];
  /** Uncapped number of matching tracked paths. */
  total: number;
  /** True when `paths` is shorter than `total`. */
  truncated: boolean;
}

/**
 * List tracked files that now match `.gitignore` / `.git/info/exclude`.
 */
export async function gitTrackedIgnored(cwd: string): Promise<TrackedIgnored> {
  if (isTauri()) {
    return tauriInvoke<TrackedIgnored>("git_tracked_ignored", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-tracked-ignored?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to list tracked ignored files: ${res.status}`);
  return res.json();
}

/**
 * Untrack files (git rm --cached): they stay on disk, the removal is staged.
 */
export async function gitUntrackPaths(cwd: string, paths: string[]): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_untrack_paths", { cwd, paths });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-untrack-paths`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths }),
  });
  if (!res.ok) throw new Error(`Failed to untrack files: ${res.status}`);
}

/**
 * Unstage files (git reset HEAD).
 */
export async function gitUnstage(cwd: string, paths: string[]): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_unstage", { cwd, paths });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-unstage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths }),
  });
  if (!res.ok) throw new Error(`Failed to unstage files: ${res.status}`);
}

/**
 * Stage a partial diff patch (git apply --cached).
 * Used for hunk/line-level staging.
 */
export async function gitStagePatch(cwd: string, patch: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_stage_patch", { cwd, patch });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stage-patch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, patch }),
  });
  if (!res.ok) throw new Error(`Failed to stage patch: ${res.status}`);
}

/**
 * Unstage a partial diff patch (git apply --cached --reverse).
 * Used for hunk/line-level unstaging.
 */
export async function gitUnstagePatch(cwd: string, patch: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_unstage_patch", { cwd, patch });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-unstage-patch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, patch }),
  });
  if (!res.ok) throw new Error(`Failed to unstage patch: ${res.status}`);
}

// ─── Git commit ───────────────────────────────────────────────

/**
 * Which project `cwd` belongs to: `key` is the same for each of its worktrees
 * and for every spelling of its path. Rejects for a folder without a main
 * worktree (bare repository, no repository).
 */
export async function repoIdentityKey(cwd: string): Promise<{ key: string; mainRoot: string }> {
  if (isTauri()) return tauriInvoke<{ key: string; mainRoot: string }>("repo_identity_key", { cwd });
  return devPost("/api/repo-identity-key", { cwd }, "Failed to find the repository");
}

/**
 * Who git would name as the committer of the next commit, `identity` applied;
 * null when it has nobody to name and would refuse the commit.
 */
export async function gitCommitterIdent(cwd: string): Promise<{ name: string; email: string } | null> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<{ name: string; email: string } | null>("git_committer_ident", { cwd, identity });
  }
  return devPost("/api/git-committer-ident", { cwd, identity }, "Failed to read who commits");
}

/**
 * Commit staged changes; returns the short hash.
 *
 * Like every command here that writes a commit or a tag, it is run with the
 * project's identity (`commitIdentityFor`), given to git for that command only:
 * the repository's git config is left untouched. `identity: true` in
 * `commandRegistry.ts` marks them.
 */
export async function gitCommit(cwd: string, message: string): Promise<string> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<string>("git_commit", { cwd, message, identity });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, message, identity }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to commit: ${res.status}`);
  }
  const data = await res.json();
  return data.hash;
}

export async function gitAmendCommit(cwd: string, message: string): Promise<string> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<string>("git_amend_commit", { cwd, message, identity });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-amend-commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, message, identity }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to amend commit: ${res.status}`);
  }
  const data = await res.json();
  return data.hash;
}

export interface GitSplitCommitResult {
  firstHash: string;
  secondHash: string;
}

/**
 * Split the HEAD commit into two commits by sequencing:
 *   reset --mixed HEAD^ → apply --cached (firstPatch) → commit (firstMessage)
 *                       → add -A . → commit (secondMessage)
 *
 * Requires a clean working tree. On any failure, rolls back to the original
 * HEAD via `git reset --hard` (best-effort).
 *
 * Works in both standalone (split HEAD directly) and rebase-edit-stop contexts.
 * In a rebase edit-stop, the caller is expected to run `git rebase --continue`
 * after a successful split.
 *
 * @param firstPatch  Unified diff of the hunks that should land in the FIRST
 *                    (new parent) commit. The remaining hunks land in the
 *                    second commit via `git add -A .`.
 * @param firstMessage Message for the first commit (often user-authored, empty by default).
 * @param secondMessage Message for the second commit (usually the original commit message).
 */
export async function gitSplitCommit(
  cwd: string,
  firstPatch: string,
  firstMessage: string,
  secondMessage: string,
): Promise<GitSplitCommitResult> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    const raw = await tauriInvoke<{ first_hash: string; second_hash: string }>(
      "git_split_commit",
      { cwd, firstPatch, firstMessage, secondMessage, identity },
    );
    return { firstHash: raw.first_hash, secondHash: raw.second_hash };
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-split-commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, firstPatch, firstMessage, secondMessage, identity }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to split commit: ${res.status}`);
  }
  const data = await res.json();
  return { firstHash: data.firstHash, secondHash: data.secondHash };
}

// ─── Git push / pull ──────────────────────────────────────────

export interface GitPushPullResult {
  success: boolean;
  message: string;
  conflicts?: boolean;
  /** Fetch only: whether any ref moved; absent when it could not be told (#287). */
  refsChanged?: boolean;
}

/**
 * Push to remote.
 *
 * When `setUpstream` is true, runs `git push --set-upstream origin HEAD`,
 * which publishes the current branch to a same-named branch on origin and
 * records it as the upstream. Used when pushing a branch that has no
 * tracking configured yet.
 *
 * `force` pushes with `--force-with-lease`. With `lease`, the lease is explicit
 * (`--force-with-lease=refs/heads/<branch>:<sha>`): the push is refused unless
 * the remote branch still sits on `sha`, whatever a later fetch brought in.
 */
export async function gitPush(
  cwd: string,
  setUpstream: boolean = false,
  force: boolean = false,
  lease?: { branch: string; sha: string },
): Promise<GitPushPullResult> {
  const leaseBranch = lease?.branch ?? null;
  const leaseSha = lease?.sha ?? null;
  if (isTauri()) {
    return tauriInvoke<GitPushPullResult>(
      "git_push",
      { cwd, setUpstream, force, leaseBranch, leaseSha },
      IPC_TIMEOUT.NETWORK,
    );
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-push`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, setUpstream, force, leaseBranch, leaseSha }),
  });
  // A refusal before git runs is the Rust command's `Err`: throw it.
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `git push failed (${res.status})`);
  return res.json();
}

/**
 * Pull strategy. "merge" → `--no-rebase`, "rebase" → `--rebase`,
 * "ff-only" → `--ff-only` (fetch + fast-forward atomically, refusing
 * anything non-fast-forward).
 */
export type PullStrategy = "merge" | "rebase" | "ff-only";

/**
 * Pull from remote with an explicit strategy. `autostash` parks any dirty
 * working-tree changes for the duration of the pull via `git --autostash` —
 * git itself (not GitWand) re-applies them afterward, including after a
 * `rebase --continue` / `merge --continue` / `--abort` if the pull stopped
 * mid-operation.
 */
export async function gitPull(
  cwd: string,
  strategy: PullStrategy = "merge",
  autostash: boolean = false,
): Promise<GitPushPullResult> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<GitPushPullResult>("git_pull", { cwd, strategy, autostash, identity }, IPC_TIMEOUT.NETWORK);
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-pull`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, strategy, autostash, identity }),
  });
  return res.json();
}

/** Result of `gitFastForwardToUpstream`. A refusal is a result, never a throw. */
export interface FastForwardResult {
  fastForwarded: boolean;
  /** `operation | detached | noUpstream | conflicts | localCommits | trackedEdits | gitRefused | upToDate` */
  reason?: string;
  /** git's own message when it refused the fast-forward. */
  stderr?: string;
  /** Commits advanced by (or behind by, when refused). */
  behind: number;
  branch?: string | null;
}

/**
 * Opt-in auto fast-forward: under the repo write lock, re-check every
 * repo-side condition and only then `merge --ff-only @{upstream}`.
 */
export async function gitFastForwardToUpstream(cwd: string): Promise<FastForwardResult> {
  if (isTauri()) {
    return tauriInvoke<FastForwardResult>("git_fast_forward_to_upstream", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-fast-forward-to-upstream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  return res.json();
}

/**
 * Fetch from remote (updates tracking info without merging). `onProgress`,
 * if given, receives live updates over a scoped IPC channel (v3.10.0) —
 * pass it only for user-initiated fetches; the background poller omits it
 * so the UI never flickers on an automatic tick.
 */
/** `remote`: fetch that remote instead of the default one. */
export async function gitFetch(
  cwd: string,
  onProgress?: (p: CloneProgress) => void,
  remote?: string,
): Promise<GitPushPullResult> {
  if (isTauri()) {
    const { Channel } = await import("@tauri-apps/api/core");
    const channel = new Channel<CloneProgress>();
    if (onProgress) channel.onmessage = onProgress;
    return tauriInvoke<GitPushPullResult>(
      "git_fetch",
      { cwd, onProgress: channel, remote: remote ?? null },
      IPC_TIMEOUT.NETWORK,
    );
  }
  return devGitFetch(cwd, onProgress, remote);
}

/**
 * Merge a branch into the current branch. `noFf` forces `--no-ff` (#177),
 * always creating a merge commit even when a fast-forward is possible.
 */
export async function gitMerge(cwd: string, branch: string, noFf: boolean = false): Promise<GitPushPullResult> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<GitPushPullResult>("git_merge", { cwd, branch, noFf, identity });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-merge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, branch, noFf, identity }),
  });
  return res.json();
}



// ─── Git repo operation state ─────────────────────────────────

/** The operations that can be in progress in a repository. */
export type OperationKind = "merge" | "cherry_pick" | "revert" | "rebase";
/** What can be done to the operation in progress. */
export type OperationActionKind = "continue" | "abort" | "skip";

/** Outcome of an operation action. See design §3: three outcomes, not two. */
export interface OperationActionResult {
  /** git did its work and stopped on a further conflict. Progress, not failure. */
  halted: boolean;
}

/**
 * Continue, abort or skip the operation in progress.
 *
 * Replaces the five per-operation wrappers, which disagreed on how failure was
 * reported. Rejects only when git actually refused; a halt on a further
 * conflict resolves with `halted: true`.
 */
export async function gitOperationAction(
  cwd: string,
  operation: OperationKind,
  action: OperationActionKind,
): Promise<OperationActionResult> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<OperationActionResult>("git_operation_action", {
      cwd,
      operation,
      action,
      identity,
    });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-operation-action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, operation, action, identity }),
  });
  const body = (await res.json()) as { halted?: boolean; error?: string };
  if (!res.ok) {
    throw new Error(body.error || "operation action failed");
  }
  return { halted: body.halted === true };
}

export interface RepoOperationState {
  /** "clean" | "rebase" | "rebase_interactive" | "merge" | "cherry_pick" | "revert" | "bisect" */
  state: 'clean' | 'rebase' | 'rebase_interactive' | 'merge' | 'cherry_pick' | 'revert' | 'bisect';
  /** True when there are still unresolved conflict markers in the working tree. */
  hasConflict: boolean;
  /** SHA of the commit being applied (REBASE_HEAD / MERGE_HEAD / …). */
  operationHead: string | null;
  /** Branch being rebased onto (from rebase-merge/head-name). */
  targetBranch: string | null;
  /** 1-based current step (0 when unknown). */
  step: number;
  /** Total steps (0 when unknown). */
  total: number;
}

/**
 * Reads the repository's current operation state directly from the .git
 * directory — reliable across all git locales.
 */
export async function gitRepoState(cwd: string): Promise<RepoOperationState> {
  if (isTauri()) {
    return tauriInvoke<RepoOperationState>("git_repo_state", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-repo-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  if (!res.ok) throw new Error(`git repo state failed: ${res.status}`);
  return res.json();
}


// ─── Guided bisect ────────────────────────────────────────────

/** A bisect in progress (`git_bisect_status`, commands/bisect.rs). */
export interface BisectStatus {
  /** A bisect is in progress; false once it has ended, every other field empty. */
  active: boolean;
  /** HEAD, the commit under test. */
  current: string | null;
  /** What End bisect returns to (branch name or hash). */
  start: string | null;
  bad: string | null;
  good: string[];
  skipped: string[];
  /** Commits left and estimated steps, once a bad and a good commit are known. */
  remaining: number | null;
  steps: number | null;
  /** Set once git cannot narrow further: one = the first bad commit, several = left by skips. */
  candidates: string[];
  /** [bad term, good term] ("bad"/"good" unless the bisect set its own). */
  terms: [string, string];
  /** Subject, author and date of the commit under test and the candidates. */
  commits: BisectCommit[];
  /** The last mark was recorded but git could not check out the next commit: `next` moves on. */
  pendingCheckout: boolean;
}

export interface BisectCommit {
  hash: string;
  subject: string;
  author: string;
  /** Author date, ISO 8601. */
  date: string;
}

/** `next` checks out the next commit to test after a `pendingCheckout`. */
export type BisectVerdict = "good" | "bad" | "skip" | "next";

async function bisectPost<T>(route: string, body: Record<string, unknown>): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? `${route} failed: ${res.status}`);
  return data as T;
}

export async function gitBisectStatus(cwd: string): Promise<BisectStatus> {
  if (isTauri()) return tauriInvoke<BisectStatus>("git_bisect_status", { cwd });
  const res = await devFetch(`${DEV_SERVER}/api/git-bisect-status?cwd=${encodeURIComponent(cwd)}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? `bisect status failed: ${res.status}`);
  return data as BisectStatus;
}

/**
 * Start a bisect between two commits (full hashes), ordered by ancestry.
 * With `keepOrder` ("Bisect from here"), `bad` must be HEAD and `good` an
 * ancestor of it: never swapped.
 */
export async function gitBisectStart(cwd: string, bad: string, good: string, keepOrder = false): Promise<BisectStatus> {
  // A checkout of the whole working tree, then the range walks: as long as a
  // network command on a large repo, not a 30 s read.
  if (isTauri()) return tauriInvoke<BisectStatus>("git_bisect_start", { cwd, bad, good, keepOrder }, IPC_TIMEOUT.NETWORK);
  return bisectPost<BisectStatus>("/api/git-bisect-start", { cwd, bad, good, keepOrder });
}

/**
 * Mark the commit under test. `expected` is the commit the user answered
 * for: refused (`bisect:moved`) when the commit under test is another one.
 */
export async function gitBisectMark(
  cwd: string,
  verdict: BisectVerdict,
  expected: string | null = null,
): Promise<BisectStatus> {
  if (isTauri()) return tauriInvoke<BisectStatus>("git_bisect_mark", { cwd, verdict, expected }, IPC_TIMEOUT.NETWORK);
  return bisectPost<BisectStatus>("/api/git-bisect-mark", { cwd, verdict, expected });
}

/**
 * End the bisect and check out what it started from; with `stay`, end it on
 * the current commit (when the start branch is gone or cannot be checked out).
 */
export async function gitBisectReset(cwd: string, stay = false): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_bisect_reset", { cwd, stay }, IPC_TIMEOUT.NETWORK);
    return;
  }
  await bisectPost<null>("/api/git-bisect-reset", { cwd, stay });
}

/**
 * Rebase the current branch onto `onto`, non-interactively.
 *
 * v3.11 — apply-from-preview needs to actually run the operation the Conflict
 * Predictor simulated. Returns `{ conflict }`, true when the rebase halted on
 * a conflict, so the caller drives continue/skip/abort exactly as it does
 * after `gitInteractiveRebase`.
 */
export async function gitRebaseOnto(
  cwd: string,
  onto: string,
): Promise<{ conflict: boolean }> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<{ conflict: boolean }>("git_rebase_onto", { cwd, onto, identity });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-rebase-onto`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, onto, identity }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error ?? `git rebase onto ${onto} failed`);
  }
  return res.json();
}

// ─── Stacked branches (v3.14) ───────────────────────────────────────
// Mirrors of the Rust types in src-tauri/src/stack/mod.rs, snake_case as
// serialized. `PendingRestack` is internal to Rust and not exposed here.

export type StackMoment = "parent_moved" | "parent_merged";
export type StackLayerState =
  | "up_to_date"
  | "out_of_date"
  | "parent_merged"
  | "parent_missing"
  | "base_lost";

export interface MergedParentHint {
  branch: string;
  number: number;
  head_ref_oid: string | null;
  /** The merged PR's merge commit (the squash): a moment-2 target must contain it. */
  merge_commit_oid: string | null;
}

export interface StackLayerStatus {
  branch: string;
  parent: string;
  base: string | null;
  parent_tip: string | null;
  state: StackLayerState;
  inherited: boolean;
  actionable: boolean;
  merge_signal: "forge" | "cherry" | "merge_commit" | null;
  merged_pr: number | null;
  parent_behind_upstream: number;
  top: string;
}

export interface FinalizedRestack {
  moment: StackMoment;
  bottom: string;
  merged_parent: string | null;
  new_parent: string | null;
  moved: string[];
  switched_back_to: string | null;
  switch_error: SwitchError | null;
  /** The merged parent when deleting it loses nothing (unchanged since merged, not checked out); else null. */
  delete_offer: DeleteOffer | null;
}

/** A merged parent that may be deleted, and the tip that was verified (the delete's compare-and-swap value). */
export interface DeleteOffer {
  branch: string;
  tip: string;
}

/** Why a finalize could not switch back to the branch the user was on. */
export interface SwitchError {
  branch: string;
  reason: string;
}

/** A pending restack record that could not be settled, by the top that holds it. */
export interface PendingError {
  top: string;
  error: string;
}

export interface StackReport {
  trunk: string | null;
  remote_trunk: string | null;
  layers: StackLayerStatus[];
  rebase_in_progress: boolean;
  finalized: FinalizedRestack | null;
  git_supports_restack: boolean;
  /** One per stuck record, sorted by top. */
  pending_errors: PendingError[];
}

export interface StackMeta {
  branch: string;
  parent: string;
  base: string | null;
}

/**
 * Why a restack plan is refused. The backend emits `rebase_in_progress`,
 * `up_to_date`, `git_too_old`, `detached`, `dirty`, `occupied`,
 * `occupied_rebasing`, `parent_behind`, `no_remote_trunk`,
 * `merged_work_missing` and `no_old_base` (`branch` names the target for
 * `merged_work_missing`). `fetch_failed` and
 * `stale_preview` are synthesized by the frontend (useStacks): the first from
 * a failed fetch, the second from a `git_restack` error starting with
 * "stale preview:". Rust never puts them in a plan's `refusal`.
 */
export type RestackRefusalCode =
  | "rebase_in_progress"
  | "up_to_date"
  | "git_too_old"
  | "detached"
  | "dirty"
  | "occupied"
  | "occupied_rebasing"
  | "parent_behind"
  | "no_remote_trunk"
  | "merged_work_missing"
  | "no_old_base"
  | "fetch_failed"
  | "stale_preview";

export interface RestackRefusal {
  code: RestackRefusalCode;
  message: string;
  /** The occupied branch, or the target (`parent_behind`, `merged_work_missing`). */
  branch: string | null;
  /** The worktree holding `branch` (`occupied`, `occupied_rebasing`). */
  path: string | null;
  /** The code's value: a commit count (`parent_behind`), a git version (`git_too_old`), a fetch error (`fetch_failed`), `"missing"` when the worktree's folder is not at its place, `"replaced"` when it no longer leads to the worktree (`occupied`, `occupied_rebasing`). */
  detail: string | null;
}

export interface RestackMovingRef {
  branch: string;
  in_stack: boolean;
  upstream: string | null;
  /** The push lease; null without an upstream, with a gone tracking ref, or when `push_block` is set. */
  remote_sha: string | null;
  /** Why this branch must not be pushed to its upstream (it tracks a local or another-named branch). */
  push_block: string | null;
}

export interface RestackPlan {
  moment: StackMoment;
  bottom: string;
  parent: string;
  onto_ref: string;
  onto_sha: string;
  upstream_sha: string;
  top: string;
  top_sha: string;
  moving: RestackMovingRef[];
  new_parent: string | null;
  refusal: RestackRefusal | null;
}

export interface PreviewedRestack {
  onto_sha: string;
  upstream_sha: string;
  top_sha: string;
  moving: string[];
}

/** POST a stack route on the dev-server; a non-ok response throws its `error`. */
async function devStackPost<T>(route: string, body: Record<string, unknown>, fallback: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error ?? fallback);
  }
  return res.json();
}

/** Stack layers of the repo, with each layer's state against its parent. */
export async function stackStatus(
  cwd: string,
  trunk: string | null,
  mergedParents: MergedParentHint[],
): Promise<StackReport> {
  if (isTauri()) {
    return tauriInvoke<StackReport>("stack_status", { cwd, configuredTrunk: trunk, mergedParents });
  }
  return devStackPost<StackReport>(
    "/api/stack-status",
    { cwd, configuredTrunk: trunk, mergedParents },
    "stack status failed",
  );
}

/** Declare `parent` as the stack parent of `branch`. */
export async function stackSetParent(
  cwd: string,
  branch: string,
  parent: string,
  trunk: string | null,
): Promise<StackMeta> {
  if (isTauri()) {
    return tauriInvoke<StackMeta>("stack_set_parent", { cwd, branch, parent, configuredTrunk: trunk });
  }
  return devStackPost<StackMeta>(
    "/api/stack-set-parent",
    { cwd, branch, parent, configuredTrunk: trunk },
    `set stack parent of ${branch} failed`,
  );
}

/** Remove `branch` from its stack. */
export async function stackUnset(cwd: string, branch: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke<void>("stack_unset", { cwd, branch });
    return;
  }
  await devStackPost<unknown>("/api/stack-unset", { cwd, branch }, `unset stack of ${branch} failed`);
}

/**
 * Delete the merged parent a restack offered to delete, only if it still
 * points at `tip` (compare-and-swap): a commit added since makes it fail
 * with "<branch> changed since the restack: not deleted …".
 */
export async function stackDeleteMergedParent(cwd: string, branch: string, tip: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke<void>("stack_delete_merged_parent", { cwd, branch, tip });
    return;
  }
  await devStackPost<unknown>(
    "/api/stack-delete-merged-parent",
    { cwd, branch, tip },
    `delete of ${branch} failed`,
  );
}

/** Plan the restack of the stack whose top is `branch` (read-only). */
export async function stackRestackPlan(
  cwd: string,
  branch: string,
  trunk: string | null,
  mergedParents: MergedParentHint[],
): Promise<RestackPlan> {
  if (isTauri()) {
    return tauriInvoke<RestackPlan>("stack_restack_plan", {
      cwd,
      branch,
      configuredTrunk: trunk,
      mergedParents,
    });
  }
  return devStackPost<RestackPlan>(
    "/api/stack-restack-plan",
    { cwd, branch, configuredTrunk: trunk, mergedParents },
    `restack plan for ${branch} failed`,
  );
}

/**
 * Run the restack the user previewed. `previewed` pins the plan the preview
 * showed; the backend refuses with `stale_preview` when the repo moved since.
 * `{ conflict }` is true when the rebase halted on a merge conflict.
 */
export async function gitRestack(
  cwd: string,
  branch: string,
  trunk: string | null,
  mergedParents: MergedParentHint[],
  previewed: PreviewedRestack,
): Promise<{ conflict: boolean }> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<{ conflict: boolean }>("git_restack", {
      cwd,
      branch,
      configuredTrunk: trunk,
      mergedParents,
      previewed,
      identity,
    });
  }
  return devStackPost<{ conflict: boolean }>(
    "/api/git-restack",
    { cwd, branch, configuredTrunk: trunk, mergedParents, previewed, identity },
    `restack of ${branch} failed`,
  );
}

/**
 * Force-push one local branch to its upstream under `--force-with-lease`
 * pinned to `leaseSha`, without checking it out.
 */
export async function gitPushBranch(
  cwd: string,
  branch: string,
  leaseSha: string,
): Promise<GitPushPullResult> {
  if (isTauri()) {
    return tauriInvoke<GitPushPullResult>("git_push_branch", { cwd, branch, leaseSha }, IPC_TIMEOUT.NETWORK);
  }
  return devStackPost<GitPushPullResult>(
    "/api/git-push-branch",
    { cwd, branch, leaseSha },
    `push of ${branch} failed`,
  );
}

/**
 * Start an interactive rebase with a caller-supplied todo list.
 * Returns `{ conflict }` — true when the rebase halted on a merge conflict.
 * Throws on a hard failure.
 */
export async function gitInteractiveRebase(
  cwd: string,
  base: string,
  todoLines: string[]
): Promise<{ conflict: boolean }> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<{ conflict: boolean }>("git_interactive_rebase", {
      cwd,
      base,
      todoLines,
      identity,
    });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-interactive-rebase`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, base, todoLines, identity }),
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok || data.error) {
    throw new Error(data.error ?? "interactive rebase failed");
  }
  return { conflict: !!data.conflict };
}

// ─── Git show (commit diff) ───────────────────────────────────

/**
 * Get the diff(s) for a specific commit.
 */
/** A `GitDiff` as serde emits it: hunk fields in snake_case. */
export interface RawGitDiff {
  path: string;
  hunks: Array<{
    header: string;
    old_start: number;
    old_count: number;
    new_start: number;
    new_count: number;
    lines: Array<{
      type: string;
      content: string;
      old_line_no?: number | null;
      new_line_no?: number | null;
    }>;
  }>;
  status?: string;
  oldPath?: string;
  truncatedFromBytes?: number;
  binary?: boolean;
}

/** Maps a Rust `GitDiff` (snake_case hunks) to the frontend `GitDiff`. */
export function mapRawGitDiff(d: RawGitDiff): GitDiff {
  return {
    path: d.path,
    hunks: d.hunks.map((h) => ({
      header: h.header,
      oldStart: h.old_start,
      oldCount: h.old_count,
      newStart: h.new_start,
      newCount: h.new_count,
      lines: h.lines.map((l) => ({
        type: l.type as "context" | "add" | "delete",
        content: l.content,
        // serde emits `null` for a side the line is not on.
        oldLineNo: l.old_line_no as number | undefined,
        newLineNo: l.new_line_no as number | undefined,
      })),
    })),
    status: d.status as GitDiff["status"],
    oldPath: d.oldPath,
    ...(d.truncatedFromBytes !== undefined ? { truncatedFromBytes: d.truncatedFromBytes } : {}),
    ...(d.binary === true ? { binary: true as const } : {}),
  };
}

export async function getGitShow(cwd: string, hash: string): Promise<GitDiff[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<RawGitDiff[]>("git_show", { cwd, hash });
    return raw.map(mapRawGitDiff);
  }

  const qs = `?cwd=${encodeURIComponent(cwd)}&hash=${encodeURIComponent(hash)}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-show${qs}`);
  if (!res.ok) throw new Error(`Failed to get commit diff: ${res.status}`);
  return res.json();
}

// ─── Combined diff (v3.15) ───────────────────────────────────

/** A selected commit, in replay order. */
export interface CombinedCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  /** Author date, strict ISO 8601. */
  date: string;
}

/** A file the replay could not merge: shown commit by commit. */
export interface CombinedFallbackFile {
  path: string;
  /**
   * `merge-tree` reported it (or its rename partner). `false` = a companion
   * that falls back conservatively: never describe it as a conflict.
   */
  conflicted: boolean;
  /** Replay order. */
  perCommit: { hash: string; diff: GitDiff }[];
  /**
   * Full hashes, at most 5; only for conflicted files. Conflicted with no
   * blocker = a conflict between selected commits.
   */
  blockers: string[];
}

export interface CombinedDiff {
  /** Full hash of the replay base; `null` = the empty tree. */
  base: string | null;
  /** Replay order (ancestors first). */
  commits: CombinedCommit[];
  /** Net diff, fallback files removed. */
  diffs: GitDiff[];
  /** `steps[i]` = `-U0` diff of commit i's replay, fallback files removed. */
  steps: GitDiff[][];
  fallback: CombinedFallbackFile[];
  /** The 16 MB payload budget cut steps (no markers) or entries (header-only). */
  truncated: boolean;
  /**
   * The entries the budget made header-only (sorted, unique): their
   * `truncatedFromBytes` is an estimated payload weight, not a file size over
   * the 5 MB per-file cap.
   */
  budgetOmitted: CombinedBudgetOmitted[];
}

/**
 * An entry the payload budget made header-only: a net entry (`commit: null`)
 * or the per-commit fallback section of `commit` — one path can have both,
 * only some of them cut.
 */
export interface CombinedBudgetOmitted {
  path: string;
  commit: string | null;
}

/** The Rust `CombinedDiff` payload: its `GitDiff`s keep snake_case hunks. */
export type RawCombinedDiff = Omit<CombinedDiff, "diffs" | "steps" | "fallback"> & {
  diffs: RawGitDiff[];
  steps: RawGitDiff[][];
  fallback: Array<Omit<CombinedFallbackFile, "perCommit"> & { perCommit: { hash: string; diff: RawGitDiff }[] }>;
};

/** Maps every `GitDiff` of the Rust payload with `mapRawGitDiff`. */
export function mapRawCombinedDiff(raw: RawCombinedDiff): CombinedDiff {
  return {
    base: raw.base,
    commits: raw.commits,
    diffs: raw.diffs.map(mapRawGitDiff),
    steps: raw.steps.map((step) => step.map(mapRawGitDiff)),
    fallback: raw.fallback.map((f) => ({
      path: f.path,
      conflicted: f.conflicted,
      perCommit: f.perCommit.map((p) => ({ hash: p.hash, diff: mapRawGitDiff(p.diff) })),
      blockers: f.blockers,
    })),
    truncated: raw.truncated,
    budgetOmitted: raw.budgetOmitted.map((o) => ({ path: o.path, commit: o.commit })),
  };
}

/**
 * Combined diff of 2 to 50 commits (any order), optionally limited to
 * `paths`. Throws the backend's message (invalid hash, bounds, unknown
 * commit, git too old) so the view can show it.
 */
export async function getCombinedDiff(cwd: string, hashes: string[], paths?: string[]): Promise<CombinedDiff> {
  if (isTauri()) {
    return mapRawCombinedDiff(await tauriInvoke<RawCombinedDiff>("git_combined_diff", { cwd, hashes, paths }));
  }

  const res = await devFetch(`${DEV_SERVER}/api/git-combined-diff`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(paths === undefined ? { cwd, hashes } : { cwd, hashes, paths }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Failed to get combined diff: ${res.status}`);
  }
  return res.json();
}

/** One commit of a file's `--follow` history and the file's name there
 *  (absent for a merge). */
export interface FileLineageEntry {
  hash: string;
  path?: string;
}

/**
 * Every commit of `path`'s `--follow` history (root-relative), newest first:
 * the names a file-history combined diff needs, without the log bodies.
 */
export async function getGitFileLineage(cwd: string, path: string): Promise<FileLineageEntry[]> {
  if (isTauri()) return tauriInvoke<FileLineageEntry[]>("git_file_lineage", { cwd, path });
  const res = await devFetch(`${DEV_SERVER}/api/git-file-lineage?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Failed to get file lineage: ${res.status}`);
  }
  return res.json();
}

// ─── Git blame ───────────────────────────────────────────────

export interface BlameLine {
  hash: string;
  hashFull: string;
  finalLine: number;
  origLine: number;
  author: string;
  authorDate: string;
  summary: string;
  content: string;
}

export type BlameAlgorithm = "histogram" | "patience" | "minimal" | "myers";

/**
 * Get blame info for a file.
 * @param algorithm diff algorithm passed to `git blame --diff-algorithm=<algo>`. Defaults to "histogram".
 */
export async function getGitBlame(cwd: string, path: string, algorithm: BlameAlgorithm = "histogram"): Promise<BlameLine[]> {
  if (isTauri()) {
    // Rust returns snake_case keys — map to camelCase
    const raw = await tauriInvoke<Array<{
      hash: string; hash_full: string; final_line: number; orig_line: number;
      author: string; author_date: string; summary: string; content: string;
    }>>("git_blame", { cwd, path, algorithm });
    return raw.map(r => ({
      hash: r.hash, hashFull: r.hash_full, finalLine: r.final_line, origLine: r.orig_line,
      author: r.author, authorDate: r.author_date, summary: r.summary, content: r.content,
    }));
  }
  const qs = `?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}&algorithm=${algorithm}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-blame${qs}`);
  if (!res.ok) throw new Error(`Failed to get blame: ${res.status}`);
  return res.json();
}

// ─── Git file log ────────────────────────────────────────────

export interface FileLogEntry {
  /**
   * The file's repo-root-relative name at this commit, from the `--follow`
   * walk (the old name before a rename). Set by `getGitFileLog` and
   * `getGitFileLogPickaxe`; absent from range results and merge commits.
   */
  path?: string;
  hashFull: string;
  hash: string;
  author: string;
  date: string;
  message: string;
  body: string;
}

/**
 * Get commit history for a specific file.
 */
export async function getGitFileLog(cwd: string, path: string, count = 50): Promise<FileLogEntry[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<Array<{ path?: string; hash_full: string; hash: string; author: string; date: string; message: string; body: string }>>("git_file_log", { cwd, path, count });
    return raw.map(r => ({ ...(r.path !== undefined ? { path: r.path } : {}), hashFull: r.hash_full, hash: r.hash, author: r.author, date: r.date, message: r.message, body: r.body }));
  }
  const qs = `?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}&count=${count}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-file-log${qs}`);
  if (!res.ok) throw new Error(`Failed to get file log: ${res.status}`);
  return res.json();
}

export type PickaxeMode = "S" | "G";

/**
 * Pickaxe search: find commits where `search` was added or removed in `path`.
 * mode "S" = literal string match, "G" = regex match.
 */
export async function getGitFileLogPickaxe(cwd: string, path: string, search: string, mode: PickaxeMode = "S"): Promise<FileLogEntry[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<Array<{ path?: string; hash_full: string; hash: string; author: string; date: string; message: string; body: string }>>("git_file_log_pickaxe", { cwd, path, search, mode });
    return raw.map(r => ({ ...(r.path !== undefined ? { path: r.path } : {}), hashFull: r.hash_full, hash: r.hash, author: r.author, date: r.date, message: r.message, body: r.body }));
  }
  const qs = `?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}&search=${encodeURIComponent(search)}&mode=${mode}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-file-log-pickaxe${qs}`);
  if (!res.ok) throw new Error(`Failed to get pickaxe log: ${res.status}`);
  return res.json();
}

/**
 * Line-range history: commits that touched lines [startLine..endLine] in path.
 * Uses `git log -L <start>,<end>:<path>`.
 */
export async function getGitFileLogRange(cwd: string, path: string, startLine: number, endLine: number): Promise<FileLogEntry[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<Array<{ hash_full: string; hash: string; author: string; date: string; message: string; body: string }>>("git_file_log_range", { cwd, path, startLine, endLine });
    return raw.map(r => ({ hashFull: r.hash_full, hash: r.hash, author: r.author, date: r.date, message: r.message, body: r.body }));
  }
  const qs = `?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}&startLine=${startLine}&endLine=${endLine}`;
  const res = await devFetch(`${DEV_SERVER}/api/git-file-log-range${qs}`);
  if (!res.ok) throw new Error(`Failed to get range log: ${res.status}`);
  return res.json();
}

// ─── Git file diff between two commits ─────────────────────────

/**
 * Get diff for a specific file between two commits (time-travel diff).
 *
 * `fromPath` / `toPath`: the file's repo-root-relative name at each commit,
 * as `getGitFileLog` reported it (`FileLogEntry.path`). They are how a rename
 * between the two commits is followed; omitted, both default to `path`.
 */
export async function getGitFileDiff(
  cwd: string,
  path: string,
  fromHash: string,
  toHash: string,
  fromPath?: string,
  toPath?: string,
): Promise<GitDiff> {
  if (isTauri()) {
    const raw = await tauriInvoke<{
      path: string;
      truncatedFromBytes?: number;
      hunks: Array<{
        header: string;
        old_start: number;
        old_count: number;
        new_start: number;
        new_count: number;
        lines: Array<{
          type: string;
          content: string;
          old_line_no?: number;
          new_line_no?: number;
        }>;
      }>;
    }>("git_file_diff", { cwd, path, fromHash, toHash, fromPath, toPath });

    return {
      path: raw.path,
      // Already camelCase on the wire (serde rename in types.rs), like git_diff.
      truncatedFromBytes: raw.truncatedFromBytes,
      hunks: raw.hunks.map((h) => ({
        header: h.header,
        oldStart: h.old_start,
        oldCount: h.old_count,
        newStart: h.new_start,
        newCount: h.new_count,
        lines: h.lines.map((l) => ({
          type: l.type as "context" | "add" | "delete",
          content: l.content,
          oldLineNo: l.old_line_no,
          newLineNo: l.new_line_no,
        })),
      })),
    };
  }

  const params = new URLSearchParams({ cwd, path, from: fromHash, to: toHash });
  if (fromPath !== undefined) params.set("fromPath", fromPath);
  if (toPath !== undefined) params.set("toPath", toPath);
  const res = await devFetch(`${DEV_SERVER}/api/git-file-diff?${params}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to get file diff: ${res.status}`);
  }
  return res.json();
}

// ─── Git discard ──────────────────────────────────────────────

/**
 * Discard changes to tracked files (git restore) or delete untracked files (git clean -f).
 */
/**
 * v3.8: `snapshotsEnabled` carries the user's Time Machine setting to the
 * backend, which snapshots the repo before running this. Omitted means "no
 * opinion" and the backend snapshots; only an explicit `false` opts out.
 *
 * Returns that snapshot (or null when none was taken), so the undo
 * affordance can target this exact point rather than "whatever is newest by
 * the time the user clicks".
 */
export async function gitDiscard(cwd: string, paths: string[], untracked = false, snapshotsEnabled?: boolean): Promise<SnapshotMeta | null> {
  if (isTauri()) {
    return await tauriInvoke("git_discard", { cwd, paths, untracked, snapshotsEnabled });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-discard`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths, untracked, snapshotsEnabled }),
  });
  if (!res.ok) throw new Error(`Failed to discard changes: ${res.status}`);
  return ((await res.json()) as { snapshot?: SnapshotMeta | null }).snapshot ?? null;
}

/**
 * Append a path to the repo's .gitignore file.
 */
export async function gitAddToGitignore(cwd: string, path: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_add_to_gitignore", { cwd, path });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-gitignore`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path }),
  });
  if (!res.ok) throw new Error(`Failed to add to .gitignore: ${res.status}`);
}

// ─── Git branches ─────────────────────────────────────────────

export interface GitBranch {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  mainCommitCount: number;
  lastCommit: string;
  lastCommitDate: string;
}

/**
 * List all branches (local + remote).
 *
 * `defaultBranch` (Settings > Git > Default Branch, from `useSettings`) is
 * tried first when resolving the repo's mainline for ahead/behind counts,
 * before the `main`/`master`/`origin/main`/`origin/master` fallback chain
 * (#136 — repos whose mainline is e.g. `develop`/`trunk` used to make this
 * command fail outright with `fatal: failed to find 'main'`).
 */
export async function getGitBranches(cwd: string, defaultBranch?: string): Promise<GitBranch[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<
      Array<{
        name: string;
        is_current: boolean;
        is_remote: boolean;
        upstream: string | null;
        ahead: number;
        behind: number;
        main_commit_count: number;
        last_commit: string;
        last_commit_date: string;
      }>
    >("git_branches", { cwd, defaultBranch: defaultBranch ?? null });

    return raw.map((b) => ({
      name: b.name,
      isCurrent: b.is_current,
      isRemote: b.is_remote,
      upstream: b.upstream,
      ahead: b.ahead,
      behind: b.behind,
      mainCommitCount: b.main_commit_count,
      lastCommit: b.last_commit,
      lastCommitDate: b.last_commit_date ?? "",
    }));
  }

  const params = new URLSearchParams({ cwd });
  if (defaultBranch) params.set("defaultBranch", defaultBranch);
  const res = await devFetch(`${DEV_SERVER}/api/git-branches?${params.toString()}`);
  if (!res.ok) throw new Error(`Failed to get branches: ${res.status}`);
  return res.json();
}

/**
 * Create a new branch. If checkout=true, switch to it.
 */
export async function gitCreateBranch(
  cwd: string,
  name: string,
  checkout: boolean = true,
  startPoint?: string,
): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_create_branch", { cwd, name, checkout, startPoint: startPoint ?? null });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-create-branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name, checkout, startPoint }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to create branch: ${res.status}`);
  }
}

/**
 * Switch to an existing branch.
 */
/**
 * v3.8: `snapshotsEnabled` carries the user's Time Machine setting to the
 * backend, which snapshots the repo before running this. Omitted means "no
 * opinion" and the backend snapshots; only an explicit `false` opts out.
 *
 * Returns that snapshot (or null when none was taken), so the undo
 * affordance can target this exact point rather than "whatever is newest by
 * the time the user clicks".
 */
export async function gitSwitchBranch(cwd: string, name: string, snapshotsEnabled?: boolean): Promise<SnapshotMeta | null> {
  if (isTauri()) {
    return await tauriInvoke("git_switch_branch", { cwd, name, snapshotsEnabled });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-switch-branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name, snapshotsEnabled }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to switch branch: ${res.status}`);
  }
  return ((await res.json()) as { snapshot?: SnapshotMeta | null }).snapshot ?? null;
}

/** Commit what is staged as a fixup of the commit `target`. */
export async function gitCommitFixup(cwd: string, target: string): Promise<void> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) await tauriInvoke("git_commit_fixup", { cwd, target, identity });
  else await devPost("/api/git-commit-fixup", { cwd, target, identity }, "git commit --fixup failed");
}

/** Fold the fixup commits made since `base` into the commits they fix. Throws on a conflict, the rebase left in progress. */
export async function gitRebaseAutosquash(cwd: string, base: string): Promise<void> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) await tauriInvoke("git_rebase_autosquash", { cwd, base, identity });
  else await devPost("/api/git-rebase-autosquash", { cwd, base, identity }, "git rebase --autosquash failed");
}

/**
 * Stash all local changes (staged + unstaged + untracked).
 * Passes an optional custom message (shown in `git stash list`).
 */
export async function gitStash(cwd: string, message?: string): Promise<void> {
  const trimmed = message?.trim() || undefined;
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    await tauriInvoke("git_stash", { cwd, message: trimmed, identity });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stash`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, message: trimmed, identity }),
  });
  if (!res.ok) throw new Error(`Failed to stash: ${res.status}`);
}

/**
 * Restore the most recent stash (git stash pop).
 */
export async function gitStashPop(cwd: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_stash_pop", { cwd });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stash-pop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  if (!res.ok) throw new Error(`Failed to stash pop: ${res.status}`);
}

/**
 * Open a file in the configured external editor.
 * @param editor - editor binary (e.g. "code", "vim"). Defaults to "code".
 */
export async function openInEditor(cwd: string, path: string, editor: string = ""): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("open_in_editor", { cwd, path, editor });
    return;
  }
  // In browser dev mode, just log — no meaningful way to open an editor
  console.info(`[dev] openInEditor: ${cwd}/${path} (editor: ${editor || "code"})`);
}

/**
 * Show a working-tree path in the OS file manager (Files view, v3.11.2):
 * selected in Finder / Explorer, its folder opened on Linux. Throws with the
 * backend's message when the path is missing or outside the repo.
 */
export async function revealInFileManager(cwd: string, path: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("reveal_in_file_manager", { cwd, path });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/reveal-in-file-manager`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `reveal_in_file_manager failed: ${res.status}`);
  }
}

/**
 * Configure the git binary path used by all Rust git commands.
 * Pass an empty string to reset to the system default ("git"). Rejects with
 * the reason when the path is no git: the default one is then used.
 */
export async function setGitConfig(gitPath: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("set_git_config", { gitPath });
    return;
  }
  // In browser dev mode, store for potential future use
  (window as any).__gitwand_git_path = gitPath || "git";
}

/**
 * Run a user-authored shell command in `cwd` (custom automation rules).
 * Returns combined stdout+stderr. Throws on non-zero exit.
 */
export async function shellExec(cwd: string, command: string): Promise<string> {
  if (isTauri()) {
    return tauriInvoke<string>("shell_exec", { cwd, command });
  }
  // Dev-server stub: echo command back so the UI can be tested without Tauri
  console.info(`[dev] shellExec in ${cwd}: ${command}`);
  return `[dev mode] ${command}`;
}

/**
 * Read the .gitwandrc configuration from a repository root (Phase 7.4).
 * Returns the raw JSON string, or "" if not found. Rejects when it could not be read.
 * Searches: .gitwandrc → .gitwandrc.json → package.json#gitwand
 */
export async function readGitwandrc(cwd: string): Promise<string> {
  if (isTauri()) {
    return (await tauriInvoke("read_gitwandrc", { cwd })) as string;
  }
  const res = await devFetch(`${DEV_SERVER}/api/read-gitwandrc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  // The route answers 200 and "" when there is none: anything else is a failed read.
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Failed to read .gitwandrc: ${res.status}`);
  return res.text();
}

/**
 * v2.5 — Write the repo's `.gitwandrc` (or `.gitwandrc.json` if present).
 *
 * The config object is serialized as pretty-printed JSON (2-space indent).
 * Comments in an existing `.gitwandrc` JSONC file are NOT preserved —
 * the round-trip is pure JSON. Documented in the .gitwandrc doc page.
 *
 * Throws on:
 *   - empty `cwd`
 *   - JSON.stringify failures (circular refs, BigInt, …)
 *   - filesystem errors on the Rust / dev-server side
 */
export async function writeGitwandrc(cwd: string, config: object): Promise<void> {
  if (!cwd || !cwd.trim()) {
    throw new Error("writeGitwandrc: cwd must not be empty");
  }
  const content = JSON.stringify(config, null, 2);
  if (isTauri()) {
    await tauriInvoke("write_gitwandrc", { cwd, content });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/write-gitwandrc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, content }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Failed to write .gitwandrc: ${res.status} ${body}`);
  }
}

/**
 * v3.5.0 — Scan the currently staged diff for secrets (AWS/GCP/Azure/GitHub/GitLab/Slack/
 * Stripe/OpenAI/Anthropic tokens, private key headers, JWTs, plus high-entropy literals).
 *
 * Non-blocking by design: findings surface as a badge/confirm in the commit flow, never a hard
 * stop. Zero-network, matched locally (Rust in Tauri mode, the same `@gitwand/core` engine the
 * dev-server route runs in browser dev mode). Never returns raw secret values — only redacted
 * excerpts (`SecretFinding.redactedExcerpt`).
 */
export async function scanSecrets(cwd: string, config: SecretsScanConfig): Promise<SecretFinding[]> {
  if (isTauri()) {
    return (await tauriInvoke("scan_secrets", { cwd, config })) as SecretFinding[];
  }
  const res = await devFetch(`${DEV_SERVER}/api/scan-secrets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, config }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed to scan secrets: ${res.status}`);
  }
  return (await res.json()) as SecretFinding[];
}

/**
 * Delete a branch.
 */
export async function gitDeleteBranch(cwd: string, name: string, force: boolean = false): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_delete_branch", { cwd, name, force });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-delete-branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name, force }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to delete branch: ${res.status}`);
  }
}

/**
 * Delete a remote branch (git push <remote> --delete <name>).
 */
export async function gitDeleteRemoteBranch(cwd: string, remote: string, name: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_delete_remote_branch", { cwd, remote, name });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-delete-remote-branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, remote, name }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to delete remote branch: ${res.status}`);
  }
}

/**
 * Rename a branch (git branch -m oldName newName).
 * Works whether oldName is the current branch or another local branch.
 */
export async function gitRenameBranch(cwd: string, oldName: string, newName: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_rename_branch", { cwd, oldName, newName });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-rename-branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, oldName, newName }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to rename branch: ${res.status}`);
  }
}

// ─── Conflict Prevention (Phase 8.1) ───────────────────────

export interface ConflictRisk {
  branch: string;
  overlappingFiles: string[];
  currentChanged: number;
  targetChanged: number;
}

/**
 * Check which files overlap between the current branch and a target branch.
 * Useful for conflict prevention — alerts when two branches touch the same files.
 */
export async function gitConflictCheck(cwd: string, targetBranch: string): Promise<ConflictRisk> {
  if (isTauri()) {
    const raw = await tauriInvoke<{
      branch: string;
      overlapping_files: string[];
      current_changed: number;
      target_changed: number;
    }>("git_conflict_check", { cwd, targetBranch });
    return {
      branch: raw.branch,
      overlappingFiles: raw.overlapping_files,
      currentChanged: raw.current_changed,
      targetChanged: raw.target_changed,
    };
  }
  // Dev mode fallback
  return { branch: targetBranch, overlappingFiles: [], currentChanged: 0, targetChanged: 0 };
}

// ─── Cherry-pick (Phase 8.2) ───────────────────────────────

/**
 * Cherry-pick `hashes` onto HEAD. With `noCommit`, the changes are applied to
 * the index and working tree without committing (`--no-commit`), leaving them
 * as WIP for the user to edit, unstage or split before committing.
 */
export async function gitCherryPick(
  cwd: string,
  hashes: string[],
  noCommit = false,
): Promise<GitPushPullResult> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<GitPushPullResult>("git_cherry_pick", { cwd, hashes, noCommit, identity });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-cherry-pick`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, hashes, noCommit, identity }),
  });
  return res.json();
}



// ─── Commit context-menu operations (v1.9) ─────────────────

/**
 * Checkout a specific commit SHA — puts the repo in detached HEAD state.
 */
/**
 * v3.8: `snapshotsEnabled` carries the user's Time Machine setting to the
 * backend, which snapshots the repo before running this. Omitted means "no
 * opinion" and the backend snapshots; only an explicit `false` opts out.
 *
 * Returns that snapshot (or null when none was taken), so the undo
 * affordance can target this exact point rather than "whatever is newest by
 * the time the user clicks".
 */
export async function gitCheckoutCommit(cwd: string, sha: string, snapshotsEnabled?: boolean): Promise<SnapshotMeta | null> {
  if (isTauri()) {
    return await tauriInvoke("git_checkout_commit", { cwd, sha, snapshotsEnabled });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-checkout-commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, sha, snapshotsEnabled }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `git checkout failed: ${res.status}`);
  return ((await res.json()) as { snapshot?: SnapshotMeta | null }).snapshot ?? null;
}

/**
 * Reset the current branch to a specific commit.
 * mode: "soft" | "mixed" | "hard"
 */
/**
 * One repo snapshot (v3.8 Time Machine). Mirrors `SnapshotMeta` in
 * `src-tauri/src/git/snapshot.rs`, which serialises `rename_all = "camelCase"`,
 * so the field names below match the wire format on both backends.
 */
export interface SnapshotMeta {
  /** Sortable id and ref leaf: `<unix ms>-<short sha>`. */
  id: string;
  /** Full sha of the snapshot commit. */
  commit: string;
  /** What triggered it. */
  kind: "manual" | "discard" | "reset" | "checkout" | "resolution" | "pre-restore" | "removal" | "merge-back" | "merge-back-task" | "agent-turn";
  label: string;
  timestampMs: number;
  headSha: string;
  /** Branch short name, or null when HEAD was detached. */
  headRef: string | null;
  /** MERGE_HEAD sha when taken mid-merge. */
  mergeHead: string | null;
  /** v3.13 — the worktree it was taken in, before removing it. */
  worktree?: { path: string; branch: string | null; name: string };
  /** v3.13 — that worktree's recorded base. */
  worktreeBase?: { baseRef: string; baseCommit: string };
  /** v4 restore points — the agent session and turn of an `agent-turn` snapshot. */
  session?: SnapshotSession;
}

/**
 * v4 restore points — which agent session (and which of its turns) an
 * `agent-turn` snapshot was taken before. Mirrors `SnapshotSession` in
 * `src-tauri/src/git/snapshot.rs`.
 */
export interface SnapshotSession {
  /** The frontend's stable key for the agent tab. */
  key: string;
  /** The PTY session id, when the tab had one. */
  ptySession: number | null;
  agent: string;
  startedAtMs: number;
  /** 0 for the capture before launch, then 1, 2, … per turn. */
  turn: number;
}

/** v4 — a turn capture: the snapshot, and whether it is an existing one reused because nothing changed. */
export interface TurnCapture {
  meta: SnapshotMeta;
  reused: boolean;
}

/** v4 — what restoring a snapshot would undo: the live state against it. */
export interface SnapshotCompare {
  /** Paths that differ between the snapshot and the live worktree (untracked included), sorted. */
  files: string[];
  fileCount: number;
  /** Commits that would leave HEAD, newest first, at most 20. */
  commits: { sha: string; subject: string }[];
  commitCount: number;
  /** Set when the restore would put HEAD on another branch; null means detached. */
  branchChange: { from: string | null; to: string | null } | null;
}

/** Capture a snapshot. Returns null on a repo with no HEAD yet. */
export async function snapshotCreate(
  cwd: string,
  kind: SnapshotMeta["kind"],
  label: string,
): Promise<SnapshotMeta | null> {
  if (isTauri()) {
    return await tauriInvoke("snapshot_create", { cwd, kind, label });
  }
  const res = await devFetch(`${DEV_SERVER}/api/snapshot-create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, kind, label }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `snapshot failed: ${res.status}`);
  return (await res.json()) as SnapshotMeta | null;
}

/** All snapshots for the repo, newest first. */
export async function snapshotList(cwd: string): Promise<SnapshotMeta[]> {
  if (isTauri()) {
    return await tauriInvoke("snapshot_list", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/snapshot-list?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`snapshot list failed: ${res.status}`);
  return (await res.json()) as SnapshotMeta[];
}

/** Restore a snapshot. Returns the `pre-restore` snapshot, i.e. the redo target. */
export async function snapshotRestore(cwd: string, id: string): Promise<SnapshotMeta> {
  if (isTauri()) {
    return await tauriInvoke("snapshot_restore", { cwd, id });
  }
  const res = await devFetch(`${DEV_SERVER}/api/snapshot-restore`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, id }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `restore failed: ${res.status}`);
  return (await res.json()) as SnapshotMeta;
}

/** Delete snapshots past the retention caps. Returns how many were deleted. */
export async function snapshotPrune(
  cwd: string,
  maxAgeDays: number,
  maxCount: number,
  maxTurnsPerWorktree?: number,
): Promise<number> {
  // v4: `maxCount` counts every kind but `agent-turn`; agent turns are capped
  // per worktree instead (omitted = the backend default, 50).
  const turns = maxTurnsPerWorktree ?? null;
  if (isTauri()) {
    return await tauriInvoke("snapshot_prune", { cwd, maxAgeDays, maxCount, maxTurnsPerWorktree: turns });
  }
  const res = await devFetch(`${DEV_SERVER}/api/snapshot-prune`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, maxAgeDays, maxCount, maxTurnsPerWorktree: turns }),
  });
  if (!res.ok) throw new Error(`prune failed: ${res.status}`);
  return ((await res.json()) as { deleted: number }).deleted;
}

/**
 * v4 restore points — snapshot the worktree before an agent turn. Returns the
 * latest turn of that worktree with `reused: true` when nothing changed since,
 * or null on a repo with no HEAD yet.
 */
export async function snapshotCaptureTurn(
  cwd: string,
  worktree: { path: string; branch: string | null; name: string },
  session: SnapshotSession,
  label: string,
): Promise<TurnCapture | null> {
  if (isTauri()) {
    return await tauriInvoke("snapshot_capture_turn", { cwd, worktree, session, label });
  }
  const res = await devFetch(`${DEV_SERVER}/api/snapshot-capture-turn`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, worktree, session, label }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `capture failed: ${res.status}`);
  return (await res.json()) as TurnCapture | null;
}

/** v4 restore points — what restoring snapshot `id` would undo. */
export async function snapshotCompare(cwd: string, id: string): Promise<SnapshotCompare> {
  if (isTauri()) {
    return await tauriInvoke("snapshot_compare", { cwd, id });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/snapshot-compare?cwd=${encodeURIComponent(cwd)}&id=${encodeURIComponent(id)}`,
  );
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `compare failed: ${res.status}`);
  return (await res.json()) as SnapshotCompare;
}

/** One answer of `snapshotCompareMany`: the comparison, or why it failed. */
export interface SnapshotCompareEntry {
  id: string;
  compare: SnapshotCompare | null;
  error: string | null;
}

/**
 * v4 restore points — `snapshotCompare` for several snapshots in one call:
 * the backend builds the live tree once for the whole batch. One entry per
 * id, in order; an unknown id is an entry with `error`.
 */
export async function snapshotCompareMany(cwd: string, ids: string[]): Promise<SnapshotCompareEntry[]> {
  if (isTauri()) {
    return await tauriInvoke("snapshot_compare_many", { cwd, ids });
  }
  const res = await devFetch(`${DEV_SERVER}/api/snapshot-compare-many`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, ids }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `compare failed: ${res.status}`);
  return (await res.json()) as SnapshotCompareEntry[];
}

/**
 * v3.8: `snapshotsEnabled` carries the user's Time Machine setting to the
 * backend, which snapshots the repo before running this. Omitted means "no
 * opinion" and the backend snapshots; only an explicit `false` opts out.
 *
 * Returns that snapshot (or null when none was taken), so the undo
 * affordance can target this exact point rather than "whatever is newest by
 * the time the user clicks".
 */
export async function gitResetToCommit(cwd: string, sha: string, mode: "soft" | "mixed" | "hard" | "keep", snapshotsEnabled?: boolean): Promise<SnapshotMeta | null> {
  if (isTauri()) {
    return await tauriInvoke("git_reset_to_commit", { cwd, sha, mode, snapshotsEnabled });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-reset-to-commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, sha, mode, snapshotsEnabled }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `git reset failed: ${res.status}`);
  return ((await res.json()) as { snapshot?: SnapshotMeta | null }).snapshot ?? null;
}

/**
 * Revert a commit — creates a new commit undoing its changes.
 * Pass mainline=1 for merge commits (uses -m 1).
 */
export async function gitRevertCommit(cwd: string, sha: string, mainline?: number): Promise<GitPushPullResult> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    return tauriInvoke<GitPushPullResult>("git_revert_commit", { cwd, sha, mainline: mainline ?? null, identity });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-revert-commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, sha, mainline, identity }),
  });
  return res.json();
}

/**
 * Create a tag at a specific commit SHA, and push it.
 * If message is provided, creates an annotated tag; otherwise lightweight.
 */
export async function gitCreateTag(cwd: string, name: string, sha: string, message?: string, force = false): Promise<void> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) {
    await tauriInvoke("git_create_tag", { cwd, name, sha, message: message ?? null, force, identity });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-create-tag`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name, sha, message, force, identity }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `git tag failed: ${res.status}`);
}

/**
 * Force-move an existing tag to a different ref, here and on the remote.
 *
 * For annotated tags: pass the original (or new) `message` to recreate it
 * annotated. For lightweight tags: omit `message`.
 */
export function gitRetagTo(cwd: string, name: string, ref: string, message?: string): Promise<void> {
  return gitCreateTag(cwd, name, ref, message, true);
}

// ─── Tags manager (v1.9) ───────────────────────────────────

export interface GitTag {
  name: string;
  /** Short commit SHA the tag points to (dereferenced for annotated tags). */
  hash: string;
  isAnnotated: boolean;
  /** ISO date string (tagger date for annotated, committer date for lightweight). */
  date: string;
  /** Subject line from the tag message (annotated only). */
  message: string;
}

export async function gitListTags(cwd: string): Promise<GitTag[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<Array<{ name: string; hash: string; is_annotated: boolean; date: string; message: string }>>("git_list_tags", { cwd });
    return raw.map(t => ({ name: t.name, hash: t.hash, isAnnotated: t.is_annotated, date: t.date, message: t.message }));
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-list-tags?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`git list-tags failed: ${res.status}`);
  const raw = await res.json() as Array<{ name: string; hash: string; is_annotated: boolean; date: string; message: string }>;
  return raw.map(t => ({ name: t.name, hash: t.hash, isAnnotated: t.is_annotated, date: t.date, message: t.message }));
}

/** Returns names of local tags that have not been pushed to the given remote. */
export async function gitUnpushedTags(cwd: string, remote = "origin"): Promise<string[]> {
  if (isTauri()) {
    return tauriInvoke<string[]>("git_unpushed_tags", { cwd, remote });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-unpushed-tags?cwd=${encodeURIComponent(cwd)}&remote=${encodeURIComponent(remote)}`);
  if (!res.ok) throw new Error(`git unpushed-tags failed: ${res.status}`);
  return res.json();
}

export async function gitDeleteTag(cwd: string, name: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_delete_tag", { cwd, name });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-delete-tag`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `git delete-tag failed: ${res.status}`);
}

/** Push tags to a remote.
 *  mode "all" = --tags (all local tags), "follow" = --follow-tags, "single" = push one tag by name. */
export async function gitPushTags(
  cwd: string,
  remote: string,
  mode: "all" | "follow" | "single" = "all",
  tagName?: string,
): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_push_tags", { cwd, remote, mode, tagName: tagName ?? null });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-push-tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, remote, mode, tagName }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `git push-tags failed: ${res.status}`);
}

/**
 * Force-push a single tag to the remote (`git push --force <remote> refs/tags/<name>`).
 * Used after `gitRetagTo` to overwrite the remote tag pointer.
 */
export async function gitForcePushTag(cwd: string, remote: string, name: string): Promise<void> {
  const result = await gitExec(cwd, ["push", "--force", remote, `refs/tags/${name}`]);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr?.trim() || `git push --force tag failed (exit ${result.exitCode})`);
  }
}

export async function gitDeleteRemoteTag(cwd: string, remote: string, name: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_delete_remote_tag", { cwd, remote, name });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-delete-remote-tag`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, remote, name }),
  });
  if (!res.ok) throw new Error(((await res.json()) as any).error ?? `git delete-remote-tag failed: ${res.status}`);
}

// ─── Shortlog (v2.0) ───────────────────────────────────────

export interface ShortlogEntry {
  /** Display name. For a merged identity, the distinct names joined by " / ". */
  name: string;
  /** Representative email (highest-count row in the cluster) — avatar + key. */
  email: string;
  count: number;
  /** Every distinct email in the merged identity. */
  emails: string[];
  /** Every distinct name in the merged identity. */
  names: string[];
}

/**
 * `git shortlog -sne --all` — per-author commit count across all branches
 * (independent of the checked-out branch). Returns entries sorted by count desc.
 */
export async function getGitShortlog(cwd: string): Promise<ShortlogEntry[]> {
  type RawRow = { name: string; email: string; count: number };
  let raw: RawRow[];
  if (isTauri()) {
    raw = await tauriInvoke<RawRow[]>("git_shortlog", { cwd });
  } else {
    const res = await devFetch(
      `${DEV_SERVER}/api/git-shortlog?cwd=${encodeURIComponent(cwd)}`,
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `git shortlog failed: ${res.status}`);
    }
    raw = (await res.json()) as RawRow[];
  }

  // Cluster identities linked by a shared name OR a shared email
  // (case-insensitive), via union-find over the raw rows. This collapses both
  // "one name, several emails" and "one email, several names" into a single
  // contributor — the merged display name joins the distinct names with " / ".
  const n = raw.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  const byName = new Map<string, number>();
  const byEmail = new Map<string, number>();
  raw.forEach((e, i) => {
    const nk = e.name.trim().toLowerCase();
    const ek = e.email.trim().toLowerCase();
    if (nk) {
      const j = byName.get(nk);
      if (j !== undefined) union(i, j);
      else byName.set(nk, i);
    }
    if (ek) {
      const j = byEmail.get(ek);
      if (j !== undefined) union(i, j);
      else byEmail.set(ek, i);
    }
  });

  type Cluster = { count: number; names: string[]; emails: string[]; repEmail: string; repCount: number };
  const clusters = new Map<number, Cluster>();
  raw.forEach((e, i) => {
    const root = find(i);
    let c = clusters.get(root);
    if (!c) {
      c = { count: 0, names: [], emails: [], repEmail: e.email, repCount: -1 };
      clusters.set(root, c);
    }
    c.count += e.count;
    if (e.name && !c.names.some((x) => x.toLowerCase() === e.name.toLowerCase())) c.names.push(e.name);
    if (e.email && !c.emails.some((x) => x.toLowerCase() === e.email.toLowerCase())) c.emails.push(e.email);
    // Representative email = the highest-count row, for a stable avatar/key.
    if (e.count > c.repCount) {
      c.repCount = e.count;
      c.repEmail = e.email;
    }
  });

  return Array.from(clusters.values())
    .map((c) => ({
      name: c.names.join(" / ") || c.repEmail,
      email: c.repEmail,
      count: c.count,
      emails: c.emails,
      names: c.names,
    }))
    .sort((a, b) => b.count - a.count);
}

/** Per-author line churn (insertions + deletions) across all branches. */
export interface AuthorLineStat {
  /** Raw author email — folded into merged identities on the frontend. */
  email: string;
  added: number;
  deleted: number;
}

/**
 * `git log --all --no-merges --numstat` — per-author insertions/deletions
 * summed over the whole history. Keyed by raw email so the caller can fold the
 * rows into the same merged-identity clusters the contributor cards use.
 */
export async function getGitAuthorLineStats(cwd: string): Promise<AuthorLineStat[]> {
  if (isTauri()) {
    return await tauriInvoke<AuthorLineStat[]>("git_author_line_stats", { cwd });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/git-author-line-stats?cwd=${encodeURIComponent(cwd)}`,
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `git author line stats failed: ${res.status}`);
  }
  return (await res.json()) as AuthorLineStat[];
}

export interface BranchTopAuthor {
  branch: string;
  name: string;
  email: string;
  count: number;
}

/**
 * Top contributor (most commits) for each given branch. Powers the
 * per-branch contributor avatar in the branch picker. Branches with no
 * resolvable author are omitted from the result.
 *
 * `defaultBranch` (Settings > Git > Default Branch) is tried first when
 * resolving the mainline used as the base of each `<base>..<branch>` range
 * (#136).
 */
export async function getGitBranchTopAuthors(
  cwd: string,
  branches: string[],
  defaultBranch?: string,
): Promise<BranchTopAuthor[]> {
  if (branches.length === 0) return [];
  if (isTauri()) {
    return await tauriInvoke<BranchTopAuthor[]>("git_branch_top_authors", {
      cwd,
      branches,
      defaultBranch: defaultBranch ?? null,
    });
  }
  const params = new URLSearchParams({ cwd, branches: branches.join(",") });
  if (defaultBranch) params.set("defaultBranch", defaultBranch);
  const res = await devFetch(`${DEV_SERVER}/api/git-branch-top-authors?${params.toString()}`);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `git branch top authors failed: ${res.status}`);
  }
  return (await res.json()) as BranchTopAuthor[];
}

// ─── Clone & Fork (v2.0) ───────────────────────────────────
// Fork (gh_fork) stays synchronous on both backends — no real-time progress
// events; the caller shows a spinner while the promise settles. Clone
// (v2.11) and fetch (v3.10.0) stream live progress over a scoped IPC
// channel — see CloneProgress below.

/** One progress update from `git clone --progress` / `git fetch --progress`. */
export interface CloneProgress {
  /** init | counting | compressing | receiving | resolving | info | done */
  stage: string;
  percent: number;
  message: string;
}

/**
 * Run `git clone <url> <dest>`. Returns the destination path on success.
 * `dest` must be absolute, not yet exist (or be an empty folder), and sit
 * directly in a folder picked through `repoPickParentDialog`: the backend
 * refuses any other. The clone is then an opened repository.
 * `onProgress` receives live updates over a scoped IPC channel (v3.10.0),
 * replacing the app-wide `clone-progress` broadcast: two concurrent clones
 * no longer share one event stream.
 */
export async function gitClone(
  url: string,
  dest: string,
  onProgress?: (p: CloneProgress) => void,
): Promise<string> {
  if (isTauri()) {
    const { Channel } = await import("@tauri-apps/api/core");
    const channel = new Channel<CloneProgress>();
    if (onProgress) channel.onmessage = onProgress;
    return tauriInvoke<string>("git_clone", { url, dest, onProgress: channel }, IPC_TIMEOUT.NETWORK);
  }
  return devGitClone(url, dest, onProgress);
}

/**
 * Run `gh repo fork <url> --clone --remote-name=upstream` inside `parentDir`.
 * Returns the absolute path of the cloned directory (parentDir + /repoName).
 * Requires the GitHub CLI (`gh`) to be installed and authenticated.
 * `parentDir` must come from `repoPickParentDialog`, as for `gitClone`.
 */
export async function ghFork(url: string, parentDir: string): Promise<string> {
  if (isTauri()) {
    return tauriInvoke<string>("gh_fork", { url, parentDir });
  }
  const res = await devFetch(`${DEV_SERVER}/api/gh-fork`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, parentDir }),
  });
  const body = (await res.json()) as { dest?: string; error?: string };
  if (!res.ok || body.error) throw new Error(body.error ?? `gh repo fork failed: ${res.status}`);
  if (!body.dest) throw new Error("gh repo fork: missing dest in response");
  return body.dest;
}

// ─── Stash Manager (Phase 8.2) ─────────────────────────────

export interface StashEntry {
  index: number;
  message: string;
  branch: string;
  date: string;
  hash: string;
}

/**
 * List all stash entries.
 */
export async function gitStashList(cwd: string): Promise<StashEntry[]> {
  if (isTauri()) {
    return tauriInvoke<StashEntry[]>("git_stash_list", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stash-list?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to list stashes: ${res.status}`);
  return res.json();
}

/**
 * Apply a stash by index (without removing it).
 */
export async function gitStashApply(cwd: string, index: number): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_stash_apply", { cwd, index });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stash-apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, index }),
  });
  if (!res.ok) throw new Error(`Failed to apply stash: ${res.status}`);
}

/**
 * Drop a stash by index.
 */
export async function gitStashDrop(cwd: string, index: number): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_stash_drop", { cwd, index });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stash-drop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, index }),
  });
  if (!res.ok) throw new Error(`Failed to drop stash: ${res.status}`);
}

/**
 * Drop all stash entries (git stash clear).
 */
export async function gitStashClear(cwd: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_stash_clear", { cwd });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stash-clear`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  if (!res.ok) throw new Error(`Failed to clear stashes: ${res.status}`);
}

/**
 * Show the diff of a stash entry.
 */
export async function gitStashShow(cwd: string, index: number): Promise<string> {
  if (isTauri()) {
    return tauriInvoke<string>("git_stash_show", { cwd, index });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-stash-show?cwd=${encodeURIComponent(cwd)}&index=${index}`);
  if (!res.ok) throw new Error(`Failed to show stash: ${res.status}`);
  const data = await res.json();
  return data.diff;
}

// ─── Monorepo Detection (Phase 8.4) ────────────────────────

export interface MonorepoPackage {
  name: string;
  path: string;
  version: string;
}

export interface MonorepoInfo {
  isMonorepo: boolean;
  manager: string;
  packages: MonorepoPackage[];
}

/**
 * Detect monorepo workspaces (pnpm, npm, yarn).
 */
export async function detectMonorepo(cwd: string): Promise<MonorepoInfo> {
  if (isTauri()) {
    const raw = await tauriInvoke<{
      is_monorepo: boolean;
      manager: string;
      packages: Array<{ name: string; path: string; version: string }>;
    }>("detect_monorepo", { cwd });
    return {
      isMonorepo: raw.is_monorepo,
      manager: raw.manager,
      packages: raw.packages,
    };
  }
  // Dev mode: real detection via dev-server
  try {
    const res = await devFetch(`${DEV_SERVER}/api/detect-monorepo?cwd=${encodeURIComponent(cwd)}`);
    if (!res.ok) return { isMonorepo: false, manager: "", packages: [] };
    const raw = await res.json() as {
      is_monorepo: boolean;
      manager: string;
      packages: Array<{ name: string; path: string; version: string }>;
    };
    return {
      isMonorepo: raw.is_monorepo,
      manager: raw.manager,
      packages: raw.packages,
    };
  } catch {
    return { isMonorepo: false, manager: "", packages: [] };
  }
}

// ─── Terminal Execution (Phase 8.5) ─────────────────────────

export interface TerminalResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Execute a git command in the repo directory. Returns stdout, stderr, and exit code.
 * The backend runs the commands listed in `src-tauri/src/git/exec_allowed.json` only
 * and rejects any other: a new call is added there and to the `git_exec` parity test.
 */
export async function gitExec(cwd: string, args: string[]): Promise<TerminalResult> {
  if (isTauri()) {
    // Tauri 2 may serialize the Rust struct field `exit_code` as either
    // snake_case or camelCase depending on the serde config — accept both.
    const raw = await tauriInvoke<Record<string, unknown>>("git_exec", { cwd, args });
    return {
      stdout: (raw.stdout as string) ?? "",
      stderr: (raw.stderr as string) ?? "",
      exitCode: (raw.exitCode ?? raw.exit_code ?? -1) as number,
    };
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, args }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? `git exec failed: ${res.status}`);
  return {
    stdout: data.stdout ?? "",
    stderr: data.stderr ?? "",
    exitCode: data.exitCode ?? data.exit_code ?? -1,
  };
}

/**
 * Get autocomplete suggestions for a partial git command.
 */
export async function gitAutocomplete(cwd: string, partial: string): Promise<string[]> {
  if (isTauri()) {
    return tauriInvoke<string[]>("git_autocomplete", { cwd, partial });
  }
  return [];
}

// ─── PR Workflow (Phase 8.3) ────────────────────────────────

export interface RemoteInfo {
  name: string;
  url: string;
  provider: "github" | "gitlab" | "bitbucket" | "azure" | "cursor" | "gitea" | "unknown";
  owner: string;
  repo: string;
}

/**
 * Whether `remoteUrl`'s host is one of `hosts`.
 *
 * Detection layer 2 for Gitea: a self-hosted instance on a neutral hostname is
 * unrecognisable from the URL alone, so the configured accounts are the
 * evidence. Exported for its unit test.
 *
 * Lowercases the extracted host before comparing: `hosts` (from
 * `useAccounts.giteaHosts()`) is always lowercase, since the account form
 * derives it via `giteaHostFromUrl`, which runs `URL.hostname` (itself always
 * lowercase). Without this, a remote typed or cloned with mixed-case casing
 * (`git@Git.ACME.io:...`) would silently miss a configured account.
 */
export function giteaProviderHostMatches(remoteUrl: string, hosts: string[]): boolean {
  if (hosts.length === 0) return false;
  const host = (
    remoteUrl.startsWith("git@")
      ? remoteUrl.slice(4).split(":")[0]
      : remoteUrl.split("://")[1]?.split("/")[0]?.split("@").pop()?.split(":")[0] ?? ""
  ).toLowerCase();
  return host.length > 0 && hosts.includes(host);
}

/**
 * Rewrites `provider: "unknown"` to `"gitea"` when the remote's host matches a
 * configured Gitea account. Applied at both `gitRemoteInfo` return sites so
 * the Tauri and dev:web paths behave identically.
 */
function applyGiteaAccountOverride(info: RemoteInfo): RemoteInfo {
  if (info.provider !== "unknown" || !info.url) return info;
  const hosts = useAccounts().giteaHosts();
  return giteaProviderHostMatches(info.url, hosts) ? { ...info, provider: "gitea" } : info;
}

/**
 * Whether what git's configuration calls a remote is an address instead of one
 * of the repository's remotes: the same rule as the status's `pushToAddress`.
 * Throws when it cannot be read.
 */
export async function gitRemoteIsAddress(cwd: string, remote: string): Promise<boolean> {
  if (isTauri()) return tauriInvoke<boolean>("git_remote_is_address", { cwd, remote });
  const q = new URLSearchParams({ cwd, remote });
  const res = await devFetch(`${DEV_SERVER}/api/git-remote-is-address?${q}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Failed to read the remote: ${res.status}`);
  return data;
}

/**
 * Get remote info (provider, owner, repo).
 */
export async function gitRemoteInfo(cwd: string): Promise<RemoteInfo> {
  if (isTauri()) {
    return applyGiteaAccountOverride(await tauriInvoke<RemoteInfo>("git_remote_info", { cwd }));
  }
  try {
    const res = await devFetch(
      `${DEV_SERVER}/api/git-remote-info?cwd=${encodeURIComponent(cwd)}`,
    );
    if (!res.ok) {
      return { name: "origin", url: "", provider: "unknown", owner: "", repo: "" };
    }
    return applyGiteaAccountOverride((await res.json()) as RemoteInfo);
  } catch (err) {
    if (repoNotOpenedPath(err) !== null) throw err;
    return { name: "origin", url: "", provider: "unknown", owner: "", repo: "" };
  }
}

// ─── Connectivity probe (F1 — Mode hors-ligne) ────────────────

/**
 * Probe whether the host behind a git remote URL is reachable.
 *
 * Mirrors the Rust `check_remote_reachable` command. Performs a bounded TCP
 * connect to the parsed host:port (443 for https, 22 for SSH, 9418 for git
 * protocol, or whatever explicit port the URL carries).  Returns `false`
 * — never throws — when the URL is empty, unparseable, or the host cannot
 * be reached within `timeoutMs`.
 *
 * Used by `useConnectivity` to flip the app into "offline" mode without
 * surfacing a spinner or an error banner to the user.
 */
export async function checkRemoteReachable(
  url: string,
  timeoutMs: number = 2000,
): Promise<boolean> {
  if (!url) return false;
  try {
    if (isTauri()) {
      // Network probe — bounded by the Rust timeout itself; we still give
      // the IPC a slightly larger budget so a slow native call surfaces as
      // `false` rather than as an unhandled timeout exception.
      return await tauriInvoke<boolean>(
        "check_remote_reachable",
        { url, timeoutMs },
        Math.max(5_000, timeoutMs + 2_000),
      );
    }
    // In browser / dev-web mode the raw TCP probe is unreliable (corporate
    // proxies, VPNs, etc. route TCP differently from HTTP). Stay optimistic:
    // the actual git operations will surface real connectivity errors.
    return true;
  } catch {
    // Any IPC / fetch / parse failure → treat as unreachable. The probe is
    // a best-effort signal; we'd rather flip into offline mode than throw.
    return false;
  }
}

// ─── Fork Point (v2.11) ──────────────────────────────────────────────────────

/**
 * Returns the SHA of the best common ancestor of `ref1` and `ref2`
 * (`git merge-base ref1 ref2`). Returns "" when there is no common ancestor
 * (unrelated histories) or the command fails.
 *
 * Used by CommitGraph to determine the fork point and dim shared-history
 * commits, making branch-specific commits visually stand out.
 */
export async function gitMergeBase(
  cwd: string,
  ref1: string,
  ref2: string,
): Promise<string> {
  if (isTauri()) {
    return tauriInvoke<string>("git_merge_base", { cwd, ref1, ref2 });
  }
  try {
    const res = await devFetch(
      `${DEV_SERVER}/api/git-merge-base?cwd=${encodeURIComponent(cwd)}&ref1=${encodeURIComponent(ref1)}&ref2=${encodeURIComponent(ref2)}`,
    );
    if (!res.ok) return "";
    const data = await res.json() as { sha?: string };
    return data.sha ?? "";
  } catch {
    return "";
  }
}

// ─── Transparent command log ─────────────────────────────────────────────────

export interface CmdLogEntry {
  id:           number;
  label:        string;
  cwd:          string;
  duration_ms:  number;
  exit_code:    number;
  timestamp_ms: number;
}

export async function getCommandLog(): Promise<CmdLogEntry[]> {
  if (isTauri()) {
    return tauriInvoke<CmdLogEntry[]>("get_command_log");
  }
  return [];
}

// ─── GitHub PR, GitLab, Bitbucket, AI → backend-pr.ts / backend-gitlab.ts /
//     backend-bitbucket.ts / backend-ai.ts (v2.11 split)
// Re-exported below so all existing importers continue to work unchanged.
// ─────────────────────────────────────────────────────────────────────────────

// REMOVED — moved to backend-pr.ts:
// ghCurrentUser, ghPrFiles, PullRequest, ghListPrs, ghPrCount, ghCreatePr,
// ReviewerCandidate, ghListReviewerCandidates, ghCheckoutPr, ghMergePr,
// ghPrReady, PullRequestDetail, CICheck, ghPrDetail, ghPrDiff, ghPrChecks,
// PrReviewComment, CreatePrCommentParams, ghPrComments, ghPrCreateComment,
// ghPrUpdateComment, ghPrDeleteComment, PrReview, PendingReviewComment,
// ghPrListReviews, ghPrSubmitReview, PrConflictPreview, PrHotspot,
// PrFileHistory, ghPrConflictPreview, ghPrHotspots, gitFileCount,
// ghPrFileHistory, setCredential, getCredential, deleteCredential
//
// REMOVED — moved to backend-gitlab.ts:
// glListMrs, glMrCount, glGetMr, glMrDiff, glMrPipelines,
// glCreateMr, glMergeMr, glCheckoutMr, glConvertDraftToReady, glMrNotes,
// glMrCreateNote, glMrUpdateNote, glMrDeleteNote, glApproveMr, glListReviews,
// glCurrentUser, glReviewerCandidates, glMrFiles
//
// REMOVED — moved to backend-bitbucket.ts:
// bbListPrs, bbPrCount, bbGetPr, bbPrDiff, bbCreatePr, bbMergePr,
// bbCheckoutPr, bbPrComments, bbCreateComment, bbUpdateComment,
// bbDeleteComment, bbApprovePr, bbPrFiles, bbCurrentUser, bbReviewerCandidates
//
// REMOVED — moved to backend-ai.ts:
// ClaudeCliInfo, detectClaudeCli, claudeCliPrompt, claudeCliLogin,
// CodexCliInfo, detectCodexCli, codexCliPrompt

// ─── Merge Preview (Phase 8.1) ─────────────────────────────

/** Résultat brut d'un fichier analysé par preview_merge (Rust) */
export interface FileMergePreview {
  /** Chemin relatif du fichier dans le repo */
  file_path: string;
  /** Contenu avec marqueurs de conflit (vide si pas de conflit) */
  conflict_content: string;
  /** True si le contenu contient des marqueurs <<<<<<<  */
  has_conflicts: boolean;
  /** True si fichier ajouté d'un côté et supprimé de l'autre */
  is_add_delete: boolean;
}

/**
 * Calcule un aperçu de merge sans toucher au working tree.
 * Utilise git merge-base + git show + git merge-file -p côté Rust.
 */
export async function previewMerge(
  cwd: string,
  sourceBranch: string,
): Promise<FileMergePreview[]> {
  if (isTauri()) {
    return tauriInvoke<FileMergePreview[]>("preview_merge", {
      cwd,
      sourceBranch,
    });
  }
  // Never swallow the failure into `[]`: an empty preview reads as "this merge
  // is clean", which is the most misleading answer possible. `useMergePreview`
  // already catches into `error.value`, so a real message reaches the user.
  const res = await devFetch(`${DEV_SERVER}/api/preview-merge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, sourceBranch }),
  });
  if (!res.ok) {
    const reason = await res.json().then((d) => d?.error).catch(() => null);
    throw new Error(reason || `Failed to preview merge of ${sourceBranch}`);
  }
  return res.json();
}

// ─── Conflict Predictor — rebase & cherry-pick (v2.20.0) ────

/**
 * Simule un rebase de HEAD sur `onto` sans toucher au working tree.
 * Même forme de résultat que previewMerge → réutilise le résolveur frontend.
 */
export async function previewRebase(
  cwd: string,
  onto: string,
): Promise<FileMergePreview[]> {
  if (isTauri()) {
    return tauriInvoke<FileMergePreview[]>("preview_rebase", { cwd, onto });
  }
  const res = await devFetch(`${DEV_SERVER}/api/preview-rebase`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, onto }),
  });
  if (!res.ok) {
    const reason = await res.json().then((d) => d?.error).catch(() => null);
    throw new Error(reason || `Failed to preview rebase onto ${onto}`);
  }
  return res.json();
}

/**
 * Simule `git rebase --onto <onto> <upstream> <branch>` sans toucher au working
 * tree : ne rejoue que les commits de la couche, pas ceux de son parent.
 */
export async function previewRestack(
  cwd: string,
  onto: string,
  upstream: string,
  branch: string,
): Promise<FileMergePreview[]> {
  if (isTauri()) {
    return tauriInvoke<FileMergePreview[]>("preview_restack", { cwd, onto, upstream, branch });
  }
  const res = await devFetch(`${DEV_SERVER}/api/preview-restack`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, onto, upstream, branch }),
  });
  if (!res.ok) {
    const reason = await res.json().then((d) => d?.error).catch(() => null);
    throw new Error(reason || `Failed to preview restack of ${branch}`);
  }
  return res.json();
}

/**
 * Simule un cherry-pick de `commit` sur HEAD sans toucher au working tree.
 * Même forme de résultat que previewMerge → réutilise le résolveur frontend.
 */
export async function previewCherryPick(
  cwd: string,
  commit: string,
): Promise<FileMergePreview[]> {
  if (isTauri()) {
    return tauriInvoke<FileMergePreview[]>("preview_cherry_pick", { cwd, commit });
  }
  const res = await devFetch(`${DEV_SERVER}/api/preview-cherry-pick`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, commit }),
  });
  if (!res.ok) {
    const reason = await res.json().then((d) => d?.error).catch(() => null);
    throw new Error(reason || `Failed to preview cherry-pick of ${commit}`);
  }
  return res.json();
}

// ─── Scratch worktree (v2.20.0) ─────────────────────────────

/** Worktree temporaire isolé pour résoudre des conflits hors du checkout actif. */
export interface ScratchWorktree {
  /** Chemin absolu du worktree scratch sur le disque. */
  path: string;
  /** Branche créée pour le scratch (`gitwand-scratch-<timestamp>`). */
  branch: string;
  /** Branche/ref sur laquelle le scratch est basé. */
  source_branch: string;
  /** Date de création (epoch unix, secondes). */
  created_at: number;
}

/**
 * Crée un worktree frère basé sur `sourceBranch` (HEAD courant par défaut). Ne
 * touche pas au checkout actif. Si `name` est fourni, le worktree/branche est
 * nommé `gitwand-scratch-<slug>` (sinon `gitwand-scratch-<timestamp>`).
 */
export async function scratchWorktreeCreate(
  cwd: string,
  sourceBranch?: string,
  name?: string,
): Promise<ScratchWorktree> {
  if (isTauri()) {
    return tauriInvoke<ScratchWorktree>("scratch_worktree_create", {
      cwd,
      sourceBranch: sourceBranch ?? null,
      name: name ?? null,
    });
  }
  const res = await devFetch(`${DEV_SERVER}/api/scratch-worktree-create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, sourceBranch: sourceBranch ?? null, name: name ?? null }),
  });
  return res.json() as Promise<ScratchWorktree>;
}

/** Résultat d'un merge-back réussi. */
export interface ScratchMergeBackOutcome {
  /**
   * Erreur de la suppression du scratch, faite après coup : le merge-back a
   * réussi, mais le worktree est resté sur le disque (verrouillé, fichier
   * ouvert sous Windows). `null` quand tout a été nettoyé.
   */
  cleanup_warning: string | null;
}

/**
 * Ramène les changements résolus du worktree scratch dans le checkout principal
 * en une opération, puis supprime + prune le scratch.
 */
export async function scratchWorktreeMergeBack(
  cwd: string,
  scratchPath: string,
  snapshotsEnabled?: boolean,
  /** v3.13 — false: keep the worktree, the caller runs the removal flow next. */
  cleanup?: boolean,
): Promise<ScratchMergeBackOutcome> {
  return tauriInvoke<ScratchMergeBackOutcome>("scratch_worktree_merge_back", {
    cwd,
    scratchPath,
    snapshotsEnabled,
    cleanup,
  });
}

/** Abandonne le worktree scratch (remove --force + prune), sans rien ramener. */
export async function scratchWorktreeDiscard(
  cwd: string,
  scratchPath: string,
): Promise<void> {
  await tauriInvoke<void>("scratch_worktree_discard", { cwd, scratchPath });
}

// ─── Git Hooks ──────────────────────────────────────────

export interface HookEntry {
  name: string;
  enabled: boolean;
  executable: boolean;
  /** First line of the hook script (shebang / short preview). */
  preview: string;
}

/** List all Git hooks for the repository. */
export async function gitHookList(cwd: string): Promise<HookEntry[]> {
  if (isTauri()) {
    return tauriInvoke<HookEntry[]>("git_hook_list", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-hook-list?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to list hooks: ${res.status}`);
  return res.json();
}

/** The pre-commit hook's text, `null` when the repository has none. */
export async function gitHookReadPreCommit(cwd: string): Promise<string | null> {
  if (isTauri()) {
    return tauriInvoke<string | null>("git_hook_read_pre_commit", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-hook-read-pre-commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error ?? `Failed to read the pre-commit hook: ${res.status}`);
  return body;
}

/** Enable or disable a hook. */
export async function gitHookToggle(cwd: string, name: string, enabled: boolean): Promise<void> {
  if (isTauri()) {
    return tauriInvoke("git_hook_toggle", { cwd, name, enabled });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-hook-toggle`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name, enabled }),
  });
  if (!res.ok) throw new Error(`Failed to toggle hook: ${res.status}`);
}

/** Create or overwrite a hook script. */
export async function gitHookCreate(cwd: string, name: string, content: string): Promise<void> {
  if (isTauri()) {
    return tauriInvoke("git_hook_create", { cwd, name, content });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-hook-create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name, content }),
  });
  if (!res.ok) throw new Error(`Failed to create hook: ${res.status}`);
}

/** Delete a hook (both enabled and disabled variants). */
export async function gitHookDelete(cwd: string, name: string): Promise<void> {
  if (isTauri()) {
    return tauriInvoke("git_hook_delete", { cwd, name });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-hook-delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name }),
  });
  if (!res.ok) throw new Error(`Failed to delete hook: ${res.status}`);
}

// ─── Workspaces ─────────────────────────────────────────

export interface WorkspaceRepo {
  path: string;
  name: string;
}

export interface WorkspaceConfig {
  name: string;
  repos: WorkspaceRepo[];
  /**
   * Active monorepo scope — a repo-relative directory path (v2.21.0).
   * Absent / undefined === whole repo. Additive: older config files without
   * this field round-trip unchanged.
   */
  scope?: string;
}

export interface WorkspaceRepoStatus {
  path: string;
  name: string;
  branch: string;
  ahead: number;
  behind: number;
  has_upstream: boolean;
  modified: number;
  conflicted: number;
  error: string | null;
}

export interface WorkspaceWipItem {
  path: string;
  name: string;
  branch: string;
  ahead: number;
  behind: number;
  /** Files staged for commit (index modified). */
  stagedCount: number;
  /** Tracked files modified in working tree (not staged). */
  unstagedCount: number;
  /** Untracked files not ignored by .gitignore. */
  untrackedCount: number;
  /** ISO 8601 committer date of HEAD commit. Empty on brand-new repos. */
  lastCommitAt: string;
  /** True when no upstream is configured for the current branch. */
  hasNoUpstream: boolean;
  error: string | null;
  /** Relative paths of staged and unstaged changed files (excludes untracked). */
  changedFiles: string[];
}

/** Per-repo container for the Launchpad PRs panel. */
export interface WorkspaceRepoPrs {
  /** Filesystem path to the repo. */
  repoPath: string;
  /** Display name for the repo. */
  repoName: string;
  /** Open pull requests (empty on error or when none exist). */
  prs: PullRequest[];
  /** Error if gh pr list failed for this repo (null = OK). */
  error: string | null;
}

/**
 * An issue of a forge, as returned by `gh_list_issues` and its siblings.
 * All fields are camelCase — the Rust `Issue` struct uses `rename_all = "camelCase"`.
 */
export interface Issue {
  number: number;
  title: string;
  state: string;
  author: string;
  assignees: string[];
  labels: string[];
  url: string;
  createdAt: string;
  updatedAt: string;
  milestone: string;
}

/** Per-repo container for the Launchpad Issues panel. */
export interface WorkspaceRepoIssues {
  /** Filesystem path to the repo. */
  repoPath: string;
  /** Display name for the repo. */
  repoName: string;
  /** Open issues filtered by `filter`. */
  issues: Issue[];
  /** The filter that was applied: "" | "assigned" | "mentioned" | "created". */
  filter: string;
  /** Error if gh issue list failed for this repo (null = OK). */
  error: string | null;
}

/** Read the `.gitwand-workspace.json` an older version left in an opened repository. */
export async function workspaceRead(path: string): Promise<WorkspaceConfig> {
  if (isTauri()) {
    return tauriInvoke<WorkspaceConfig>("workspace_read", { path });
  }
  const res = await devFetch(`${DEV_SERVER}/api/workspace-read?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error(`Failed to read workspace: ${res.status}`);
  return res.json();
}

/**
 * Check whether a repo-relative path exists inside `cwd`.
 *
 * Goes through Rust `safe_repo_path()` so path traversal is rejected (returns
 * false rather than throwing for an escaping path). Used by the monorepo scope
 * feature (v2.21.0) to validate a persisted scope still exists on load.
 */
export async function pathExists(cwd: string, rel: string): Promise<boolean> {
  if (isTauri()) {
    return tauriInvoke<boolean>("path_exists", { cwd, rel });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/path-exists?cwd=${encodeURIComponent(cwd)}&rel=${encodeURIComponent(rel)}`,
  );
  // As the command: a folder that cannot be read is an error, not a "no".
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `path-exists failed: ${res.status}`);
  const data = await res.json();
  return typeof data === "boolean" ? data : !!data.exists;
}

/** Get detailed WIP status (staged/unstaged/untracked/last-commit/upstream) for all repos. */
export async function workspaceWipAll(repos: WorkspaceRepo[]): Promise<WorkspaceWipItem[]> {
  if (isTauri()) {
    return wordRows(await tauriInvoke<WorkspaceWipItem[]>("workspace_wip_all", { repos }));
  }
  const res = await devFetch(`${DEV_SERVER}/api/workspace-wip-all`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repos }),
  });
  if (!res.ok) throw new Error(`Failed to get workspace WIP: ${res.status}`);
  const raw = (await res.json()) as Array<Record<string, unknown>>;
  return wordRows(raw.map((item) => ({
    path: (item.path as string) ?? "",
    name: (item.name as string) ?? "",
    branch: (item.branch as string) ?? "",
    ahead: (item.ahead as number) ?? 0,
    behind: (item.behind as number) ?? 0,
    stagedCount: (item.staged_count as number) ?? 0,
    unstagedCount: (item.unstaged_count as number) ?? 0,
    untrackedCount: (item.untracked_count as number) ?? 0,
    lastCommitAt: (item.last_commit_at as string) ?? "",
    hasNoUpstream: (item.has_no_upstream as boolean) ?? false,
    error: (item.error as string | null) ?? null,
    changedFiles: (item.changed_files as string[]) ?? [],
  })));
}

/** Map a raw snake_case PR object (from Tauri or dev-server) to the typed PullRequest interface. */
function mapRawPr(pr: Record<string, unknown>): PullRequest {
  return {
    number: (pr.number as number) ?? 0,
    title: (pr.title as string) ?? "",
    state: (pr.state as string) ?? "",
    author: (pr.author as string) ?? "",
    branch: (pr.branch as string) ?? "",
    base: (pr.base as string) ?? "",
    draft: (pr.draft as boolean) ?? false,
    createdAt: (pr.created_at as string) ?? "",
    updatedAt: (pr.updated_at as string) ?? "",
    url: (pr.url as string) ?? "",
    additions: (pr.additions as number) ?? 0,
    deletions: (pr.deletions as number) ?? 0,
    labels: (pr.labels as string[]) ?? [],
    assignees: (pr.assignees as string[]) ?? [],
    reviewRequested: (pr.review_requested as string[]) ?? [],
    reviewDecision: (pr.review_decision as string) ?? "",
    mergeStateStatus: (pr.merge_state_status as string) ?? "",
    checksRollup: (pr.checks_rollup as string) ?? "",
    commentCount: (pr.comment_count as number) ?? 0,
    // Fails closed: an absent descriptor (older backend, unwired path) must
    // never offer the auto-merge action.
    autoMerge: (pr.autoMerge as AutoMergeState) ?? CLOSED_AUTO_MERGE,
  };
}

/** Aggregate open PRs from all repos in a workspace (requires `gh` CLI). */
export async function workspacePrsAll(repos: WorkspaceRepo[]): Promise<WorkspaceRepoPrs[]> {
  if (isTauri()) {
    // Tauri bridge: outer fields are camelCase (serde rename_all),
    // but nested PullRequest fields are still snake_case.
    const raw = await tauriInvoke<
      Array<{
        repoPath: string;
        repoName: string;
        prs: Array<Record<string, unknown>>;
        error: string | null;
      }>
    >("workspace_prs_all", { repos });
    return wordRows(raw.map((item) => ({
      repoPath: item.repoPath,
      repoName: item.repoName,
      prs: item.prs.map(mapRawPr),
      error: item.error,
    })));
  }
  const res = await devFetch(`${DEV_SERVER}/api/workspace-prs-all`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repos }),
  });
  if (!res.ok) throw new Error(`Failed to get workspace PRs: ${res.status}`);
  const raw = (await res.json()) as Array<Record<string, unknown>>;
  return wordRows(raw.map((item) => ({
    repoPath: (item.repo_path as string) ?? "",
    repoName: (item.repo_name as string) ?? "",
    prs: ((item.prs as Array<Record<string, unknown>>) ?? []).map(mapRawPr),
    error: (item.error as string | null) ?? null,
  })));
}

// ─── Per-repo issue lists (multi-forge Today) ──────────────────────────────
// Issue is camelCase end-to-end (Rust #[serde(rename_all = "camelCase")]),
// so the Tauri branch is a direct cast — no snake→camel mapping (unlike PRs).

/** Open GitHub issues for one repo. `filter`: "" | "assigned" | "mentioned" | "created". */
export async function ghListIssues(cwd: string, filter: string, limit = 100): Promise<Issue[]> {
  if (isTauri()) {
    return tauriInvoke<Issue[]>("gh_list_issues", { cwd, filter, limit });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/gh-list-issues?cwd=${encodeURIComponent(cwd)}&filter=${encodeURIComponent(filter)}&limit=${limit}`,
  );
  if (!res.ok) throw new Error(`gh_list_issues failed: ${res.status}`);
  return res.json();
}

/** Open GitLab issues for one repo. */
export async function glListIssues(cwd: string, filter: string, limit = 100): Promise<Issue[]> {
  if (isTauri()) {
    return tauriInvoke<Issue[]>("gl_list_issues", { cwd, filter, limit });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/gl-list-issues?cwd=${encodeURIComponent(cwd)}&filter=${encodeURIComponent(filter)}&limit=${limit}`,
  );
  if (!res.ok) throw new Error(`gl_list_issues failed: ${res.status}`);
  return res.json();
}

/** Open Bitbucket issues for one repo (empty if the tracker is disabled). */
export async function bbListIssues(cwd: string, filter: string, limit = 100): Promise<Issue[]> {
  if (isTauri()) {
    return tauriInvoke<Issue[]>("bb_list_issues", { cwd, filter, limit });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/bb-list-issues?cwd=${encodeURIComponent(cwd)}&filter=${encodeURIComponent(filter)}&limit=${limit}`,
  );
  if (!res.ok) throw new Error(`bb_list_issues failed: ${res.status}`);
  return res.json();
}

// ─── Issue detail / comments (v2.22 — IssueDetailView) ──────────────────────

/** Detailed view of a single GitHub issue (mirrors the Rust `IssueDetail`). */
export interface IssueDetail {
  number: number;
  title: string;
  body: string;
  /** "open"/"closed" (REST) or "OPEN"/"CLOSED" (gh CLI) — compare case-insensitively. */
  state: string;
  author: string;
  assignees: string[];
  labels: string[];
  url: string;
  createdAt: string;
  updatedAt: string;
  milestone: string;
  /** Conversation comment count. */
  comments: number;
}

/** A single conversation comment on an issue. */
export interface IssueComment {
  id: number;
  body: string;
  author: string;
  created_at: string;
  updated_at: string;
  url: string;
}

/** Fetch a single issue's detail (body + metadata + comment count). */
export async function ghIssueDetail(cwd: string, number: number): Promise<IssueDetail> {
  if (isTauri()) return tauriInvoke<IssueDetail>("gh_issue_detail", { cwd, number });
  const res = await devFetch(`${DEV_SERVER}/api/gh-issue-detail?cwd=${encodeURIComponent(cwd)}&number=${number}`);
  if (!res.ok) throw new Error(`gh issue detail failed: ${res.status}`);
  const raw = await res.json();
  if (raw.error) throw new Error(raw.error);
  return raw as IssueDetail;
}

/** Result of `ghPrAttachmentUrls`. */
export interface PrAttachmentUrls {
  /**
   * The PR's repository is private: only then are the signed URLs needed.
   * Null when it could not be read.
   */
  private: boolean | null;
  urls: string[];
  /**
   * Every body list was read. When not, an attachment missing from `urls` may
   * be in a list that failed, rather than one GitHub did not sign.
   */
  complete: boolean;
}

/**
 * Signed, short-lived URLs of the files uploaded to PR `number`'s description,
 * comments and reviews — what a private repository serves its attachments
 * under (#302). Indexed by `indexSignedAttachments`.
 */
export async function ghPrAttachmentUrls(cwd: string, number: number): Promise<PrAttachmentUrls> {
  if (isTauri()) return tauriInvoke<PrAttachmentUrls>("gh_pr_attachment_urls", { cwd, number });
  const res = await devFetch(`${DEV_SERVER}/api/gh-pr-attachment-urls?cwd=${encodeURIComponent(cwd)}&number=${number}`);
  if (!res.ok) throw new Error(`gh PR attachment URLs failed: ${res.status}`);
  const raw = await res.json();
  if (raw.error) throw new Error(raw.error);
  return raw as PrAttachmentUrls;
}

/** List the conversation comments on an issue. */
export async function ghIssueComments(cwd: string, number: number): Promise<IssueComment[]> {
  if (isTauri()) return tauriInvoke<IssueComment[]>("gh_issue_comments", { cwd, number });
  const res = await devFetch(`${DEV_SERVER}/api/gh-issue-comments?cwd=${encodeURIComponent(cwd)}&number=${number}`);
  if (!res.ok) throw new Error(`gh issue comments failed: ${res.status}`);
  const raw = await res.json();
  if (raw.error) throw new Error(raw.error);
  return raw as IssueComment[];
}

/** Add a comment to an issue; returns the created comment. `pr`: `number` is
 *  a pull request from the PR list (a Launchpad nudge), commented in the repo
 *  the PR lives in (the fork's parent on a fork). */
export async function ghIssueAddComment(
  cwd: string,
  number: number,
  body: string,
  pr: boolean = false,
): Promise<IssueComment> {
  if (isTauri()) {
    return tauriInvoke<IssueComment>("gh_issue_add_comment", { cwd, number, body, pr }, IPC_TIMEOUT.NETWORK);
  }
  const res = await devFetch(`${DEV_SERVER}/api/gh-issue-comment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, number, body, pr }),
  });
  const raw = await res.json();
  if (!res.ok || raw.error) throw new Error(raw.error || `gh issue comment failed: ${res.status}`);
  return raw as IssueComment;
}

/** Close (`state="closed"`) or reopen (`state="open"`) an issue. */
export async function ghIssueSetState(cwd: string, number: number, state: "closed" | "open"): Promise<void> {
  if (isTauri()) {
    await tauriInvoke<void>("gh_issue_set_state", { cwd, number, state });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/gh-issue-state`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, number, state }),
  });
  const raw = await res.json().catch(() => ({}));
  if (!res.ok || raw.error) throw new Error(raw.error || `gh issue state failed: ${res.status}`);
}

/** Get the cross-worktree status for a repository (ahead/behind + modified per worktree). */
export async function gitWorktreeStatusAll(cwd: string): Promise<WorkspaceRepoStatus[]> {
  if (isTauri()) {
    return tauriInvoke<WorkspaceRepoStatus[]>("git_worktree_status_all", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-worktree-status-all?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to get worktree status: ${res.status}`);
  return res.json();
}

// ─── Worktrees ──────────────────────────────────────────

export interface WorktreeEntry {
  path: string;
  branch: string;
  head: string;
  is_main: boolean;
  is_locked: boolean;
  lock_reason: string | null;
  is_bare: boolean;
  is_prunable: boolean;
  prunable_reason: string | null;
}

/** List all git worktrees for the given repo. */
export async function gitWorktreeList(cwd: string): Promise<WorktreeEntry[]> {
  if (isTauri()) {
    return tauriInvoke<WorktreeEntry[]>("git_worktree_list", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-worktree-list?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to list worktrees: ${res.status}`);
  return res.json();
}

/** Add a new worktree. Pass `newBranch` to create a new branch at the worktree. */
export async function gitWorktreeAdd(
  cwd: string,
  path: string,
  branch: string,
  newBranch?: string,
): Promise<WorktreeEntry> {
  if (isTauri()) {
    return tauriInvoke<WorktreeEntry>("git_worktree_add", {
      cwd,
      path,
      branch,
      new_branch: newBranch ?? null,
    });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-worktree-add`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path, branch, new_branch: newBranch ?? null }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to add worktree: ${res.status}`);
  }
  return res.json();
}

/** Remove a worktree. Set `force` to true to discard uncommitted changes. */
export async function gitWorktreeRemove(cwd: string, path: string, force?: boolean): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_worktree_remove", { cwd, path, force: force ?? false });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-worktree-remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path, force: force ?? false }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to remove worktree: ${res.status}`);
  }
}

/** v3.13 — A repository's worktree hook commands, read from its main worktree. */
export interface WorktreeHooks {
  setup: string | null;
  teardown: string | null;
  url: string | null;
}

/** A GitWand configuration that is there and that the backend does not use. */
export interface RefusedConfig {
  /** `.gitwandrc` or `.gitwandrc.json`. */
  file: string;
  /** A link out of the repository, or not tracked in a home-level one. */
  reason: "outside" | "untracked" | "unreadable";
}

export interface HookTrustStatus {
  hooks: WorktreeHooks;
  /** SHA-256 of the hooks; null when the repo defines none. */
  hash: string | null;
  /** True when there is nothing to run, or the user trusted this exact hash. */
  trusted: boolean;
  /** Canonical main worktree root, the key of the trust store. */
  repoRoot: string;
  /** Said once a worktree is created: its hooks and settings did not apply. */
  refusedConfig?: RefusedConfig | null;
}

/** v3.13 — Whether the user trusts this repository's worktree hooks. */
export async function worktreeHooksTrust(cwd: string): Promise<HookTrustStatus> {
  if (isTauri()) {
    return tauriInvoke<HookTrustStatus>("worktree_hooks_trust", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/worktree-hooks-trust`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Failed to read worktree hook trust: ${res.status}`);
  return data as HookTrustStatus;
}

/**
 * v3.13 — Trust this repository's worktree hooks. Refuses when they changed
 * since `hash` was read, so trust only ever covers commands the user saw.
 */
export async function worktreeHooksTrustSet(cwd: string, hash: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("worktree_hooks_trust_set", { cwd, hash });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/worktree-hooks-trust-set`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, hash }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Failed to trust worktree hooks: ${res.status}`);
  }
}

/** A process still running in a worktree (`worktreeStopProcesses`). */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
}

// ─── v3.13 worktree service ──────────────────────────────

/** Where a new worktree starts from (`worktree::base::BaseResolution`). */
export interface BaseResolution {
  base_ref: string;
  commit: string;
  /** Unix seconds of the fetch, when the base was just fetched. */
  fetched_at: number | null;
  fallback_reason: "no-remote" | "no-default-branch" | "fetch-failed" | null;
  /** git's message, for `fetch-failed`. */
  fallback_detail: string | null;
}

export interface WorktreeBaseInfo {
  base: BaseResolution;
  /** Default directory for new worktrees (`worktree.dir`, or `<repo>.worktrees`). */
  dir: string;
}

export interface IncludeWarning {
  path: string;
  reason: "tracked" | "not-ignored" | "outside" | "exists" | "symlink-fallback" | "link-skipped" | "error" | "registry";
  detail: string | null;
}

export type WorktreeKind = "task" | "manual";

export interface CreatedWorktree {
  path: string;
  branch: string;
  /** `{name}` in the worktree's hooks. */
  name: string;
  kind: WorktreeKind;
  base: BaseResolution;
  warnings: IncludeWarning[];
  created_at: number;
}

async function devPost<T>(route: string, body: unknown, what: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${what}: ${res.status}`);
  return data as T;
}

/** v3.13 — fetch the remote default branch now and say what a new worktree would start from. */
export async function worktreeResolveBase(cwd: string): Promise<WorktreeBaseInfo> {
  if (isTauri()) {
    return tauriInvoke<WorktreeBaseInfo>("worktree_resolve_base", { cwd }, IPC_TIMEOUT.NETWORK);
  }
  return devPost<WorktreeBaseInfo>("/api/worktree-resolve-base", { cwd }, "Failed to resolve the base");
}

/**
 * Where a new task starts from (the New task dialog's "Start from"):
 * - `branch` / `new`: a `task/<name>` branch cut from `ref` (a local branch or `<remote>/<branch>`);
 * - `branch` / `work`: a worktree on `ref` itself; a remote-only `<remote>/<branch>` is fetched and
 *   becomes a local branch tracking it;
 * - `pr`: the head of a GitHub PR (a branch of the repository, or a fork's, fetched as `pr-<number>`).
 */
export type TaskSourceRequest =
  | { kind: "branch"; ref: string; mode: "new" | "work" }
  | { kind: "pr"; number: number };

/**
 * v3.13 — create a worktree through the worktree service: base (fetched when
 * not given), branch (`task/<name>` by default, no upstream), directory,
 * `include` files and the record. Does not run `setup`.
 */
export async function worktreeCreate(
  cwd: string,
  req: {
    name: string;
    base?: string;
    branch?: string;
    path?: string;
    kind: WorktreeKind;
    /** Where the task starts from; absent, the default base. */
    source?: TaskSourceRequest;
    /** `path` was filled in from the repository's settings, not by the user. */
    pathFromSettings?: boolean;
    /** The folder the user accepted after a `worktree-dir-unconfirmed` refusal. */
    confirmedDir?: string;
  },
): Promise<CreatedWorktree> {
  const args = {
    cwd,
    name: req.name,
    base: req.base ?? null,
    branch: req.branch ?? null,
    path: req.path ?? null,
    kind: req.kind,
    source: req.source ?? null,
    confirmedDir: req.confirmedDir ?? null,
    pathFromSettings: req.pathFromSettings ?? false,
  };
  if (isTauri()) {
    return tauriInvoke<CreatedWorktree>("worktree_create", args, IPC_TIMEOUT.NETWORK);
  }
  return devPost<CreatedWorktree>("/api/worktree-create", args, "Failed to create the worktree");
}

/**
 * One channel for a terminal session's replay, output and exit: Tauri orders
 * messages within a channel only.
 */
async function terminalChannel(
  onOutput: (chunk: string) => void,
  onExit?: OnTerminalExit,
  onReplay?: (data: string) => void,
) {
  const { Channel } = await import("@tauri-apps/api/core");
  const channel = new Channel<TerminalEvent>();
  channel.onmessage = (event) => dispatchTerminalEvent(event, onOutput, onExit, onReplay);
  return channel;
}

/**
 * v3.13 — run the repository's `setup` hook for a worktree in a PTY, like
 * `terminalOpen`. `hash` is the one the user trusted; the backend refuses if
 * the hooks changed since.
 */
export async function worktreeRunHook(
  cwd: string,
  path: string,
  hook: "setup" | "teardown",
  hash: string,
  opts: { cols: number; rows: number; onExit?: OnTerminalExit },
  onOutput: (chunk: string) => void,
): Promise<number> {
  if (isTauri()) {
    const channel = await terminalChannel(onOutput, opts.onExit);
    return tauriInvoke<number>("worktree_run_hook", {
      cwd,
      path,
      hook,
      hash,
      cols: opts.cols,
      rows: opts.rows,
      onOutput: channel,
    });
  }
  const params = new URLSearchParams({ cwd, path, hook, hash, cols: String(opts.cols), rows: String(opts.rows) });
  return devPtyStream("/api/worktree-run-hook", params, opts.onExit, onOutput);
}

/** v3.13 — the worktree's URL (first non-empty line of `url`), or null when the repo defines none. */
export async function worktreeUrl(cwd: string, path: string, hash: string): Promise<string | null> {
  if (isTauri()) {
    return tauriInvoke<string | null>("worktree_url", { cwd, path, hash });
  }
  return devPost<string | null>("/api/worktree-url", { cwd, path, hash }, "Failed to get the worktree URL");
}

/**
 * v3.13 — stop what runs in a linked worktree of `cwd`'s repository: GitWand's
 * terminal sessions there, then (after 500 ms) the processes it started whose
 * working directory is still inside. Processes GitWand did not start are only
 * listed, unless `killForeign` ("Stop all"). Returns what still runs there.
 * Refuses the main worktree and any path that is not a linked worktree.
 */
export async function worktreeStopProcesses(
  cwd: string,
  path: string,
  killForeign: boolean,
): Promise<ProcessInfo[]> {
  if (isTauri()) {
    return tauriInvoke<ProcessInfo[]>("worktree_stop_processes", { cwd, path, killForeign });
  }
  const res = await devFetch(`${DEV_SERVER}/api/worktree-stop-processes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path, killForeign }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Failed to stop worktree processes: ${res.status}`);
  return data as ProcessInfo[];
}

/** What GitWand may do to a worktree before removing it (`worktree::guard`). */
export interface WorktreeGuard {
  untouchable: boolean;
  reasons: ("locked" | "keep-file" | "other-tool")[];
  /** Created by GitWand (a record, or a pre-v3.13 scratch worktree). */
  owned: boolean;
  /** Created by the worktree service: the only ones whose hooks run. */
  recorded: boolean;
  /** The repo defines `teardown` and this worktree is recorded. */
  teardown_required: boolean;
  /** Its teardown, if any, does not run. Null for a worktree not recorded. */
  refused_config?: RefusedConfig | null;
  branch: string | null;
  lock_reason: string | null;
  /**
   * What git ignores there: no snapshot holds it, so removing deletes it for
   * good. `sample`: the first ones, files before folders. null: not read.
   */
  ignored: { count: number; sample: string[] } | null;
}

/** Removal steps 1–3: processes still running block it, then no snapshot. */
export interface RemovePrepared {
  survivors: ProcessInfo[];
  snapshot: SnapshotMeta | null;
}

export interface RemoveOptions {
  snapshotId?: string | null;
  teardownCode?: number | null;
  teardownSkipped?: boolean;
  removeAnyway?: boolean;
  deleteBranch?: boolean;
  confirmNotOwned?: boolean;
}

export interface RemoveOutcome {
  branch_deleted: string | null;
  warnings: string[];
}

/** v3.13 — whether a worktree may be removed (spec §7.1). */
export async function worktreeGuard(cwd: string, path: string): Promise<WorktreeGuard> {
  if (isTauri()) return tauriInvoke<WorktreeGuard>("worktree_guard", { cwd, path });
  return devPost<WorktreeGuard>("/api/worktree-guard", { cwd, path }, "Failed to check the worktree");
}

/** v3.13 — removal steps 1–3: guards, stop the processes, snapshot. */
export async function worktreeRemovePrepare(cwd: string, path: string, killForeign: boolean): Promise<RemovePrepared> {
  if (isTauri()) return tauriInvoke<RemovePrepared>("worktree_remove_prepare", { cwd, path, killForeign });
  return devPost<RemovePrepared>("/api/worktree-remove-prepare", { cwd, path, killForeign }, "Failed to prepare the removal");
}

/** v3.13 — removal steps 1 and 5–7, once teardown ran, was skipped or overridden. */
export async function worktreeRemove(cwd: string, path: string, opts: RemoveOptions): Promise<RemoveOutcome> {
  if (isTauri()) return tauriInvoke<RemoveOutcome>("worktree_remove", { cwd, path, opts });
  return devPost<RemoveOutcome>("/api/worktree-remove", { cwd, path, opts }, "Failed to remove the worktree");
}

/** v3.13 — `git worktree unlock`, the only action offered on a locked worktree. */
export async function worktreeUnlock(cwd: string, path: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("worktree_unlock", { cwd, path });
    return;
  }
  await devPost("/api/worktree-unlock", { cwd, path }, "Failed to unlock the worktree");
}

/** Why a merge-back cannot start now (`worktree::merge_back::Refusal`). */
export interface MergeBackRefusal {
  code:
    | "untouchable"
    | "not-owned"
    | "detached"
    | "unknown-target"
    | "wrong-branch"
    | "main-in-progress"
    | "task-in-progress"
    | "overlap"
    | "nothing";
  message: string;
  paths: string[];
}

/** Merge-back steps 1–2 (`worktree::merge_back::check`). */
export interface MergeBackCheck {
  task_branch: string;
  task_path: string;
  name: string;
  target: string;
  default_target: string;
  main_path: string;
  main_branch: string | null;
  main_clean: boolean;
  task_commits: number;
  task_dirty: boolean;
  /** The target already contains the task branch. */
  task_merged: boolean;
  /** The main checkout has staged changes (what a squash leaves). */
  main_staged: boolean;
  refusal: MergeBackRefusal | null;
}

export interface MergeBackPrepared {
  check: MergeBackCheck;
  survivors: ProcessInfo[];
  task_snapshot: SnapshotMeta | null;
  main_snapshot: SnapshotMeta | null;
  committed_wip: boolean;
}

/** v3.13 — whether a task can be merged back into `target` now (read-only). */
export async function worktreeMergeBackCheck(cwd: string, path: string, target?: string | null): Promise<MergeBackCheck> {
  if (isTauri()) return tauriInvoke<MergeBackCheck>("worktree_merge_back_check", { cwd, path, target: target ?? null });
  return devPost<MergeBackCheck>("/api/worktree-merge-back-check", { cwd, path, target: target ?? null }, "Failed to check the merge-back");
}

/** v3.13 — stop the task's processes, commit its outstanding work, snapshot both sides. */
export async function worktreeMergeBackPrepare(cwd: string, path: string, target: string): Promise<MergeBackPrepared> {
  const identity = await commitIdentityFor(cwd);
  if (isTauri()) return tauriInvoke<MergeBackPrepared>("worktree_merge_back_prepare", { cwd, path, target, identity });
  return devPost<MergeBackPrepared>("/api/worktree-merge-back-prepare", { cwd, path, target, identity }, "Failed to prepare the merge-back");
}

/** v3.13 — squash mode: the task's changes staged on the target. */
export async function worktreeMergeBackSquash(cwd: string, path: string, target: string): Promise<{ conflicts: boolean }> {
  if (isTauri()) return tauriInvoke<{ conflicts: boolean }>("worktree_merge_back_squash", { cwd, path, target });
  return devPost<{ conflicts: boolean }>("/api/worktree-merge-back-squash", { cwd, path, target }, "Failed to squash the task");
}

/** v3.13 — rebase mode, last step: the target fast-forwards to the rebased task. */
export async function worktreeMergeBackFastForward(cwd: string, path: string, target: string): Promise<{ conflicts: boolean }> {
  if (isTauri()) return tauriInvoke<{ conflicts: boolean }>("worktree_merge_back_fast_forward", { cwd, path, target });
  return devPost<{ conflicts: boolean }>("/api/worktree-merge-back-fast-forward", { cwd, path, target }, "Failed to fast-forward the target");
}

/** v3.13 — a `removal` or `merge-back-task` snapshot as a new worktree (spec §9). */
export async function snapshotRestoreAsWorktree(
  cwd: string,
  id: string,
  name?: string,
  confirmedDir?: string,
): Promise<CreatedWorktree> {
  const args = { cwd, id, name: name ?? null, confirmedDir: confirmedDir ?? null };
  if (isTauri()) return tauriInvoke<CreatedWorktree>("snapshot_restore_as_worktree", args);
  return devPost<CreatedWorktree>("/api/snapshot-restore-as-worktree", args, "Failed to restore the snapshot as a worktree");
}

/** Forget the worktrees of `paths` whose folder is gone, and no other. */
export async function gitWorktreePrune(cwd: string, paths: string[]): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_worktree_prune", { cwd, paths });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-worktree-prune`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths }),
  });
  if (!res.ok) throw new Error(`Failed to prune worktrees: ${res.status}`);
}

/** Repair worktree administrative files after a manual move or copy of the repo. */
export async function gitWorktreeRepair(cwd: string, paths?: string[]): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_worktree_repair", { cwd, paths: paths ?? [] });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-worktree-repair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths: paths ?? [] }),
  });
  if (!res.ok) {
    // 400: a refusal, said as Rust says it. Anything else is git's failure.
    const refusal = res.status === 400 ? (await res.json().catch(() => null))?.error : null;
    throw new Error(refusal ?? `Failed to repair worktrees: ${res.status}`);
  }
}

// ─── Agent Sessions ───────────────────────────────────────

export interface AgentSession {
  /** Absolute path of the worktree. */
  path: string;
  /** Short branch name. */
  branch: string;
  /** Detected tool: "claude" | "cursor" | "windsurf" | "other". */
  tool: string;
  /** Whether a process for this tool is currently running in this cwd. */
  active: boolean;
  ahead: number;
  behind: number;
  modified: number;
}

/** List agent sessions for all worktrees of the repo at `cwd`. */
export async function agentSessionList(cwd: string): Promise<AgentSession[]> {
  if (isTauri()) {
    return tauriInvoke<AgentSession[]>("agent_session_list", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/agent-session-list?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to list agent sessions: ${res.status}`);
  return res.json();
}

/** Launch the given agent CLI (defaults to `claude`) in the worktree at `cwd`. */
export async function agentSessionLaunch(cwd: string, tool: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("agent_session_launch", { cwd, tool });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/agent-session-launch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, tool }),
  });
  if (!res.ok) throw new Error(`Failed to launch agent session: ${res.status}`);
}

// ─── Terminal (PTY) ───────────────────────────────────────

/**
 * Open a PTY shell session. `onOutput` is called with each raw output chunk.
 * Returns the backend session id (used by write/resize/close).
 */
export async function terminalOpen(
  cwd: string,
  opts: {
    shell?: string;
    agent?: string;
    /** The conversation the agent continues: its own id, or `last` for the most recent of the folder. */
    resume?: string;
    /** An agent of a workspace task: it starts with the task's guardrails, or is refused. */
    guarded?: boolean;
    cols: number;
    rows: number;
    /** Called once, after the last output chunk. `null` when GitWand closed the session or the code is unknown. */
    onExit?: (code: number | null) => void;
  },
  onOutput: (chunk: string) => void,
): Promise<number> {
  // Only a guarded tab has the git wrapper that can carry it.
  const identity = opts.guarded ? await commitIdentityFor(cwd) : null;
  if (isTauri()) {
    const channel = await terminalChannel(onOutput, opts.onExit);
    return tauriInvoke<number>("terminal_open", {
      cwd,
      shell: opts.shell ?? null,
      agent: opts.agent ?? null,
      resume: opts.resume ?? null,
      guarded: opts.guarded ?? false,
      identity,
      cols: opts.cols,
      rows: opts.rows,
      onOutput: channel,
    });
  }
  // Dev mode : SSE. Le serveur renvoie l'id en premier message JSON, puis
  // les chunks bruts.
  return devTerminalOpen(cwd, { ...opts, identity }, onOutput);
}

/** A session the backend still holds, live or ended (`TerminalSessionInfo` in Rust). */
export interface TerminalSessionInfo {
  id: number;
  /** The folder the session was opened with, as the page spelled it. */
  cwd: string;
  /** `"shell"`, the agent's name, or `"command"` (run-hook sessions). */
  kind: string;
  alive: boolean;
  exitCode: number | null;
  cols: number;
  rows: number;
}

/** Every session the backend holds, live and ended, in id order. */
export async function terminalList(): Promise<TerminalSessionInfo[]> {
  if (isTauri()) {
    return tauriInvoke<TerminalSessionInfo[]>("terminal_list");
  }
  return devGet<TerminalSessionInfo[]>("/api/terminal-list", {}, "terminal list");
}

/**
 * Re-attaches a listed session: its buffer once (onReplay), then live output,
 * or then its exit. Rejects on an unknown id. The last page to attach wins.
 */
export async function terminalAttach(
  id: number,
  opts: { onExit?: (code: number | null) => void; onReplay?: (data: string) => void },
  onOutput: (chunk: string) => void,
): Promise<void> {
  if (isTauri()) {
    const channel = await terminalChannel(onOutput, opts.onExit, opts.onReplay);
    await tauriInvoke<void>("terminal_attach", { id, onOutput: channel });
    return;
  }
  return devTerminalAttach(id, opts, onOutput);
}

export async function terminalWrite(id: number, data: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("terminal_write", { id, data });
    return;
  }
  await devFetch(`${DEV_SERVER}/api/terminal-write`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, data }),
  });
}

export async function terminalResize(id: number, cols: number, rows: number): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("terminal_resize", { id, cols, rows });
    return;
  }
  await devFetch(`${DEV_SERVER}/api/terminal-resize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, cols, rows }),
  });
}

export async function terminalClose(id: number): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("terminal_close", { id });
    return;
  }
  await devFetch(`${DEV_SERVER}/api/terminal-close`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
}

// ─── Live Repo watcher (v3.10.0) ──────────────────────────

/** One coalesced batch of filesystem changes inside a watched repo. */
export interface RepoChangeEvent {
  /** Deduplicated, sorted change categories: head | index | refs | config | mergeState | stash | worktree. */
  kinds: string[];
  /** Repo-relative paths that changed, capped at 512 entries. */
  paths: string[];
  /** True when the batch exceeded the cap: treat `paths` as non-exhaustive. */
  truncated: boolean;
  /**
   * Terminal sentinel: true on the final event a subscription ever receives,
   * sent when the OS-level watch died unexpectedly. Never surfaced to
   * `onChange` — `watchRepoStart` intercepts it and calls `onClose` instead.
   */
  closed?: boolean;
}

/**
 * Subscribe to filesystem changes in `cwd`. Returns a subscription id for
 * `watchRepoStop`. Multiple subscriptions on the same repo share one OS
 * watcher on the backend.
 *
 * `onClose`, if given, fires once if the subscription dies unexpectedly after
 * starting (as opposed to a rejected Promise, which means it never started).
 * Dev mode (`pnpm dev:web`) detects this via the underlying SSE connection
 * dropping. The Tauri backend (v3.10.0 Phase C) detects it via a terminal
 * `closed: true` `RepoChangeEvent` sent on the same `Channel` right before the
 * backend tears down its watcher state for that repo (see
 * `commands::watcher::spawn_coalescer`'s `Disconnected` arm).
 */
export async function watchRepoStart(
  cwd: string,
  onChange: (ev: RepoChangeEvent) => void,
  onClose?: () => void,
): Promise<number> {
  if (isTauri()) {
    const { Channel } = await import("@tauri-apps/api/core");
    const channel = new Channel<RepoChangeEvent>();
    channel.onmessage = (ev) => {
      if (ev.closed) {
        onClose?.();
        return;
      }
      onChange(ev);
    };
    return tauriInvoke<number>("watch_repo_start", { cwd, onChange: channel });
  }
  return devWatchRepoOpen(cwd, onChange, onClose);
}

/** Drop a subscription. Idempotent: an unknown id is a no-op. */
export async function watchRepoStop(id: number): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("watch_repo_stop", { id });
    return;
  }
  devWatchRepoClose(id);
  await devFetch(`${DEV_SERVER}/api/watch-repo-stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
}

// ─── Submodules ──────────────────────────────────────────

export interface SubmoduleEntry {
  path: string;
  url: string;
  sha: string;
  branch: string | null;
  /** "clean" | "modified" | "uninitialized" */
  status: "clean" | "modified" | "uninitialized";
}

/** List all submodules declared in .gitmodules with their live status. */
export async function gitSubmoduleList(cwd: string): Promise<SubmoduleEntry[]> {
  if (isTauri()) {
    return tauriInvoke<SubmoduleEntry[]>("git_submodule_list", { cwd });
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-submodule-list?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`Failed to list submodules: ${res.status}`);
  return res.json();
}

/**
 * What is at `path` (relative to `cwd`) before it is opened as a repository:
 * `ok`, `not-initialized` (no `.git` there), or `refused` (git would find a
 * repository there that the user never chose). Rejects when it cannot tell.
 */
export async function gitCheckEmbeddedRepo(
  cwd: string,
  path: string,
  /** For an admission check: waits for as long as a write in `cwd` holds it, and causes no other check. */
  patient = false,
): Promise<"ok" | "not-initialized" | "refused"> {
  const word = patient ? wordQuietly : wordRefusal;
  if (isTauri()) {
    return tauriInvoke<"ok" | "not-initialized" | "refused">("git_check_embedded_repo", { cwd, path }, patient ? IPC_TIMEOUT.NONE : undefined, word);
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/git-check-embedded-repo?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    undefined,
    word,
  );
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body;
}

export interface SubmoduleUpdate {
  path: string;
  /** Commits the checked-out submodule commit is behind its branch tip. */
  behind: number;
  branch: string | null;
}

/**
 * Fetch each initialized submodule and report those whose tracked branch has
 * new commits ahead of the checked-out one. Network-bound: called each time a
 * repository is opened and on an explicit refresh, never on a poll.
 */
export async function gitSubmoduleCheckUpdates(cwd: string): Promise<SubmoduleUpdate[]> {
  if (isTauri()) {
    return tauriInvoke<SubmoduleUpdate[]>("git_submodule_check_updates", { cwd });
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/git-submodule-check-updates?cwd=${encodeURIComponent(cwd)}`,
  );
  if (!res.ok) throw new Error(`Failed to check submodule updates: ${res.status}`);
  return res.json();
}

/** Run `git submodule init`. */
export async function gitSubmoduleInit(cwd: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_submodule_init", { cwd });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-submodule-init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  if (!res.ok) throw new Error(`Failed to init submodules: ${res.status}`);
}

/** Run `git submodule update`, optionally with --init and --recursive. */
export async function gitSubmoduleUpdate(
  cwd: string,
  init: boolean,
  recursive: boolean,
): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_submodule_update", { cwd, init, recursive });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-submodule-update`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, init, recursive }),
  });
  if (!res.ok) throw new Error(`Failed to update submodules: ${res.status}`);
}

/**
 * Pull the latest commits on a single submodule's tracked branch via rebase
 * (`git submodule update --remote --rebase --init -- <path>`). `path` is relative to `cwd`.
 */
export async function gitSubmoduleUpdateOne(cwd: string, path: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_submodule_update_one", { cwd, path });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-submodule-update-one`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, path }),
  });
  if (!res.ok) throw new Error(`Failed to update submodule: ${res.status}`);
}

/** Add a new submodule. */
export async function gitSubmoduleAdd(cwd: string, url: string, path: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("git_submodule_add", { cwd, url, path });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/git-submodule-add`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, url, path }),
  });
  if (!res.ok) throw new Error(`Failed to add submodule: ${res.status}`);
}

export interface SubmoduleBranch {
  name: string;
  isCurrent: boolean;
}

/** List the local branches of a submodule (v2.15.1). `path` is relative to `cwd`. */
export async function gitSubmoduleBranches(cwd: string, path: string): Promise<SubmoduleBranch[]> {
  if (isTauri()) {
    const raw = await tauriInvoke<Array<{ name: string; is_current: boolean }>>(
      "git_submodule_branches",
      { cwd, submodulePath: path },
    );
    return raw.map((b) => ({ name: b.name, isCurrent: b.is_current }));
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/git-submodule-branches?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
  );
  if (!res.ok) throw new Error(`Failed to list submodule branches: ${res.status}`);
  return res.json();
}

export interface CommitSubmoduleChange {
  path: string;
  pointedSha: string;
}

/**
 * Map of commit SHA → submodule pointer changes (v2.15.1). Only commits that
 * touch a declared submodule appear in the map. Used to badge commits in the
 * Git Tree with the submodule SHA they point to.
 */
export async function gitCommitSubmoduleChanges(
  cwd: string,
): Promise<Record<string, CommitSubmoduleChange[]>> {
  if (isTauri()) {
    const raw = await tauriInvoke<Record<string, Array<{ path: string; pointed_sha: string }>>>(
      "git_commit_submodule_changes",
      { cwd },
    );
    const out: Record<string, CommitSubmoduleChange[]> = {};
    for (const [sha, changes] of Object.entries(raw)) {
      out[sha] = changes.map((c) => ({ path: c.path, pointedSha: c.pointed_sha }));
    }
    return out;
  }
  const res = await devFetch(
    `${DEV_SERVER}/api/git-commit-submodule-changes?cwd=${encodeURIComponent(cwd)}`,
  );
  if (!res.ok) throw new Error(`Failed to scan submodule changes: ${res.status}`);
  return res.json();
}

// ─── Updater ────────────────────────────────────────────

export interface UpdateInfo {
  /** New version string, e.g. "1.10.0" */
  version: string;
  /** Release notes in plain text / Markdown (may be empty) */
  body: string;
  /**
   * How the update is installed (v2.0):
   *   - `auto`: Tauri plugin downloads + replaces the binary in place. Used
   *     for the stable channel — endpoints are baked into tauri.conf.json,
   *     so the plugin's `check()` only knows that one URL.
   *   - `manual`: we fetched a separate manifest (e.g. `latest-beta.json`)
   *     and the user has to download from the GitHub release page. The
   *     plugin can't be told to use a different endpoint at runtime, so
   *     manual is the honest path until either Tauri exposes that or we
   *     run a redirect server.
   */
  installMethod: "auto" | "manual";
  /** Browser-opens-this URL when `installMethod === "manual"`. */
  downloadUrl?: string;
}

/**
 * Compare two semver strings (X.Y.Z, optionally `-prerelease.N`).
 * Returns -1 / 0 / +1. Pre-release < release for the same X.Y.Z.
 * Crude string compare on the prerelease tail — adequate for our
 * `1.7.0` vs `1.7.0-beta.1` case; not a full semver implementation.
 */
function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const stripped = v.replace(/^v/, "");
    const [main, pre = ""] = stripped.split("-");
    const parts = main.split(".").map((p) => parseInt(p, 10) || 0);
    return { parts, pre };
  };
  const va = parse(a);
  const vb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = va.parts[i] ?? 0;
    const db = vb.parts[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  if (va.pre === vb.pre) return 0;
  if (va.pre === "") return 1; // 1.7.0 > 1.7.0-beta.1
  if (vb.pre === "") return -1;
  return va.pre.localeCompare(vb.pre);
}

/** GitHub Pages-hosted manifest for the beta channel (v2.0). */
const BETA_MANIFEST_URL = "https://devlint.github.io/GitWand/update/latest-beta.json";

/**
 * Fetch the beta manifest manually and return an `UpdateInfo` if it's
 * newer than `currentVersion`. Used when the user opts into the beta
 * channel — see UpdateInfo.installMethod for why this can't reuse the
 * Tauri plugin's `check()`.
 */
export async function fetchBetaUpdate(currentVersion: string): Promise<UpdateInfo | null> {
  try {
    const res = await fetch(BETA_MANIFEST_URL, { cache: "no-store" });
    if (!res.ok) return null;
    const manifest = (await res.json()) as { version?: string; notes?: string };
    if (!manifest.version) return null;
    if (compareVersions(manifest.version, currentVersion) <= 0) return null;
    return {
      version: manifest.version,
      body: manifest.notes ?? "",
      installMethod: "manual",
      downloadUrl: `https://github.com/devlint/GitWand/releases/tag/v${manifest.version}`,
    };
  } catch {
    return null;
  }
}

// The update found by the last check, with its download once it is made.
let _pendingUpdate: Update | null = null;
/** The install in progress. */
let _installing: Promise<boolean> | null = null;

const updateInfo = (u: Update): UpdateInfo => ({ version: u.version, body: u.body ?? "", installMethod: "auto" });

/**
 * Check for app updates via the Tauri updater plugin.
 *
 * With `"dialog": false` in tauri.conf.json, Tauri returns the update
 * metadata without showing any native UI. We show our own modal instead.
 *
 * Returns `null` when:
 * - Running in browser (dev) mode
 * - No update is available
 * - The network request failed (silently ignored)
 */
export async function checkForUpdates(): Promise<UpdateInfo | null> {
  if (!isTauri()) return null;
  if (_installing && _pendingUpdate) return updateInfo(_pendingUpdate);
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check();
    if (!update?.available) return null;
    const known = _pendingUpdate;
    // Being installed, or the same version, perhaps downloaded already: kept.
    const kept = known && (_installing || known.version === update.version) ? known : update;
    void (kept === known ? update : known)?.close().catch(() => {});
    return updateInfo((_pendingUpdate = kept));
  } catch {
    // Silently ignore — updater errors shouldn't affect the app UX.
    return null;
  }
}

async function installPending(onProgress?: (fraction: number) => void): Promise<boolean> {
  // None after a failed install: it is looked for again.
  if (!_pendingUpdate) await checkForUpdates();
  const update = _pendingUpdate;
  if (!update) throw Object.assign(new Error("update: not found"), { step: "download" });
  try {
    return await (await import("./installUpdate")).installUpdate(update, onProgress);
  } catch (err) {
    // On Windows the updater has dropped it on its side: never offered again.
    if ((err as { step?: string }).step === "install") {
      _pendingUpdate = null;
      void update.close().catch(() => {});
    }
    throw err;
  }
}

/**
 * Installs the update `checkForUpdates()` found, after a question if something
 * would be lost, and relaunches: see `utils/installUpdate.ts`. False: "Later".
 * A second call joins the first. `onProgress` receives a fraction, 0 to 1.
 */
export function installUpdate(onProgress?: (fraction: number) => void): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(true);
  return (_installing ??= installPending(onProgress).finally(() => (_installing = null)));
}

// ─── Quitting ────────────────────────────────────────────────────────────

/** Text saved nowhere: counts and flags, never the text itself. */
export interface UnsavedText {
  files: number;
  merge: boolean;
  prText: boolean;
  drafts: number;
}

/**
 * Tells Rust, in advance, what the question asked on quit must list, and in
 * which language. Quitting never waits for the page. Nothing in `dev:web`.
 */
export async function quitUnsavedSet(unsaved: UnsavedText, locale: string): Promise<void> {
  if (isTauri()) await tauriInvoke<void>("quit_unsaved_set", { unsaved, locale });
}

/**
 * Asks before an update stops what runs. True: install, also when nothing
 * would be lost or when Rust could not show the question. Rejects when the call
 * itself fails: Rust then knows of no yes, and would refuse the install.
 */
export async function quitConfirmUpdate(): Promise<boolean> {
  // No time limit: the question stays open as long as the user likes.
  return tauriInvoke<boolean>("quit_confirm_update", {}, IPC_TIMEOUT.NONE);
}

/**
 * Just before the install, after a yes: on Windows, stops what runs. Rejects
 * without a recent yes.
 */
export async function quitUpdateInstalling(): Promise<void> {
  await tauriInvoke<void>("quit_update_installing");
}

/** The install failed. On Windows, GitWand says so and restarts; elsewhere, nothing. */
export async function quitUpdateFailed(): Promise<void> {
  // No time limit: the message waits for the user. Never hides the first error.
  await tauriInvoke<void>("quit_update_failed", {}, IPC_TIMEOUT.NONE).catch(() => {});
}

/**
 * Ends a submenu of the native menu being built with Quit, which Rust makes
 * and handles: choosing it does not need the page (its shortcut does, except
 * on macOS). Before `setAsAppMenu`, so that no menu without it is ever installed.
 */
export async function appMenuAddQuit(submenu: { rid: number }, locale: string): Promise<void> {
  if (isTauri()) await tauriInvoke<void>("app_menu_add_quit", { submenu: submenu.rid, locale });
}

// ─── Clipboard ───────────────────────────────────────────────────────────
// In the packaged app we go through the clipboard-manager plugin: WebKitGTK
// (Linux Tauri) does not implement navigator.clipboard.readText(), so a plain
// browser read silently fails there. In web-dev mode (no Tauri) we fall back to
// navigator.clipboard, which Chromium supports on http://localhost.

/** Read the system clipboard as text. Returns "" if unavailable/denied. */
export async function clipboardReadText(): Promise<string> {
  if (isTauri()) {
    try {
      const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
      return (await readText()) ?? "";
    } catch {
      return "";
    }
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    return "";
  }
}

/** Write text to the system clipboard. Never throws; false when it could not. */
export async function clipboardWriteText(text: string): Promise<boolean> {
  try {
    if (isTauri()) await (await import("@tauri-apps/plugin-clipboard-manager")).writeText(text);
    else await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false; // clipboard perms may be denied
  }
}

// ─── MCP catalog (§6.x) ──────────────────────────────────────────────────

export interface McpConfigFile {
  /** Human-readable label, e.g. "Claude Desktop" */
  label: string;
  /** Absolute path on disk */
  path: string;
  /** Whether the file currently exists on disk */
  exists: boolean;
  /** All server keys currently configured under `mcpServers` in this file */
  serverKeys: string[];
}

/** Discover MCP config files (Claude Desktop, Claude Code, Cursor, Windsurf). */
export async function mcpDetectConfigs(): Promise<McpConfigFile[]> {
  if (!isTauri()) return [];
  return tauriInvoke<McpConfigFile[]>("mcp_detect_configs");
}

/**
 * Ask the user in a native window, then add a server to the specified config
 * files. False when they declined. No time limit: a question waits for them.
 * @param serverKey   - key under `mcpServers`, e.g. `"gitwand"`
 * @param serverJson  - JSON string of the server descriptor
 * @param configPaths - list of absolute paths to write to
 * @param locale      - the language of the question
 */
export async function mcpInstallServer(
  serverKey: string,
  serverJson: string,
  configPaths: string[],
  locale?: string,
): Promise<boolean> {
  if (!isTauri()) throw new Error("mcpInstallServer requires Tauri");
  return tauriInvoke<boolean>(
    "mcp_install_server",
    { serverKey, serverJson, configPaths, locale },
    IPC_TIMEOUT.NONE,
  );
}

/**
 * Remove a server key from the specified config files.
 */
export async function mcpUninstallServer(
  serverKey: string,
  configPaths: string[],
): Promise<void> {
  if (!isTauri()) throw new Error("mcpUninstallServer requires Tauri");
  return tauriInvoke<void>("mcp_uninstall_server", { serverKey, configPaths });
}

// ─── v2.12 Branch Management & Identity ──────────────────────────────────────

/**
 * Return the names of local branches that are fully merged into the repo's
 * default branch (equivalent to `git branch --merged <default>`), excluding
 * the current branch and the default branch itself.
 *
 * `defaultBranch` (Settings > Git > Default Branch) is tried first when
 * resolving which branch counts as "default" (#136).
 */
export async function gitBranchMerged(cwd: string, defaultBranch?: string): Promise<string[]> {
  if (isTauri()) return tauriInvoke<string[]>("git_branch_merged", { cwd, defaultBranch: defaultBranch ?? null });
  const res = await devFetch(`${DEV_SERVER}/api/git-branch-merged`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, defaultBranch: defaultBranch ?? null }),
  });
  if (!res.ok) throw new Error("git_branch_merged failed");
  return res.json();
}

/**
 * Read the git user.name and user.email from the repo's effective git config.
 * Returns [name, email]. Throws if either is not configured.
 */
export async function gitConfigIdentity(cwd: string): Promise<[string, string]> {
  if (isTauri()) return tauriInvoke<[string, string]>("git_config_identity", { cwd });
  const res = await devFetch(`${DEV_SERVER}/api/git-config-identity`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  if (!res.ok) throw new Error("git_config_identity failed");
  return res.json();
}

/** A commit template as `git commit` would load it. */
export interface CommitTemplateFile {
  content: string;
  /**
   * What starts a comment line for `git commit` (`core.commentChar` /
   * `core.commentString`, `#` when unset). Null for `auto`: git picks a
   * character no line starts with, so no line is a comment, nor a scissors
   * line.
   */
  commentPrefix: string | null;
  /**
   * `commit.cleanup` as `git commit` applies it to an edited template:
   * `strip` (also for `default` or unset: comment lines dropped),
   * `whitespace` / `verbatim` (kept), `scissors` (kept, and the message cut
   * at the scissors line).
   */
  cleanup: CommitCleanup;
  /**
   * `commit.verbose` (true, or a number above 0): `git commit` then cuts the
   * edited message at the scissors line whatever the cleanup mode.
   */
  verbose: boolean;
}

export type CommitCleanup = "strip" | "whitespace" | "verbatim" | "scissors";

const COMMIT_CLEANUPS: readonly string[] = ["strip", "whitespace", "verbatim", "scissors"];

/**
 * Read the commit.template configured for the repo, or null if unset. The
 * backend resolves the path from git config itself: the template usually
 * lives outside the repo (`~/.gitmessage`), where `readFile` refuses to read.
 */
export async function readCommitTemplate(cwd: string): Promise<CommitTemplateFile | null> {
  if (isTauri()) {
    // Checked like the dev-server's answer: an app and a webview out of step
    // fail here with a clear message, not deep in the import.
    const found = await tauriInvoke<unknown>("read_commit_template", { cwd });
    return found === null ? null : commitTemplateAnswer(found);
  }
  const res = await devFetch(`${DEV_SERVER}/api/read-commit-template`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  // A body that is not the route's answer is an error, not "no template".
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || "read_commit_template failed");
  if (typeof data !== "object" || data === null || !("content" in data)) {
    throw new Error("read_commit_template: unexpected answer");
  }
  if (data.content === null) return null;
  return commitTemplateAnswer(data);
}

/** `data` as a `CommitTemplateFile`, or an error naming the command. */
function commitTemplateAnswer(found: unknown): CommitTemplateFile {
  const data = found as Record<string, unknown> | null;
  if (
    typeof data !== "object" ||
    data === null ||
    typeof data.content !== "string" ||
    !(typeof data.commentPrefix === "string" || data.commentPrefix === null) ||
    typeof data.cleanup !== "string" ||
    !COMMIT_CLEANUPS.includes(data.cleanup) ||
    typeof data.verbose !== "boolean"
  ) {
    throw new Error("read_commit_template: unexpected answer");
  }
  return {
    content: data.content,
    commentPrefix: data.commentPrefix,
    cleanup: data.cleanup as CommitCleanup,
    verbose: data.verbose,
  };
}

// ─── Re-exports from per-domain sub-modules (v2.11) ──────────────────────────
// All 77 existing `import { ... } from './utils/backend'` continue to work.
// Vite/Rollup tree-shakes these: functions not reachable from the main chunk
// (App.vue) are NOT included in the main bundle — they land in lazy chunks.
export * from './backend-pr';
export * from './backend-gitlab';
export * from './backend-bitbucket';
export * from './backend-gitea';
export * from './backend-ai';


// ─── Issue creation (#301) ──────────────────────────────────────────────────

import type { ReviewerCandidate } from "./backend-pr";

/** A repository an issue can be filed on: `origin`, or a fork's parent. */
export interface IssueTarget {
  /** `owner/repo`. */
  repo: string;
  htmlUrl: string;
  hasIssues: boolean;
  isOrigin: boolean;
  /** The user may set labels, assignees and a milestone (GitHub drops them otherwise). */
  canTriage: boolean;
}

/** Result of `ghIssueTargets`: empty `targets` when `origin` is not GitHub. */
export interface IssueTargets {
  targets: IssueTarget[];
  /** The first target with issues turned on, `null` when none has. */
  defaultRepo: string | null;
}

export interface CreateIssueInput {
  repo: string;
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
  /** Milestone number, not title. */
  milestone: number | null;
}

export interface CreatedIssue {
  number: number;
  url: string;
}

export interface RepoLabel {
  name: string;
  color: string;
  description: string | null;
}

export interface RepoMilestone {
  number: number;
  title: string;
  dueOn: string | null;
}

/** Whether `origin` is a GitHub repository — local, no request (shows the entry points). */
export async function ghIssueAvailable(cwd: string): Promise<boolean> {
  if (isTauri()) return tauriInvoke<boolean>("gh_issue_available", { cwd });
  return devGet<boolean>("/api/gh-issue-available", { cwd }, "gh issue available");
}

/** Where an issue can be filed, read fresh (the form opening). */
export async function ghIssueTargets(cwd: string): Promise<IssueTargets> {
  if (isTauri()) return tauriInvoke<IssueTargets>("gh_issue_targets", { cwd }, IPC_TIMEOUT.NETWORK);
  return devGet<IssueTargets>("/api/gh-issue-targets", { cwd }, "gh issue targets");
}

export async function ghCreateIssue(cwd: string, input: CreateIssueInput): Promise<CreatedIssue> {
  // NETWORK, not the 30 s default: the backend may take longer (the `gh`
  // path allows 60 s), and a frontend timeout while the POST still lands
  // would invite a second, duplicate issue.
  if (isTauri()) return tauriInvoke<CreatedIssue>("gh_create_issue", { cwd, input }, IPC_TIMEOUT.NETWORK);
  return devPost<CreatedIssue>("/api/gh-create-issue", { cwd, input }, "gh create issue");
}

/** A resolver report on GitWand's own repository (#301): github.com, whatever the current repository. */
export async function ghCreateGitwandIssue(input: { title: string; body: string }): Promise<CreatedIssue> {
  // NETWORK, as for `ghCreateIssue`: a frontend timeout while the POST still
  // lands would invite a duplicate.
  if (isTauri()) return tauriInvoke<CreatedIssue>("gh_create_gitwand_issue", { input }, IPC_TIMEOUT.NETWORK);
  return devPost<CreatedIssue>("/api/gh-create-gitwand-issue", { input }, "gh create gitwand issue");
}

/** Whether a report can be written to GitWand's repository (a token, or `gh` on github.com). */
export async function ghGitwandWritable(): Promise<boolean> {
  if (isTauri()) return tauriInvoke<boolean>("gh_gitwand_writable", {});
  return devGet<boolean>("/api/gh-gitwand-writable", {}, "gh gitwand writable");
}

export async function ghListLabels(cwd: string, repo: string): Promise<RepoLabel[]> {
  if (isTauri()) return tauriInvoke<RepoLabel[]>("gh_list_labels", { cwd, repo }, IPC_TIMEOUT.NETWORK);
  return devGet<RepoLabel[]>("/api/gh-list-labels", { cwd, repo }, "gh list labels");
}

/** One issue template file of a target, raw (parsed in `utils/issueTemplates`). */
export interface TemplateFile {
  path: string;
  content: string;
  /** GitHub's single-template file (`ISSUE_TEMPLATE.md`): it prefills the form. */
  single: boolean;
}

/** A target's issue template files, and the repository they came from (#301). */
export interface IssueTemplateFiles {
  source: string;
  files: TemplateFile[];
  /** Every listed file was read (an incomplete set is not cached). */
  complete: boolean;
}

export async function ghIssueTemplates(cwd: string, repo: string): Promise<IssueTemplateFiles> {
  if (isTauri()) return tauriInvoke<IssueTemplateFiles>("gh_issue_templates", { cwd, repo }, IPC_TIMEOUT.NETWORK);
  return devGet<IssueTemplateFiles>("/api/gh-issue-templates", { cwd, repo }, "gh issue templates");
}

export async function ghListMilestones(cwd: string, repo: string): Promise<RepoMilestone[]> {
  if (isTauri()) return tauriInvoke<RepoMilestone[]>("gh_list_milestones", { cwd, repo }, IPC_TIMEOUT.NETWORK);
  return devGet<RepoMilestone[]>("/api/gh-list-milestones", { cwd, repo }, "gh list milestones");
}

/** Same shape as `ghListReviewerCandidates` (`avatar_url` → `avatarUrl`). */
export async function ghListAssignees(cwd: string, repo: string): Promise<ReviewerCandidate[]> {
  type Raw = { login: string; name?: string | null; avatar_url?: string | null };
  const raw = isTauri()
    ? await tauriInvoke<Raw[]>("gh_list_assignees", { cwd, repo }, IPC_TIMEOUT.NETWORK)
    : await devGet<Raw[]>("/api/gh-list-assignees", { cwd, repo }, "gh list assignees");
  return raw.map((u) => ({ login: u.login, name: u.name ?? null, avatarUrl: u.avatar_url ?? null }));
}
