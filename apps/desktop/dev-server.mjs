/**
 * GitWand Dev Server
 *
 * Petit serveur HTTP qui expose les mêmes commandes que le backend Tauri,
 * pour pouvoir tester l'app Vue dans un navigateur sans Rust.
 *
 * Usage: node dev-server.mjs [--port 3001]
 * Puis lancer `pnpm dev` normalement — le frontend détecte le dev server.
 */

import { createServer } from "node:http";
import { execSync, execFileSync, spawnSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, statSync, lstatSync, existsSync, unlinkSync, realpathSync, renameSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, copyFileSync, utimesSync, chmodSync, watch, openSync, fstatSync, readSync, closeSync, constants as fsConstants } from "node:fs";
import { resolve, join, dirname, basename, delimiter, sep, isAbsolute, relative } from "node:path";
import { homedir, tmpdir } from "node:os";
import { Socket } from "node:net";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { isUtf8 } from "node:buffer";
import { devListRunActions, devCreateBot, devListRunBots, devLogTail, JOB_LOG_READ_MAX, JOB_LOG_TIMEOUT_MS, JOB_LOG_TAIL_BYTES } from "./dev-actions.mjs";
import { leftoverConflictMarkers } from "./dev-conflict-markers.mjs";
import { authorOfHead, commitFixup, committerIdent, identityArgs, identityCommits, identityRewrite, identityUseInRepo, rebaseAutosquash, repoIdentityKey } from "./dev-identity.mjs";
import { devTrustStatus, devTrustSet, gitwandrcText, mainWorktreeRoot } from "./dev-worktree-trust.mjs";
import { devForgetNamedWorktree } from "./dev-worktree-forget.mjs";
import { devStopProcessesIn } from "./dev-worktree-processes.mjs";
import { DETACHED_IDLE_MS, liveSink, pruneEnded, replayData, replayPush } from "./dev-terminal-sessions.mjs";
import { beginOwnWrite, writesCommits } from "./dev-guard-moves.mjs";
import { agentTabArgs, decides, devGuardDecide, devGuardEvents, devGuardRun, devGuardTab, devGuardrailsGet, devGuardrailsSet, devGuardrailsSetDefaults, devTabRules, holdsGit } from "./dev-guardrails.mjs";
import { CLAUDE_RUN_FLAGS, CODEX_EXEC_FLAGS, CODEX_RESUME_FLAGS, OPENCODE_SERVE_FLAGS, OWN_WORKTREE_SENTENCE, VIBE_RUN_FLAGS, agentLoginLine, helpHasFlag, opencodePluginRefusal, parseOpencodeMajor, spawnServeRun, authKind, checkAgentLimits, checkAgentSessionId, checkMessage, claudeRunArgs, codexLoginKind, codexPlatformRefusal, codexRunArgs, codexWatch, parseAgent, parseLevel, spawnRun, spawnTurnRun, escapesToEndTurn, terminalResumeArgs, userEchoLine, userMessageLine, vibeAuthKind, vibeRunArgs, vibeWatch } from "./dev-runs.mjs";
import { createDevHookHandler, createDevPermissionHub, startDevPermissionTicker, hookEnv as devHookEnv, withoutHookEnv, devClaudeConfigDir, devClaudeHooksInstall, devClaudeHooksRemove, devClaudeHooksStatus, devGuardSettingsPath, devHookOutcome, devLaunchDir, devLaunchSettingsPath } from "./dev-agent-hooks.mjs";
import { devResolveIssueTarget, devIssuePayload, devAssigneesFrom, devGithubError, devLabelsFrom, devMilestonesFrom, devCreateFailure, devGitwandReport, devTemplateFiles, MAY_HAVE_BEEN_CREATED } from "./dev-issues.mjs";
import { resolveBin } from "./dev-bin.mjs";
import { spawnCapture } from "./dev-spawn.mjs";
import { devForkParentNwo, devParseGhBranchPr } from "./dev-gh-branch-pr.mjs";
import { devHitsByRepo, devMyPrsRow, devParseGhPrList, devParseGhSearchPrs } from "./dev-gh-my-prs.mjs";
import { DEV_TASK_PRS_CHUNK, devParseTaskPrs, devTaskPrsQuery } from "./dev-gh-task-prs.mjs";
import { devPrNumber, devPrTaskSource } from "./dev-pr-repo.mjs";
import { devGitRestack, devPushBlock, devStackDeleteMergedParent, devStackRestackPlan, devStackSetParent, devStackStatus, devStackUnset, devIsBranchName, devValidateBranchName, snapshotCanonicalKey, snapshotLinkedGitDir } from "./dev-stack-service.mjs";
import { byPath, declaredPaths, gitmodulesEntries, submoduleStates } from "./dev-submodules.mjs";
import { devBisectMark, devBisectRepoState, devBisectReset, devBisectStart, devBisectStatus } from "./dev-bisect.mjs";
import { devCreateWorktree, devPreparePrBranch, devRefuseIfOpen, devMergeBackCheck, devMergeBackFastForward, devMergeBackPrepare, devMergeBackSquash, devReadSettings, devRemovePrepare, devRemoveWorktree, devRequestedPlace, devResolveBase, devSetupSpawn, devShownDir, devUnlockWorktree, devWorktreeGuard, devWorktreeGuardWithIgnored, devWorktreeUrl, devRestoreAsWorktree } from "./dev-worktree-service.mjs";
import { devTaskArchive, devTaskDismissPr, devTaskForget, devTaskRename, devTaskRestore, devTasksSync, devWorktreeAgentLock } from "./dev-worktree-tasks.mjs";
import { RepoNotOpened, createRepoRegistry, inGitFolder, isCheckoutOfEntry, isInRepository, isWorktreeOf, checkStillLinked, newFolder, newFolderNameError, openedFile, pathInCommits, placeTaken, UNTRACKED } from "./devRepoRegistry.mjs";
import { safeRepoPath } from "./dev-safe-path.mjs";
import { createRepoGate } from "./devRepoGate.mjs";
import { checkGitExec, checkListedRemote, checkRebaseStep, checkRevision } from "./dev-git-exec.mjs";
import { remoteIsAddress, remoteNames, submoduleUrlError } from "./dev-remote-address.mjs";
import { devPredictMerge } from "./dev-merge-prediction.mjs";
import { devGitAheadBehind, devTaskChanges, devTaskFileDiff } from "./dev-task-changes.mjs";
const _require = createRequire(import.meta.url);
// node-pty provides a real PTY in dev mode — proper echo, backspace, unbuffered
// output, resize, and control sequences without any manual workarounds.
const nodePty = _require("node-pty");

// ── Crash guards ────────────────────────────────────────────────────────────
// Without these, any unhandled exception or rejected promise kills the process
// silently, causing "Failed to fetch" storms in the browser dev tools.
process.on("uncaughtException", (err) => {
  console.error("[dev-server] uncaughtException — server kept alive:", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[dev-server] unhandledRejection — server kept alive:", reason);
});

// The parity runner holds the other end: when it is killed, nothing else ends
// this process.
if (process.env.GITWAND_DEV_EXIT_WITH_STDIN) process.stdin.on("close", () => process.exit(0)).resume();
// For this process only: nothing it starts inherits the order.
delete process.env.GITWAND_DEV_EXIT_WITH_STDIN;

/** The repositories opened in this run: see `devRepoRegistry.mjs`. */
const repoRegistry = createRepoRegistry({
  seed: (process.env.GITWAND_DEV_OPEN_REPOS ?? "").split(delimiter).filter(Boolean),
  home: homedir(),
});

/**
 * What `find` returns, or null once a 400 said why not. The refusals of a
 * command's folder, which Tauri gives before the command runs.
 */
function orRefuse(req, res, find) {
  try {
    return find();
  } catch (e) {
    jsonResponse(req, res, { error: e.message }, 400);
    return null;
  }
}

/** Whether one of `revs` was refused: see `checkRevision`. */
const refusedRef = (req, res, ...revs) =>
  orRefuse(req, res, () => revs.map((rev) => checkRevision(String(rev)))) === null;

/** Whether `remote` was refused in the repository at `cwd`: see `checkListedRemote`. */
const refusedRemote = (req, res, cwd, remote) =>
  orRefuse(req, res, () => checkListedRemote(cwd, String(remote), GIT) ?? true) === null;

/**
 * Refuses a worktree at `path`, or in the default folder, that would not be
 * opened with its repository. Mirrors `create::check_place`.
 */
function checkWorktreePlace(cwd, req) {
  const main = mainWorktreeRoot(cwd);
  const settings = devReadSettings(main);
  const given = String(req.path ?? "").trim();
  repoRegistry.checkNewWorktree(cwd, given || join(devShownDir(main, settings), "task"));
  devRequestedPlace(main, settings, req);
}

/** What git said of a command that failed, or why it could not run. */
const gitSaid = (e) => e.stderr?.toString().trim() || e.message;

/** The current branch: empty before the first commit, `HEAD` when detached. */
function currentBranch(git) {
  try {
    return git("rev-parse", "--abbrev-ref", "HEAD");
  } catch (e) {
    // A branch without a commit has a name; an unreadable HEAD has none.
    try { git("symbolic-ref", "-q", "HEAD"); } catch { throw e; }
    return "";
  }
}

/** The opened folder of a route's `cwd` (`RepoDir`), or null once refused. */
const openedDir = (req, res, cwd) => orRefuse(req, res, () => repoRegistry.requireOpened(cwd));

/** A file of that folder (`RepoDir::file`), or null once refused. */
const openedFileOf = (req, res, cwd, path) =>
  orRefuse(req, res, () => openedFile(repoRegistry.requireOpened(cwd), path, { safeRepoPath, git: GIT }));

/** `openedDir` for an event stream: the refusal is its first message. */
function openedDirOfStream(req, res, cwd) {
  try {
    return repoRegistry.requireOpened(cwd);
  } catch (e) {
    res.writeHead(200, devSseHeaders(req));
    res.write(`data: ${JSON.stringify({ error: e.message })}\n\n`);
    res.end();
    return null;
  }
}

/**
 * `full`, resolved by `safeRepoPath`, for a write. That resolves a symlink
 * that leads somewhere real, so `full` is only still a symlink when it dangles
 * (or loops). Writing through it would create its target, wherever that is.
 * Mirrors `writable` in `git/cmd.rs`.
 */
function writable(full, path) {
  let isLink = false;
  try { isLink = lstatSync(full).isSymbolicLink(); } catch { /* absent */ }
  if (isLink) throw new Error(`refusing to write through a symlink that does not resolve: ${path}`);
  return full;
}

/** `openedFileOf` for a write. Mirrors `RepoDir::file_to_write`. */
function openedFileToWrite(req, res, cwd, path) {
  const full = openedFileOf(req, res, cwd, path);
  return full === null ? null : orRefuse(req, res, () => writable(full, path));
}

/**
 * For a path that git handles by its name: its last component may be a symlink,
 * whatever it leads to. Mirrors Rust's `safe_repo_entry`.
 */
function safeRepoEntry(cwd, relPath) {
  const parts = relPath.split(sep === "\\" ? /[\\/]/ : "/").filter((s) => s && s !== ".");
  if (!parts.length || parts.at(-1) === "..") throw new Error(`not a file of the repository: ${relPath}`);
  safeRepoPath(cwd, dirname(relPath));
}

/** Whether `relPath`, or a folder on the way to it, is a symlink. Mirrors Rust's `crosses_symlink`. */
function crossesSymlink(cwd, relPath) {
  let at = cwd;
  return relPath.split(sep === "\\" ? /[\\/]/ : "/").filter(Boolean).some((part) => {
    // Not `join`: it would fold `..` without looking at the disk.
    at += sep + part;
    try { return lstatSync(at).isSymbolicLink(); } catch { return false; }
  });
}

/**
 * `path` as a clean repo-relative path, `/`-separated (no `./`, an absolute
 * path inside the repo made relative), falling back to the guard's resolved
 * path when it cannot be cleaned lexically. Mirrors Rust's
 * `repo_relative_path` in `commands/read.rs`, so both backends hand git the
 * same argument and produce the same diff header.
 */
function repoRelativePath(cwd, root, path, guarded) {
  let rel = null;
  if (isAbsolute(path)) {
    for (const base of [cwd, root]) {
      const prefix = base.endsWith(sep) ? base : base + sep;
      if (path === base) { rel = ""; break; }
      if (path.startsWith(prefix)) { rel = path.slice(prefix.length); break; }
    }
  } else {
    rel = path;
  }
  let parts = [];
  if (rel !== null) {
    for (const seg of rel.split(sep)) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") { parts = []; break; }
      parts.push(seg);
    }
  }
  if (!parts.length) parts = relative(root, guarded).split(sep).filter(Boolean);
  return parts.join("/");
}

// `GITWAND_GH_BIN` and `GITWAND_GLAB_BIN` are test hooks: a fixed Homebrew path would shadow a stand-in on PATH.
const GH = process.env.GITWAND_GH_BIN || resolveBin("gh");
const GLAB = process.env.GITWAND_GLAB_BIN || resolveBin("glab");
const GIT = resolveBin("git");
// On the server's PATH, like `claude` for runs: a fixed Homebrew path would shadow a stand-in `codex` in tests.
const CODEX_BIN = "codex";

/**
 * Runs `gh` without blocking the event loop: `spawnCapture` on the resolved
 * `GH`. Resolves `{ code, stdout, stderr, error? }` (`error` for a failure to
 * start, `error.code === "ETIMEDOUT"` after `timeoutMs`, default 20 s, with the
 * child killed) — `spawnSync`'s `status` / `stdout` / `stderr` / `error`, so a
 * route keeps its `if (r.error)` branches. Never rejects. `opts.env` REPLACES
 * the environment (as `spawnSync`'s did; callers pass a full one), unlike
 * `gitSpawnInput`'s `env`, which adds to the inherited one.
 */
const ghSpawn = (args, opts) => spawnCapture(GH, args, opts);

/**
 * Lexical check of a pathspec handed to `git rm --cached` (and of the
 * combined diff's `paths`, `combinedValidatePaths`). Mirrors
 * `validate_pathspec` (commands/tracked_ignored.rs) - keep the two in sync.
 * Not `safeRepoPath`: that one resolves symlinks, so a tracked link pointing
 * outside the repo would fail the whole batch, though `git rm --cached` only
 * touches the index entry. Non-empty, no NUL, not absolute, no `..`
 * component; on Windows `\\` is a separator and a drive/UNC prefix absolute.
 */
function validateUntrackPathspec(p) {
  if (typeof p !== "string" || !p.trim()) throw new Error("path must not be empty");
  if (p.includes("\0")) throw new Error("path must not contain NUL");
  const windows = process.platform === "win32";
  const absolute = p.startsWith("/") || (windows && (p.startsWith("\\") || /^[A-Za-z]:/.test(p)));
  if (absolute) throw new Error(`path must be relative to the repo (got: ${p})`);
  if (p.split(windows ? /[\\/]/ : "/").includes("..")) {
    throw new Error(`path must not contain \`..\` (got: ${p})`);
  }
}

/**
 * Extract a percentage from a git progress line, e.g.
 * "Receiving objects:  56% (456/812), 1.2 MiB | 3.4 MiB/s". Mirrors the Rust
 * `extract_percent` helper in `commands/ops.rs` — keep the two in sync.
 */
function devExtractPercent(line) {
  const pctPos = line.indexOf("%");
  if (pctPos === -1) return 0;
  const before = line.slice(0, pctPos).trimEnd();
  const m = before.match(/(\d+(?:\.\d+)?)\s*$/);
  if (!m) return 0;
  return Math.min(100, Math.max(0, parseFloat(m[1])));
}

/**
 * `@gitwand/core`, imported once and cached. Node resolves it to
 * `packages/core/dist`, which `pnpm dev:web` / `pnpm dev:server` build first
 * (`build:core`); started any other way, a missing or stale dist would make
 * every diff route answer a 500 with a cryptic resolution error, so it is
 * checked here and reported with the fix. A failed load is not cached, so a
 * build made after startup is picked up on the next request — but a stale
 * dist that loaded fine is cached by Node until the dev-server restarts.
 */
const DEV_CORE_HELPERS = ["classifyHunkLine", "hunkBodyFromHeader", "noHunkBody", "parseHunkHeader", "scanSecrets"];
let devCorePromise = null;
function loadDevCore() {
  if (devCorePromise) return devCorePromise;
  devCorePromise = import("@gitwand/core").then(
    (core) => {
      const missing = DEV_CORE_HELPERS.filter((name) => typeof core[name] !== "function");
      if (missing.length > 0) {
        throw new Error(
          `@gitwand/core is out of date (missing ${missing.join(", ")}): run \`pnpm --filter @gitwand/core build\`, then restart the dev-server`,
        );
      }
      return core;
    },
    (err) => {
      throw new Error(`@gitwand/core could not be loaded: run \`pnpm --filter @gitwand/core build\` (${err.message})`);
    },
  );
  devCorePromise.catch(() => { devCorePromise = null; });
  return devCorePromise;
}

/** Mirror of `refuse_lossy_patch` (ops.rs): the error to answer, or null. */
function lossyPatchError(patch, written) {
  if (!patch.split("\n").some((l) => l.startsWith(written) && l.includes("\ufffd"))) return null;
  return (
    "The selection has characters that are not valid UTF-8, and staging part of the file " +
    "would alter them. Stage or unstage the whole file instead."
  );
}

/**
 * Parse one file's unified diff into hunks — the dev-server twin of Rust's
 * `parse_diff_hunks` (src-tauri/src/git/parse.rs). `core` is the module from
 * `loadDevCore()`; its hunk-body helpers are the TS twin of Rust's `HunkBody`:
 * inside a hunk, bounded by its `@@` counts, a line is classified by its first
 * character only — a removed `-- note` is the diff line `--- note`, not a file
 * header — and a bare "" is a blank context line while both counts remain
 * (`diff.suppressBlankEmpty`). Outside a hunk, "" and headers are skipped.
 *
 * Returns `{ hunks, status }`, `status` being "added" when a `new file mode`
 * header was seen (Rust's `detected_status`).
 */
function devParseDiffHunks(core, text) {
  const { classifyHunkLine, hunkBodyFromHeader, noHunkBody, parseHunkHeader } = core;
  const hunks = [];
  let status;
  let currentHunk = null;
  let body = noHunkBody();
  let oldLineNo = 0;
  let newLineNo = 0;

  // Like Rust's `split_terminator('\n')`: no empty line after the last "\n".
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // Omitted when false, as in Rust: a rebuilt patch needs the `\r` back.
    const eol = line === raw ? {} : { cr: true };
    const kind = currentHunk ? classifyHunkLine(body, line) : null;
    if (kind) {
      const content = line.substring(1);
      if (kind === "add") {
        currentHunk.lines.push({ type: "add", content, oldLineNo: null, newLineNo, ...eol });
        newLineNo++;
      } else if (kind === "delete") {
        currentHunk.lines.push({ type: "delete", content, oldLineNo, newLineNo: null, ...eol });
        oldLineNo++;
      } else {
        currentHunk.lines.push({ type: "context", content, oldLineNo, newLineNo, ...eol });
        oldLineNo++;
        newLineNo++;
      }
    } else if (currentHunk && line.startsWith("\\")) {
      // `\ No newline at end of file`: about the line before it.
      const last = currentHunk.lines[currentHunk.lines.length - 1];
      if (last) last.noNewline = true;
    } else if (line.startsWith("new file mode")) {
      status = "added";
    } else if (line.startsWith("@@")) {
      if (currentHunk) hunks.push(currentHunk);
      // Same fallback as Rust's parse_hunk_header for an unparsable header.
      const range = parseHunkHeader(line) ?? { oldStart: 0, oldCount: 1, newStart: 0, newCount: 1 };
      oldLineNo = range.oldStart;
      newLineNo = range.newStart;
      body = hunkBodyFromHeader(line);
      currentHunk = { header: line, ...range, lines: [] };
    } else if (line.startsWith("diff ")) {
      body = noHunkBody();
    }
  }
  if (currentHunk) hunks.push(currentHunk);
  return { hunks, status };
}

/**
 * Rust `str::lines()`: split on `\n`, drop one trailing empty line, strip the
 * `\r` of a `\r\n` — not of an unterminated last line, which keeps it.
 */
function rustLines(s) {
  const parts = s.split("\n");
  const terminated = parts[parts.length - 1] === "";
  if (terminated) parts.pop();
  const last = parts.length - 1;
  return parts.map((l, i) => (l.endsWith("\r") && (i < last || terminated) ? l.slice(0, -1) : l));
}

/**
 * read.rs `read_c_quoted`: a C-quoted name at the start of `s` →
 * `[unquoted name (UTF-8), rest after the closing quote]`, or null.
 */
function readCQuoted(s) {
  if (!s.startsWith('"')) return null;
  const body = Buffer.from(s.slice(1), "utf8");
  const out = [];
  const simple = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  let i = 0;
  while (i < body.length) {
    const b = body[i];
    if (b === 0x22) return [Buffer.from(out).toString("utf8"), body.subarray(i + 1).toString("utf8")];
    if (b !== 0x5c) {
      out.push(b);
      i += 1;
      continue;
    }
    if (i + 1 >= body.length) return null;
    const c = String.fromCharCode(body[i + 1]);
    i += 2;
    if (c in simple) out.push(simple[c]);
    else if (c >= "0" && c <= "3") {
      if (i + 1 >= body.length) return null;
      const d1 = body[i];
      const d2 = body[i + 1];
      if (d1 < 0x30 || d1 > 0x37 || d2 < 0x30 || d2 > 0x37) return null;
      out.push((c.charCodeAt(0) - 0x30) * 64 + (d1 - 0x30) * 8 + (d2 - 0x30));
      i += 2;
    } else return null;
  }
  return null;
}

/** read.rs `unquote_header_name`. */
function unquoteHeaderName(s) {
  if (!s.startsWith('"')) return s;
  const q = readCQuoted(s);
  return q !== null && q[1] === "" ? q[0] : null;
}

/** read.rs `file_line_name`. */
function fileLineName(s, prefix) {
  let name;
  if (s.startsWith('"')) {
    const q = readCQuoted(s);
    if (q === null || (q[1] !== "" && q[1] !== "\t")) return null;
    name = q[0];
  } else {
    const t = s.endsWith("\t") ? s.slice(0, -1) : s;
    if (t === "/dev/null") return null;
    name = t;
  }
  return name.startsWith(prefix) ? name.slice(prefix.length) : null;
}

/** read.rs `symmetric_git_header_name`. */
function symmetricGitHeaderName(line) {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const qa = readCQuoted(rest);
    if (qa === null || !qa[1].startsWith(" ")) return null;
    const qb = readCQuoted(qa[1].slice(1));
    if (qb === null || qb[1] !== "") return null;
    const [a, b] = [qa[0], qb[0]];
    if (!a.startsWith("a/") || !b.startsWith("b/")) return null;
    return a.slice(2) === b.slice(2) ? a.slice(2) : null;
  }
  // `a/P b/P`: 2·len(P) + 5 (UTF-16 units here, bytes in Rust: same split).
  const len = rest.length - 5;
  if (len < 0 || len % 2 !== 0) return null;
  const p = rest.slice(2, 2 + len / 2);
  return rest.startsWith("a/") && rest.slice(2 + len / 2) === ` b/${p}` ? p : null;
}

/**
 * The dev-server twin of Rust's `parse_multi_file_diff_capped`
 * (commands/read.rs) — the one multi-file parser, shared by `/api/git-show`
 * (no cap, like `git_show`) and the combined diff (`DIFF_TRUNCATE_BYTES`).
 * Splits git's output like Rust's `str::lines()`, one section per
 * `diff --git` line (no hunk line can start with one), reads the extended
 * headers before the first hunk, and parses the hunks with
 * `devParseDiffHunks`. A section longer than `cap` bytes keeps its header
 * (path, status, oldPath) but no hunks, and reports `truncatedFromBytes`.
 */
function devParseMultiFileDiff(core, stdout, cap = null) {
  // Lines keep their `\r`: `devParseDiffHunks` reads it. Header lines have none.
  const sections = [];
  const lines = stdout.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line.startsWith("diff --git ")) sections.push([line]);
    else if (sections.length > 0) sections[sections.length - 1].push(line);
  }
  const diffs = [];
  for (const section of sections) {
    let status = null;
    let oldPath = null;
    let renameTo = null;
    let minus = null;
    let plus = null;
    let binary = false;
    for (const line of section.slice(1)) {
      if (line.startsWith("@@")) break;
      if (line.startsWith("Binary files ")) binary = true;
      else if (line.startsWith("new file mode")) status = "added";
      else if (line.startsWith("deleted file mode")) status = "deleted";
      else if (line.startsWith("rename from ")) {
        status = "renamed";
        oldPath = unquoteHeaderName(line.substring("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        if (status === null) status = "renamed";
        renameTo = unquoteHeaderName(line.substring("rename to ".length));
      } else if (line.startsWith("copy to ")) renameTo = unquoteHeaderName(line.substring("copy to ".length));
      else if (line.startsWith("--- ")) minus = fileLineName(line.substring(4), "a/");
      else if (line.startsWith("+++ ")) plus = fileLineName(line.substring(4), "b/");
    }
    // Rust's order: `rename to`, `+++ b/…`, `--- a/…`, then the two
    // identical halves of `diff --git a/P b/P`.
    const path = renameTo ?? plus ?? minus ?? symmetricGitHeaderName(section[0]);
    if (path === null) continue;
    // `status` matters downstream: patchBuilder needs /dev/null for an added
    // or deleted file, or `git apply --cached` fails during a commit split.
    // Bytes of the section as git printed it (one `\n` per line).
    const size = section.reduce((n, l) => n + Buffer.byteLength(l, "utf-8") + 1, 0);
    const truncated = cap !== null && size > cap;
    diffs.push({
      path,
      hunks: truncated ? [] : devParseDiffHunks(core, `${section.join("\n")}\n`).hunks,
      ...(status !== null ? { status } : {}),
      ...(oldPath !== null ? { oldPath } : {}),
      ...(truncated ? { truncatedFromBytes: size } : {}),
      // read.rs: `binary` only on a `Binary files … differ` section.
      ...(binary ? { binary: true } : {}),
    });
  }
  return diffs;
}

/** Per-directory cap of `list_repo_dir` — mirrors MAX_REPO_DIR_ENTRIES in files.rs. */
const MAX_REPO_DIR_ENTRIES = 5000;

/** Code-point order, the same as Rust's `str::cmp` (UTF-8 byte order). */
function cmpCodePoints(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Mirror of the Tauri `list_repo_dir` command (Files view, v3.11.2): one level
 * of the working tree, `.git` skipped, symlinks reported and never followed,
 * non-UTF-8 names skipped, sorted directories first then case-insensitively,
 * capped after sorting. Rust classifies ignores in process with libgit2; this
 * process has no libgit2, so it makes one `git check-ignore -z --stdin` call,
 * which already leaves tracked paths out (verified 2026-10-01: `build/`
 * holding a tracked file and a force-added `*.log` are not reported). Slow on
 * a huge directory, but dev-only. Pinned by tests/parity/list-repo-dir.test.mjs.
 */
async function devListRepoDir(cwd, rawDir, includeIgnored) {
  if (!cwd || !cwd.trim()) throw new Error("cwd must not be empty");
  const dir = String(rawDir ?? "").replace(/^\/+|\/+$/g, "");
  if (dir.split("/").includes(".git")) throw new Error(`Refusing to list inside .git: ${dir}`);
  const resolved = safeRepoPath(cwd, dir === "" ? "." : dir);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new Error(`Directory not found: ${dir}`);
  }
  if (!st.isDirectory()) throw new Error(`Not a directory: ${dir}`);

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const raw = [];
  let dirents;
  try {
    dirents = readdirSync(resolved, { withFileTypes: true, encoding: "buffer" });
  } catch (e) {
    throw new Error(`Failed to list ${dir || "."}: ${e.message}`);
  }
  for (const d of dirents) {
    let name;
    try {
      name = decoder.decode(d.name);
    } catch {
      continue; // not UTF-8: no path built from it could round-trip
    }
    if (name === ".git") continue;
    const kind = d.isSymbolicLink() ? "symlink" : d.isDirectory() ? "dir" : "file";
    let size = 0;
    if (kind === "file") {
      try { size = lstatSync(join(resolved, name)).size; } catch { size = 0; }
    }
    raw.push({ name, kind, size });
  }
  raw.sort((a, b) => {
    if ((a.kind === "dir") !== (b.kind === "dir")) return a.kind === "dir" ? -1 : 1;
    return cmpCodePoints(a.name.toLowerCase(), b.name.toLowerCase()) || cmpCodePoints(a.name, b.name);
  });

  const prefix = dir ? `${dir}/` : "";
  const rels = raw.map((e) => prefix + e.name);
  let ignoredSet = new Set();
  if (rels.length > 0) {
    // Awaited: on a big tree this call is slow, and the server must keep
    // answering meanwhile.
    let r;
    try {
      r = await gitSpawnInput(["check-ignore", "-z", "--stdin"], cwd, { input: rels.join("\0") + "\0" });
    } catch (e) {
      r = { code: null, stdout: "", stderr: undefined, error: e };
    }
    // 0 = some ignored, 1 = none ignored; anything else is a git failure,
    // reported but not fatal (the listing is still right about what exists).
    if (r.code === 0) {
      ignoredSet = new Set(r.stdout.split("\0").filter(Boolean));
    } else if (r.code !== 1) {
      console.warn(`[dev] list-repo-dir: git check-ignore failed: ${r.stderr ?? r.error}`);
    }
  }

  const entries = [];
  let truncated = false;
  for (let i = 0; i < raw.length; i++) {
    const ignored = ignoredSet.has(rels[i]);
    if (ignored && !includeIgnored) continue;
    if (entries.length === MAX_REPO_DIR_ENTRIES) {
      truncated = true;
      break;
    }
    entries.push({ name: raw[i].name, path: rels[i], kind: raw[i].kind, ignored, size: raw[i].size });
  }
  return { entries, truncated };
}

/**
 * Classify one line of `git clone --progress` / `git fetch --progress`
 * stderr into a `{stage,percent,message}` update. Mirrors the Rust
 * `parse_clone_progress` helper in `commands/ops.rs` — keep the two in sync.
 */
/** Every ref and its target, sorted; `null` when git cannot list them. */
async function devRefFingerprint(cwd) {
  try {
    return (await gitSpawn(["for-each-ref", "--format=%(refname) %(objectname) %(symref)"], cwd))
      .split("\n")
      .sort()
      .join("\n");
  } catch {
    return null;
  }
}

function devParseCloneProgress(line) {
  const l = line.trim();
  if (!l) return null;
  if (l.startsWith("Cloning into")) {
    return { stage: "init", percent: 0, message: l };
  }
  if (l.startsWith("remote: Counting") || l.startsWith("remote: Enumerating")) {
    return { stage: "counting", percent: devExtractPercent(l), message: l };
  }
  if (l.startsWith("remote: Compressing")) {
    return { stage: "compressing", percent: devExtractPercent(l), message: l };
  }
  if (l.startsWith("Receiving objects:")) {
    return { stage: "receiving", percent: devExtractPercent(l), message: l };
  }
  if (l.startsWith("Resolving deltas:")) {
    return { stage: "resolving", percent: devExtractPercent(l), message: l };
  }
  if (l.includes("done") || l.includes("complete")) {
    return { stage: "done", percent: 100, message: l };
  }
  return { stage: "info", percent: 0, message: l };
}

/**
 * Guess a MIME type from a file extension. Mirrors the Rust `guess_mime_from_ext`
 * helper. Keep the two lists in sync.
 */
function guessMimeFromExt(path) {
  const m = path.toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = m ? m[1] : "";
  switch (ext) {
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "svg": return "image/svg+xml";
    case "bmp": return "image/bmp";
    case "ico": return "image/x-icon";
    default: return "application/octet-stream";
  }
}

// ── Agent hooks (v4 agent status) ───────────────────────────────────────────
// Mirror of the Rust hook endpoint: a token per process, `POST /hook` on this
// server, and the three GITWAND_* variables on every dev PTY.
const AGENT_HOOK_TOKEN = randomBytes(32).toString("hex");
/** Sent first on each event stream: a front that sees it change reloads (its session ids are stale). */
const AGENT_HOOK_INSTANCE = randomBytes(8).toString("hex");
const AGENT_HOOK_MAX_CONNECTIONS = 32;
const AGENT_HOOK_DEADLINE_MS = 2000;
/** Open `GET /api/agent-hook-events` streams. */
const agentHookStreams = new Set();

function agentHookEnv(sessionId) {
  return devHookEnv(sessionId, PORT, AGENT_HOOK_TOKEN);
}

/** `["--settings", file]` for a claude launch, unless the global hooks are installed and current. `guarded`: `launch_args`. */
function claudeLaunchArgs(guarded = false) {
  const current = () => devClaudeHooksStatus(devClaudeConfigDir()).state === "installed";
  if (guarded) return ["--settings", devGuardSettingsPath(devLaunchDir(), !current())];
  try {
    if (current()) return [];
    const file = devLaunchSettingsPath(devLaunchDir());
    return file ? ["--settings", file] : [];
  } catch {
    return [];
  }
}

function emitAgentHook(event) {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of agentHookStreams) {
    if (!res.writableEnded) res.write(frame);
  }
}

/** A permission request event (`agent-permission` in Tauri): a named frame on the same stream. */
function emitPermission(event) {
  const frame = `event: permission\ndata: ${JSON.stringify(event)}\n\n`;
  for (const res of agentHookStreams) {
    if (!res.writableEnded) res.write(frame);
  }
}

// Held PermissionRequest hooks (agent_permissions.rs), with lib.rs's 1 s ticker.
// Nothing survives a dev-server restart: the front's instance check reloads.
const permissionHub = createDevPermissionHub(emitPermission);
startDevPermissionTicker(permissionHub);

/** The answer route's body limit: a request id, a decision and a 500-char reason fit easily. */
const AGENT_PERMISSION_ANSWER_MAX_BODY = 64 * 1024;

/** The body as one Buffer, or `{ tooLarge: true }` past `max` bytes. */
async function readCappedBody(req, max) {
  // A broken upload reads as empty: the route then answers 400 (no requestId).
  const bytes = await rawBody(req).catch(() => Buffer.alloc(0));
  return bytes.length > max ? { tooLarge: true } : { bytes };
}

/** POST /hook: the logic lives in dev-agent-hooks.mjs (`createDevHookHandler`). */
const handleAgentHook = createDevHookHandler({
  token: AGENT_HOOK_TOKEN,
  hub: permissionHub,
  emit: emitAgentHook,
  decide: devGuardDecide,
  configDir: () => devClaudeConfigDir(),
  maxConnections: AGENT_HOOK_MAX_CONNECTIONS,
  deadlineMs: AGENT_HOOK_DEADLINE_MS,
});

/**
 * Environment passed when spawning the `claude` CLI. We strip API-key env
 * vars so the CLI falls back to the OAuth session (`claude login`) — same
 * rationale as the Rust backend's `strip_claude_auth_env` — and the
 * GITWAND_SESSION / GITWAND_HOOK_* variables inherited from an outer GitWand.
 */
const claudeSpawnEnv = (() => {
  // Also without the hook variables of an outer GitWand terminal: each dev
  // PTY gets this server's own (`agentHookEnv`).
  const clean = withoutHookEnv(process.env);
  delete clean.ANTHROPIC_API_KEY;
  delete clean.CLAUDE_API_KEY;
  delete clean.ANTHROPIC_AUTH_TOKEN;
  return clean;
})();

/**
 * Allowlisted environment for an AI CLI prompt. Mirrors `ai_cmd` in
 * `src-tauri/src/commands/ai.rs`: the CLIs are agents fed untrusted repo
 * content, so they get home/locale/proxy variables and their own provider's
 * auth only — never forge tokens (GH_TOKEN, GITLAB_TOKEN) or cloud
 * credentials (AWS_*, AZURE_*).
 */
const AI_ENV_BASE = new Set([
  "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP", "PATH",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME", "USERDOMAIN",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "HOMEDRIVE", "HOMEPATH", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
]);
/** Mirrors CLAUDE_AUTH_OVERRIDE_ENV (types.rs): stripped so the CLI uses the subscription. */
const CLAUDE_AUTH_OVERRIDE = ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const envFlagSet = (v) => {
  const t = String(v ?? "").trim();
  return t !== "" && t !== "0" && t.toLowerCase() !== "false";
};
const isEnvName = (n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n);
const readText = (p) => { try { return readFileSync(p, "utf-8"); } catch { return null; } };
/** smol-toml (root devDependency) for Codex's config.toml; absent → no env_key forwarded. */
let parseToml = null;
try { ({ parse: parseToml } = await import("smol-toml")); } catch { /* optional */ }
/** Mirrors `parse_codex_env_keys` (ai.rs): every env_key, env_http_headers values. */
function codexEnvKeys(text) {
  if (!parseToml) return [];
  let doc;
  try { doc = parseToml(text); } catch { return []; }
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (k === "env_key" && typeof x === "string") out.push(x);
      else if (k === "env_http_headers" && x && typeof x === "object") {
        for (const n of Object.values(x)) if (typeof n === "string") out.push(n);
      } else walk(x);
    }
  };
  walk(doc);
  return out.filter(isEnvName);
}
/** Mirrors `claude_managed_settings_files` (ai.rs). */
function claudeManagedSettingsFiles() {
  const dirs = process.platform === "darwin" ? ["/Library/Application Support/ClaudeCode"]
    : process.platform === "win32" ? ["C:\\Program Files\\ClaudeCode", "C:\\ProgramData\\ClaudeCode"]
    : ["/etc/claude-code"];
  const files = [];
  for (const d of dirs) {
    files.push(join(d, "managed-settings.json"));
    try {
      files.push(...readdirSync(join(d, "managed-settings.d")).filter((n) => n.endsWith(".json")).sort()
        .map((n) => join(d, "managed-settings.d", n)));
    } catch { /* none */ }
  }
  return files;
}
/**
 * Mirrors `ai_env_context` (ai.rs): Claude's Bedrock / Vertex / Foundry
 * switches (env, user settings.json, managed settings), Codex `env_key`s and
 * opencode `{env:NAME}` from user-level config files only — never from the
 * repository.
 */
function aiEnvContext(cli, env = process.env) {
  const ctx = { claudeBedrock: false, claudeVertex: false, claudeFoundry: false, configRefs: [] };
  const home = env.HOME || env.USERPROFILE || "";
  if (cli === "claude") {
    ctx.claudeBedrock = envFlagSet(env.CLAUDE_CODE_USE_BEDROCK);
    ctx.claudeVertex = envFlagSet(env.CLAUDE_CODE_USE_VERTEX);
    ctx.claudeFoundry = envFlagSet(env.CLAUDE_CODE_USE_FOUNDRY);
    const dir = (env.CLAUDE_CONFIG_DIR || "").trim() || (home && join(home, ".claude"));
    const files = [...(dir ? [join(dir, "settings.json")] : []), ...claudeManagedSettingsFiles()];
    for (const f of files) {
      const text = readText(f);
      if (!text) continue;
      try {
        const e = JSON.parse(text)?.env ?? {};
        const flag = (v) => envFlagSet(typeof v === "boolean" ? (v ? "1" : "0") : v);
        ctx.claudeBedrock ||= flag(e.CLAUDE_CODE_USE_BEDROCK);
        ctx.claudeVertex ||= flag(e.CLAUDE_CODE_USE_VERTEX);
        ctx.claudeFoundry ||= flag(e.CLAUDE_CODE_USE_FOUNDRY);
      } catch { /* not JSON */ }
    }
  } else if (cli === "codex") {
    const dir = (env.CODEX_HOME || "").trim() || (home && join(home, ".codex"));
    const text = dir && readText(join(dir, "config.toml"));
    if (text) ctx.configRefs.push(...codexEnvKeys(text));
  } else if (cli === "opencode") {
    const files = [];
    if ((env.OPENCODE_CONFIG || "").trim()) files.push(env.OPENCODE_CONFIG);
    const cfgHome = (env.XDG_CONFIG_HOME || "").trim() || (home && join(home, ".config"));
    if (cfgHome) for (const n of ["opencode.json", "opencode.jsonc", "config.json"]) files.push(join(cfgHome, "opencode", n));
    for (const f of files) {
      const text = readText(f);
      if (!text) continue;
      for (const m of text.matchAll(/\{env:([^}]*)\}/g)) if (isEnvName(m[1])) ctx.configRefs.push(m[1]);
    }
  }
  return ctx;
}
/** Mirrors CLAUDE_CONFIG_ENV (ai.rs): Claude Code's documented configuration, by name. */
const CLAUDE_CONFIG_ENV = new Set([
  "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION", "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID", "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH", "CLAUDE_CODE_SKIP_VERTEX_AUTH", "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "CLAUDE_CODE_PROXY_RESOLVES_HOSTS",
  "CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_SHELL", "CLAUDE_CODE_MAX_RETRIES", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE",
  "API_TIMEOUT_MS", "ANTHROPIC_BETAS", "DISABLE_COST_WARNINGS", "MAX_THINKING_TOKENS",
  "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "DISABLE_AUTOUPDATER", "DISABLE_PROMPT_CACHING",
  "DISABLE_NON_ESSENTIAL_MODEL_CALLS",
]);
const AI_ENV_PROVIDER = {
  claude: (k, ctx) => !CLAUDE_AUTH_OVERRIDE.includes(k) && (
    CLAUDE_CONFIG_ENV.has(k)
    || (ctx.claudeBedrock && k.startsWith("AWS_"))
    || (ctx.claudeVertex && (["CLOUD_ML_REGION", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_QUOTA_PROJECT", "GCLOUD_PROJECT"].includes(k) || k.startsWith("VERTEX_REGION_") || k.startsWith("CLOUDSDK_")))
    || (ctx.claudeFoundry && k === "ANTHROPIC_FOUNDRY_API_KEY")),
  codex: (k) => k.startsWith("CODEX_")
    || ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORGANIZATION", "OPENAI_PROJECT", "AZURE_OPENAI_API_KEY"].includes(k),
  opencode: (k) => k.startsWith("OPENCODE_") || [
    "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY",
    "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY",
  ].includes(k),
  copilot: (k) => k.startsWith("COPILOT_") && k !== "COPILOT_ALLOW_ALL",
  antigravity: (k) => [
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_GENAI_USE_VERTEXAI",
  ].includes(k),
};
/** Mirrors `cached_ai_env_context` (ai.rs): config files read at most every 10 s per CLI. */
const aiEnvContextCache = new Map();
function cachedAiEnvContext(cli) {
  const hit = aiEnvContextCache.get(cli);
  if (hit && Date.now() - hit.at < 10_000) return hit.ctx;
  const ctx = aiEnvContext(cli);
  aiEnvContextCache.set(cli, { at: Date.now(), ctx });
  return ctx;
}
function aiSpawnEnv(cli) {
  const ctx = cachedAiEnvContext(cli);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (AI_ENV_BASE.has(k) || AI_ENV_BASE.has(k.toUpperCase()) || k.startsWith("LC_")
      || ctx.configRefs.includes(k) || AI_ENV_PROVIDER[cli](k, ctx)) {
      env[k] = v;
    }
  }
  return env;
}

/** Mirrors CLAUDE_DENIED_TOOLS (ai.rs). */
const CLAUDE_DENIED_TOOLS = [
  "Bash", "BashOutput", "KillBash", "KillShell", "Edit", "MultiEdit", "Write", "NotebookEdit", "NotebookRead",
  "Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "SlashCommand", "Skill",
];
/** Mirrors `claude_caps` (ai.rs): lockdown flags the installed claude knows, cached per binary. */
const claudeCapsCache = new Map();
async function claudeCaps(bin) {
  // Keyed on the binary's identity (path, size, mtime). 10 s probe in its own
  // process group, killed as a whole on timeout and never waited on past it.
  // A failed or empty probe is remembered for 5 minutes. Mirrors `claude_caps`.
  let id = bin;
  try { const st = statSync(bin); id = `${bin}\0${st.size}\0${st.mtimeMs}`; } catch { /* keep path */ }
  const hit = claudeCapsCache.get(id);
  if (hit?.caps) return hit.caps;
  const none = { tools: false, settingSources: false, strictMcp: false, noSessionPersistence: false };
  if (hit?.failedAt && Date.now() - hit.failedAt < 5 * 60_000) return none;
  const help = await new Promise((resolveHelp) => {
    let out = "";
    let done = false;
    let timer = null; // declared before `finish` can run (spawn may throw synchronously)
    const finish = (v) => { if (!done) { done = true; if (timer) clearTimeout(timer); resolveHelp(v); } };
    let child;
    try {
      child = spawn(bin, ["--help"], {
        env: aiSpawnEnv("claude"),
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32",
      });
    } catch { return finish(""); }
    timer = setTimeout(() => {
      try {
        if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)]);
        else process.kill(-child.pid, "SIGKILL");
      } catch { /* already gone */ }
      finish("");
    }, 10_000);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => finish(""));
    child.on("exit", (code) => {
      // Give the pipe a moment to drain, without waiting on a grandchild.
      setTimeout(() => finish(code === 0 ? out : ""), 200);
    });
  });
  if (!help.trim()) {
    claudeCapsCache.set(id, { failedAt: Date.now() });
    return none;
  }
  const words = new Set(help.split(/[\s,]+/));
  const caps = {
    tools: words.has("--tools"),
    settingSources: words.has("--setting-sources"),
    strictMcp: words.has("--strict-mcp-config"),
    noSessionPersistence: words.has("--no-session-persistence"),
  };
  claudeCapsCache.set(id, { caps });
  return caps;
}
let aiRunsBaseCache = null;
/**
 * Mirrors `ai_runs_base` / `prepare_runs_base` (ai.rs): the per-user base of
 * the per-run directories, validated once — a real directory (not a
 * symlink) owned by the current user; mode 0700, with one warning when the
 * filesystem does not keep it. Never the shared /tmp.
 */
function aiRunsBase() {
  // Prepared again if deleted since (cache cleaner); a failure is not cached.
  if (aiRunsBaseCache && existsSync(aiRunsBaseCache)) return aiRunsBaseCache;
  const home = homedir();
  const xdg = (process.env.XDG_CACHE_HOME || "").trim();
  const root = process.platform === "darwin" ? join(home, "Library", "Caches")
    : process.platform === "win32" ? (process.env.LOCALAPPDATA || join(home, "AppData", "Local"))
    : (isAbsolute(xdg) ? xdg : join(home, ".cache"));
  const dir = join(root, "gitwand", "ai-runs");
  mkdirSync(dir, { recursive: true });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`AI working directory ${dir}: is not a plain directory`);
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`AI working directory ${dir}: belongs to another user`);
    }
    try { chmodSync(dir, 0o700); } catch (e) { console.warn(`[dev-server] cannot restrict ${dir}: ${e.message}`); }
    const mode = lstatSync(dir).mode & 0o777;
    if (mode & 0o077) console.warn(`[dev-server] ${dir} keeps mode ${mode.toString(8)}; per-run directories still apply`);
  }
  sweepStaleRunDirs(dir); // at setup only, never before each run
  aiRunsBaseCache = dir;
  return dir;
}
/** Mirrors `sweep_stale_run_dirs` / STALE_RUN_AGE (ai.rs): drop run-* leftovers older than a day. */
function sweepStaleRunDirs(base) {
  let names = [];
  try { names = readdirSync(base); } catch { return; }
  for (const n of names) {
    if (!n.startsWith("run-")) continue;
    const p = join(base, n);
    try {
      const st = lstatSync(p);
      const age = Date.now() - st.mtimeMs;
      if (age <= 24 * 60 * 60_000) continue;
      // Mirrors sweep_stale_run_dirs: a live owner (the pid in the name, the
      // app's or a dev server's) keeps it, for up to 7 days (a reused pid).
      const m = /^run-[0-9a-f]{16}([0-9a-f]{8})$/i.exec(n);
      if (m && age < 7 * 24 * 60 * 60_000 && devProcessAlive(parseInt(m[1], 16))) continue;
      rmSync(p, { recursive: true, force: true });
    } catch { /* gone */ }
  }
}
/**
 * Mirrors `require_lockdown_flags`: null when `bin <helpArgs>` lists every
 * flag, else the error to answer (too old, or the probe did not answer).
 */
const devLockdownSeen = new Map();
function devLockdownError(bin, helpArgs, flags, tooOld, cli) {
  // Cached per binary identity, as help_mentions: an update in place is seen.
  // A bare name (not found by resolveBin): cached by name for 5 minutes.
  const what = `${helpArgs.join(" ")}|${flags.join(" ")}`;
  let id;
  try { const st = statSync(bin); id = `${bin}|${st.size}|${st.mtimeMs}|${what}`; }
  catch { id = `${bin}|${Math.floor(Date.now() / 300_000)}|${what}`; }
  const seen = devLockdownSeen.get(id);
  // A "missing" answer is checked again after 5 minutes (an update behind a
  // shim leaves the file unchanged), as RECHECK_MISSING_AFTER in Rust.
  if (seen && (seen.ok || Date.now() - seen.at < 300_000)) return seen.ok ? null : tooOld;
  // The run's own filtered environment: no secret reaches the CLI.
  const r = spawnSync(bin, helpArgs, { encoding: "utf-8", timeout: 10_000, env: aiSpawnEnv(cli) });
  if (r.error?.code === "ENOENT") return `Binaire \`${basename(bin)}\` introuvable`;
  if (r.error || r.status === null) {
    return `Could not check the AI CLI's options (\`${basename(bin)} ${helpArgs.join(" ")}\` did not answer within 10 s): try again`;
  }
  const help = `${r.stdout || ""}${r.stderr || ""}`;
  const has = (f) => new RegExp(`(^|[^\\w-])${f.replace(/[-]/g, "\\-")}(?![\\w-])`, "m").test(help);
  const ok = flags.every(has);
  devLockdownSeen.set(id, { ok, at: Date.now() });
  return ok ? null : tooOld;
}
/** True when a process with this pid exists (EPERM is a live process). */
function devProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}
/** The image proxy's CSP, as image_proxy.rs sends on gwimg: answers. */
const DEV_IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/**
 * The first JSON object of `text` from offset 0 (strings and escapes
 * respected), or null: a log line may follow it.
 */
function devFirstJsonObject(text) {
  let depth = 0, inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(0, i + 1);
  }
  return null;
}

/** JSON from JSONC: comments and trailing commas dropped. Mirrors `jsonc_to_json`. */
function devJsoncToJson(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") { out += text[++i] ?? ""; continue; }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      // The closing `*/` starts after the opening one (`/*/` is not closed).
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++; // on the closing `/`; the loop's i++ steps past it
      continue;
    }
    out += c;
  }
  let cleaned = "";
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (inString) {
      cleaned += c;
      if (c === "\\") { cleaned += out[++i] ?? ""; continue; }
      if (c === '"') inString = false;
    } else if (c === '"') { inString = true; cleaned += c; }
    else if (c === "," && /^\s*[}\]]/.test(out.slice(i + 1))) { /* trailing comma */ }
    else cleaned += c;
  }
  return cleaned;
}

/**
 * OPENCODE_CONFIG_CONTENT for a GitWand run: the user's inline config kept,
 * every MCP server it or the opencode config files declare disabled.
 * Mirrors `opencode_config_content` + the config files `ai_env_context` reads.
 */
let devOpencodeResolved = { at: 0, names: [] };
function devOpencodeConfigContent(opencodeBin) {
  const parse = (text) => { try { return JSON.parse(devJsoncToJson(text)); } catch { return null; } };
  // opencode's resolved config first: every source it reads (mirrors
  // opencode_resolved_mcp_names), read once a minute at most.
  const resolvedNames = Date.now() - devOpencodeResolved.at < 60_000 ? [...devOpencodeResolved.names] : [];
  if (opencodeBin && Date.now() - devOpencodeResolved.at >= 60_000) {
    try {
      const r = spawnAiSync(opencodeBin, ["debug", "config"], {
        env: { ...aiSpawnEnv("opencode"), OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
        encoding: "utf-8",
        timeout: 15_000,
      });
      // The JSON starts on a line of its own; a log line before it may hold
      // a brace too. Mirrors opencode_debug_config_mcp_names.
      const out = r.status === 0 ? String(r.stdout || "") : "";
      let v = null;
      let at = 0;
      for (const line of out.split(/(?<=\n)/)) {
        if (line.trimStart().startsWith("{")) {
          const first = devFirstJsonObject(devJsoncToJson(out.slice(at)).trimStart());
          v = first ? parse(first) : null;
          if (v) break;
        }
        at += line.length;
      }
      if (v?.mcp && typeof v.mcp === "object") resolvedNames.push(...Object.keys(v.mcp));
      // A failed or unreadable read is cached too (empty), as in Rust.
      devOpencodeResolved = { at: Date.now(), names: [...resolvedNames] };
    } catch { /* the files below decide */ }
  }
  const files = [];
  if (process.env.OPENCODE_CONFIG?.trim()) files.push(process.env.OPENCODE_CONFIG);
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  for (const name of ["opencode.json", "opencode.jsonc", "config.json"]) files.push(join(configHome, "opencode", name));
  const names = new Set(resolvedNames);
  for (const f of files) {
    let text;
    try { text = readFileSync(f, "utf-8"); } catch { continue; }
    const v = parse(text);
    if (v?.mcp && typeof v.mcp === "object") Object.keys(v.mcp).forEach((n) => names.add(n));
  }
  const inherited = process.env.OPENCODE_CONFIG_CONTENT ? parse(process.env.OPENCODE_CONFIG_CONTENT) : null;
  const base = inherited && typeof inherited === "object" && !Array.isArray(inherited) ? inherited : {};
  // No tool at all, MCP ones included (mirrors opencode_config_content).
  if (!base.tools || typeof base.tools !== "object" || Array.isArray(base.tools)) base.tools = {};
  base.tools["*"] = false;
  if (!base.mcp || typeof base.mcp !== "object" || Array.isArray(base.mcp)) base.mcp = {};
  Object.keys(base.mcp).forEach((n) => names.add(n));
  for (const n of [...names].sort()) {
    const entry = base.mcp[n] && typeof base.mcp[n] === "object" ? base.mcp[n] : {};
    base.mcp[n] = { ...entry, enabled: false };
  }
  return JSON.stringify(base);
}

/**
 * Mirrors `ai_prompt_cmd` + `AiRunDir` (ai.rs): run an AI CLI in a fresh
 * private directory of its own (exclusive, 0700, named `run-<16 hex><8 hex pid>` as `random_token`), a git repository
 * when the CLI needs one (Codex), removed afterwards whatever happens — never
 * the repository, never a directory another run could have left files in.
 */
function spawnAiSync(bin, args, opts, { gitRepo = false, files = {} } = {}) {
  const base = aiRunsBase();
  const dir = join(base, `run-${randomBytes(8).toString("hex")}${process.pid.toString(16).padStart(8, "0")}`);
  mkdirSync(dir, { mode: 0o700 }); // fails on any existing entry
  try {
    if (gitRepo) {
      const g = spawnSync(GIT, ["init", "-q"], { cwd: dir });
      if (g.status !== 0) throw new Error(`AI working directory ${dir}: git init failed`);
    }
    // Files the CLI reads from its run directory (Copilot's prompt.md).
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, { mode: 0o600 });
    return spawnSync(bin, args, { ...opts, cwd: dir });
  } finally {
    // Best effort, like AiRunDir's Drop: never replaces the CLI's result.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* EBUSY/EPERM */ }
  }
}
/** Mirrors `stderr_looks_like_error` (ai.rs). */
function stderrLooksLikeError(stderr) {
  const STATUS = ["401", "403", "429", "500", "502", "503", "504"];
  const PHRASES = ["permission denied", "unauthorized", "forbidden", "rate limit", "rate-limited",
    "quota exceeded", "insufficient_quota", "invalid api key", "invalid_api_key", "authentication failed"];
  // eslint-disable-next-line no-control-regex
  const clean = String(stderr || "").replace(/\x1b\[[\x20-\x3f]*[\x40-\x7e]|\x1b./g, "");
  return clean.split("\n").some((line) => {
    const tokens = line.split(/[^A-Za-z0-9_]+/).filter(Boolean);
    const words = line.split(/\s+/).filter(Boolean);
    const lower = line.toLowerCase();
    return tokens.some((t) => t === "ERROR" || t === "FATAL")
      || line.trimStart().startsWith("error ")
      || words.some((w) => w.endsWith("Error:") || w.endsWith("error:"))
      || words.some((w, k) => k > 0 && words[k - 1].startsWith("HTTP/") && /^[45]\d\d$/.test(w))
      || tokens.some((t, k) => k > 0 && ["status", "http", "code"].includes(tokens[k - 1].toLowerCase()) && STATUS.includes(t))
      || /"name"\s*:\s*"[^"]*Error"/.test(line)
      || PHRASES.some((p) => lower.includes(p));
  });
}
/** Mirrors `claude_lockdown_args` (ai.rs): no tools, no project settings, no MCP. */
function claudeLockdownArgs(caps) {
  return [
    ...(caps.tools ? ["--tools", ""] : []),
    ...(caps.settingSources ? ["--setting-sources", "user"] : []),
    ...(caps.strictMcp ? ["--strict-mcp-config"] : []),
    ...(caps.noSessionPersistence ? ["--no-session-persistence"] : []),
    "--disallowedTools", ...CLAUDE_DENIED_TOOLS,
  ];
}

/** dev:web stand-in for the keychain-held AI API key (memory only). */
let devAiApiKey = "";
/** Origin the dev key is bound to — mirrors `StoredKey::origin` in ai_http.rs. */
let devAiApiKeyOrigin = null;
/**
 * Parse an AI endpoint as `parse_endpoint` (ai_http.rs) does: http(s), a host,
 * no credentials, no whitespace / control characters. Throws the same text.
 */
function parseAiEndpoint(raw) {
  const s = String(raw ?? "");
  if (/[\s\x00-\x1f\x7f]/.test(s)) throw new Error("AI endpoint contains whitespace or control characters");
  let u;
  try { u = new URL(s); } catch { throw new Error("AI endpoint must be an http(s) URL"); }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) {
    throw new Error("AI endpoint must be an http(s) URL");
  }
  if (u.username || u.password) throw new Error("AI endpoint must not carry credentials");
  return u;
}
/** Hosted providers the app's gate lets through (`KNOWN_PROVIDER_ORIGINS`). */
const DEV_KNOWN_AI_ORIGINS = ["https://api.anthropic.com", "https://api.openai.com"];
/**
 * The app's open-endpoint gate, without its question: loopback and the known
 * providers pass, any other origin only when GITWAND_DEV_AI_ORIGINS lists it.
 */
function devAiOriginAllowed(u) {
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback =
    host === "localhost" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "::1";
  return loopback || DEV_KNOWN_AI_ORIGINS.includes(u.origin) || devAllowedAiOrigins.has(u.origin);
}
/**
 * dev:web stand-in for the origins allowed in the keychain: those
 * GITWAND_DEV_AI_ORIGINS lists, normalised to an origin. Revoking one
 * (`/api/ai-revoke-endpoint`) lasts until the dev server restarts.
 */
const devAllowedAiOrigins = new Set(
  String(process.env.GITWAND_DEV_AI_ORIGINS ?? "")
    .split(",")
    .map((o) => {
      try { return parseAiEndpoint(o.trim()).origin; } catch { return null; }
    })
    .filter(Boolean),
);
const devAiKeyInfo = () => (devAiApiKey ? { hint: aiKeyHint(devAiApiKey), origin: devAiApiKeyOrigin } : null);
/** dev:web stand-in for the telemetry opt-out marker. */
let devTelemetryEnabled = true;
/** dev:web stand-in for the software-rendering marker. */
let devSoftwareRendering = false;
/** Masked hint of a key — mirrors `key_hint` in commands/ai_http.rs. */
function aiKeyHint(key) {
  if (!key) return null;
  const chars = [...key];
  if (chars.length <= 8) return "••••••••";
  return chars.slice(0, 4).join("") + "••••" + chars.slice(-4).join("");
}

/**
 * Effort levels the AI CLIs accept — same allowlist as the Rust backend's
 * `valid_effort`. Returns the level, or "" to let the CLI keep its default.
 */
const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
function validEffort(effort) {
  const e = String(effort ?? "").trim();
  return EFFORT_LEVELS.includes(e) ? e : "";
}
console.log(`[dev-server] gh binary:  ${GH}`);
console.log(`[dev-server] git binary: ${GIT}`);

/**
 * Run `git` with the given args, streaming stdout into memory.
 *
 * Unlike `execSync`, there's no `maxBuffer` cap — useful for huge diffs
 * (e.g. `git show` on a merge commit touching hundreds of files in a
 * monorepo, where a 10 MB cap reliably blows up).
 *
 * Resolves with the full stdout as a UTF-8 string. Rejects if git exits
 * non-zero or the process fails to spawn.
 */
function gitSpawn(args, cwd) {
  return gitSpawnBytes(args, cwd).then((buf) => buf.toString("utf-8"));
}

/** `gitSpawn`, resolving the raw stdout bytes. */
function gitSpawnBytes(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(GIT, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks = [];
    const stderrChunks = [];

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf-8");
        reject(new Error(`git ${args.join(" ")} exited with ${code}: ${stderr.trim()}`));
        return;
      }
      resolve(Buffer.concat(stdoutChunks));
    });
  });
}

/** Mirrors `DIFF_TRUNCATE_BYTES` in src-tauri/src/types.rs. */
const DIFF_TRUNCATE_BYTES = 5 * 1024 * 1024;

/**
 * Mirrors `truncate_diff_output` in src-tauri/src/commands/read.rs: cap raw
 * diff bytes at DIFF_TRUNCATE_BYTES, cut back to the last newline so the
 * parser only sees complete lines, and report the original size.
 */
function truncateDiffOutput(raw) {
  if (raw.length <= DIFF_TRUNCATE_BYTES) return { text: raw.toString("utf-8"), truncatedFromBytes: undefined };
  let cut = DIFF_TRUNCATE_BYTES;
  while (cut > 0 && raw[cut - 1] !== 0x0a) cut--;
  return { text: raw.subarray(0, cut).toString("utf-8"), truncatedFromBytes: raw.length };
}

/**
 * `gitSpawn` that never rejects on the exit code: resolves `{ code, stdout,
 * stderr }` (`code` null when git died on a signal — Rust's `code()` is
 * `None`). `input`, when given, is written to stdin; otherwise stdin is
 * closed, as Rust's `Stdio::null()`. `env` adds to the inherited environment.
 * Rejects only when git cannot be spawned.
 */
function gitSpawnInput(args, cwd, { input, env } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(GIT, args, {
      cwd,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      const stdoutBytes = Buffer.concat(stdoutChunks);
      resolvePromise({
        code,
        stdout: stdoutBytes.toString("utf-8"),
        stdoutBytes,
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
      });
    });
    if (input !== undefined) {
      // A child that exits without reading closes the pipe: its exit code is
      // the answer, not this write's error.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

/**
 * `git-exec`'s runner: never rejects. Resolves `{ stdout, stderr, exitCode }`
 * with `exitCode` -1 when git could not be spawned, died on a signal, or wrote
 * more than `maxBytes` on one stream (the child is then killed and that stream
 * cut at the cap) — what `spawnSync` with a `maxBuffer` reported.
 */
function gitSpawnCapped(args, cwd, maxBytes) {
  return new Promise((resolvePromise) => {
    const child = spawn(GIT, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out = { stdout: [], stderr: [] };
    const size = { stdout: 0, stderr: 0 };
    let overflow = false;
    let settled = false;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      const text = (k) => Buffer.concat(out[k]).subarray(0, maxBytes).toString("utf-8");
      resolvePromise({ stdout: text("stdout"), stderr: text("stderr"), exitCode });
    };
    for (const k of ["stdout", "stderr"]) {
      child[k].on("data", (chunk) => {
        out[k].push(chunk);
        size[k] += chunk.length;
        if (size[k] > maxBytes && !overflow) {
          overflow = true;
          child.kill();
        }
      });
    }
    child.on("error", () => finish(-1));
    child.on("close", (code) => finish(overflow ? -1 : (code ?? -1)));
  });
}

// ─── Combined diff (v3.15) ──────────────────────────────────────────────────
//
// Mirror of `src-tauri/src/combined/` (mod.rs, order.rs, replay.rs) and of
// `parse_multi_file_diff_capped` (commands/read.rs), function by function, with
// the same git arguments, the same error strings and the same output — but in
// the TS shape (`GitDiff` hunks in camelCase, as `/api/git-show` answers).
// `tests/parity/git-combined-diff.test.mjs` compares the two.

const COMBINED_MIN_COMMITS = 2;
const COMBINED_MAX_COMMITS = 50;

/** Input refused before or while resolving it: the route answers 400. */
class CombinedInputError extends Error {}

/** Mirrors `COMBINED_BUDGET_BYTES` in src-tauri/src/combined/budget.rs. */
const COMBINED_BUDGET_BYTES = 16 * 1024 * 1024;

/**
 * The payload budget in force. `GITWAND_COMBINED_BUDGET_BYTES` is a test hook
 * (the parity suite sets it, on this dev server and on the Rust probe, to cut
 * small repos): the shipped app has no such override.
 */
function combinedBudget() {
  const v = process.env.GITWAND_COMBINED_BUDGET_BYTES;
  return v !== undefined && /^\d+$/.test(v) ? Number(v) : COMBINED_BUDGET_BYTES;
}

/** Mirrors `LINE_OVERHEAD_BYTES` / `FILE_OVERHEAD_BYTES` in budget.rs. */
const COMBINED_LINE_OVERHEAD_BYTES = 64;
const COMBINED_FILE_OVERHEAD_BYTES = 256;

/** budget.rs `lines_weight`: content bytes (UTF-8) + the per-line overhead. */
function combinedLinesWeight(d) {
  let n = 0;
  for (const h of d.hunks) {
    for (const l of h.lines) n += Buffer.byteLength(l.content, "utf8") + COMBINED_LINE_OVERHEAD_BYTES;
  }
  return n;
}

/** budget.rs `weight`: the per-file overhead + the lines. */
function combinedWeight(d) {
  return COMBINED_FILE_OVERHEAD_BYTES + combinedLinesWeight(d);
}

/**
 * replay.rs `truncated_names`: every name of a file with a truncated entry, in
 * the net diff or any step, or with an opaque step entry (`opaque`) — a file being all the names its entries link by
 * renames (union-find, as `combinedApplyBudget` groups step entries).
 */
function combinedTruncatedNames(diffs, steps, opaque) {
  const parent = new Map();
  const root = (name) => {
    let r = name;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r);
    parent.set(name, r);
    return r;
  };
  const all = [...diffs, ...steps.flat()];
  for (const d of all) {
    const a = root(d.path);
    if (d.oldPath !== undefined) {
      const b = root(d.oldPath);
      if (a !== b) parent.set(b, a);
    }
  }
  const seeds = new Set(all.filter((d) => d.truncatedFromBytes !== undefined).map((d) => root(d.path)));
  for (const name of opaque) seeds.add(root(name));
  const names = new Set();
  if (seeds.size === 0) return names;
  for (const n of [...parent.keys()]) if (seeds.has(root(n))) names.add(n);
  return names;
}

/**
 * budget.rs `apply_budget`: (a) drop the step entries of whole files (names
 * linked by renames), heaviest first, ties by smallest name; (b) then make the
 * net / per-commit entries whose lines weigh most header-only, ties in payload
 * order. Entries with no line are never made header-only. Mutates; returns
 * `{ truncated, omitted }` — whether it cut anything, and the entries (b)
 * made header-only as `{ path, commit }` (commit: the per-commit section's
 * hash, null for a net entry), sorted by path then net first then commit,
 * unique (`BudgetCut`, `CombinedBudgetOmitted`).
 */
function combinedApplyBudget(diffs, steps, fallback, budget) {
  const entries = [...diffs, ...fallback.flatMap((f) => f.perCommit.map((p) => p.diff))];
  const commits = [...diffs.map(() => null), ...fallback.flatMap((f) => f.perCommit.map((p) => p.hash))];
  let total = entries.reduce((n, d) => n + combinedWeight(d), 0) +
    steps.flat().reduce((n, d) => n + combinedWeight(d), 0);
  if (total <= budget) return { truncated: false, omitted: [] };
  let cut = false;
  const omitted = new Map();

  // (a) Files = names linked by renames; each file's root is its smallest name.
  const parent = new Map();
  const root = (name) => {
    let r = name;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r);
    parent.set(name, r);
    return r;
  };
  for (const d of steps.flat()) {
    const a = root(d.path);
    if (d.oldPath !== undefined) {
      const b = root(d.oldPath);
      if (a !== b) {
        const [lo, hi] = cmpCodePoints(a, b) < 0 ? [a, b] : [b, a];
        parent.set(hi, lo);
      }
    }
  }
  const groups = new Map();
  for (const d of steps.flat()) {
    const r = root(d.path);
    groups.set(r, (groups.get(r) ?? 0) + combinedWeight(d));
  }
  const order = [...groups.entries()]
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => cmpCodePoints(a, b))
    .sort(([, x], [, y]) => y - x);
  const dropped = new Set();
  for (const [name, n] of order) {
    if (total <= budget) break;
    total -= n;
    dropped.add(name);
    cut = true;
  }
  if (dropped.size > 0) {
    for (let i = 0; i < steps.length; i++) steps[i] = steps[i].filter((d) => !dropped.has(root(d.path)));
  }

  // (b) Header-only entries, largest first.
  if (total > budget) {
    const bySize = entries.map((d, i) => [i, combinedLinesWeight(d)]).filter(([, n]) => n > 0).sort(([, x], [, y]) => y - x);
    for (const [i, n] of bySize) {
      if (total <= budget) break;
      entries[i].hunks = [];
      entries[i].truncatedFromBytes = n;
      omitted.set(`${entries[i].path}\0${commits[i] ?? ""}`, { path: entries[i].path, commit: commits[i] });
      total -= n;
      cut = true;
    }
  }
  const byEntry = (a, b) =>
    cmpCodePoints(a.path, b.path) ||
    (a.commit === b.commit ? 0 : a.commit === null ? -1 : b.commit === null ? 1 : cmpCodePoints(a.commit, b.commit));
  return { truncated: cut, omitted: [...omitted.values()].sort(byEntry) };
}

/**
 * The dev-server's git version, asked once: its git does not change while it
 * runs (Rust's `cached_git_version`). Its answer is kept, even one that does
 * not parse (null); a git that could not be run is asked again.
 */
let gitVersionAnswer; // undefined until git answered
async function gitVersionOnce() {
  if (gitVersionAnswer !== undefined) return gitVersionAnswer;
  let out;
  try {
    out = await gitSpawnInput(["--version"], process.cwd());
  } catch {
    return null;
  }
  if (out.code !== 0) return null;
  gitVersionAnswer = parseGitVersionText(out.stdout);
  return gitVersionAnswer;
}

/** `git version 2.39.3 (Apple Git-146)` → `[2, 39]` (`stack::guard`). */
async function combinedGitVersion() {
  let out;
  try {
    out = await gitSpawnInput(["--version"], process.cwd());
  } catch {
    return null;
  }
  if (out.code !== 0) return null;
  return parseGitVersionText(out.stdout);
}

/** `stack::guard::parse_git_version`: `git version 2.39.3 …` → `[2, 39]`, or null. */
function parseGitVersionText(stdout) {
  const t = stdout.trim();
  if (!t.startsWith("git version ")) return null;
  const nums = t.slice("git version ".length).split(".");
  const num = (s) => (s !== undefined && /^\d+$/.test(s) ? Number(s) : null);
  const major = num(nums[0]);
  const minor = num(nums[1]);
  return major === null || minor === null ? null : [major, minor];
}

/** mod.rs `validate_hashes`. */
function combinedValidateHashes(hashes) {
  const out = [];
  for (const h of hashes) {
    if (!(h.length >= 7 && h.length <= 64 && /^[0-9a-fA-F]+$/.test(h))) {
      throw new CombinedInputError(`Invalid commit hash: ${h}`);
    }
    if (!out.includes(h)) out.push(h);
  }
  if (out.length < COMBINED_MIN_COMMITS) throw new CombinedInputError("Select at least 2 commits.");
  if (out.length > COMBINED_MAX_COMMITS) throw new CombinedInputError("Select at most 50 commits.");
  return out;
}

/** order.rs `run`: `git_cmd()` with no pins. */
async function combinedOrderRun(cwd, args) {
  try {
    return await gitSpawnInput(args, cwd);
  } catch (e) {
    throw new Error(`git: ${e.message}`);
  }
}

/** order.rs `resolve_and_order`: full hashes, ancestors first. */
async function combinedResolveAndOrder(cwd, hashes) {
  const remaining = [];
  for (const h of hashes) {
    const out = await combinedOrderRun(cwd, ["rev-parse", "--verify", "--end-of-options", `${h}^{commit}`]);
    if (out.code !== 0) throw new CombinedInputError(`Unknown commit: ${h}`);
    const full = out.stdout.trim();
    if (!remaining.includes(full)) remaining.push(full);
  }
  if (remaining.length < COMBINED_MIN_COMMITS) throw new CombinedInputError("Select at least 2 commits.");
  if (remaining.length > COMBINED_MAX_COMMITS) throw new CombinedInputError("Select at most 50 commits.");

  // `describe`
  const log = await combinedOrderRun(cwd, [
    "log",
    "--no-walk=unsorted",
    "--no-show-signature",
    "--format=%H%x00%ct%x00%h%x00%s%x00%an%x00%aI",
    "--end-of-options",
    ...remaining,
  ]);
  if (log.code !== 0) throw new Error(`git log failed: ${log.stderr.trim()}`);
  const meta = new Map();
  for (const line of rustLines(log.stdout)) {
    const f = line.split("\0");
    if (f.length !== 6) continue;
    const ts = /^[+-]?\d+$/.test(f[1]) ? Number(f[1]) : 0;
    meta.set(f[0], [ts, { hash: f[0], shortHash: f[2], subject: f[3], author: f[4], date: f[5] }]);
  }
  const missing = remaining.find((h) => !meta.has(h));
  if (missing !== undefined) throw new Error(`Could not read commit metadata: ${missing}`);

  let result = [];
  let rest = [...remaining];
  while (rest.length > 0) {
    let tips;
    if (rest.length === 1) {
      tips = [...rest];
    } else {
      const out = await combinedOrderRun(cwd, ["merge-base", "--independent", ...rest]);
      if (out.code !== 0) throw new Error(`git merge-base failed: ${out.stderr.trim()}`);
      tips = rustLines(out.stdout).map((l) => l.trim()).filter((l) => l !== "");
    }
    if (tips.length === 0) throw new Error("Could not order the selected commits.");
    rest = rest.filter((h) => !tips.includes(h));
    const layer = tips.filter((h) => meta.has(h)).map((h) => meta.get(h));
    layer.sort((a, b) => a[0] - b[0]); // stable, like `sort_by_key`
    result = [...layer.map(([, c]) => ({ ...c })), ...result];
  }
  return result;
}

/** Fixed identity for the synthetic commits (replay.rs `SYNTHETIC_ENV`). */
const COMBINED_SYNTHETIC_ENV = {
  GIT_AUTHOR_NAME: "GitWand",
  GIT_AUTHOR_EMAIL: "combined-diff@gitwand.local",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "GitWand",
  GIT_COMMITTER_EMAIL: "combined-diff@gitwand.local",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};

/** Pins of replay.rs `Repo::git()`. */
const COMBINED_GIT_PINS = [
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "core.quotePath=false",
  "-c", "diff.renameLimit=7000",
];

/** git/cmd.rs `PATCH_CONFIG`: global options for a git call whose patch is
 *  parsed — literal names, `a/` `b/` prefixes whatever the user's config. */
const PATCH_CONFIG = [
  "-c", "core.quotePath=false",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.srcPrefix=a/",
  "-c", "diff.dstPrefix=b/",
  "-c", "diff.submodule=short",
];

/** git/cmd.rs `PATCH_FLAGS`: no colour codes, no external diff tool. */
const PATCH_FLAGS = ["--no-color", "--no-ext-diff"];

/** replay.rs `PATHSPEC_BATCH_BYTES`: the argv stays under 8 KB. */
const COMBINED_PATHSPEC_BATCH_BYTES = 7 * 1024;

/** replay.rs `pathspec_batches`: units (a name, or a rename's two names) never
 *  split, at most `max` UTF-8 bytes (name + NUL each) per batch, in order. */
function combinedPathspecBatches(units, max) {
  const batches = [];
  let cur = [];
  let size = 0;
  for (const unit of units) {
    const n = unit.reduce((a, p) => a + Buffer.byteLength(p, "utf8") + 1, 0);
    if (cur.length > 0 && size + n > max) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    size += n;
    cur.push(...unit);
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

/** replay.rs `Repo`. */
class CombinedRepo {
  constructor(cwd, paths, core) {
    this.cwd = cwd;
    /** null = whole repository. */
    this.paths = paths;
    this.core = core;
    this.emptyTreeId = null;
  }

  async output(args, what, opts = {}) {
    try {
      return await gitSpawnInput([...COMBINED_GIT_PINS, ...args], this.cwd, opts);
    } catch (e) {
      throw new Error(`Failed to run git ${what}: ${e.message}`);
    }
  }

  async stdout(args, what, opts = {}) {
    const out = await this.output(args, what, opts);
    if (out.code !== 0) throw new Error(`git ${what} failed: ${out.stderr.trim()}`);
    return out.stdout;
  }

  /** `-- <paths>` (literal pathspecs). */
  pathspec() {
    return ["--", ...(this.paths ?? [])];
  }

  inPaths(path) {
    if (this.paths === null) return true;
    return this.paths.some((q) => combinedCovers(q, path));
  }

  async emptyTree() {
    if (this.emptyTreeId !== null) return this.emptyTreeId;
    this.emptyTreeId = (await this.stdout(["hash-object", "-t", "tree", "-w", "--stdin"], "hash-object")).trim();
    return this.emptyTreeId;
  }

  /** `hash → [tree, first parent | null]`. */
  async treesAndParents(hashes) {
    const out = await this.stdout(
      ["log", "--no-walk=unsorted", "--no-show-signature", "--no-color", "--format=%H%x00%T%x00%P", "--end-of-options", ...hashes],
      "log",
    );
    const map = new Map();
    for (const line of rustLines(out)) {
      const f = line.split("\0");
      if (f.length !== 3) continue;
      const parent = f[2].split(" ").find((p) => p !== "") ?? null;
      map.set(f[0], [f[1], parent]);
    }
    for (const h of hashes) {
      if (!map.has(h)) throw new Error(`Could not read commit metadata: ${h}`);
    }
    return map;
  }

  async commitTree(tree, parent) {
    const args = ["-c", "commit.gpgSign=false", "commit-tree", tree];
    if (parent !== null) args.push("-p", parent);
    args.push("-m", "GitWand combined diff");
    return (await this.stdout(args, "commit-tree", { env: COMBINED_SYNTHETIC_ENV })).trim();
  }

  /** `[result tree, conflicted paths | null]`. */
  async merge(base, ours, theirs) {
    const p = await this.commitTree(base, null);
    const b1 = await this.commitTree(ours, p);
    const b2 = await this.commitTree(theirs, p);
    const out = await this.output(
      [
        "-c", "merge.renames=true",
        "-c", "merge.directoryRenames=conflict",
        "-c", "merge.renameLimit=7000",
        "-c", "merge.renormalize=false",
        "-c", "merge.default=text",
        "merge-tree", "--write-tree", "--name-only", "-z", b1, b2,
      ],
      "merge-tree",
    );
    if (out.code !== 0 && out.code !== 1) throw new Error(`git merge-tree failed: ${out.stderr.trim()}`);
    // Only the tree and the paths (up to the first empty field) are checked:
    // the messages are not read.
    const end = out.stdoutBytes.indexOf("\0\0");
    const fields = combinedUtf8Names(end === -1 ? out.stdoutBytes : out.stdoutBytes.subarray(0, end)).split("\0");
    const tree = (fields[0] ?? "").trim();
    if (tree === "") throw new Error("git merge-tree returned no tree");
    if (out.code === 0) return [tree, null];
    const paths = [];
    for (const f of fields.slice(1)) {
      if (f === "") break;
      if (!paths.includes(f)) paths.push(f);
    }
    return [tree, paths];
  }

  /** replay.rs `diff`: the patch, its names checked against `touched`. */
  async diff(a, b, unified0) {
    return (await this.diffListed(a, b, unified0, await this.touched(a, b)))[0];
  }

  /** replay.rs `step_diff`: `[diffs, opaque names]` of a replay step. */
  async stepDiff(a, b) {
    return this.diffListed(a, b, true, await this.touched(a, b));
  }

  /** replay.rs `diff_listed`: `[diffs, opaque names]`. */
  async diffListed(a, b, unified0, listed) {
    const args = ["diff-tree", "-r", "-p", "-M", "--no-color", "--no-ext-diff", "--no-relative"];
    if (unified0) args.push("-U0");
    args.push(a, b, ...this.pathspec());
    const out = await this.stdout(args, "diff-tree", { env: { GIT_LITERAL_PATHSPECS: "1" } });
    const diffs = devParseMultiFileDiff(this.core, out, DIFF_TRUNCATE_BYTES);
    combinedCheckNames(diffs, listed);
    return [diffs, combinedOpaqueNames(this.core, out)];
  }

  /** `[old path of a rename | null, path]` per change. */
  async touched(a, b) {
    const res = await this.output(
      ["diff-tree", "-r", "-M", "--name-status", "-z", "--no-relative", a, b, ...this.pathspec()],
      "diff-tree",
      { env: { GIT_LITERAL_PATHSPECS: "1" } },
    );
    if (res.code !== 0) throw new Error(`git diff-tree failed: ${res.stderr.trim()}`);
    const out = combinedUtf8Names(res.stdoutBytes);
    const fields = out.split("\0").filter((f) => f !== "");
    const changes = [];
    for (let i = 0; i < fields.length; ) {
      const status = fields[i++];
      const first = i < fields.length ? fields[i++] : null;
      if (status.startsWith("R") || status.startsWith("C")) {
        if (i < fields.length) changes.push([first, fields[i++]]);
      } else if (first !== null) {
        changes.push([null, first]);
      }
    }
    return changes;
  }

  /** Paths whose `merge` attribute is not `unspecified`, `set` or `text` (the built-in text merge). */
  async mergeDriven(paths) {
    const out = new Set();
    if (paths.length === 0) return out;
    const stdout = await this.stdout(["check-attr", "--stdin", "-z", "merge"], "check-attr", {
      input: paths.map((p) => `${p}\0`).join(""),
    });
    const fields = stdout.split("\0");
    for (let i = 0; i + 3 <= fields.length; i += 3) {
      const value = fields[i + 2];
      if (value !== "unspecified" && value !== "set" && value !== "text") out.add(fields[i]);
    }
    return out;
  }

  /**
   * replay.rs `blockers`: per path of `paths`, the commits outside the
   * selection touching it (`--full-history`) on either side between the
   * replay base and `parent` (`parent...base`), newest first, at most 5 — one unbounded `git log` walk per
   * argv-sized pathspec batch, the `selected` hashes dropped afterwards (an
   * earlier selected commit's ancestors stay: their changes are not in the
   * replayed tree). A merge counts when it changed the path itself.
   */
  async blockers(parent, base, selected, paths) {
    // A printed name is a path or under one: none starts with the record
    // marker unless a path does (see `combinedParseLogNames`).
    const marked = paths.find((p) => p.startsWith(COMBINED_LOG_RECORD_MARK));
    if (marked !== undefined) throw new Error(`Combined diffs do not support the file name: ${marked}`);
    const found = new Map();
    for (const batch of combinedPathspecBatches(paths.map((p) => [p]), COMBINED_PATHSPEC_BATCH_BYTES)) {
      const args = [
        "-c", "log.follow=false",
        "log", "--no-color", "--no-show-signature", "--no-renames", "--no-relative",
        "--ignore-submodules=none", "--full-history", "--root", "--diff-merges=combined",
        "--name-only", "-z", "--format=%x00%x01%H",
        // `Ci^...<base>`: both sides, in one date-ordered walk.
        base !== null ? `${parent}...${base}` : parent,
      ];
      args.push("--", ...batch);
      const commits = combinedParseLogNames(await this.stdout(args, "log", { env: { GIT_LITERAL_PATHSPECS: "1" } }));
      for (const path of batch) {
        found.set(
          path,
          commits
            .filter(([h, names]) => !selected.has(h) && names.some((n) => combinedCovers(path, n)))
            .slice(0, 5)
            .map(([h]) => h),
        );
      }
    }
    return found;
  }
}

/**
 * replay.rs `opaque_names`: names (new and old) of the sections with no hunk
 * whose content changed — binary (`binary`), or any other hunkless section
 * with an `index` line that is not an empty file's creation or deletion (fail
 * closed). A pure rename or a mode change keeps its blob (no `index` line).
 * Each such section is parsed alone.
 */
function combinedOpaqueNames(core, out) {
  const sections = [];
  for (const line of rustLines(out)) {
    if (line.startsWith("diff --git ")) sections.push([line]);
    else if (sections.length > 0) sections[sections.length - 1].push(line);
  }
  const names = [];
  for (const section of sections) {
    const headers = section.slice(1);
    if (headers.some((l) => l.startsWith("@@"))) continue;
    const indexed = headers.some((l) => l.startsWith("index "));
    for (const d of devParseMultiFileDiff(core, section.join("\n"))) {
      const emptyFile = d.status === "added" || d.status === "deleted";
      if (!(d.binary === true || (indexed && !emptyFile))) continue;
      if (d.oldPath !== undefined) names.push(d.oldPath);
      names.push(d.path);
    }
  }
  return names;
}

/** replay.rs `covers`: the literal pathspec `spec` matches `path` or a path under it. */
function combinedCovers(spec, path) {
  // `spec` is canonical (`combinedValidatePaths`): no empty or `.` component.
  return path === spec || (path.startsWith(spec) && path.slice(spec.length).startsWith("/"));
}

/** replay.rs `LOG_RECORD_MARK`: the byte after the NUL opening each record. */
const COMBINED_LOG_RECORD_MARK = "\x01";

/**
 * replay.rs `parse_log_names`: `[hash, names]` in walk order, from
 * `--format=%x00%x01%H --name-only -z`. Records split on `\0\x01`; a
 * commit's names follow `\n`, a merge's an empty field.
 */
function combinedParseLogNames(out) {
  const commits = [];
  const records = out.split("\0\x01");
  if (records[0] !== "") throw new Error("Unexpected git log output");
  for (const record of records.slice(1)) {
    const fields = record.split("\0");
    const hash = fields[0];
    if (!/^[0-9a-fA-F]+$/.test(hash)) throw new Error(`Unexpected git log output: ${hash}`);
    const names = [];
    if (fields.length > 1) {
      const first = fields[1];
      if (first.startsWith("\n")) names.push(first.slice(1));
      else if (first !== "") throw new Error(`Unexpected git log output: ${first}`);
    }
    for (const f of fields.slice(2)) if (f !== "") names.push(f);
    commits.push([hash, names]);
  }
  return commits;
}

/**
 * replay.rs `utf8_names`: NUL-separated names as text; the first name that is
 * not valid UTF-8 is refused (decoded lossily it would vanish from both
 * views), its invalid bytes shown as `\xNN`.
 */
function combinedUtf8Names(bytes) {
  if (isUtf8(bytes)) return bytes.toString("utf-8");
  let name = bytes;
  for (let start = 0; start <= bytes.length; ) {
    let end = bytes.indexOf(0, start);
    if (end === -1) end = bytes.length;
    const field = bytes.subarray(start, end);
    if (!isUtf8(field)) {
      name = field;
      break;
    }
    start = end + 1;
  }
  throw new Error(`Combined diffs do not support the file name: ${combinedEscapeInvalidUtf8(name)}`);
}

/** Length of the valid UTF-8 sequence starting at `b[i]` (Unicode table 3-7), 0 if none. */
function combinedUtf8SeqLen(b, i) {
  const c = b[i];
  if (c < 0x80) return 1;
  let n;
  let lo = 0x80;
  let hi = 0xbf;
  if (c >= 0xc2 && c <= 0xdf) n = 2;
  else if (c === 0xe0) [n, lo] = [3, 0xa0];
  else if (c === 0xed) [n, hi] = [3, 0x9f];
  else if (c >= 0xe1 && c <= 0xef) n = 3;
  else if (c === 0xf0) [n, lo] = [4, 0x90];
  else if (c === 0xf4) [n, hi] = [4, 0x8f];
  else if (c >= 0xf1 && c <= 0xf3) n = 4;
  else return 0;
  if (i + n > b.length || b[i + 1] < lo || b[i + 1] > hi) return 0;
  for (let k = 2; k < n; k++) if (b[i + k] < 0x80 || b[i + k] > 0xbf) return 0;
  return n;
}

/** replay.rs `escape_invalid_utf8`: each byte outside a valid sequence as `\xNN`. */
function combinedEscapeInvalidUtf8(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const n = combinedUtf8SeqLen(bytes, i);
    if (n > 0) {
      out += bytes.subarray(i, i + n).toString("utf-8");
      i += n;
    } else {
      out += `\\x${bytes[i].toString(16).padStart(2, "0")}`;
      i += 1;
    }
  }
  return out;
}

/**
 * replay.rs `check_names`: the parsed names (`path`, `oldPath`) must be
 * exactly the names of the `-z` listing; the first difference, in code-point
 * order, is refused.
 */
function combinedCheckNames(diffs, listed) {
  const parsed = new Set();
  for (const d of diffs) {
    parsed.add(d.path);
    if (d.oldPath !== undefined) parsed.add(d.oldPath);
  }
  const exact = new Set();
  for (const [old, path] of listed) {
    if (old !== null) exact.add(old);
    exact.add(path);
  }
  const diff = [...parsed].filter((n) => !exact.has(n)).concat([...exact].filter((n) => !parsed.has(n)));
  if (diff.length > 0) {
    const name = diff.sort(cmpCodePoints)[0];
    throw new Error(`Combined diffs do not support the file name: ${name}`);
  }
}

/**
 * replay.rs `join_pairs`. `fallback`: Map path → `{ conflicted, source }`,
 * `source` = `[step, conflicted path]` (blockers computed after the replay).
 */
function combinedJoinPairs(fallback, pairs) {
  for (;;) {
    let joined = false;
    for (const [a, b] of pairs) {
      for (const [from, to] of [[a, b], [b, a]]) {
        const src = fallback.get(from);
        if (src === undefined) continue;
        const dst = fallback.get(to);
        if (dst === undefined || (src.conflicted && !dst.conflicted)) {
          fallback.set(to, { conflicted: src.conflicted, source: src.source });
          joined = true;
        }
      }
    }
    if (!joined) return;
  }
}

function combinedAddCompanion(fallback, path) {
  if (!fallback.has(path)) fallback.set(path, { conflicted: false, source: null });
}

function combinedRenamePairs(diffs) {
  return diffs.filter((d) => d.oldPath !== undefined).map((d) => [d.oldPath, d.path]);
}

function combinedTouches(d, set) {
  return set.has(d.path) || (d.oldPath !== undefined && set.has(d.oldPath));
}

/** replay.rs `toplevel`: the working tree's toplevel of the repository `cwd` is in. */
async function combinedToplevel(cwd) {
  let out;
  try {
    out = await gitSpawnInput(["rev-parse", "--show-toplevel"], cwd);
  } catch (e) {
    throw new Error(`Failed to run git rev-parse: ${e.message}`);
  }
  if (out.code !== 0) throw new Error(`git rev-parse failed: ${out.stderr.trim()}`);
  const top = out.stdout.endsWith("\n") ? out.stdout.slice(0, -1) : out.stdout;
  if (top === "") throw new Error("git rev-parse failed: no working tree");
  return top;
}

/**
 * replay.rs `validate_paths`: each root-relative path passes the lexical
 * pathspec check (not empty, no NUL, not absolute, no `..`; then no empty or
 * `.` component, trailing `/` included), then its
 * directory goes through `safeRepoPath` against the toplevel (a missing tail
 * is accepted, a symlinked directory leading out refused). The last component
 * is not resolved: a tracked symlink is a blob to git. Refused input (400).
 */
function combinedValidatePaths(toplevel, paths) {
  for (const p of paths) {
    try {
      validateUntrackPathspec(p);
      // `combinedCovers` compares names textually; git normalises `./f`,
      // `d//f`, `d/./f` and `d/`. Refused, so the two never disagree.
      if (p.split("/").some((c) => c === "" || c === ".")) {
        throw new Error(`path must not have an empty or \`.\` component (got: ${p})`);
      }
      const i = p.lastIndexOf("/");
      safeRepoPath(toplevel, i > 0 ? p.slice(0, i) : ".");
    } catch (e) {
      throw new CombinedInputError(e.message);
    }
  }
}

/** lineage.rs `MAX_LINEAGE`. */
const COMBINED_MAX_LINEAGE = 200_000;

/**
 * lineage.rs `file_lineage`: the `--follow` history of `pathIn` (root-relative,
 * validated as the combined diff's `paths`), newest first, as `{ hash, path? }`
 * (no `path` for a merge). Refused input throws `CombinedInputError` (400).
 */
async function devFileLineage(cwdIn, pathIn) {
  const top = await combinedToplevel(cwdIn);
  combinedValidatePaths(top, [pathIn]);
  let out;
  try {
    out = await gitSpawnInput(
      [
        ...COMBINED_GIT_PINS,
        "-c", "diff.relative=false",
        "log", "--follow", "--no-show-signature", "--no-color", "--name-only", "-z",
        "-n", String(COMBINED_MAX_LINEAGE + 1), "--format=%x00%x01%H", "--", pathIn,
      ],
      top,
      { env: { GIT_LITERAL_PATHSPECS: "1" } },
    );
  } catch (e) {
    throw new Error(`Failed to run git log: ${e.message}`);
  }
  if (out.code !== 0) throw new Error(`git log failed: ${out.stderr.trim()}`);
  const records = combinedParseLogNames(combinedUtf8Names(out.stdoutBytes));
  if (records.length > COMBINED_MAX_LINEAGE) {
    throw new Error(`File history too long: more than ${COMBINED_MAX_LINEAGE} commits.`);
  }
  return records.map(([hash, names]) => (names.length > 0 ? { hash, path: names[0] } : { hash }));
}

const COMBINED_CANCELLED = "Combined diff cancelled.";

/** replay.rs `generations`: toplevel → the generation of its latest request. */
const combinedGenerations = new Map();

/**
 * replay.rs `Ticket`: each request supersedes the earlier ones of the same
 * repository; `check()` throws once a later one started. Closing the view
 * without a new request lets the current replay finish.
 */
function combinedTakeTicket(toplevel) {
  const mine = (combinedGenerations.get(toplevel) ?? 0) + 1;
  combinedGenerations.set(toplevel, mine);
  return {
    check() {
      if (combinedGenerations.get(toplevel) !== mine) throw new Error(COMBINED_CANCELLED);
    },
  };
}

/** replay.rs `combined_diff`. `pathsIn`: repository-root-relative. */
async function devCombinedDiff(cwdIn, hashesIn, pathsIn) {
  const version = await combinedGitVersion();
  if (!(version !== null && (version[0] > 2 || (version[0] === 2 && version[1] >= 38)))) {
    const found = version !== null ? `${version[0]}.${version[1]}` : "unknown";
    throw new Error(`Combined diffs need git 2.38 or later (found ${found}).`);
  }
  const hashes = combinedValidateHashes(hashesIn);
  // Every command runs from the toplevel (replay.rs): `check-attr --stdin`
  // and pathspecs are cwd-relative, printed names and `paths` root-relative.
  const cwd = await combinedToplevel(cwdIn);
  if (pathsIn) combinedValidatePaths(cwd, pathsIn);
  const ticket = combinedTakeTicket(cwd);
  const commits = await combinedResolveAndOrder(cwd, hashes);
  const core = await loadDevCore();
  const repo = new CombinedRepo(cwd, pathsIn && pathsIn.length > 0 ? pathsIn : null, core);

  // 1. Trees and first parents of the selection and of those parents.
  const selected = commits.map((c) => c.hash);
  const meta = await repo.treesAndParents(selected);
  const parents = [];
  for (const h of selected) {
    const p = meta.get(h)[1];
    if (p !== null && !parents.includes(p) && !meta.has(p)) parents.push(p);
  }
  const parentMeta = parents.length === 0 ? new Map() : await repo.treesAndParents(parents);
  const treeOf = (h) => (meta.get(h) ?? parentMeta.get(h))?.[0] ?? "";
  const replayed = selected.map((h) => {
    const [tree, parent] = meta.get(h);
    return { hash: h, tree, parent, parentTree: parent !== null ? treeOf(parent) : null };
  });

  const base = replayed[0].parent;
  const baseTree = replayed[0].parentTree ?? (await repo.emptyTree());

  // 2. Replay, recording each step and growing the fallback set.
  let acc = baseTree;
  const fallback = new Map();
  const steps = [];
  // Names of the opaque (binary) step entries: their file loses every step.
  const opaque = [];
  for (let i = 0; i < replayed.length; i++) {
    ticket.check();
    const c = replayed[i];
    const parentTree = c.parentTree ?? (await repo.emptyTree());
    const merged = acc !== parentTree;
    const [result, conflicted] = merged ? await repo.merge(parentTree, acc, c.tree) : [c.tree, null];
    const [step, stepOpaque] = await repo.stepDiff(acc, result);
    opaque.push(...stepOpaque);
    const ciChanges = merged ? await repo.touched(parentTree, c.tree) : [];
    // Rename pairs of this step (step diff, `Ci` itself); with a filter, also
    // the pairs crossing it once the fallback holds an out-of-filter path.
    const pairs = combinedRenamePairs(step);
    for (const [old, path] of ciChanges) if (old !== null) pairs.push([old, path]);
    const crossing = async () => {
      if (repo.paths === null || ![...fallback.keys()].some((p) => !repo.inPaths(p))) return;
      const whole = new CombinedRepo(cwd, null, core);
      const listed = await whole.touched(acc, result);
      if (merged) listed.push(...(await whole.touched(parentTree, c.tree)));
      for (const [old, path] of listed) {
        if (old !== null && repo.inPaths(old) !== repo.inPaths(path)) pairs.push([old, path]);
      }
    };
    if (conflicted !== null) {
      // (a) conflicted, blockers computed later; out-of-filter paths kept
      //     (never shown) for their in-filter rename partners.
      const direct = conflicted.some((p) => repo.inPaths(p));
      for (const path of conflicted) {
        if (fallback.get(path)?.conflicted) continue;
        fallback.set(path, { conflicted: true, source: [i, path] });
      }
      await crossing();
      combinedJoinPairs(fallback, pairs);
      // (b), (c) companions — only when the conflict reaches the filter.
      const reaches =
        direct ||
        [...fallback.entries()].some(([p, f]) => f.conflicted && f.source !== null && f.source[0] === i && repo.inPaths(p));
      if (reaches) {
        for (const d of step) {
          combinedAddCompanion(fallback, d.path);
          if (d.oldPath !== undefined) combinedAddCompanion(fallback, d.oldPath);
        }
        for (const [old, path] of ciChanges) {
          if (old !== null) combinedAddCompanion(fallback, old);
          combinedAddCompanion(fallback, path);
        }
      }
    } else {
      await crossing();
    }
    if (merged) {
      // Every merged step, conflicted ones too: a merge is only trusted for
      // the built-in text driver (replay.rs).
      const candidates = [];
      for (const d of step) {
        candidates.push(d.path);
        if (d.oldPath !== undefined) candidates.push(d.oldPath);
      }
      for (const [old, path] of ciChanges) {
        if (old !== null) candidates.push(old);
        candidates.push(path);
      }
      const unique = [...new Set(candidates)].filter((p) => !fallback.has(p)).sort(cmpCodePoints);
      for (const path of await repo.mergeDriven(unique)) combinedAddCompanion(fallback, path);
    }
    // After every step: the fallback set is closed under renames.
    if (fallback.size > 0) combinedJoinPairs(fallback, pairs);
    steps.push(step);
    acc = result;
  }

  // 3. Net diff. A rename pair touching the fallback goes there whole (with a
  //    filter, a pair crossing it too); then only in-filter fallback paths stay.
  let diffs = await repo.diff(baseTree, acc, false);
  const netPairs = combinedRenamePairs(diffs);
  if (repo.paths !== null && [...fallback.keys()].some((p) => !repo.inPaths(p))) {
    for (const [old, path] of await new CombinedRepo(cwd, null, core).touched(baseTree, acc)) {
      if (old !== null && repo.inPaths(old) !== repo.inPaths(path)) netPairs.push([old, path]);
    }
  }
  combinedJoinPairs(fallback, netPairs);
  for (const p of [...fallback.keys()]) if (!repo.inPaths(p)) fallback.delete(p);
  diffs = diffs.filter((d) => !combinedTouches(d, fallback));

  // Blockers of the conflicted paths shown: one batched walk per step.
  ticket.check();
  const sources = new Map();
  for (const fb of fallback.values()) {
    if (fb.source === null) continue;
    const [i, path] = fb.source;
    if (!sources.has(i)) sources.set(i, new Set());
    sources.get(i).add(path);
  }
  const blockers = new Map();
  const chosen = new Set(replayed.map((r) => r.hash));
  for (const [i, paths] of sources) {
    const parent = replayed[i].parent;
    if (parent === null) continue;
    const found = await repo.blockers(parent, base, chosen, [...paths].sort(cmpCodePoints));
    for (const [path, list] of found) blockers.set(`${i}\0${path}`, list);
  }

  // 5. Steps: no fallback file, no file with any truncated or opaque entry — a file
  //    being every name its entries link by renames (replay.rs).
  const truncated = combinedTruncatedNames(diffs, steps, opaque);
  const keptSteps = steps.map((step) =>
    step.filter(
      (d) =>
        !combinedTouches(d, fallback) &&
        !truncated.has(d.path) &&
        !(d.oldPath !== undefined && truncated.has(d.oldPath)),
    ),
  );

  // 4. Per-commit diffs of the fallback files, in replay order. Only the
  //    fallback's names are diffed (never the whole commit), as pathspecs in
  //    argv-sized batches; a rename's two names share a batch (replay.rs).
  const perPath = new Map();
  if (fallback.size > 0) {
    const whole = new CombinedRepo(cwd, null, core);
    for (const c of replayed) {
      ticket.check();
      const parentTree = c.parentTree ?? (await repo.emptyTree());
      const listed = await whole.touched(parentTree, c.tree);
      const units = listed
        .filter(([old, path]) => fallback.has(path) || (old !== null && fallback.has(old)))
        .map(([old, path]) => (old !== null ? [old, path] : [path]));
      for (const batch of combinedPathspecBatches(units, COMBINED_PATHSPEC_BATCH_BYTES)) {
        // `diff` re-lists the batch with `-z`: the name cross-check runs per batch.
        for (const d of await new CombinedRepo(cwd, batch, core).diff(parentTree, c.tree, false)) {
          const owner = fallback.has(d.path)
            ? d.path
            : d.oldPath !== undefined && fallback.has(d.oldPath)
              ? d.oldPath
              : null;
          if (owner === null) continue;
          if (!perPath.has(owner)) perPath.set(owner, []);
          perPath.get(owner).push({ hash: c.hash, diff: d });
        }
      }
    }
  }
  // Fallback paths no selected commit touches are conflict artefacts.
  const fallbackOut = [];
  for (const [path, fb] of [...fallback.entries()].sort(([a], [b]) => cmpCodePoints(a, b))) {
    const perCommit = perPath.get(path);
    if (perCommit === undefined) continue;
    const list = fb.source !== null ? blockers.get(`${fb.source[0]}\0${fb.source[1]}`) : undefined;
    fallbackOut.push({ path, conflicted: fb.conflicted, perCommit, blockers: list ?? [] });
  }

  // 6. Total payload budget: steps first, then header-only entries.
  const cut = combinedApplyBudget(diffs, keptSteps, fallbackOut, combinedBudget());
  return {
    base, commits, diffs, steps: keptSteps, fallback: fallbackOut,
    truncated: cut.truncated, budgetOmitted: cut.omitted,
  };
}

/**
 * Resolve the repo's mainline branch name — mirrors `resolve_default_branch`
 * in `src-tauri/src/git/cmd.rs`. Shared by the git-branches, git-branch-top-
 * authors, and git-branch-merged routes below (#136).
 *
 * Tried in order, each verified with `git rev-parse --verify <name>`:
 * 1. `configured` — the user's Settings > Git > Default Branch, if non-empty.
 * 2. The remote's default branch via `origin/HEAD`'s symref.
 * 3. `main`, `master`, `origin/main`, `origin/master`.
 * 4. The current branch (`rev-parse --abbrev-ref HEAD`) — always resolves in
 *    a non-empty repo, replacing the old hardcoded `"main"` literal that
 *    caused `fatal: failed to find 'main'` (#136).
 *
 * `resolvedCwd` must already be an absolute, resolved path — callers spawn
 * git via `spawnSync` with an args array (never shell string interpolation),
 * so a configured branch name can't be used for command injection.
 */
function resolveDefaultBranchName(resolvedCwd, configured) {
  const verify = (name) => {
    if (!name || name.startsWith("-")) return false;
    const r = spawnSync(GIT, ["rev-parse", "--verify", name], { cwd: resolvedCwd, encoding: "utf-8" });
    return r.status === 0;
  };

  const trimmedConfigured = (configured || "").trim();
  if (trimmedConfigured && verify(trimmedConfigured)) return trimmedConfigured;

  const headRef = spawnSync(GIT, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    cwd: resolvedCwd,
    encoding: "utf-8",
  });
  if (headRef.status === 0) {
    // e.g. "origin/main" -> "main"
    const short = headRef.stdout.trim();
    const slash = short.indexOf("/");
    const name = slash >= 0 ? short.slice(slash + 1) : "";
    if (name && verify(name)) return name;
  }

  for (const name of ["main", "master", "origin/main", "origin/master"]) {
    if (verify(name)) return name;
  }

  const currentRef = spawnSync(GIT, ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: resolvedCwd, encoding: "utf-8" });
  if (currentRef.status === 0) {
    const current = currentRef.stdout.trim();
    if (current && current !== "HEAD" && !current.startsWith("-")) return current;
  }

  return "main";
}

// ── Mock state: GitHub OAuth device flow (dev:web only) ──────────────────────
// The real flow lives in Rust (`github_api.rs`). In the browser mock we fake it
// so the Settings > Accounts UI can be exercised without Tauri. It does NOT log
// you in — it just returns a static code then "succeeds" after a couple polls.
let _mockGithubPolls = 0;

// ── v4 background runs: helpers ──────────────────────────────────────────────

/** A linked worktree: its `--git-dir` differs from the repository's common dir (as Rust's `run_cwd`). */
function devIsLinkedWorktree(cwd) {
  try {
    const dir = (flag) => realpathSync.native(execFileSync(GIT, ["rev-parse", "--path-format=absolute", flag], { cwd, encoding: "utf-8" }).trim());
    return dir("--git-dir") !== dir("--git-common-dir");
  } catch {
    return false;
  }
}

/** `claude --help` against the floor of `CLAUDE_RUN_FLAGS`, on the server's PATH. */
async function devClaudeFloor() {
  const r = await spawnCapture("claude", ["--help"], { env: claudeSpawnEnv, timeoutMs: 10_000 });
  if (r.error?.code === "ENOENT") return { installed: false, supported: false, checked: true };
  if (r.error || r.code !== 0) return { installed: true, supported: false, checked: false };
  const help = r.stdout + r.stderr;
  return { installed: true, supported: CLAUDE_RUN_FLAGS.every((f) => help.includes(f)), checked: true };
}

let devClaudeLoginCache = null;
/** `claude auth status --json`, 10 s, cached 5 minutes; only the kind is kept. */
async function devClaudeLogin() {
  if (devClaudeLoginCache && Date.now() - devClaudeLoginCache.at < 300_000) return devClaudeLoginCache.kind;
  const r = await spawnCapture("claude", ["auth", "status", "--json"], { env: claudeSpawnEnv, timeoutMs: 10_000 });
  const kind = r.code === 0 && !r.error ? authKind(r.stdout) : "unknown";
  devClaudeLoginCache = { kind, at: Date.now() };
  return kind;
}

const CODEX_INSTALL_SENTENCE = "Binaire `codex` introuvable. Installez-le avec `npm install -g @openai/codex`.";

/** `codex exec --help` and `codex exec resume --help` against the floor, as Rust's `codex_floor`. */
async function devCodexFloor() {
  const probe = async (args, flags) => {
    const r = await spawnCapture(CODEX_BIN, args, { env: claudeSpawnEnv, timeoutMs: 10_000 });
    if (r.error?.code === "ENOENT") return { missing: true };
    if (r.error || r.code !== 0) return { unknown: true };
    const help = r.stdout + r.stderr;
    return { ok: flags.every((f) => help.includes(f)) };
  };
  const exec = await probe(["exec", "--help"], CODEX_EXEC_FLAGS);
  if (exec.missing) return { installed: false, supported: false, checked: true };
  const resume = await probe(["exec", "resume", "--help"], CODEX_RESUME_FLAGS);
  if (exec.ok === false || resume.ok === false) return { installed: true, supported: false, checked: true };
  if (exec.unknown || resume.unknown) return { installed: true, supported: false, checked: false };
  return { installed: true, supported: true, checked: true };
}

let devCodexLoginCache = null;
/** `codex login status` (it prints on stderr), 10 s, cached 5 minutes; only the kind is kept, never the text. */
async function devCodexLogin() {
  if (devCodexLoginCache && Date.now() - devCodexLoginCache.at < 300_000) return devCodexLoginCache.kind;
  const r = await spawnCapture(CODEX_BIN, ["login", "status"], { env: claudeSpawnEnv, timeoutMs: 10_000 });
  const kind = r.error ? "unknown" : codexLoginKind(r.stdout + r.stderr);
  devCodexLoginCache = { kind, at: Date.now() };
  return kind;
}

const VIBE_INSTALL_SENTENCE = "Binaire `vibe` introuvable. Installez-le avec `curl -LsSf https://mistral.ai/vibe/install.sh | bash`.";

/** A regular file, or false. */
function devIsFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The first of `names` found in a directory of the server's PATH, or null. */
function devFindOnPath(names) {
  for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const name of names) if (devIsFile(join(dir, name))) return join(dir, name);
  }
  return null;
}

/**
 * The `vibe` a run starts, as the dev terminal does: on the server's PATH
 * (so a stand-in wins in tests), else `~/.local/bin/vibe` (where `uv tool
 * install` puts its shim), else the bare name.
 */
function devVibeBin() {
  const exe = process.platform === "win32" ? ["vibe.exe", "vibe.cmd", "vibe"] : ["vibe"];
  return devFindOnPath(exe) ?? exe.map((name) => join(homedir(), ".local", "bin", name)).find(devIsFile) ?? "vibe";
}

/** `vibe --help` against the floor of `VIBE_RUN_FLAGS`, as Rust's `vibe_floor`. */
async function devVibeFloor() {
  const bin = devVibeBin();
  const r = await spawnCapture(bin, ["--help"], { env: claudeSpawnEnv, timeoutMs: 10_000 });
  if (r.error?.code === "ENOENT") return { installed: false, supported: false, checked: true, bin };
  if (r.error || r.code !== 0) return { installed: true, supported: false, checked: false, bin };
  const help = r.stdout + r.stderr;
  return { installed: true, supported: VIBE_RUN_FLAGS.every((f) => help.includes(f)), checked: true, bin };
}

/** Vibe's login from `$VIBE_HOME/auth_mechanism.json` (`~/.vibe` by default, 64 KiB at most) and `VIBE_AUTH_MECHANISM`: no process. */
function devVibeLogin() {
  const home = process.env.VIBE_HOME ? process.env.VIBE_HOME : join(homedir(), ".vibe");
  let file = null;
  try {
    const path = join(home, "auth_mechanism.json");
    const st = statSync(path);
    if (st.isFile() && st.size <= 64 * 1024) file = readFileSync(path, "utf8");
  } catch {
    /* absent or unreadable */
  }
  return vibeAuthKind(file, process.env.VIBE_AUTH_MECHANISM ?? null);
}

const OPENCODE_INSTALL_SENTENCE = "Binaire `opencode` introuvable. Installez-le avec `npm install -g opencode-ai` ou via `curl -fsSL https://opencode.ai/install | bash`.";

/**
 * The `opencode` a run starts, as Rust's `resolve_opencode_binary`: the
 * server's PATH first (so a stand-in wins in tests), then the usual install
 * places in Rust's order, else null. Not `resolveBin`, whose Homebrew paths
 * come before PATH.
 */
function devOpencodeBin() {
  const names = process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"];
  const home = homedir();
  const candidates = [
    join(home, ".opencode", "bin", "opencode"),
    join(home, ".local", "bin", "opencode"),
    join(home, ".npm-global", "bin", "opencode"),
    join(home, "AppData", "Roaming", "npm", "opencode.cmd"),
    join(home, "AppData", "Roaming", "npm", "opencode"),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
    "/usr/bin/opencode",
  ];
  return devFindOnPath(names) ?? candidates.find(devIsFile) ?? null;
}

/**
 * As Rust's `opencode_floor`: OpenCode 2 or later (`opencode --version`, 10 s)
 * whose `serve --help` lists the loopback flags. `checked: false` when the
 * version or the help could not be read.
 */
async function devOpencodeFloor() {
  const bin = devOpencodeBin();
  if (!bin) return { installed: false, supported: false, checked: true, bin };
  // As `stdout_within`: stdout only, and nothing unless it exited 0 and printed something.
  const v = await spawnCapture(bin, ["--version"], { env: claudeSpawnEnv, timeoutMs: 10_000 });
  if (v.error?.code === "ENOENT") return { installed: false, supported: false, checked: true, bin };
  const major = v.error || v.code !== 0 || v.stdout === "" ? null : parseOpencodeMajor(v.stdout);
  if (major === null) return { installed: true, supported: false, checked: false, bin };
  if (major < 2) return { installed: true, supported: false, checked: true, bin };
  // As `help_mentions`: stdout and stderr, whatever the exit status; no output at all is no answer.
  const h = await spawnCapture(bin, ["serve", "--help"], { env: claudeSpawnEnv, timeoutMs: 10_000 });
  const help = h.stdout + h.stderr;
  if (h.error || help === "") return { installed: true, supported: false, checked: false, bin };
  return { installed: true, supported: OPENCODE_SERVE_FLAGS.every((f) => helpHasFlag(help, f)), checked: true, bin };
}

/** The private directory a Vibe run keeps its per-turn export directories in (0700, random name). */
function devVibeRunDir() {
  const base = join(tmpdir(), "gitwand-dev-runs");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = join(base, `run-${randomBytes(12).toString("hex")}`);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

// ── Terminal PTY state (dev:web only) ────────────────────────────────────────
// Live sessions: id -> { proc, cwd (real path), kind, cols, rows,
// buffer: { text, bytes }, sink: res | null, idleTimer }. A session outlives
// its SSE stream, as the Rust ones outlive their page: a reloaded page lists
// and re-attaches them.
// Only live entries live here (devStopProcessesIn walks this map).
const devPtys = new Map();
// Sessions that ended with no stream attached, kept for one attach:
// id -> { cwd, kind, cols, rows, buffer, code, endedAt }, oldest first.
const devEndedPtys = new Map();
let devPtyNextId = 1;

function devPtySend(res, payload) {
  if (liveSink(res)) res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function devSseHeaders(req) {
  const origin = req.headers.origin;
  const allow = origin && ALLOWED_ORIGINS.has(origin) ? origin : "";
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    ...(allow ? { "Access-Control-Allow-Origin": allow, Vary: "Origin" } : {}),
  };
}

/** Drops the ended sessions past their age or beyond the count cap (Rust's `prune_ended`). */
function devPruneEndedPtys() {
  const ids = pruneEnded([...devEndedPtys].map(([id, e]) => [id, e.endedAt]), Date.now());
  for (const id of ids) devEndedPtys.delete(id);
}

/**
 * Makes `res` the session's one stream (the last page to attach wins). When
 * the stream closes the PTY keeps running with no sink, buffering, until a
 * page attaches again — or `DETACHED_IDLE_MS` passes, since no window closing
 * will end it here.
 */
function devPtyAttachSink(id, entry, req, res) {
  const previous = entry.sink;
  entry.sink = res;
  if (previous && previous !== res && !previous.writableEnded) previous.end();
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  req.on("close", () => {
    if (entry.sink !== res) return;
    entry.sink = null;
    devPtyArmIdle(id, entry);
  });
}

/** Arms the kill of a session no page is attached to (see `DETACHED_IDLE_MS`). */
function devPtyArmIdle(id, entry) {
  if (devPtys.get(id) !== entry) return;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    if (devPtys.get(id) !== entry || entry.sink) return;
    devPtys.delete(id);
    void devPtyEnd(entry);
  }, DETACHED_IDLE_MS);
  entry.idleTimer.unref?.();
}

/**
 * Tracks a spawned PTY whose stream is `res`: output goes to the replay
 * buffer, then to the sink if any. An exit with a sink ends the session there;
 * without one it moves to `devEndedPtys` for a later attach. A session removed
 * by close or teardown before its exit is not kept.
 *
 * `cwd` is the real folder, `shown` the one the page sent: `/api/terminal-list`
 * answers that one, for the page to compare with its own paths.
 */
/** Ends a turn that would outlive its terminal, then the terminal: mirrors `end_shared_turns`. */
async function devPtyEnd(entry) {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const escapes = entry.proc.run ? 0 : escapesToEndTurn(entry.kind);
  try {
    for (let i = 0; i < escapes; i++) {
      if (i > 0) await pause(150);
      entry.proc.write("\x1b");
    }
    if (escapes > 0) await pause(250);
    entry.proc.kill();
  } catch {
    // Already gone.
  }
}

/** Ends a terminal's session but keeps its entry, so its exit reaches the stream: mirrors `terminal_stop`. */
async function devPtyStop(id, entry) {
  entry.stopped = true;
  // SIGHUP, then SIGKILL for a program that ignores it (Rust's grace period).
  await devPtyEnd(entry);
  setTimeout(() => {
    if (devPtys.get(id) === entry) try { entry.proc.kill(process.platform === "win32" ? undefined : "SIGKILL"); } catch (_) {}
  }, 500).unref();
}

/** Stops the session if it still runs after `secs`; its exit then says so. Mirrors `limit_session`. */
function devPtyLimit(id, secs) {
  const entry = devPtys.get(id);
  if (!entry) return;
  setTimeout(() => {
    if (devPtys.get(id) !== entry || entry.stopped) return;
    entry.timedOutAfter = secs;
    void devPtyStop(id, entry);
  }, secs * 1000).unref();
}

/** Whether this Codex has `--no-daemon`; throws when it cannot be asked. */
/** `held`: an unanswered check refuses the tab; with nothing held, it starts as before. */
function codexHasNoDaemon(program, held) {
  const r = spawnSync(program, ["--help"], { encoding: "utf8", timeout: 10_000 });
  const help = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if ((r.error || !help) && !held) return false;
  if (r.error || !help) throw new Error("GitWand could not check this Codex (`codex --help` failed), so it cannot hold its guardrails.");
  return helpHasFlag(help, "--no-daemon");
}

function devPtyTrack(id, proc, { cwd, shown, kind, cols, rows }, req, res) {
  const entry = { proc, cwd, shown, kind, cols, rows, buffer: { text: "", bytes: 0 }, sink: null, idleTimer: null };
  devPtys.set(id, entry);
  // A background run has no stream until its page attaches (`req`/`res` null).
  if (res) devPtyAttachSink(id, entry, req, res);
  else devPtyArmIdle(id, entry);
  proc.onData((chunk) => {
    entry.buffer = replayPush(entry.buffer, chunk);
    devPtySend(entry.sink, { chunk });
  });
  proc.onExit(({ exitCode }) => {
    clearTimeout(entry.idleTimer);
    const tracked = devPtys.get(id) === entry;
    devPtys.delete(id);
    // Stopped by GitWand: no code, as in Rust (`terminal_stop`).
    const code = entry.stopped ? null : exitCode ?? null;
    const sink = liveSink(entry.sink);
    if (sink) {
      devPtySend(sink, { eof: true, code, timedOutAfter: entry.timedOutAfter });
    } else if (tracked) {
      const { shown: c, kind: k, cols: w, rows: h, buffer } = entry;
      devEndedPtys.set(id, { shown: c, kind: k, cols: w, rows: h, buffer, code, timedOutAfter: entry.timedOutAfter, endedAt: Date.now() });
      devPruneEndedPtys();
    }
    // Its permission requests can no longer be answered in its terminal.
    permissionHub.sessionExited(id);
  });
}

// ── Live Repo watcher state (dev:web only, v3.10.0) ──────────────────────────
const devWatchers = new Map();
let devWatchNextId = 1;

/**
 * Mirror of `classify_path` in apps/desktop/src-tauri/src/commands/watcher.rs.
 * This classifier (which change kind a path maps to) is the canonical part
 * kept in sync between the two implementations: the frontend switches on
 * `kinds` identically in Tauri and dev:web mode. The debounce/flush *timing*
 * below mirrors `spawn_coalescer` in watcher.rs (DEBOUNCE quiet window +
 * MAX_WAIT ceiling + MAX_RAW_BATCH cap) on a best-effort basis — Rust's
 * version is canonical for exact timing; this one only needs to produce
 * "roughly as fresh, never starved" events for dev:web testing.
 */
/**
 * Metadata directories of `cwd` that a recursive watch on `cwd` does not
 * already cover. Mirrors `external_git_dirs` in
 * src-tauri/src/commands/watcher.rs: in a linked `git worktree` (or a
 * `--separate-git-dir` repo) `.git` is a *file*, HEAD/index/merge state live
 * in `<main>/.git/worktrees/<name>/` and refs/config in `<main>/.git/`, so
 * without watching those the dev watcher never emits a single
 * head/index/refs/mergeState event while still reporting itself healthy.
 */
function devExternalGitDirs(cwd) {
  const base = resolve(cwd);
  const out = [];
  const readDir = (args) => {
    try {
      const raw = execFileSync(GIT, args, { cwd: base, encoding: "utf-8" }).trim();
      return raw ? resolve(base, raw) : null;
    } catch {
      return null;
    }
  };
  // The worktree's own git dir first: it is nested inside the common dir, and
  // its HEAD/index must win over the common dir's `worktrees/<name>/…` view of
  // the same path (see the ordering note in watcher.rs).
  for (const dir of [readDir(["rev-parse", "--git-dir"]), readDir(["rev-parse", "--git-common-dir"])]) {
    if (!dir) continue;
    if (dir === base || dir.startsWith(base + sep)) continue;
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

function devClassifyPath(rel) {
  const p = rel.replace(/^\.\//, "");
  if (p.startsWith(".git/")) {
    const inner = p.slice(5);
    if (inner.startsWith("objects/") || inner.startsWith("lfs/") || inner.endsWith(".lock")) return null;
    if (inner === "refs/stash" || inner === "logs/refs/stash") return "stash";
    if (inner.startsWith("logs/")) return null;
    if (inner === "HEAD") return "head";
    if (inner === "index") return "index";
    if (inner === "config") return "config";
    if (inner.startsWith("refs/") || inner === "packed-refs") return "refs";
    if (["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_MSG",
      // As in watcher.rs `classify_path`: the bisect's own files.
      "BISECT_LOG", "BISECT_START", "BISECT_EXPECTED_REV", "BISECT_ANCESTORS_OK", "BISECT_NAMES",
      "BISECT_TERMS", "BISECT_RUN", "BISECT_HEAD", "BISECT_FIRST_PARENT"].includes(inner)
      || inner.startsWith("rebase-merge/") || inner.startsWith("rebase-apply/")) return "mergeState";
    return null;
  }
  const ignored = new Set(["node_modules", "target", "dist", ".venv", "__pycache__"]);
  if (p.split("/").some((seg) => ignored.has(seg))) return null;
  if (!p) return null;
  return "worktree";
}

const DEV_EVENT_PATH_CAP = 512;

// Mirrors watcher.rs's DEBOUNCE / MAX_WAIT / MAX_RAW_BATCH (Finding 1): a
// fixed 150ms-since-first-event timer alone (the old behavior here) is
// naturally bounded but always waits the full 150ms even for a single
// isolated change. Matching Rust's two-trigger model gives the same
// snappy-burst-then-quiet behavior while staying bounded under continuous churn.
const DEV_WATCH_DEBOUNCE_MS = 150;
const DEV_WATCH_MAX_WAIT_MS = 500;
const DEV_WATCH_MAX_RAW_BATCH = 4096;

function devCoalesceRepoPaths(batch) {
  const kinds = new Set();
  const paths = new Set();
  for (const p of batch) {
    const kind = devClassifyPath(p);
    if (kind) { kinds.add(kind); paths.add(p); }
  }
  if (kinds.size === 0) return null;
  const all = [...paths].sort();
  return {
    kinds: [...kinds].sort(),
    paths: all.slice(0, DEV_EVENT_PATH_CAP),
    truncated: all.length > DEV_EVENT_PATH_CAP,
  };
}

/** `/api/gh-gitwand-writable`'s last answer and when (#301). */
let devGitwandWritable = null;

/**
 * Get a GitHub OAuth token (async: `gh auth token` is a child) — tries in order:
 *  1. GH_TOKEN / GITHUB_TOKEN env vars
 *  2. `gh auth token` CLI
 *  3. Parse ~/.config/gh/hosts.yml directly
 */
async function getGithubToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  // Try gh CLI (a failure to start, or a timeout, falls through as before)
  const r = await ghSpawn(["auth", "token"]);
  if (!r.error && r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  // Fallback: parse hosts.yml
  try {
    const hostsFile = join(homedir(), ".config", "gh", "hosts.yml");
    const content = readFileSync(hostsFile, "utf-8");
    const m = content.match(/oauth_token:\s*(\S+)/);
    if (m) return m[1];
  } catch { /* ignore */ }
  return null;
}

/** `HostName` that `ssh` connects to for `host` (`ssh -G` reads the config
 *  without connecting); null when `ssh` can't be asked. A positive answer is
 *  kept, a negative one asked again after a minute. `ssh` gets only what it
 *  needs to read its config, no token. Mirrors `ssh_resolved_host` in
 *  `commands/gh.rs`. */
const sshHostCache = new Map();
const SSH_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SystemRoot", "windir", "TMPDIR", "TEMP", "TMP"];
function sshResolvedHost(host) {
  if (!/^[A-Za-z0-9._-]+$/.test(host) || host.startsWith("-")) return null;
  const hit = sshHostCache.get(host);
  if (hit && (hit.resolved || Date.now() - hit.at < 60_000)) return hit.resolved;
  const env = Object.fromEntries(SSH_ENV_KEYS.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  const r = spawnSync("ssh", ["-G", host], { encoding: "utf-8", env, timeout: 5000 });
  const line = r.status === 0 ? (r.stdout || "").split("\n").find((l) => l.startsWith("hostname ")) : null;
  const resolved = line ? line.slice("hostname ".length).trim() || null : null;
  sshHostCache.set(host, { resolved, at: Date.now() });
  return resolved;
}

const isGithubCom = (host) => host === "github.com" || host.endsWith(".github.com");

/** `owner/repo` from a github.com remote URL, or null. Same reading as
 *  `gh_repo_from_remote_url` in `commands/gh.rs` (scp-style with any user or
 *  none, ports skipped, an SSH host resolved through `ssh -G`), restricted to
 *  github.com: the dev-server's REST routes only talk to api.github.com, so a
 *  GitHub Enterprise origin gives null here and `gh` picks the repo itself. */
function githubNwoFromUrl(rawUrl) {
  const url = rawUrl.trim();
  let host, path;
  const scheme = url.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/i);
  if (scheme) {
    [, host, path] = scheme;
  } else {
    const scp = url.match(/^(?:[^@\s/\\]+@)?([^:/\\\s]+):(.*)$/);
    if (!scp) return null;
    [, host, path] = scp;
  }
  host = host.toLowerCase();
  const isSsh = scheme ? /ssh/i.test(url.slice(0, url.indexOf("://"))) : true;
  if (isSsh && !isGithubCom(host)) host = sshResolvedHost(host)?.toLowerCase() ?? host;
  if (!isGithubCom(host)) return null;
  const m = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "").match(/^([^/]+)\/([^/]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * Return "owner/repo" from the git remote origin URL in `cwd` (see
 * `githubNwoFromUrl`), or null when origin is not a github.com remote.
 */
function getRepoNwo(cwd) {
  // Strategy 1: read .git/config directly — no binary needed
  try {
    const gitConfig = readFileSync(join(cwd, ".git", "config"), "utf-8");
    const m = gitConfig.match(/\[remote\s+"origin"\][\s\S]*?url\s*=\s*(.+)/);
    if (m) {
      const nwo = githubNwoFromUrl(m[1]);
      if (nwo) return nwo;
    }
  } catch { /* ignore */ }
  // Strategy 2: git binary fallback
  const r = spawnSync(GIT, ["remote", "get-url", "origin"], { cwd, encoding: "utf-8" });
  if (r.status !== 0) return null;
  return githubNwoFromUrl(r.stdout);
}

/** The repo a `gh` command about PR `number` must target in the dev-server:
 *  where that number comes from, the base repo (`gh_base_repo` in
 *  commands/gh.rs) — through REST with a token, through `gh` without. A
 *  failed lookup throws. null without a github.com origin: `gh` chooses. */
async function ghPrNwo(cwd, number) {
  const token = await getGithubToken();
  return token ? resolvePrNwo(cwd, number, token) : await devGhBaseNwo(cwd);
}

/** `GH_REPO` (and `GH_HOST`, so a user's `GH_HOST` cannot redirect it) for a
 *  github.com repo — `gh_cmd` in `commands/gh.rs`. `GH_REPO` rather than
 *  `--repo`: `gh pr merge` skips deleting the local branch whenever `--repo` is
 *  given. Left to itself, `gh` picks an `upstream` remote over `origin`, even
 *  an unrelated one (#298). */
function ghRepoEnv(nwo) {
  return nwo ? { ...process.env, GH_REPO: nwo, GH_HOST: "github.com" } : process.env;
}

async function ghPrEnv(cwd, number) {
  return ghRepoEnv(await ghPrNwo(cwd, number));
}

/** `{ args, env }` for `gh pr merge …` — `gh_merge_cmd` in `commands/gh.rs`.
 *  `GH_REPO` keeps gh's local cleanup, but that cleanup needs a remote for
 *  the target repo (looked up after the merge, so its absence fails an already
 *  merged PR); for a target that is not a remote, `--repo`, which skips it.
 *  Remotes are read from `git remote -v`, which applies `insteadOf`. */
async function ghMergeSpawn(cwd, number, args) {
  const nwo = await ghPrNwo(cwd, number);
  if (!nwo) return { args, env: process.env };
  const r = spawnSync(GIT, ["remote", "-v"], { cwd, encoding: "utf-8" });
  const isRemote = (r.stdout || "").split("\n").some((line) => {
    const url = line.split("\t")[1]?.replace(/ \((fetch|push)\)$/, "");
    return url && githubNwoFromUrl(url)?.toLowerCase() === nwo.toLowerCase();
  });
  return isRemote
    ? { args, env: ghRepoEnv(nwo) }
    : { args: [...args, "--repo", nwo], env: { ...process.env, GH_HOST: "github.com" } };
}

/** The repo PR `number` lives in: the base repo — `get_pr_json` in
 *  commands/github_api.rs. Every number the app shows comes from the base
 *  repo's list (the fork parent for a fork), so asking origin would read, or
 *  write on, the fork's own same-numbered PR (#262). A failed fork lookup is
 *  an error (thrown), never a guess. */
async function resolvePrNwo(cwd, number, token) {
  return devRestBaseNwo(cwd, token);
}

/**
 * `resolve_source` for a PR in commands/worktree.rs: the head of PR `number`
 * (REST with a token, `gh pr view` without), then `devPrTaskSource`. The
 * branch `pr-<n>` is refused first when another worktree has it.
 */
async function devResolvePrSource(cwd, rawNumber) {
  const number = devPrNumber(rawNumber);
  if (number === null) throw new Error(`Not a pull request number: ${rawNumber}`);
  const main = mainWorktreeRoot(cwd);
  devRefuseIfOpen(main, `pr-${number}`);
  const origin = getRepoNwo(main);
  if (!origin) throw new Error("Pull requests need a GitHub repository (origin).");
  const token = await getGithubToken();
  let prRepo, headRef, headRepo;
  if (token) {
    prRepo = await devRestBaseNwo(main, token);
    const resp = await githubFetch(`/repos/${prRepo}/pulls/${number}`, token);
    if (!resp.ok) throw new Error(`${devGithubError(resp.status, await resp.json().catch(() => ({})))} (fetching PR #${number})`);
    const pr = await resp.json();
    headRef = pr.head?.ref ?? "";
    headRepo = pr.head?.repo?.full_name ?? "";
  } else {
    prRepo = await devGhBaseNwo(main);
    const r = await ghSpawn(["pr", "view", String(number), "--json", "headRefName,isCrossRepository"], {
      cwd: main, env: ghRepoEnv(prRepo),
    });
    if (r.error) throw new Error(`Failed to run gh pr view (is GitHub CLI installed?): ${r.error.message}`);
    if (r.code !== 0) throw new Error(`gh pr view failed: ${(r.stderr || "").trim()}`);
    const v = JSON.parse(r.stdout || "{}");
    headRef = v.headRefName ?? "";
    headRepo = v.isCrossRepository === false ? prRepo : "";
  }
  return devPrTaskSource({
    origin, prRepo, headRef, headRepo, number,
    prepare: (target, n) => devPreparePrBranch(main, target, n),
  });
}

/** `rest_fork_info` + `base_repo_of` (commands/github_api.rs): the repo PRs
 *  are listed from and act on — the fork parent when origin is a fork, else
 *  origin. Shares `devForkParentCache` (10 minutes) with `devGhBaseNwo`, so
 *  the REST and `gh` routes agree; a failed lookup throws, like it. null
 *  without a github.com origin. */
async function devRestBaseNwo(cwd, token) {
  const origin = getRepoNwo(cwd);
  if (!origin) return null;
  const hit = devForkParentCache.get(origin);
  if (hit && Date.now() - hit.at < 600_000) return hit.parent ?? origin;
  const info = await githubFetch(`/repos/${origin}`, token);
  if (!info.ok) throw new Error(`${devGithubError(info.status, await info.json().catch(() => ({})))} (looking up ${origin})`);
  const j = await info.json();
  const parent = j.fork && j.parent?.full_name ? j.parent.full_name : null;
  devForkParentCache.set(origin, { parent, at: Date.now() });
  return parent ?? origin;
}

/** Fetch from GitHub REST API with auth. `accept` overrides the default JSON accept header. */
async function githubFetch(path, token, accept = "application/vnd.github+json", init = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

// ─── Issue creation (#301) — mirrors `commands/gh_issues.rs` ────────────────

/** Issue targets per `cwd` + origin, for 5 minutes, as `issue_targets_inner`. */
const devIssueTargetsCache = new Map();

/**
 * Same rules as `targets_from`: origin, then its parent when it is a fork.
 * `fresh` (the form opening) reads GitHub; the picker and create routes take
 * the cached answer, as the Rust commands do.
 */
async function devIssueTargets(cwd, token, fresh = false) {
  const nwo = getRepoNwo(cwd);
  if (!nwo) return { targets: [], defaultRepo: null };
  const key = `${cwd}\u0000${nwo}`;
  const hit = devIssueTargetsCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.targets;
  const targets = await devIssueTargetsRead(nwo, token);
  devIssueTargetsCache.set(key, { targets, at: Date.now() });
  return targets;
}

async function devIssueTargetsRead(nwo, token) {
  const resp = await githubFetch(`/repos/${nwo}`, token);
  if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
  const origin = await resp.json();
  // As in Rust: the embedded parent may lack the viewer's permissions.
  if (origin.fork === true && origin.parent?.full_name) {
    // As in Rust, a failed parent read keeps the copy embedded in origin's answer.
    const p = await githubFetch(`/repos/${origin.parent.full_name}`, token).catch(() => null);
    if (p?.ok) {
      const parent = await p.json().catch(() => null);
      if (parent) origin.parent = parent;
    }
  }
  // `targets_from`, from core (shared with the MCP tool). Checked here, not
  // in DEV_CORE_HELPERS: an older dist must not take the diff routes down too.
  const core = await loadDevCore();
  if (typeof core.issueTargetsFrom !== "function") {
    throw new Error("@gitwand/core is out of date (missing issueTargetsFrom): run `pnpm --filter @gitwand/core build`, then restart the dev-server");
  }
  return core.issueTargetsFrom(origin);
}

/** Up to `maxPages` pages of 100 of the array at `path` (`query` ends with `&`). */
async function devGithubPages(path, query, token, maxPages) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const resp = await githubFetch(`${path}?${query}per_page=100&page=${page}`, token);
    if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
    const arr = await resp.json();
    if (!Array.isArray(arr)) break;
    all.push(...arr);
    if (arr.length < 100) break;
  }
  return all;
}

/** Run a GitHub GraphQL operation; returns `data`, throws on the first `errors[]` entry. */
async function githubGraphql(token, query, variables) {
  const resp = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
  if (json.errors?.length) throw new Error(`GraphQL error: ${json.errors[0].message}`);
  return json.data;
}

const PORT = parseInt(process.argv.find((_, i, a) => a[i - 1] === "--port") ?? "3001", 10);

/**
 * Allow-listed origins for CORS.
 *
 * The dev-server exposes filesystem + git commands, so an open CORS (`*`)
 * would let any page the user visits in another browser tab poke the API.
 * We restrict to the Tauri webview origin and the usual Vite/Tauri dev ports.
 */
const ALLOWED_ORIGINS = new Set([
  "tauri://localhost",
  "http://localhost:1420",
  "http://127.0.0.1:1420",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
]);

/** Build CORS headers for a given request, echoing the origin only if allow-listed. */
function corsHeaders(req) {
  const origin = req.headers.origin;
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : "";
  return {
    ...(allowed ? { "Access-Control-Allow-Origin": allowed, "Vary": "Origin" } : {}),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
  };
}

/**
 * Reject a request that a foreign page triggered: asked once, before every
 * route (`handleRequest`). Returns true when it was refused (the caller must stop).
 *
 * `corsHeaders` above only *echoes* an allow-listed origin, it never refuses
 * a request, so the browser blocks the attacker's view of the *response*
 * while this server still executes it. Neither a `GET` (clone, fetch, PTY
 * spawn, watcher) nor a `text/plain` `POST` needs a preflight: any page the
 * developer visits while `pnpm dev:web` runs could otherwise fire
 * `<img src="http://localhost:PORT/api/git-clone-stream?url=...&dest=...">`
 * and have it run, response-blocked but executed.
 *
 * The rule:
 *   - `Origin` present  → must be allow-listed. Covers `EventSource` (which
 *     always sends one) and any fetch/XHR.
 *   - `Origin` absent   → only allowed when `Sec-Fetch-Site` is absent too,
 *     i.e. the caller is not a browser at all (curl, the parity harness).
 *     Browsers send `Sec-Fetch-Site` on every request, including the
 *     sub-resource loads that carry no `Origin` (`<img>`, `<script>`,
 *     `<iframe>`, navigations), which is exactly the attack shape above.
 */
function rejectCrossOrigin(req, res) {
  const origin = req.headers.origin;
  if (origin ? ALLOWED_ORIGINS.has(origin) : !req.headers["sec-fetch-site"]) {
    return false;
  }
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Cross-origin request refused" }));
  return true;
}

/** Mirror of Rust `repo_name_from_url` (git/parse.rs). */
function repoNameFromUrl(url) {
  const trimmed = url.trim().replace(/[/\\]+$/, "").replace(/\.git$/, "");
  const name = trimmed.split(/[/\\:]/).pop() ?? "";
  return /^[. ]*$/.test(name) ? "" : name;
}

/**
 * Validate a clone URL before it reaches `git clone`'s argv.
 *
 * Two distinct problems, both closed here:
 *  - Option injection: a URL starting with `-` lands in an argv slot git
 *    parses as an option (`--upload-pack=<cmd>` runs a command for the
 *    local/ssh transports). The callers also pass `--` before the positional
 *    arguments; this is the second lock on that door.
 *  - Scheme confusion: anything that is not a recognizable git URL has no
 *    business being spawned at all.
 */
function isValidCloneUrl(u) {
  if (u.startsWith("-")) return false; // never let git parse the URL as an option
  return (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(u) || // https:// ssh:// git:// file://
    /^[^@\s]+@[^:\s]+:/.test(u) || // scp-like: git@host:owner/repo.git
    u.startsWith("/") ||
    u.startsWith("./") ||
    u.startsWith("~/")
  );
}

/** Parse `git log --format="%H\n%h\n%an\n%aI\n%s\n%b\n---END---"` output into FileLogEntry objects. */
// ─── Conflict Predictor: 3-way merge simulation (v2.20.0 / v3.11.0) ────────
//
// Mirrors `commands/read.rs`: `rev_parse_verify`, `git_changed_files`,
// `merge_file_preview` and `build_3way_preview`. The Rust side is the
// reference implementation; these routes exist so `pnpm dev:web` behaves the
// same, and `tests/parity/preview-*.test.mjs` compares the two byte for byte,
// on failures as well as on successes.

/** Resolve a ref to a commit sha, or throw the same message Rust throws. */
async function devRevParseVerify(cwd, rev) {
  // A git that cannot start (missing cwd) is an unknown ref, as spawnSync's null status was.
  const r = await gitSpawnInput(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], cwd)
    .catch(() => ({ code: null, stdout: "" }));
  const sha = (r.stdout || "").trim();
  if (r.code !== 0 || !sha) throw new Error(`Unknown or invalid ref: ${rev}`);
  return sha;
}

/** `git diff --name-only -z <base> <rev>`. Mirrors Rust's `git_changed_files`. */
async function devChangedFiles(cwd, base, rev) {
  const r = await gitSpawnInput(["diff", "--name-only", "-z", base, rev], cwd).catch(() => ({ stdout: "" }));
  return (r.stdout || "").split("\0").filter(Boolean);
}

/** Contents of `path` at `rev`, or null when the file does not exist there. */
async function devShowFile(cwd, rev, path) {
  const r = await gitSpawnInput(["show", `${rev}:${path}`], cwd).catch(() => null);
  return r && r.code === 0 ? r.stdoutBytes : null;
}

/**
 * Simulate a 3-way merge of one file. `dir` is a scratch directory owned by
 * the caller; `seq` keeps the three scratch names unique within it, since a
 * path-derived name collapsed `a/b.ts` and `a.b.ts` onto the same prefix.
 */
async function devMergeFilePreview(cwd, baseRef, oursRef, theirsRef, filePath, dir, seq) {
  const baseBytes = await devShowFile(cwd, baseRef, filePath);
  const oursBytes = await devShowFile(cwd, oursRef, filePath);
  const theirsBytes = await devShowFile(cwd, theirsRef, filePath);

  // One side lacks the file entirely → add/delete conflict.
  if (oursBytes === null || theirsBytes === null) {
    return { file_path: filePath, conflict_content: "", has_conflicts: true, is_add_delete: true };
  }

  const baseP = join(dir, `${seq}.base`);
  const oursP = join(dir, `${seq}.ours`);
  const theirsP = join(dir, `${seq}.theirs`);
  try {
    writeFileSync(baseP, baseBytes ?? Buffer.alloc(0));
    writeFileSync(oursP, oursBytes);
    writeFileSync(theirsP, theirsBytes);
  } catch {
    return { file_path: filePath, conflict_content: "", has_conflicts: true, is_add_delete: false };
  }

  // `-L` is mandatory: without it git labels each side with the scratch file's
  // absolute path, which then leaks into the markers the user reads.
  // merge-file reads the three files, never stdin: gitSpawnInput closes it.
  let r = null;
  try {
    r = await gitSpawnInput(
      ["merge-file", "-p", "--diff3", "-L", "ours", "-L", "base", "-L", "theirs", oursP, baseP, theirsP],
      cwd,
    );
  } catch { /* git could not start: r stays null */ }
  for (const f of [baseP, oursP, theirsP]) { try { unlinkSync(f); } catch { /* best effort */ } }

  if (r === null) {
    return { file_path: filePath, conflict_content: "", has_conflicts: true, is_add_delete: false };
  }
  const content = r.stdout || "";
  // git merge-file exits 1 on conflict, 0 on a clean merge.
  const hasConflicts = r.code !== 0 || content.includes("<<<<<<<");
  return { file_path: filePath, conflict_content: content, has_conflicts: hasConflicts, is_add_delete: false };
}

/** Per-file 3-way preview over the intersection, then the unilateral changes. */
async function devBuild3WayPreview(cwd, ancestor, oursRef, theirsRef) {
  const oursFiles = await devChangedFiles(cwd, ancestor, oursRef);
  const theirsFiles = await devChangedFiles(cwd, ancestor, theirsRef);
  const oursSet = new Set(oursFiles);
  const theirsSet = new Set(theirsFiles);

  const bothModified = theirsFiles.filter((f) => oursSet.has(f));
  const onlyOurs = oursFiles.filter((f) => !theirsSet.has(f));
  const onlyTheirs = theirsFiles.filter((f) => !oursSet.has(f));

  const dir = mkdtempSync(join(tmpdir(), "gitwand-preview-"));
  const results = [];
  try {
    let seq = 0;
    for (const filePath of bothModified) {
      results.push(await devMergeFilePreview(cwd, ancestor, oursRef, theirsRef, filePath, dir, seq++));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const filePath of onlyOurs) {
    results.push({ file_path: filePath, conflict_content: "", has_conflicts: false, is_add_delete: false });
  }
  for (const filePath of onlyTheirs) {
    results.push({ file_path: filePath, conflict_content: "", has_conflicts: false, is_add_delete: false });
  }

  // Conflicts first, then path. Must match the Rust sort exactly.
  results.sort((a, b) => (Number(b.has_conflicts) - Number(a.has_conflicts)) || (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0));
  return results;
}

/** `force_with_lease_arg` (commands/ops.rs): the remote branch must still
 *  sit exactly on `sha`, a full hex object name; the branch is free of what
 *  git forbids in ref names and of a leading `-`. */
function devForceWithLeaseArg(branch, sha) {
  const s = String(sha ?? "");
  if (!/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(s)) throw new Error("invalid lease sha");
  const b = String(branch);
  const branchOk =
    b !== "" && !/^[-/]/.test(b) && !/[/.]$/.test(b) && !b.includes("..") && !b.includes("//") &&
    !b.includes("@{") && !/[\p{Cc}\p{White_Space}~^:?*[\\]/u.test(b);
  if (!branchOk) throw new Error("invalid lease branch");
  return `--force-with-lease=refs/heads/${b}:${s}`;
}

/** `push_destination` (commands/ops.rs): the remote branch a plain push from
 *  `branch` updates, from `%(push)` minus `refs/remotes/<%(push:remotename)>/`;
 *  null when git names none or it maps back to no branch. */
function devPushDestination(cwd, branch) {
  const refname = `refs/heads/${branch}`;
  const r = spawnSync(
    GIT,
    ["for-each-ref", "--format=%(refname) %(push:remotename) %(push)", refname],
    { cwd, encoding: "utf-8" },
  );
  if (r.error || r.status !== 0) return { kind: "none" };
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith(`${refname} `));
  if (line === undefined) return { kind: "none" };
  const rest = line.slice(refname.length + 1);
  const sp = rest.indexOf(" ");
  if (sp < 0) return { kind: "none" };
  const remote = rest.slice(0, sp);
  const tracking = rest.slice(sp + 1);
  if (tracking === "") return { kind: "none" };
  if (remote === "" || remote.startsWith("-")) return { kind: "unmapped" };
  // `remote_branch_of`: the tracking ref read back through the fetch refspecs.
  const fetch = spawnSync(GIT, ["config", "--get-all", `remote.${remote}.fetch`], { cwd, encoding: "utf-8" });
  const name = devRemoteBranchOf(fetch.stdout || "", tracking);
  return name !== null ? { kind: "branch", name } : { kind: "unmapped" };
}

/** ops.rs `remote_branch_of` (src/utils/refspec.ts `remoteBranchOf`). */
function devRemoteBranchOf(refspecs, tracking) {
  const excluded = (full) =>
    refspecs.split("\n").some((l) => {
      const t = l.trim();
      if (!t.startsWith("^")) return false;
      const neg = t.slice(1);
      const star = neg.indexOf("*");
      if (star < 0) return neg === full;
      const pre = neg.slice(0, star);
      const suf = neg.slice(star + 1);
      return full.length >= pre.length + suf.length && full.startsWith(pre) && full.endsWith(suf);
    });
  for (const line of refspecs.split("\n")) {
    const spec = line.trim().replace(/^\+/, "");
    if (spec === "" || spec.startsWith("^")) continue;
    const colon = spec.indexOf(":");
    if (colon < 0) continue;
    const src = spec.slice(0, colon);
    const dst = spec.slice(colon + 1);
    const srcStar = src.indexOf("*");
    const dstStar = dst.indexOf("*");
    let full = null;
    if (srcStar >= 0 && dstStar >= 0) {
      const dstPre = dst.slice(0, dstStar);
      const dstSuf = dst.slice(dstStar + 1);
      if (tracking.length >= dstPre.length + dstSuf.length && tracking.startsWith(dstPre) && tracking.endsWith(dstSuf)) {
        full = src.slice(0, srcStar) + tracking.slice(dstPre.length, tracking.length - dstSuf.length) + src.slice(srcStar + 1);
      }
    } else if (srcStar < 0 && dstStar < 0 && dst === tracking) {
      full = src;
    }
    if (full !== null) {
      if (excluded(full)) return null;
      if (full.startsWith("refs/heads/") && full.length > "refs/heads/".length) return full.slice("refs/heads/".length);
      return null;
    }
  }
  return null;
}

/** ops.rs `UNMAPPED_PUSH_DEST`. */
const UNMAPPED_PUSH_DEST =
  "force push refused: the remote branch this push updates cannot be read (a custom fetch refspec), " +
  "so it cannot be leased; force push from a terminal";

/** `gh_fork_parent` (commands/gh.rs) answers, by origin, for ten minutes. */
const devForkParentCache = new Map();

/** `gh_base_repo` (commands/gh.rs): the repo PRs are listed from and act on —
 *  origin's fork parent when origin is a fork, else origin; null without a
 *  github.com origin (gh chooses). A failed fork lookup is an error, never a
 *  guess: a PR number sent to the wrong repo names another pull request. */
async function devGhBaseNwo(cwd) {
  const origin = getRepoNwo(cwd);
  if (!origin) return null;
  const hit = devForkParentCache.get(origin);
  if (hit && Date.now() - hit.at < 600_000) return hit.parent ?? origin;
  const r = await ghSpawn(["repo", "view", origin, "--json", "isFork,parent"], {
    cwd, env: { ...process.env, GH_HOST: "github.com" },
  });
  if (r.error) throw new Error(`Failed to run gh repo view (is GitHub CLI installed?): ${r.error.message}`);
  if (r.code !== 0) throw new Error(`gh repo view ${origin} failed: ${(r.stderr || "").trim()}`);
  let v;
  try { v = JSON.parse(r.stdout || ""); }
  catch (e) { throw new Error(`Failed to parse gh repo view output: ${e.message}`); }
  const parent = devForkParentNwo(v);
  devForkParentCache.set(origin, { parent, at: Date.now() });
  return parent ?? origin;
}

/** Runs one `gh` read of `gh_my_prs`, with the Rust error text. */
async function devMyPrsRead(what, args, opts, parse) {
  const r = await ghSpawn(args, opts);
  if (r.error) throw new Error(`${what} failed: ${r.error.message}`);
  if (r.code !== 0) throw new Error(`${what} failed: ${r.stderr}`);
  return parse(r.stdout);
}

/** `my_prs_search`: every open github.com PR matching `filter` for you. */
function devMyPrsSearch(filter) {
  return devMyPrsRead("gh search prs", [
    "search", "prs", "--state", "open", filter, "@me",
    "--json", "number,title,state,author,url,createdAt,updatedAt,isDraft,labels,assignees,repository",
    "--limit", "100",
  ], { env: { ...process.env, GH_HOST: "github.com" } }, devParseGhSearchPrs);
}

/** `HEAVY` in commands/gh.rs. */
const DEV_MY_PRS_HEAVY = "number,title,state,author,headRefName,baseRefName,isDraft,createdAt,updatedAt,url,labels,assignees,reviewRequests,reviewDecision,mergeStateStatus,statusCheckRollup,autoMergeRequest,isCrossRepository";

/** `my_prs_detail`: your PRs, and the full rows replacing each kind of light
 *  hit. A failed list leaves the light rows and sets `error` (the first of
 *  authored, review, assigned). */
async function devMyPrsDetail(row, cwd, nwo) {
  const read = (flag, value) => devMyPrsRead("gh pr list", [
    "pr", "list", "--state", "open", flag, value, "--json", DEV_MY_PRS_HEAVY, "--limit", "50",
  ], { cwd, env: ghRepoEnv(nwo) }, devParseGhPrList);
  const lists = await Promise.allSettled([
    read("--author", "@me"),
    row.reviewRequested.length ? read("--search", "review-requested:@me") : null,
    row.assigned.length ? read("--assignee", "@me") : null,
  ]);
  ["authored", "reviewRequested", "assigned"].forEach((key, i) => {
    const { status, value, reason } = lists[i];
    if (status === "rejected") row.error ??= reason.message;
    else if (value !== null) row[key] = value;
  });
  row.detailed = row.error === null;
}

/** `gh_my_prs_inner`: one row per repo, in order. */
async function devGhMyPrs(repos, taskRepos) {
  const bases = await Promise.all(repos.map(async (repo) => {
    try {
      const nwo = await devGhBaseNwo(repoRegistry.requireOpened(repo).path);
      return nwo ? { nwo } : { error: "No GitHub origin" };
    } catch (e) {
      return { error: e.message };
    }
  }));
  const onHost = repos.flatMap((repo, i) => (bases[i].nwo ? [[repo, bases[i].nwo]] : []));
  let review = new Map(), assigned = new Map(), searchError = null;
  if (onHost.length) {
    const searches = await Promise.allSettled([devMyPrsSearch("--review-requested"), devMyPrsSearch("--assignee")]);
    searchError = searches.find((s) => s.status === "rejected")?.reason.message ?? null;
    [review, assigned] = searches.map((s) => devHitsByRepo(onHost, s.value ?? []));
  }
  return Promise.all(repos.map(async (repo, i) => {
    const row = devMyPrsRow(repo);
    const { nwo, error } = bases[i];
    if (!nwo) return { ...row, error };
    row.reviewRequested = review.get(repo) ?? [];
    row.assigned = assigned.get(repo) ?? [];
    row.error = searchError;
    if (row.error === null && taskRepos.includes(repo)) await devMyPrsDetail(row, resolve(repo), nwo);
    return row;
  }));
}

/** `gh_task_prs_inner`: the open and merged PRs whose head is one of `branches`. */
async function devGhTaskPrs(cwd, branches) {
  for (const b of branches) if (b === "" || b.startsWith("-")) throw new Error(`invalid branch name: ${b}`);
  if (!branches.length) return [];
  const nwo = await devGhBaseNwo(cwd);
  if (!nwo) throw new Error("No GitHub origin");
  const [owner, name] = nwo.split("/");
  const chunks = [];
  for (let i = 0; i < branches.length; i += DEV_TASK_PRS_CHUNK) chunks.push(branches.slice(i, i + DEV_TASK_PRS_CHUNK));
  const read = await Promise.all(chunks.map(async (chunk) => {
    const r = await ghSpawn([
      "api", "graphql", "-f", `o=${owner}`, "-f", `r=${name}`,
      ...chunk.flatMap((b, i) => ["-f", `b${i}=${b}`]),
      "-f", `query=${devTaskPrsQuery(chunk.length)}`,
    ], { cwd, env: { ...process.env, GH_HOST: "github.com" } });
    if (r.error) throw new Error(`gh api graphql failed: ${r.error.message}`);
    if (r.code !== 0) throw new Error(`gh api graphql failed: ${(r.stderr || "").trim()}`);
    return devParseTaskPrs(r.stdout || "", chunk.length);
  }));
  return read.flat();
}

/** `gh_api_failure` (commands/gh.rs): GitHub's own message when gh relayed a
 *  JSON answer with an HTTP status, else `<what>: <stderr>`. */
function devGhApiFailure(what, stderr, stdout) {
  let answer = null;
  try { answer = JSON.parse(stdout.trim()); } catch { /* not JSON */ }
  const m = stderr.lastIndexOf("(HTTP ");
  const code = m >= 0 ? Number.parseInt(stderr.slice(m + 6).split(")")[0].trim(), 10) : NaN;
  if (answer && typeof answer === "object" && "message" in answer && Number.isInteger(code)) {
    return devGithubError(code, answer);
  }
  return `${what}: ${stderr.trim()}`;
}

/**
 * The replay core shared by `/api/preview-rebase` and `/api/preview-restack`
 * — `replay_preview` in commands/read.rs. Replays each commit of
 * `upstreamSha..tipSha` (oldest first) onto `ontoSha`: ancestor = the commit's
 * parent, ours = onto, theirs = the commit. Root commits have no parent to
 * diff against and are skipped. One entry per file, keeping the strongest
 * conflict signal (add/delete > conflicted > clean), conflicts first, then
 * by path. Throws the Rust error text.
 */
async function devReplayPreview(cwd, ontoSha, upstreamSha, tipSha) {
  let rl;
  try {
    rl = await gitSpawnInput(["rev-list", "--reverse", `${upstreamSha}..${tipSha}`], cwd);
  } catch (e) {
    throw new Error(`rev-list failed: ${e.message}`);
  }
  if (rl.code !== 0) throw new Error(`rev-list failed: ${(rl.stderr || "").trim()}`);
  const commits = (rl.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);

  const all = [];
  for (const commit of commits) {
    let parent;
    try { parent = await devRevParseVerify(cwd, `${commit}^`); } catch { continue; }
    all.push(...await devBuild3WayPreview(cwd, parent, ontoSha, commit));
  }

  const score = (p) => (p.is_add_delete ? 2 : p.has_conflicts ? 1 : 0);
  const byFile = new Map();
  for (const p of all) {
    const existing = byFile.get(p.file_path);
    if (!existing || score(p) > score(existing)) byFile.set(p.file_path, p);
  }
  const results = [...byFile.values()];
  results.sort((a, b) => (Number(b.has_conflicts) - Number(a.has_conflicts)) || (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0));
  return results;
}

function parseFileLog(raw) {
  const entries = [];
  for (const block of raw.split("---END---")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\n");
    if (parts.length < 5) continue;
    entries.push({
      hashFull: parts[0].trim(),
      hash: parts[1].trim(),
      author: parts[2].trim(),
      date: parts[3].trim(),
      message: parts[4].trim(),
      body: parts.slice(5).join("\n").trim(),
    });
  }
  return entries;
}

/**
 * Mirrors `historical_path` in src-tauri/src/commands/read.rs: a file's name
 * at a past commit, read by git as `<commit>:<path>`, so checked lexically
 * rather than against today's filesystem. Throws with Rust's messages.
 */
function historicalPath(name, p) {
  if (p.includes("\0")) throw new Error(`${name} must not contain NUL`);
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) {
    throw new Error(`${name} must be relative to the repository root`);
  }
  const parts = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") throw new Error(`${name} must not contain \`..\``);
    parts.push(seg);
  }
  if (!parts.length) throw new Error(`${name} must not be the repository root`);
  return parts.join("/");
}

/** Mirrors `FILE_LOG_NAMED_FORMAT` in src-tauri/src/git/parse.rs. */
const FILE_LOG_NAMED_FORMAT = "--format=%x01%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%b%x1e";

/**
 * Mirrors `parse_file_log_named` (src-tauri/src/git/parse.rs): `git log
 * --follow -z --name-only` with FILE_LOG_NAMED_FORMAT. Each entry also gets
 * `path`, the file's root-relative name at that commit (absent for a merge).
 */
function parseFileLogNamed(raw) {
  const entries = [];
  for (const record of raw.split("\x01")) {
    // The header ends at the first `\x1e` after the five field separators
    // (the name that follows may itself hold a `\x1e`).
    let bodyStart = -1;
    for (let k = 0, at = -1; k < 5; k++) {
      at = record.indexOf("\x1f", at + 1);
      if (at === -1) break;
      if (k === 4) bodyStart = at;
    }
    if (bodyStart === -1) continue;
    const end = record.indexOf("\x1e", bodyStart);
    if (end === -1) continue;
    const head = record.slice(0, end).split("\x1f");
    // Rust's splitn(6): anything past the fifth separator belongs to the body.
    const body = head.slice(5).join("\x1f");
    // Then git writes NUL, one `\n`, and the name up to NUL — exactly that, so
    // a name that itself starts with `\n` survives. A merge lists no name.
    let rest = record.slice(end + 1);
    if (rest.startsWith("\0")) rest = rest.slice(1);
    if (rest.startsWith("\n")) rest = rest.slice(1);
    const cut = rest.indexOf("\0");
    const name = (cut === -1 ? rest : rest.slice(0, cut)) || undefined;
    const entry = {};
    if (name !== undefined) entry.path = name;
    Object.assign(entry, {
      hashFull: head[0].trim(),
      hash: head[1].trim(),
      author: head[2].trim(),
      date: head[3].trim(),
      message: head[4].trim(),
      body: body.trim(),
    });
    entries.push(entry);
  }
  return entries;
}

// ─── Snapshot helpers (v3.8 Time Machine) ────────────────────
//
// Node port of `src-tauri/src/git/snapshot.rs`. Both implementations read and
// write the same `refs/gitwand/snapshots/*` object graph, and the parity
// harness (`tests/parity/snapshot-list.test.mjs`) compares them, so any
// behaviour change must land in both.

function snapshotGitDir(cwd) {
  return execFileSync(GIT, ["rev-parse", "--absolute-git-dir"], { cwd, encoding: "utf-8" }).trim();
}

/**
 * A scratch path under the git dir, unique within the process (a sequence
 * number, not only the clock), like `scratch()` in snapshot.rs. Never inside
 * the worktree: `add -A .` would add the scratch file to the snapshot.
 */
let _snapshotScratchSeq = 0;
function snapshotScratch(dir, tag) {
  return join(dir, `gitwand-snapshot-${tag}-${process.pid}-${Date.now()}-${_snapshotScratchSeq++}`);
}

/** Mirror of `live_worktree_tree`: the real index copied, then `add -A`, in a scratch index. */
function snapshotLiveTree(cwd, dir) {
  const tmpIndex = snapshotScratch(dir, "index");
  try {
    const realIndex = join(dir, "index");
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmpIndex);
      // Keep the index's mtime: git's racy-entry check compares each entry's
      // mtime with the index file's own. Node's copy stamps "now", so an
      // entry rewritten in the same second with the same size (v1 -> v2)
      // would read as clean and the edit would vanish from the tree. Rust's
      // `fs::copy` keeps it on macOS (copyfile with COPYFILE_STAT).
      const st = statSync(realIndex);
      utimesSync(tmpIndex, st.atime, st.mtime);
    }
    const opts = { cwd, encoding: "utf-8", maxBuffer: Infinity, env: { ...process.env, GIT_INDEX_FILE: tmpIndex } };
    execFileSync(GIT, ["add", "-A", "."], opts);
    return execFileSync(GIT, ["write-tree"], opts).trim();
  } finally {
    try { unlinkSync(tmpIndex); } catch { /* already gone */ }
  }
}

/**
 * Mirror of `capture_state`: HEAD, merge state, worktree tree and the
 * `index-info` blob, written as objects but not anchored. null without HEAD.
 */
function snapshotCaptureState(cwd) {
  // No output cap, like snapshot.rs: `ls-files -s` on a large repo runs
  // past Node's 1 MB default and fails with ENOBUFS.
  const g = (args) => execFileSync(GIT, args, { cwd, encoding: "utf-8", maxBuffer: Infinity }).trim();

  let headSha;
  try {
    headSha = g(["rev-parse", "HEAD"]);
  } catch {
    return null; // no HEAD yet
  }
  if (!headSha) return null;
  let headRef = null;
  try {
    headRef = g(["symbolic-ref", "--quiet", "--short", "HEAD"]) || null;
  } catch { /* detached */ }
  let mergeHead = null;
  try {
    mergeHead = g(["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]) || null;
  } catch { /* not merging */ }

  const dir = snapshotGitDir(cwd);
  const worktreeTree = snapshotLiveTree(cwd, dir);

  // `write-tree` on the real index fails on a conflicted index; `ls-files -s`
  // round-trips stages 1/2/3 through `update-index --index-info`.
  const infoPath = snapshotScratch(dir, "info");
  try {
    writeFileSync(infoPath, g(["ls-files", "-s"]) + "\n");
    const infoBlob = g(["hash-object", "-w", infoPath]);
    // index-flags, only when an entry carries one (see `capture_state`).
    let flagsBlob = null;
    const flagged = snapshotFlaggedEntries(execFileSync(GIT, ["ls-files", "-v", "-z", "--full-name", "--", ":/"], {
      cwd, encoding: "latin1", maxBuffer: Infinity,
    }));
    if (flagged) {
      const flagsPath = snapshotScratch(dir, "flags");
      try {
        writeFileSync(flagsPath, Buffer.from(flagged, "latin1"));
        flagsBlob = g(["hash-object", "-w", flagsPath]);
      } finally {
        try { unlinkSync(flagsPath); } catch { /* already gone */ }
      }
    }
    return { headSha, headRef, mergeHead, worktreeTree, infoBlob, flagsBlob };
  } finally {
    try { unlinkSync(infoPath); } catch { /* already gone */ }
  }
}

/** Mirror of `write_snapshot`: meta commit, snapshot commit, ref. */
function snapshotWrite(cwd, state, kind, label, worktree = null, worktreeBase = null, session = null) {
  const g = (args, opts = {}) =>
    execFileSync(GIT, args, { cwd, encoding: "utf-8", maxBuffer: Infinity, ...opts }).trim();
  const dir = snapshotGitDir(cwd);
  const metaIndex = snapshotScratch(dir, "meta");
  let metaTree;
  try {
    const withMeta = { env: { ...process.env, GIT_INDEX_FILE: metaIndex } };
    g(["update-index", "--add", "--cacheinfo", `100644,${state.infoBlob},index-info`], withMeta);
    if (state.flagsBlob) g(["update-index", "--add", "--cacheinfo", `100644,${state.flagsBlob},index-flags`], withMeta);
    metaTree = g(["write-tree"], withMeta);
  } finally {
    try { unlinkSync(metaIndex); } catch { /* already gone */ }
  }
  const metaCommit = g(["commit-tree", metaTree, "-m", "gitwand-snapshot-meta"]);

  const timestampMs = snapshotStampMs();
  const meta = {
    id: "", commit: "", kind, label, timestampMs,
    headSha: state.headSha, headRef: state.headRef, mergeHead: state.mergeHead,
  };
  // Written only when set, like `skip_serializing_if` in snapshot.rs.
  if (worktree) meta.worktree = worktree;
  if (worktreeBase) meta.worktreeBase = worktreeBase;
  if (session) meta.session = session;
  const commit = g([
    "commit-tree", state.worktreeTree, "-p", state.headSha, "-p", metaCommit, "-m", JSON.stringify(meta),
  ]);
  const id = `${timestampMs}-${commit.slice(0, 8)}`;
  g(["update-ref", `refs/gitwand/snapshots/${id}`, commit]);
  return { ...meta, id, commit };
}

function createSnapshot(cwd, kind, label, worktree = null, worktreeBase = null) {
  const state = snapshotCaptureState(cwd);
  if (!state) return null;
  return snapshotWrite(cwd, state, kind, label, worktree, worktreeBase);
}

// Mirrors `stamp_ms()` in snapshot.rs: ids must be strictly increasing, or two
// snapshots created inside the same millisecond sort arbitrarily.
let _snapshotLastStampMs = 0;
function snapshotStampMs() {
  const now = Date.now();
  _snapshotLastStampMs = now > _snapshotLastStampMs ? now : _snapshotLastStampMs + 1;
  return _snapshotLastStampMs;
}

function listSnapshots(cwd) {
  const raw = execFileSync(
    GIT,
    [
      "for-each-ref",
      "--format=%(refname:lstrip=3)\x1f%(objectname)\x1f%(contents:subject)\x1e",
      "refs/gitwand/snapshots",
    ],
    { cwd, encoding: "utf-8" },
  );
  const out = [];
  for (const record of raw.split("\x1e")) {
    const trimmed = record.replace(/^[\r\n]+|[\r\n]+$/g, "");
    if (!trimmed) continue;
    const [id, commit, subject] = trimmed.split("\x1f");
    if (!subject) continue;
    try {
      out.push({ ...JSON.parse(subject), id, commit });
    } catch { /* not one of ours */ }
  }
  out.sort((a, b) => b.timestampMs - a.timestampMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return out;
}

/** Mirror of `snapshot::paths_to_remove`: in the pre-restore tree, not in the target's. */
function snapshotPathsToRemove(cwd, target, redo) {
  return execFileSync(
    GIT,
    ["diff", "--no-relative", "--no-renames", "--name-only", "-z", "--diff-filter=A", `${target}^{tree}`, `${redo}^{tree}`],
    { cwd, encoding: "utf-8", maxBuffer: Infinity },
  )
    .split("\0")
    .filter(Boolean);
}

/** Mirror of `snapshot::remove_paths`: before read-tree, no symlinked parent, best effort. */
function snapshotRemovePaths(rawRoot, paths) {
  if (!rawRoot) return;
  // `rev-parse --show-toplevel` prints `C:/repo` on Windows; `join` and
  // `dirname` use the native separator, so normalise once.
  const root = resolve(rawRoot);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const parents = [];
  for (const rel of paths) {
    const full = join(root, rel);
    let parentOk = true;
    for (let d = dirname(full); d !== root && d.startsWith(prefix); d = dirname(d)) {
      try {
        if (!lstatSync(d).isDirectory()) { parentOk = false; break; }
      } catch { parentOk = false; break; }
    }
    if (!parentOk) continue;
    try {
      if (lstatSync(full).isDirectory()) continue;
      unlinkSync(full);
      parents.push(dirname(full));
    } catch { /* left in place: loses nothing */ }
  }
  const depth = (p) => p.split(sep).length;
  for (const dir of [...new Set(parents)].sort((a, b) => depth(b) - depth(a))) {
    for (let d = dir; d !== root && d.startsWith(prefix); d = dirname(d)) {
      try { rmdirSync(d); } catch { break; }
    }
  }
}

/**
 * Mirror of `snapshot::index_flags`: the live index's skip-worktree (`S`/`s`)
 * and assume-unchanged (lowercase tag) paths, relative to the top level `top`
 * (run there). Read as latin1, which maps each byte to one code unit and
 * back: a name that is not UTF-8 reaches `update-index` unchanged.
 */
function snapshotIndexFlags(top) {
  return snapshotParseIndexFlags(execFileSync(GIT, ["ls-files", "-v", "-z"], { cwd: top, encoding: "latin1", maxBuffer: Infinity }));
}

/** Mirror of `snapshot::flag_tag`: the tag of an `ls-files -v -z` entry that carries a flag. */
function snapshotFlagTag(e) {
  if (e.length < 2 || e[1] !== " ") return null;
  const tag = e[0];
  return (tag >= "a" && tag <= "z") || tag === "S" ? tag : null;
}

/** Mirror of `snapshot::flagged_entries` (latin1 in and out): the `index-flags` blob. */
function snapshotFlaggedEntries(listing) {
  return listing.split("\0").filter((e) => snapshotFlagTag(e) !== null).map((e) => e + "\0").join("");
}

/** Mirror of `snapshot::parse_index_flags`. */
function snapshotParseIndexFlags(listing) {
  const flags = { skipWorktree: [], assumeUnchanged: [] };
  for (const e of listing.split("\0")) {
    const tag = snapshotFlagTag(e);
    if (tag === null) continue;
    const path = e.slice(2);
    if (tag >= "a" && tag <= "z") flags.assumeUnchanged.push(path);
    if (tag === "S" || tag === "s") flags.skipWorktree.push(path);
  }
  return flags;
}

/** Mirror of `snapshot::recorded_flags`: the flags `target` recorded, none when it has no `index-flags`. */
function snapshotRecordedFlags(cwd, target) {
  try {
    return snapshotParseIndexFlags(execFileSync(GIT, ["cat-file", "blob", `${target.commit}^2:index-flags`], {
      cwd, encoding: "latin1", maxBuffer: Infinity, stdio: ["ignore", "pipe", "ignore"],
    }));
  } catch {
    return { skipWorktree: [], assumeUnchanged: [] };
  }
}

/**
 * Mirror of `snapshot::pin_skip_worktree`: each skip-worktree path `tree`
 * holds as a file gets that entry, its bit set, in the live index, so
 * `read-tree -u --reset` leaves its file alone.
 */
function snapshotPinSkipWorktree(top, tree, paths) {
  if (!paths.length) return;
  const wanted = new Set(paths);
  const listing = execFileSync(GIT, ["ls-tree", "-r", "-z", "--full-tree", tree], { cwd: top, encoding: "latin1", maxBuffer: Infinity });
  let info = "";
  const pinned = [];
  for (const e of listing.split("\0")) {
    const tab = e.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, sha] = e.slice(0, tab).split(" ");
    const path = e.slice(tab + 1);
    if (type !== "blob" || !wanted.has(path)) continue;
    info += `${mode} ${sha}\t${path}\0`;
    pinned.push(path);
  }
  if (!info) return;
  execFileSync(GIT, ["update-index", "-z", "--index-info"], { cwd: top, input: Buffer.from(info, "latin1") });
  snapshotUpdateIndexPaths(top, null, "--skip-worktree", pinned);
}

/** Mirror of `snapshot::update_index_paths`: `update-index <flag> -z --stdin` in `top`. */
function snapshotUpdateIndexPaths(top, index, flag, paths) {
  if (!paths.length) return;
  execFileSync(GIT, ["update-index", flag, "-z", "--stdin"], {
    cwd: top,
    env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env,
    input: Buffer.from(paths.map((p) => p + "\0").join(""), "latin1"),
  });
}

/** Mirror of `snapshot::mark_index_flags`: the flags again, on each path `index` (live when null) holds at stage 0. */
function snapshotMarkIndexFlags(top, index, flags) {
  if (!flags.skipWorktree.length && !flags.assumeUnchanged.length) return;
  const env = index ? { ...process.env, GIT_INDEX_FILE: index } : process.env;
  const blobs = new Map(); // stage-0 path -> blob
  const listed = execFileSync(GIT, ["ls-files", "-s", "-z"], { cwd: top, encoding: "latin1", maxBuffer: Infinity, env });
  for (const entry of listed.split("\0")) {
    const tab = entry.indexOf("\t"); // the path may hold tabs: split at the first
    if (tab === -1) continue;
    const head = entry.slice(0, tab);
    if (head.endsWith(" 0")) blobs.set(entry.slice(tab + 1), head.split(" ")[1]);
  }
  snapshotUpdateIndexPaths(top, index, "--skip-worktree", flags.skipWorktree.filter((p) => blobs.has(p)));
  // Only where the file is the entry's blob (see `mark_index_flags`).
  const assumed = snapshotMatchingBlobs(top, flags.assumeUnchanged.filter((p) => blobs.has(p)), blobs);
  snapshotUpdateIndexPaths(top, index, "--assume-unchanged", assumed);
}

/** Mirror of `snapshot::matching_blobs`: the paths whose file hashes to their blob; none if unhashable. */
function snapshotMatchingBlobs(top, paths, blobs) {
  const files = paths.filter((p) => {
    if (p.includes("\n")) return false;
    try {
      return statSync(join(top, Buffer.from(p, "latin1").toString("utf-8"))).isFile();
    } catch {
      return false;
    }
  });
  if (!files.length) return [];
  let out;
  try {
    out = execFileSync(GIT, ["hash-object", "--stdin-paths"], {
      cwd: top, encoding: "latin1", input: Buffer.from(files.map((p) => p + "\n").join(""), "latin1"),
    });
  } catch {
    return [];
  }
  const shas = out.split("\n");
  return files.filter((p, i) => blobs.get(p) === shas[i]);
}

/** Mirror of `snapshot::apply_snapshot_state`: tree, exact index, merge state. */
function applySnapshotState(cwd, target, removal = { root: "", paths: [], currentTree: null, flags: null }) {
  // No output cap, like snapshot.rs: `ls-files -s` on a large repo runs
  // past Node's 1 MB default and fails with ENOBUFS.
  const g = (args, opts = {}) =>
    execFileSync(GIT, args, { cwd, encoding: "utf-8", maxBuffer: Infinity, ...opts }).trim();
  // Read before HEAD moved, relative to the top level: the skip-worktree
  // paths keep their file and their bit (see `apply_snapshot_state`).
  // Those of the live index and, for a path it does not track, those
  // `target` recorded (an undo; see `apply_snapshot_state`).
  const top = removal.root || cwd;
  const live = removal.flags ?? { skipWorktree: [], assumeUnchanged: [] };
  // None in a fresh worktree: a full checkout, nothing local to keep.
  // Only an undo's (a `pre-restore` target; see `apply_snapshot_state`).
  const recorded = removal.currentTree && target.kind === "pre-restore"
    ? snapshotRecordedFlags(cwd, target)
    : { skipWorktree: [], assumeUnchanged: [] };
  if (recorded.skipWorktree.length || recorded.assumeUnchanged.length) {
    let listed = "";
    try {
      listed = execFileSync(GIT, ["ls-files", "-z"], { cwd: top, encoding: "latin1", maxBuffer: Infinity });
    } catch {
      // Unreadable: no recorded flag applies (see `apply_snapshot_state`).
      recorded.skipWorktree = [];
      recorded.assumeUnchanged = [];
    }
    const tracked = new Set(listed.split("\0"));
    // Pinned only with a file to keep (see `apply_snapshot_state`).
    recorded.skipWorktree = recorded.skipWorktree.filter((p) => {
      if (tracked.has(p)) return false;
      try {
        lstatSync(join(top, Buffer.from(p, "latin1").toString("utf-8")));
        return true;
      } catch {
        return false;
      }
    });
    recorded.assumeUnchanged = recorded.assumeUnchanged.filter((p) => !tracked.has(p));
  }
  // A live skip-worktree path with no file, outside a sparse checkout: its
  // bit goes, so read-tree writes it back (see `apply_snapshot_state`).
  let sparse = false;
  try {
    sparse = execFileSync(GIT, ["config", "--bool", "core.sparseCheckout"], { cwd: top, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true";
  } catch { /* unset */ }
  const onDisk = (p) => {
    try {
      lstatSync(join(top, Buffer.from(p, "latin1").toString("utf-8")));
      return true;
    } catch {
      return false;
    }
  };
  const liveSkip = live.skipWorktree.filter((p) => sparse || onDisk(p));
  const unskip = live.skipWorktree.filter((p) => !(sparse || onDisk(p)));
  const flags = {
    skipWorktree: [...recorded.skipWorktree, ...liveSkip],
    assumeUnchanged: [...recorded.assumeUnchanged, ...live.assumeUnchanged],
  };
  const dir = snapshotGitDir(cwd);
  const targetTree = `${target.commit}^{tree}`;

  // Step 2p of snapshot.rs: prime the live index with the pre-restore tree
  // (`read-tree -m` keeps matching entries' stat data and flags), so step 2
  // rewrites only what differs (QA 2026-12-11: unchanged files got a new
  // mtime). Best effort: HEAD has already moved.
  const keepFiles = new Set();
  // The index before the priming, put back if step 2 fails (see there).
  let backup = null;
  // No priming without a backup to put back (none needed without an index).
  let canPrime = !!removal.currentTree;
  let hadNoIndex = false;
  if (canPrime) {
    const liveIndex = join(dir, "index");
    hadNoIndex = !existsSync(liveIndex);
    if (!hadNoIndex) {
      const copy = snapshotScratch(dir, "restore-backup");
      try {
        copyFileSync(liveIndex, copy);
        const st = statSync(liveIndex);
        utimesSync(copy, st.atime, st.mtime);
        backup = copy;
      } catch {
        try { unlinkSync(copy); } catch { /* not there */ }
        canPrime = false;
      }
    }
  }
  if (canPrime) {
    let primed = false;
    try {
      execFileSync(GIT, ["read-tree", "-m", removal.currentTree], { cwd: top, stdio: "ignore" });
      primed = true;
    } catch {
      // -m refuses conflicts and unstaged edits: the tree read into the
      // index alone, its flags set again (see step 2p there).
      try {
        execFileSync(GIT, ["read-tree", "--reset", removal.currentTree], { cwd: top, stdio: "ignore" });
        primed = true;
      } catch { /* not primed: step 2 runs as before */ }
      if (primed) try { snapshotMarkIndexFlags(top, null, flags); } catch { /* best effort */ }
    }
    if (primed) {
      // --really-refresh: assume-unchanged entries too (see step 2p there).
      try { execFileSync(GIT, ["update-index", "-q", "--really-refresh"], { cwd: top, stdio: "ignore" }); } catch { /* stale entries */ }
    }
  }

  // Step 2s of snapshot.rs, primed or not: a skip-worktree file the target
  // does not track leaves the index and stays on disk, untracked; one it
  // tracks gets the target's entry, its bit set.
  // Without a backup (priming skipped) the index is not touched: the files
  // are only kept out of step 2a, and read-tree refuses rather than lose them.
  const mayTouchIndex = canPrime;
  if (removal.currentTree) {
    if (mayTouchIndex) try { snapshotUpdateIndexPaths(top, null, "--no-skip-worktree", unskip); } catch { /* best effort */ }
    const removing = new Set(removal.paths);
    const asUtf8 = (p) => Buffer.from(p, "latin1").toString("utf-8");
    const gone = flags.skipWorktree.filter((p) => removing.has(asUtf8(p)));
    const kept = flags.skipWorktree.filter((p) => !removing.has(asUtf8(p)));
    try {
      if (mayTouchIndex) snapshotUpdateIndexPaths(top, null, "--force-remove", gone);
      for (const p of gone) keepFiles.add(asUtf8(p));
    } catch { /* step 2a removes them, as before */ }
    if (mayTouchIndex) try { snapshotPinSkipWorktree(top, targetTree, kept); } catch { /* step 2 writes them */ }
  }

  // Step 2a of snapshot.rs: the files the pre-restore holds and the snapshot
  // lacks, removed BEFORE read-tree (see `remove_paths` there for why).
  snapshotRemovePaths(removal.root, removal.paths.filter((p) => !keepFiles.has(p)));

  // Step 2: tree + index from the snapshot's tree; the live index then
  // matches the HEAD and files just written, even if step 3 fails.
  try {
    g(["read-tree", "-u", "--reset", targetTree]);
  } catch (err) {
    // git's error, whatever happens to the backup (Rust ignores it too).
    if (backup) try { renameSync(backup, join(dir, "index")); } catch { /* left as primed */ }
    else if (hadNoIndex) try { unlinkSync(join(dir, "index")); } catch { /* none made */ }
    throw err;
  } finally {
    if (backup) try { unlinkSync(backup); } catch { /* renamed back */ }
  }

  // Staged into a scratch index and moved into place only on success — see
  // the step 3 comment in snapshot.rs. Emptying the live index first would
  // leave it wiped whenever `update-index` fails.
  const infoPath = snapshotScratch(dir, "restore");
  const stagedIndex = snapshotScratch(dir, "restore-index");
  try {
    writeFileSync(infoPath, g(["cat-file", "blob", `${target.commit}^2:index-info`]) + "\n");
    execFileSync(GIT, ["update-index", "--index-info"], {
      cwd,
      encoding: "utf-8",
      input: readFileSync(infoPath, "utf-8"),
      env: { ...process.env, GIT_INDEX_FILE: stagedIndex },
    });
    try { snapshotMarkIndexFlags(top, stagedIndex, flags); } catch { /* best effort, see step 3 there */ }
    renameSync(stagedIndex, join(dir, "index"));
  } finally {
    for (const p of [infoPath, stagedIndex]) {
      try { unlinkSync(p); } catch { /* already gone */ }
    }
  }

  // Merge state, made to match the snapshot in BOTH directions — see the
  // step 4 comment in snapshot.rs. Clearing it when the snapshot had no merge
  // is what stops a rewind past a merge from leaving the repo claiming the
  // merge is still in progress.
  const mergeHeadPath = join(dir, "MERGE_HEAD");
  if (target.mergeHead) {
    writeFileSync(mergeHeadPath, `${target.mergeHead}\n`);
  } else {
    if (existsSync(mergeHeadPath)) unlinkSync(mergeHeadPath);
    const mergeMsgPath = join(dir, "MERGE_MSG");
    if (existsSync(mergeMsgPath)) unlinkSync(mergeMsgPath);
  }
}

/**
 * Mirror of `refuse_branch_in_other_worktree`: throws when
 * `refs/heads/<branch>` is checked out in a worktree other than `cwd`'s, or
 * is being rebased or bisected there (its HEAD detached meanwhile).
 */
function refuseBranchInOtherWorktree(cwd, branch) {
  const g = (args) => execFileSync(GIT, args, { cwd, encoding: "utf-8", maxBuffer: Infinity }).trim();
  const own = snapshotCanonicalKey(g(["rev-parse", "--show-toplevel"]));
  const wanted = `refs/heads/${branch}`;
  const common = resolve(cwd, g(["rev-parse", "--git-common-dir"]));
  for (const [index, block] of g(["worktree", "list", "--porcelain"]).split("\n\n").entries()) {
    let path = null;
    let onBranch = false;
    let detached = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line === `branch ${wanted}`) onBranch = true;
      else if (line === "detached") detached = true;
    }
    if (path === null || (!onBranch && !detached) || snapshotCanonicalKey(path) === own) continue;
    if (onBranch) throw new Error(`branch ${branch} is checked out in another worktree (${path})`);
    // The first block is always the main worktree: its git dir is the common dir.
    const dir = index === 0 ? common : snapshotLinkedGitDir(common, path);
    const what = dir === null ? null : snapshotOperationOnBranch(dir, branch, wanted);
    if (what) throw new Error(`branch ${branch} is being ${what} in another worktree (${path})`);
  }
}

/** Mirror of `operation_on_branch`: "rebased" / "bisected" / null, from the worktree's git dir. */
function snapshotOperationOnBranch(dir, branch, wanted) {
  const read = (rel) => {
    try {
      return readFileSync(join(dir, rel), "utf-8").trim();
    } catch {
      return null;
    }
  };
  for (const rel of ["rebase-merge/head-name", "rebase-apply/head-name"]) {
    if (read(rel) === wanted) return "rebased";
  }
  // BISECT_START holds the branch's short name (or a sha when detached).
  const bisect = read("BISECT_START");
  return bisect === branch || bisect === wanted ? "bisected" : null;
}

function restoreSnapshot(cwd, id) {
  // No output cap, like snapshot.rs: `ls-files -s` on a large repo runs
  // past Node's 1 MB default and fails with ENOBUFS.
  const g = (args, opts = {}) =>
    execFileSync(GIT, args, { cwd, encoding: "utf-8", maxBuffer: Infinity, ...opts }).trim();
  const target = listSnapshots(cwd).find((s) => s.id === id);
  if (!target) throw new Error(`snapshot ${id} not found`);

  // A branch checked out in another worktree is refused before anything is
  // written — see step 0 in snapshot.rs: `update-ref` never refuses it.
  if (target.headRef) refuseBranchInOtherWorktree(cwd, target.headRef);

  const redo = createSnapshot(cwd, "pre-restore", `before restoring ${id}`);
  if (!redo) throw new Error("cannot snapshot current state before restore");
  // Listed now, before HEAD moves: a failure here writes nothing.
  const removal = {
    root: g(["rev-parse", "--show-toplevel"]),
    paths: snapshotPathsToRemove(cwd, target.commit, redo.commit),
    currentTree: `${redo.commit}^{tree}`,
    flags: snapshotIndexFlags(g(["rev-parse", "--show-toplevel"])),
  };

  // Plumbing, not `checkout`: a checkout would refuse on a dirty tree, which
  // is exactly the state an undo has to recover from. `-m` on every ref move:
  // without it git writes an empty reflog message (see snapshot.rs).
  const reason = `gitwand: restore snapshot ${id}`;
  if (target.headRef) {
    const full = `refs/heads/${target.headRef}`;
    g(["update-ref", "-m", reason, full, target.headSha]);
    g(["symbolic-ref", "-m", reason, "HEAD", full]);
  } else {
    g(["update-ref", "-m", reason, "--no-deref", "HEAD", target.headSha]);
  }

  applySnapshotState(cwd, target, removal);
  return redo;
}

/** Kind of the snapshots taken before each agent turn (v4 restore points). */
const AGENT_TURN_KIND = "agent-turn";
/** Default number of `agent-turn` snapshots kept per worktree. */
const DEFAULT_TURNS_PER_WORKTREE = 50;
/** Commit subjects returned by `compareSnapshot`. */
const COMPARE_MAX_COMMITS = 20;

/** Mirror of `worktree_key`: a trailing separator does not make another worktree. */
function snapshotWorktreeKey(path) {
  const trimmed = String(path).replace(/[/\\]+$/, "");
  return trimmed === "" ? String(path) : trimmed;
}

/** The worktree key of a snapshot, null when it records no worktree. */
function snapshotMetaWorktreeKey(meta) {
  return meta.worktree ? snapshotWorktreeKey(meta.worktree.path) : null;
}

function pruneSnapshots(cwd, maxAgeDays, maxCount, maxTurnsPerWorktree = DEFAULT_TURNS_PER_WORKTREE) {
  // Mirrors the Rust guard: a 0-day / 0-count retention means "delete every
  // snapshot", which is never intended and is refused at the last layer.
  if (!(maxAgeDays >= 1) || !(maxCount >= 1) || !(maxTurnsPerWorktree >= 1)) {
    throw new Error(
      `refusing a retention that would delete every snapshot (max_age_days=${maxAgeDays}, max_count=${maxCount}, max_turns_per_worktree=${maxTurnsPerWorktree})`,
    );
  }
  const all = listSnapshots(cwd); // newest first
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  // `maxCount` counts every kind but `agent-turn`; agent turns are capped per
  // worktree instead. The age limit applies to all (prune_snapshots_inner).
  let deleted = 0;
  let others = 0;
  const turnsPerWorktree = new Map();
  for (const snap of all) {
    let tooMany;
    if (snap.kind === AGENT_TURN_KIND) {
      const key = snapshotMetaWorktreeKey(snap) ?? "";
      const seen = (turnsPerWorktree.get(key) ?? 0) + 1;
      turnsPerWorktree.set(key, seen);
      tooMany = seen > maxTurnsPerWorktree;
    } else {
      others += 1;
      tooMany = others > maxCount;
    }
    const tooOld = snap.timestampMs < cutoff;
    if (!tooMany && !tooOld) continue;
    execFileSync(GIT, ["update-ref", "-d", `refs/gitwand/snapshots/${snap.id}`], { cwd });
    deleted += 1;
  }
  return deleted;
}

/**
 * Mirror of `same_state`: whether `prev` recorded exactly `state`. Any read
 * that fails counts as a difference, a new snapshot being the safe answer.
 */
function snapshotSameState(cwd, prev, state) {
  // headRef counts: a branch change alone must not reuse the old snapshot.
  if (
    prev.headSha !== state.headSha ||
    (prev.headRef ?? null) !== state.headRef ||
    (prev.mergeHead ?? null) !== state.mergeHead
  ) {
    return false;
  }
  const rev = (spec) => {
    try {
      return execFileSync(GIT, ["rev-parse", spec], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  return (
    rev(`${prev.commit}^{tree}`) === state.worktreeTree &&
    rev(`${prev.commit}^2:index-info`) === state.infoBlob &&
    // A change of flags alone is a new state too.
    rev(`${prev.commit}^2:index-flags`) === (state.flagsBlob ?? null)
  );
}

/** Mirror of `cap_turns_of_worktree`: delete that worktree's turns beyond the `max` newest. */
function capTurnsOfWorktree(cwd, key, max) {
  let deleted = 0;
  const turns = listSnapshots(cwd).filter((s) => s.kind === AGENT_TURN_KIND && snapshotMetaWorktreeKey(s) === key);
  for (const snap of turns.slice(max)) {
    execFileSync(GIT, ["update-ref", "-d", `refs/gitwand/snapshots/${snap.id}`], { cwd });
    deleted += 1;
  }
  return deleted;
}

/**
 * Mirror of `capture_agent_turn_inner` (v4 restore points): snapshot `cwd`
 * before an agent turn, or return the latest turn of the same worktree with
 * `reused: true` when nothing changed since. After a new capture, that
 * worktree's turns beyond the 50 newest are deleted. null without HEAD.
 */
function captureAgentTurn(cwd, worktree, session, label) {
  const state = snapshotCaptureState(cwd);
  if (!state) return null;
  // Field order of the Rust structs, so the commit message matches.
  const wt = { path: String(worktree.path), branch: worktree.branch ?? null, name: String(worktree.name) };
  const sess = {
    key: String(session.key),
    ptySession: session.ptySession ?? null,
    agent: String(session.agent),
    startedAtMs: session.startedAtMs,
    turn: session.turn,
  };
  const key = snapshotWorktreeKey(wt.path);

  const latest = listSnapshots(cwd).find((s) => s.kind === AGENT_TURN_KIND && snapshotMetaWorktreeKey(s) === key);
  if (latest && snapshotSameState(cwd, latest, state)) {
    return { meta: latest, reused: true };
  }

  const meta = snapshotWrite(cwd, state, AGENT_TURN_KIND, label, wt, null, sess);
  // The snapshot exists at this point: a failed cap must not report the
  // capture as failed. The next prune (repository open) catches up.
  try {
    capTurnsOfWorktree(cwd, key, DEFAULT_TURNS_PER_WORKTREE);
  } catch (err) {
    console.warn(`[snapshot] capping agent turns of ${key} failed:`, err.message);
  }
  return { meta, reused: false };
}

/** Byte order of the UTF-8 encodings, like Rust's `Vec<String>::sort`. */
function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(a, "utf-8"), Buffer.from(b, "utf-8"));
}

/**
 * Mirror of `compare_snapshot_inner` (v4 restore points): what restoring
 * snapshot `id` would undo. Reads only; the live tree is built in a scratch
 * index.
 */
function compareSnapshot(cwd, id) {
  const target = listSnapshots(cwd).find((s) => s.id === id);
  if (!target) throw new Error(`snapshot ${id} not found`);
  return snapshotCompareAgainst(cwd, target, snapshotLiveState(cwd));
}

/**
 * Mirror of `compare_snapshots_inner`: the list, the live tree, HEAD and the
 * branch read once, then one entry per id in the order given; an unknown id
 * is an entry with `error`, not a failure of the whole batch.
 */
function compareSnapshots(cwd, ids) {
  const all = listSnapshots(cwd);
  const live = snapshotLiveState(cwd);
  return ids.map((id) => {
    try {
      const target = all.find((s) => s.id === id);
      if (!target) throw new Error(`snapshot ${id} not found`);
      return { id, compare: snapshotCompareAgainst(cwd, target, live), error: null };
    } catch (err) {
      // Rust's text: `snapshotCompareAgainst` throws `run`'s format.
      return { id, compare: null, error: err.message };
    }
  });
}

/** Mirror of `LiveState::read`: what a compare reads from the live repository. */
function snapshotLiveState(cwd) {
  const tree = snapshotLiveTree(cwd, snapshotGitDir(cwd));
  // An unborn HEAD (orphan branch) has no commit to leave: the files are
  // still worth listing, the commit side is empty.
  let headBorn = false;
  try {
    headBorn = execFileSync(GIT, ["rev-parse", "--verify", "--quiet", "HEAD"], {
      cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"],
    }).trim() !== "";
  } catch { /* unborn */ }
  let branch = null;
  try {
    branch = execFileSync(GIT, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch { /* detached */ }
  return { tree, headBorn, branch };
}

/**
 * The text of a failed git command as snapshot.rs's `run` gives it:
 * `git ["a", "b"] failed: <stderr, trimmed>` (Rust's `{:?}` of the args).
 */
function snapshotGitError(args, err) {
  const debugArgs = `[${args.map((a) => JSON.stringify(a)).join(", ")}]`;
  return new Error(`git ${debugArgs} failed: ${String(err.stderr ?? err.message ?? "").trim()}`);
}

/** Mirror of `compare_against`: snapshot `target` against the live state. */
function snapshotCompareAgainst(cwd, target, live) {
  const g = (args) => {
    try {
      return execFileSync(GIT, args, { cwd, encoding: "utf-8", maxBuffer: Infinity, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      throw snapshotGitError(args, err);
    }
  };
  const raw = g(["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", `${target.commit}^{tree}`, live.tree]);
  const files = [...new Set(raw.split("\0").filter((p) => p !== ""))].sort(compareUtf8);

  let commits = [];
  let commitCount = 0;
  if (live.headBorn) {
    const notSnapHead = `^${target.headSha}`;
    const count = g(["rev-list", "--count", "HEAD", notSnapHead]).trim();
    if (!/^\d+$/.test(count)) throw new Error(`bad rev-list count: ${count}`);
    commitCount = Number.parseInt(count, 10);
    const log = g(["log", `-${COMPARE_MAX_COMMITS}`, "--format=%H%x1f%s", "HEAD", notSnapHead]).trim();
    commits = log
      .split("\n")
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.includes("\x1f"))
      .map((line) => {
        const at = line.indexOf("\x1f");
        return { sha: line.slice(0, at), subject: line.slice(at + 1) };
      });
  }

  const to = target.headRef ?? null;
  const branchChange = live.branch !== to ? { from: live.branch, to } : null;

  return { files, fileCount: files.length, commits, commitCount, branchChange };
}

/**
 * Paths named when `reset --keep` refused, or null when the failure is
 * something else. Mirrors `reset_keep_blocked_files` in commands/ops.rs.
 */
function resetKeepBlockedFiles(stderr) {
  const files = [];
  let blocked = false;
  let inList = false;
  for (const line of stderr.split("\n")) {
    const m = /^error: Entry '(.*)' /.exec(line);
    if (m) { blocked = true; inList = false; files.push(m[1]); continue; }
    if (
      line.startsWith("error: Your local changes to the following files would be overwritten") ||
      line.startsWith("error: The following untracked working tree files would be overwritten")
    ) { blocked = true; inList = true; continue; }
    if (inList) {
      if (line.startsWith("\t")) files.push(line.slice(1));
      else inList = false;
    }
  }
  return blocked ? files : null;
}

/**
 * Mirror of `snapshot_before` in `src-tauri/src/commands/ops.rs`: capture a
 * restorable point before a destructive route runs. Best-effort, so a
 * snapshot failure never blocks the operation the user asked for. Only an
 * explicit `false` opts out; `undefined` means "no opinion" and snapshots.
 */
function snapshotBefore(cwd, enabled, kind, label) {
  if (enabled === false) return null;
  try {
    return createSnapshot(cwd, kind, label);
  } catch (err) {
    console.warn(`[snapshots] failed to snapshot before ${kind}:`, err.message);
    return null;
  }
}

/**
 * Why a spawned CLI failed, in the words of whatever actually failed.
 *
 * `spawnSync` reports a failure to START the process on `result.error`
 * (status is null, stderr undefined), which the auto-merge routes used to
 * drop on the floor in favour of a generic "<cmd> failed". That hid the one
 * case CI actually hits, a CLI that is not installed at all, and made the
 * dev-server disagree with the Rust backend, which does surface its io error.
 * Parity here is not cosmetic: `tests/parity/auto-merge-refusal.test.mjs`
 * compares the CLASS of failure across the two backends.
 */
function spawnFailureDetail(result, generic) {
  if (result.error) return String(result.error.message || result.error);
  return (result.stderr || result.stdout || "").trim() || generic;
}

/** Shared handler of the two `.gitwand/<dir>` listing routes: same checks, same responses. */
function serveRunDirListing(req, res, url, lister) {
  try {
    const cwd = repoRegistry.requireOpened(url.searchParams.get("taskPath")).path;
    if (!devIsLinkedWorktree(cwd)) throw new Error(OWN_WORKTREE_SENTENCE);
    return jsonResponse(req, res, lister(cwd, { safeRepoPath, mainWorktreeRoot }));
  } catch (e) {
    return jsonResponse(req, res, { error: e.message }, 400);
  }
}

function jsonResponse(req, res, data, status = 200) {
  res.writeHead(status, corsHeaders(req));
  res.end(JSON.stringify(data));
}

/**
 * One route of the repository registry: answers what `handler` returns, or
 * its error.
 */
async function serveRegistry(req, res, handler) {
  try {
    const body = req.method === "POST" ? await readBody(req) : {};
    return jsonResponse(req, res, handler(body));
  } catch (e) {
    return jsonResponse(req, res, { error: e.message }, 400);
  }
}

/** What `rawBody` and `readBody` gave: a stream is read once, by the gate first. */
const rawBodies = new WeakMap();
const parsedBodies = new WeakMap();

/** The whole body as one Buffer, decoded once: a chunk may cut a character. */
function rawBody(req) {
  if (!rawBodies.has(req)) {
    rawBodies.set(req, new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    }));
  }
  return rawBodies.get(req);
}

/** The JSON body, `{}` when empty: the same object at each call. */
function readBody(req) {
  if (!parsedBodies.has(req)) {
    parsedBodies.set(req, rawBody(req).then((raw) => (raw.length ? JSON.parse(raw.toString("utf8")) : {})));
  }
  return parsedBodies.get(req);
}

// ─── Gitea / Forgejo dev-server helpers ────────────────────────────────────
//
// The functions below deliberately duplicate the response mapping owned by
// `commands/gitea.rs` (`map_pr`, `map_pr_detail`, `map_status`, `map_comment`,
// `map_issue`) and the paging helpers next to them (`gitea_page_all`,
// `select_window`, `needs_another_page`, `GITEA_PAGE_SIZE`,
// `GITEA_LIST_CEILING`), so this dev-server path returns the same mapped
// shape the Rust commands return, not the raw Gitea API payload. This is a
// duplicate on purpose (see the route block below) and must move with the
// Rust one whenever it changes.

const GITEA_PAGE_SIZE = 50;
const GITEA_LIST_CEILING = 300;

/** Gitea states: `open`, `closed`, `all`. Anything else reads as `open`. */
function giteaState(state) {
  const s = (state || "open").toLowerCase();
  if (s === "closed" || s === "merged") return "closed";
  if (s === "all") return "all";
  return "open";
}

/** Whether a paging loop should fetch one more page. An empty page is the
 *  only reliable end-of-results signal: a short but non-empty page means a
 *  lowered server `MAX_RESPONSE_ITEMS`, not the end. */
function giteaNeedsAnotherPage(collected, want, lastPageLen) {
  if (lastPageLen === 0) return false;
  return collected < want;
}

/** Slice a client-side accumulated result set down to the caller's window. */
function giteaSelectWindow(items, offset, perPage) {
  if (perPage <= 0) return [];
  const off = Math.max(offset, 0);
  return items.slice(off, off + perPage);
}

/** Page through a Gitea list endpoint in fixed `GITEA_PAGE_SIZE` steps,
 *  accumulating up to `want` items. `urlForPage` builds the request URL for
 *  a given 1-based page number. */
/** Mirrors `item_key` in commands/gitea.rs: an item's `id` when it has one,
 *  the whole value otherwise (branches carry `name`, not `id`). */
function giteaItemKey(v) {
  return v && v.id !== undefined && v.id !== null ? `id:${JSON.stringify(v.id)}` : JSON.stringify(v);
}

async function giteaPageAll(urlForPage, headers, want) {
  const collected = [];
  const seen = new Set();
  let page = 1;
  for (;;) {
    const r = await fetch(urlForPage(page), { headers });
    if (!r.ok) throw new Error(`Gitea API error: HTTP ${r.status}`);
    const arr = await r.json();
    const pageItems = Array.isArray(arr) ? arr : [];
    // Count only what this page ADDS. An empty page is not the only end of a
    // collection: `/issues/{index}/comments` ignores the `page` parameter and
    // serves the same items forever (Gitea 1.27.3, verified against a live
    // server), so stopping only on an empty page spins to the ceiling and
    // returns the same comment hundreds of times. Mirrors `gitea_page_all`.
    let added = 0;
    for (const item of pageItems) {
      const key = giteaItemKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        collected.push(item);
        added += 1;
      }
    }
    if (added === 0 || !giteaNeedsAnotherPage(collected.length, want, pageItems.length)) break;
    page += 1;
  }
  return collected;
}

/** `head.ref` / `base.ref`-style lookup. */
function giteaRef(v, side, leaf) {
  return v?.[side]?.[leaf] ?? "";
}

function giteaLogin(v, key) {
  return v?.[key]?.login ?? "";
}

/** Collect `login` from an array of users, or `name` from an array of labels. */
function giteaNames(v, key, field) {
  return (v?.[key] ?? []).map((e) => e?.[field]).filter(Boolean);
}

/** Gitea's `mergeable` is a boolean; the shared contract is a string, with
 *  "" for unknown so the UI never disables merge on a missing field. */
function giteaMergeableStr(v) {
  if (v?.mergeable === true) return "MERGEABLE";
  if (v?.mergeable === false) return "CONFLICTING";
  return "";
}

/** Mirrors `map_pr`. */
function giteaMapPr(v) {
  return {
    // `number` is the per-repo index. `id` is a global database id and
    // addressing a PR by it hits the wrong resource.
    number: v.number ?? 0,
    title: v.title ?? "",
    state: v.state ?? "",
    author: giteaLogin(v, "user"),
    branch: giteaRef(v, "head", "ref"),
    base: giteaRef(v, "base", "ref"),
    draft: v.draft ?? false,
    created_at: v.created_at ?? "",
    updated_at: v.updated_at ?? "",
    url: v.html_url ?? "",
    additions: v.additions ?? 0,
    deletions: v.deletions ?? 0,
    labels: giteaNames(v, "labels", "name"),
    assignees: giteaNames(v, "assignees", "login"),
    review_requested: giteaNames(v, "requested_reviewers", "login"),
    review_decision: "",
    merge_state_status: "",
    checks_rollup: "",
    autoMerge: { armed: false, available: false, reason: null },
    comment_count: v.comments ?? 0,
  };
}

/** Mirrors `map_pr_detail`. */
function giteaMapPrDetail(v) {
  return {
    number: v.number ?? 0,
    title: v.title ?? "",
    body: v.body ?? "",
    state: v.state ?? "",
    author: giteaLogin(v, "user"),
    branch: giteaRef(v, "head", "ref"),
    base: giteaRef(v, "base", "ref"),
    draft: v.draft ?? false,
    created_at: v.created_at ?? "",
    updated_at: v.updated_at ?? "",
    merged_at: v.merged_at ?? "",
    url: v.html_url ?? "",
    additions: v.additions ?? 0,
    deletions: v.deletions ?? 0,
    changed_files: v.changed_files ?? 0,
    comments: v.comments ?? 0,
    review_comments: 0,
    labels: giteaNames(v, "labels", "name"),
    reviewers: giteaNames(v, "requested_reviewers", "login"),
    mergeable: giteaMergeableStr(v),
    checks_status: "",
    // Gitea exposes no cheap per-viewer merge permission here. `null` means
    // unknown, which the UI must read as "allowed, gate on errors".
    can_merge: null,
    head_sha: giteaRef(v, "head", "sha"),
    autoMerge: { armed: false, available: false, reason: null },
    // Gitea does support `merge_when_checks_succeed`, but wiring it is a
    // follow-up. Report it unsupported and say what still works.
    autoMergeSupport: {
      supported: false,
      reason: "GitWand does not queue auto-merge on Gitea yet. Merging immediately still works.",
    },
  };
}

/** Mirrors `map_status`. */
function giteaMapStatus(v) {
  return (v?.statuses ?? []).map((s) => ({
    name: s.context ?? "",
    state: s.status ?? "",
    conclusion: s.status ?? "",
    details_url: s.target_url ?? "",
    commit_sha: v?.sha ?? "",
  }));
}

/** Mirrors `map_comment`. Gitea's issue-comment endpoint carries no diff
 *  anchor, so `path` is empty and `line` is null: the PR panel reads that
 *  as "conversation comment" and keeps inline-comment affordances hidden. */
function giteaMapComment(v) {
  return {
    id: v.id ?? 0,
    body: v.body ?? "",
    author: giteaLogin(v, "user"),
    created_at: v.created_at ?? "",
    updated_at: v.updated_at ?? "",
    path: "",
    line: null,
    original_line: null,
    side: "RIGHT",
    start_line: null,
    start_side: null,
    in_reply_to_id: null,
    diff_hunk: "",
    url: v.html_url ?? "",
  };
}

/** Mirrors `map_issue`. Unlike the PR shapes above, the Rust `Issue` struct
 *  serializes camelCase (`#[serde(rename_all = "camelCase")]`). */
function giteaMapIssue(v) {
  return {
    number: v.number ?? 0,
    title: v.title ?? "",
    state: v.state ?? "",
    author: giteaLogin(v, "user"),
    assignees: giteaNames(v, "assignees", "login"),
    labels: giteaNames(v, "labels", "name"),
    url: v.html_url ?? "",
    createdAt: v.created_at ?? "",
    updatedAt: v.updated_at ?? "",
    milestone: v.milestone?.title ?? "",
  };
}

/** Mirrors the Rust `normalize_base_url` in `commands/gitea.rs`: strips a
 *  trailing slash and a trailing `/api/v1`, both pasted surprisingly often.
 *  Used to normalize `GITWAND_GITEA_BASE` the same way the packaged app
 *  normalizes the account's stored base URL. */
function normalizeGiteaBase(raw) {
  const trimmed = raw.trim();
  // Same scheme injection as the Rust side. Without it, GITWAND_GITEA_BASE
  // set to a bare `localhost:3000` produces a relative string that `fetch`
  // rejects, where the Rust command would have read it as https. The point of
  // this function is to agree with `normalize_base_url`, so it agrees here
  // too, including on preferring https for a scheme-less value.
  const withScheme =
    trimmed.startsWith("http://") || trimmed.startsWith("https://") ? trimmed : `https://${trimmed}`;
  let out = withScheme.replace(/\/+$/, "");
  if (out.endsWith("/api/v1")) out = out.slice(0, -"/api/v1".length).replace(/\/+$/, "");
  return out;
}

/** Mirrors the Rust `remote_host_port`: keeps an explicit port (self-hosted
 *  Gitea commonly runs on one, e.g. the stock Docker image's `:3000`) rather
 *  than assuming a default. The SCP-like form never carries a port. */
function giteaHostPort(remoteUrl) {
  if (remoteUrl.startsWith("git@")) {
    const host = remoteUrl.slice(4).split(":")[0];
    return host || null;
  }
  const schemeIdx = remoteUrl.indexOf("://");
  if (schemeIdx < 0) return null;
  let rest = remoteUrl.slice(schemeIdx + 3);
  const at = rest.lastIndexOf("@");
  if (at >= 0) rest = rest.slice(at + 1);
  const hostPort = rest.split("/")[0];
  return hostPort || null;
}

/** Mirrors the Rust `parse_remote_owner_repo`. */
function giteaOwnerRepo(remoteUrl) {
  const stripGit = (s) => (s.endsWith(".git") ? s.slice(0, -4) : s);
  if (remoteUrl.startsWith("git@")) {
    const colon = remoteUrl.indexOf(":");
    if (colon >= 0) {
      const clean = stripGit(remoteUrl.slice(colon + 1));
      const slash = clean.indexOf("/");
      if (slash > 0) return { owner: clean.slice(0, slash), repo: clean.slice(slash + 1) };
    }
  }
  const schemeIdx = remoteUrl.indexOf("://");
  if (schemeIdx >= 0) {
    const path = remoteUrl.slice(schemeIdx + 3);
    const slashPos = path.indexOf("/");
    if (slashPos >= 0) {
      const clean = stripGit(path.slice(slashPos + 1));
      const slash2 = clean.indexOf("/");
      if (slash2 > 0) return { owner: clean.slice(0, slash2), repo: clean.slice(slash2 + 1) };
    }
  }
  return null;
}

/**
 * Extract `(host, port)` from a git remote URL.
 * Mirrors the Rust `parse_remote_host_port` helper in `commands/network.rs`.
 * Returns null when the URL is empty, has no parseable host, or uses an
 * unrecognised scheme.
 */
function parseRemoteHostPort(rawUrl) {
  const url = (rawUrl || "").trim();
  if (!url) return null;

  // SCP-style SSH: `git@host:owner/repo[.git]` (no `://`).
  if (!url.includes("://")) {
    const colon = url.indexOf(":");
    if (colon > 0) {
      const userhost = url.slice(0, colon);
      const at = userhost.lastIndexOf("@");
      const host = at >= 0 ? userhost.slice(at + 1) : userhost;
      if (host) return { host, port: 22 };
    }
    return null;
  }

  const [scheme, rest] = url.split("://", 2);
  const defaults = { https: 443, http: 80, ssh: 22, git: 9418 };
  const def = defaults[scheme.toLowerCase()];
  if (!def) return null;

  const authority = rest.split(/[\/?#]/, 1)[0] || "";
  const at = authority.lastIndexOf("@");
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  if (!hostPort) return null;

  // IPv6 literal in brackets: `[::1]:8443`
  if (hostPort.startsWith("[")) {
    const end = hostPort.indexOf("]");
    if (end < 0) return null;
    const host = hostPort.slice(1, end);
    const after = hostPort.slice(end + 1);
    const portStr = after.startsWith(":") ? after.slice(1) : "";
    const port = portStr ? Number(portStr) || def : def;
    return host ? { host, port } : null;
  }

  const lastColon = hostPort.lastIndexOf(":");
  if (lastColon < 0) {
    return hostPort ? { host: hostPort, port: def } : null;
  }
  const host = hostPort.slice(0, lastColon);
  const portStr = hostPort.slice(lastColon + 1);
  const port = Number(portStr) || def;
  return host ? { host, port } : null;
}

/** Try a bounded TCP connect to `host:port`. Resolves true on success. */
function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolveProbe) => {
    const sock = new Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolveProbe(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    try {
      sock.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

// ── Monorepo detection helpers (mirrors Rust find_workspace_packages) ────────

/**
 * `file`, a path in the opened folder, when it exists and the file commands
 * would show it; else null. Mirrors `shown_file` (git/parse.rs): it is what
 * hides the untracked files of a home-level repository, whose folders are
 * only kept inside the repository below.
 */
function shownFile(dir, file) {
  try {
    // First, without git: most folders have no such file.
    if (!existsSync(pathInCommits(dir, file, { safeRepoPath }))) return null;
    return openedFile(dir, file, { safeRepoPath, git: GIT });
  } catch {
    return null;
  }
}

/**
 * Extract npm/yarn workspace glob patterns from package.json content and
 * expand them to MonorepoPackage entries. Mirrors `find_npm_workspace_packages`
 * and `extract_npm_workspace_globs` in `src/git/parse.rs`.
 */
function extractNpmWorkspacePackages(dir, pkgContent) {
  const cwdResolved = dir.path;
  let globs = [];
  try {
    const pkg = JSON.parse(pkgContent);
    if (Array.isArray(pkg.workspaces)) {
      globs = pkg.workspaces;
    } else if (pkg.workspaces && Array.isArray(pkg.workspaces.packages)) {
      globs = pkg.workspaces.packages;
    }
  } catch { /* malformed JSON — return empty */ }

  const packages = [];
  for (const pattern of globs) {
    const noTrail = String(pattern).replace(/\/\*\*?$/, "").replace(/\*$/, "");
    const baseAbs = join(cwdResolved, noTrail);
    if (!baseAbs.startsWith(cwdResolved + sep) && baseAbs !== cwdResolved) continue;
    try {
      const entries = readdirSync(baseAbs, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const pkgJsonAbs = shownFile(dir, join(baseAbs, e.name, "package.json"));
        if (!pkgJsonAbs) continue;
        let name = e.name, version = "";
        try {
          const meta = JSON.parse(readFileSync(pkgJsonAbs, "utf-8"));
          if (meta.name) name = meta.name;
          if (meta.version) version = meta.version;
        } catch { /* ignore — use defaults */ }
        const relPath = `${noTrail}/${e.name}`;
        packages.push({ name, path: relPath, version });
      }
    } catch { /* dir missing */ }
  }
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return packages;
}

/**
 * Parse Cargo.toml `[workspace] members` globs and read each member's
 * Cargo.toml for name/version. Mirrors `find_cargo_packages` in parse.rs.
 */
function findCargoPackages(dir, tomlContent) {
  const cwdResolved = dir.path;
  const members = parseTomlStringArray(tomlContent, "members");
  const exclude = parseTomlStringArray(tomlContent, "exclude");
  const packages = [];

  for (const pattern of members) {
    const dirs = expandCargoGlob(cwdResolved, pattern);
    for (const dirRel of dirs) {
      if (exclude.includes(dirRel)) continue;
      const absDir = join(cwdResolved, dirRel);
      if (!absDir.startsWith(cwdResolved + sep) && absDir !== cwdResolved) continue;
      const memberToml = shownFile(dir, join(absDir, "Cargo.toml"));
      if (!memberToml) continue;
      let name = basename(dirRel), version = "";
      try {
        const content = readFileSync(memberToml, "utf-8");
        const n = parseTomlScalar(content, "name");
        const v = parseTomlScalar(content, "version");
        if (n) name = n;
        if (v) version = v;
      } catch { /* ignore */ }
      packages.push({ name, path: dirRel, version });
    }
  }
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return packages;
}

/** Expand a single Cargo glob like `crates/*` to relative dir paths. */
function expandCargoGlob(cwdResolved, pattern) {
  if (pattern.includes("*")) {
    const base = pattern.replace(/\/\*.*$/, "").replace(/\*.*$/, "");
    const baseAbs = join(cwdResolved, base);
    if (!baseAbs.startsWith(cwdResolved + sep) && baseAbs !== cwdResolved) return [];
    const results = [];
    try {
      const entries = readdirSync(baseAbs, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory()) {
          results.push(base ? `${base}/${e.name}` : e.name);
        }
      }
    } catch { /* ignore */ }
    return results;
  }
  // Literal path
  const abs = join(cwdResolved, pattern);
  if (!abs.startsWith(cwdResolved + sep) && abs !== cwdResolved) return [];
  try { return statSync(abs).isDirectory() ? [pattern] : []; } catch { return []; }
}

/** Parse a `key = "value"` scalar from TOML content. */
function parseTomlScalar(content, key) {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 0) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    if (k !== key) continue;
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
    if (val) return val;
  }
  return null;
}

/**
 * Parse a TOML `key = [ ... ]` (possibly multi-line) array.
 * Mirrors `parse_toml_string_array` in parse.rs.
 */
function parseTomlStringArray(content, key) {
  const needle = `${key} `;
  const needle2 = `${key}=`;
  let startIdx = -1;
  let offset = 0;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (
      (trimmed.startsWith(needle) || trimmed.startsWith(needle2) || trimmed === key) &&
      trimmed.includes("=")
    ) {
      startIdx = offset;
      break;
    }
    offset += line.length + 1;
  }
  if (startIdx < 0) return [];
  const rest = content.slice(startIdx);
  const afterEq = rest.slice(rest.indexOf("=") + 1).trimStart();
  if (!afterEq.startsWith("[")) return [];

  let depth = 0, buf = "", found = false;
  for (const ch of afterEq) {
    if (ch === "[") {
      depth++;
      if (depth === 1) continue;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) { found = true; break; }
    }
    if (depth > 0) buf += ch;
  }
  if (!found) return [];

  // Strip comments, split on commas
  const clean = buf.split("\n").map((l) => {
    const t = l.trim();
    if (t.startsWith("#")) return "";
    const ci = t.indexOf("#");
    return ci >= 0 ? t.slice(0, ci) : t;
  }).join(" ");

  return clean.split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
}

/**
 * Parse go.work `use (...)` and `use ./x` directives.
 * Mirrors `find_go_packages` in parse.rs.
 */
function findGoPackages(cwdResolved, goWorkContent) {
  const packages = [];
  let inUseBlock = false;

  for (const line of goWorkContent.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "use (" || trimmed.startsWith("use (")) {
      inUseBlock = true;
      continue;
    }
    if (inUseBlock) {
      if (trimmed === ")") { inUseBlock = false; continue; }
      if (trimmed && !trimmed.startsWith("//")) {
        const pkg = goWorkDirToPackage(cwdResolved, trimmed);
        if (pkg) packages.push(pkg);
      }
    } else if (trimmed.startsWith("use ")) {
      const dir = trimmed.slice(4).trim();
      if (!dir.startsWith("(")) {
        const pkg = goWorkDirToPackage(cwdResolved, dir);
        if (pkg) packages.push(pkg);
      }
    }
  }
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return packages;
}

function goWorkDirToPackage(cwdResolved, dir) {
  const rel = dir.replace(/^\.\//, "") || ".";
  if (rel === ".") return null;
  const abs = join(cwdResolved, rel);
  if (!abs.startsWith(cwdResolved + sep) && abs !== cwdResolved) return null;
  try { if (!statSync(abs).isDirectory()) return null; } catch { return null; }
  const name = basename(rel);
  return { name, path: rel, version: "" };
}

/**
 * Scan apps/ and libs/ dirs (respecting nx.json workspaceLayout) for
 * subdirs with project.json or package.json. Mirrors `find_nx_packages`.
 */
function findNxPackages(dir, nxJsonContent) {
  const cwdResolved = dir.path;
  let appsDir = "apps", libsDir = "libs";
  try {
    const nxConf = JSON.parse(nxJsonContent);
    if (nxConf.workspaceLayout) {
      if (nxConf.workspaceLayout.appsDir) appsDir = nxConf.workspaceLayout.appsDir;
      if (nxConf.workspaceLayout.libsDir) libsDir = nxConf.workspaceLayout.libsDir;
    }
  } catch { /* use defaults */ }

  const scanDirs = appsDir === libsDir ? [appsDir] : [appsDir, libsDir];
  const packages = [];

  for (const dirName of scanDirs) {
    const dirAbs = join(cwdResolved, dirName);
    if (!dirAbs.startsWith(cwdResolved + sep) && dirAbs !== cwdResolved) continue;
    try {
      const entries = readdirSync(dirAbs, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const subAbs = join(dirAbs, e.name);
        const projectJson = shownFile(dir, join(subAbs, "project.json"));
        const pkgJson = shownFile(dir, join(subAbs, "package.json"));
        if (!projectJson && !pkgJson) continue;

        let name = e.name, version = "";
        if (projectJson) {
          try {
            const pj = JSON.parse(readFileSync(projectJson, "utf-8"));
            if (pj.name) name = pj.name;
          } catch { /* use dirname */ }
        } else {
          try {
            const pkg = JSON.parse(readFileSync(pkgJson, "utf-8"));
            if (pkg.name) name = pkg.name;
            if (pkg.version) version = pkg.version;
          } catch { /* use dirname */ }
        }
        if (pkgJson) {
          try {
            const pkg = JSON.parse(readFileSync(pkgJson, "utf-8"));
            if (pkg.version) version = pkg.version;
          } catch { /* ignore */ }
        }
        const relPath = `${dirName}/${e.name}`;
        packages.push({ name, path: relPath, version });
      }
    } catch { /* dir missing */ }
  }
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return packages;
}

// ────────────────────────────────────────────────────────────────────────────

// Rust cuts a hook request that has not delivered its headers within 2 s; here
// that is the headers timeout (checked every 250 ms), for every route: local
// clients send their headers at once.
const server = createServer({ headersTimeout: AGENT_HOOK_DEADLINE_MS, connectionsCheckingInterval: 250 }, (req, res) => {
  // Wrap the entire async handler so any unhandled rejection sends a 500
  // instead of crashing the server process.
  handleRequest(req, res).catch((err) => {
    console.error("[dev-server] unhandled error in request handler:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  });
});

/** Refuses the `cwd` of a route when nobody opened it: see `devRepoGate.mjs`. */
const repoGate = createRepoGate({ registry: repoRegistry, readBody, json: jsonResponse, sseHeaders: devSseHeaders, beginOwnWrite, writesCommits });

async function handleRequest(req, res) {
  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // The hook endpoint sits outside /api: curl, no Origin, bearer token only.
  if (url.pathname === "/hook") return handleAgentHook(req, res, url);

  // Every other route: a page of another site reads and starts nothing. The
  // image route has its own check: an <img> of the dev page sends no Origin.
  const isImage = url.pathname === "/api/image-proxy";
  if (!isImage && rejectCrossOrigin(req, res)) return;

  try {
    if (!isImage && (await repoGate(req, res, url))) return;

    // GET /api/conflicted-files?cwd=/path/to/repo
    if (url.pathname === "/api/conflicted-files" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);

      const resolvedCwd = resolve(cwd);
      try {
        // `-z` + core.quotePath=false: verbatim paths, named as git status
        // names them ("café.txt", not "caf\303\251.txt"). Same as Rust.
        const stdout = execFileSync(
          GIT,
          ["-c", "core.quotePath=false", "diff", "--name-only", "-z", "--diff-filter=U"],
          { cwd: resolvedCwd, encoding: "utf-8" },
        );
        const files = stdout.split("\0").filter(Boolean);
        return jsonResponse(req, res, { cwd: resolvedCwd, files });
      } catch {
        // No working tree to compare: no conflict, as in Rust.
        return jsonResponse(req, res, { cwd: resolvedCwd, files: [] });
      }
    }

    // GET /api/tree-conflicts?cwd=/path/to/repo  — mirrors Rust collect_tree_conflicts
    if (url.pathname === "/api/tree-conflicts" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      const resolvedCwd = resolve(cwd);
      // `-z` => NUL-terminated records with verbatim paths (mirrors Rust collect_tree_conflicts),
      // so paths with quotes/newlines/non-ASCII parse correctly.
      const out = spawnSync(GIT, ["status", "--porcelain=v2", "-z", "--untracked-files=no"], {
        cwd: resolvedCwd, encoding: "utf-8",
      });
      if (out.status !== 0) return jsonResponse(req, res, { cwd: resolvedCwd, conflicts: [] });
      const conflicts = [];
      for (const record of (out.stdout || "").split("\0")) {
        if (!record.startsWith("u ")) continue;
        const rest = record.slice(2);
        // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
        const parts = rest.split(" ");
        if (parts.length < 10) continue;
        const code = parts[0];
        const m1 = parts[2], m2 = parts[3], m3 = parts[4];
        const path = parts.slice(9).join(" ");
        if (!path) continue;
        const hasBase = m1 !== "000000";
        const hasOurs = m2 !== "000000";
        const hasTheirs = m3 !== "000000";
        const kind = [m2, m3].includes("160000") ? "submodule" : [m2, m3].includes("120000") ? "symlink" : null;
        if (hasOurs && hasTheirs && !kind) continue; // content conflict (UU/AA) — not a tree conflict
        conflicts.push({ path, code, hasBase, hasOurs, hasTheirs, kind });
      }
      return jsonResponse(req, res, { cwd: resolvedCwd, conflicts });
    }

    // POST /api/resolve-tree-conflict {cwd, path, choice}  — mirrors Rust resolve_tree_conflict
    if (url.pathname === "/api/resolve-tree-conflict" && req.method === "POST") {
      const { cwd, path, choice } = await readBody(req);
      if (!cwd || !path) return jsonResponse(req, res, { error: "Missing cwd or path" }, 400);
      const resolvedCwd = resolve(cwd);
      // Traversal guard (mirrors Rust apply_tree_resolution); git still gets the relative path.
      try { safeRepoEntry(resolvedCwd, path); }
      catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
      const run = (args) => {
        const r = spawnSync(GIT, args, { cwd: resolvedCwd, encoding: "utf-8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || ""}`);
      };
      // The commit a side of a conflicted submodule records (mirrors Rust submodule_side).
      const submoduleSide = (stage) => {
        const r = spawnSync(GIT, ["--literal-pathspecs", "ls-files", "-u", "-z", "--", path], { cwd: resolvedCwd, encoding: "utf-8" });
        for (const entry of (r.stdout || "").split("\0")) {
          const [meta, name] = entry.split("\t");
          const [mode, sha, n] = meta.split(" ");
          if (name === path && mode === "160000" && n === stage) return sha;
        }
        return null;
      };
      try {
        const sha = choice === "ours" ? submoduleSide("2") : choice === "theirs" ? submoduleSide("3") : null;
        if (sha) run(["update-index", "--add", "--cacheinfo", `160000,${sha},${path}`]);
        else if (choice === "ours") { run(["--literal-pathspecs", "checkout", "--ours", "--", path]); run(["--literal-pathspecs", "add", "--", path]); }
        else if (choice === "theirs") { run(["--literal-pathspecs", "checkout", "--theirs", "--", path]); run(["--literal-pathspecs", "add", "--", path]); }
        else if (choice === "delete") { run(["--literal-pathspecs", "rm", "-f", "--", path]); }
        else return jsonResponse(req, res, { error: `unknown choice: ${choice}` }, 400);
      } catch (e) {
        return jsonResponse(req, res, { error: String(e.message || e) }, 500);
      }
      return jsonResponse(req, res, { ok: true });
    }

    // POST /api/leftover-conflict-markers {cwd, paths}  — mirrors Rust leftover_conflict_markers
    if (url.pathname === "/api/leftover-conflict-markers" && req.method === "POST") {
      const { cwd, paths } = await readBody(req);
      if (!cwd || !Array.isArray(paths)) return jsonResponse(req, res, { error: "Missing cwd or paths" }, 400);
      try {
        const top = await combinedToplevel(resolve(cwd));
        const folder = repoRegistry.requireOpened(top);
        return jsonResponse(req, res, leftoverConflictMarkers(top, paths, {
          git: GIT,
          check: (path) => safeRepoEntry(top, path),
          fileOf: (path) => openedFile(folder, path, { safeRepoPath, git: GIT }),
        }));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/reconstruct-conflict {cwd, path}  — mirrors Rust reconstruct_conflict
    if (url.pathname === "/api/reconstruct-conflict" && req.method === "POST") {
      const { cwd, path } = await readBody(req);
      if (!cwd || !path) return jsonResponse(req, res, { error: "Missing cwd or path" }, 400);
      const resolvedCwd = resolve(cwd);
      // Traversal guard (mirrors Rust reconstruct_conflict_impl); git still gets the relative path.
      try { safeRepoPath(resolvedCwd, path); }
      catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
      const blob = (stage) => {
        const r = spawnSync(GIT, ["show", `:${stage}:${path}`], { cwd: resolvedCwd, encoding: "buffer" });
        return r.status === 0 ? r.stdout : Buffer.alloc(0);
      };
      const base = blob(1), ours = blob(2), theirs = blob(3);
      if (ours.length === 0 && theirs.length === 0) {
        return jsonResponse(req, res, { error: `no index stages for ${path}` }, 404);
      }
      const dir = mkdtempSync(join(tmpdir(), "gitwand-recon-"));
      let content = "";
      try {
        const oursP = join(dir, "ours"), baseP = join(dir, "base"), theirsP = join(dir, "theirs");
        writeFileSync(oursP, ours); writeFileSync(baseP, base); writeFileSync(theirsP, theirs);
        const r = spawnSync(GIT, ["merge-file", "-p", "--diff3", "-L", "ours", "-L", "base", "-L", "theirs", oursP, baseP, theirsP], { cwd: resolvedCwd, encoding: "buffer" });
        if (r.status === 255) return jsonResponse(req, res, { error: `git merge-file error: ${r.stderr || ""}` }, 500);
        // Strict, like `/api/read-file`: this text gets resolved and written back.
        try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(r.stdout); }
        catch { return jsonResponse(req, res, { error: `${path} is not valid UTF-8` }, 400); }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      let wt = Buffer.alloc(0);
      try { wt = readFileSync(safeRepoPath(resolvedCwd, path)); } catch { /* absent */ }
      const wtMatchesSide = (ours.length > 0 && Buffer.compare(wt, ours) === 0) ||
                            (theirs.length > 0 && Buffer.compare(wt, theirs) === 0);
      const attr = spawnSync(GIT, ["check-attr", "-z", "binary", "--", path], { cwd: resolvedCwd, encoding: "utf-8" });
      const declaredBinary = attr.status === 0 && attr.stdout.split("\0")[2] === "set";
      return jsonResponse(req, res, { content, wtMatchesSide, declaredBinary });
    }

    // POST /api/preview-merge  { cwd, sourceBranch }  → FileMergePreview[]
    if (url.pathname === "/api/preview-merge" && req.method === "POST") {
      const { cwd, sourceBranch } = await readBody(req);
      if (!cwd || !sourceBranch) return jsonResponse(req, res, { error: "Missing cwd or sourceBranch" }, 400);
      if (refusedRef(req, res, sourceBranch)) return;
      const resolvedCwd = resolve(cwd);
      // A git that cannot start (missing cwd) is a refused merge-base (400), as
      // spawnSync's null status was.
      const mb = await gitSpawnInput(["merge-base", "HEAD", sourceBranch], resolvedCwd).catch(() => ({ code: null, stdout: "", stderr: "" }));
      if (mb.code !== 0) {
        return jsonResponse(req, res, { error: `Cannot find merge-base: ${mb.stderr || ""}` }, 400);
      }
      const base = (mb.stdout || "").trim();
      try {
        return jsonResponse(req, res, await devBuild3WayPreview(resolvedCwd, base, "HEAD", sourceBranch));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/preview-rebase  { cwd, onto }  → FileMergePreview[]
    if (url.pathname === "/api/preview-rebase" && req.method === "POST") {
      const { cwd, onto } = await readBody(req);
      if (!cwd || !onto) return jsonResponse(req, res, { error: "Missing cwd or onto" }, 400);
      if (refusedRef(req, res, onto)) return;
      const resolvedCwd = resolve(cwd);
      try {
        const ontoSha = await devRevParseVerify(resolvedCwd, onto);
        const headSha = await devRevParseVerify(resolvedCwd, "HEAD");

        const mb = await gitSpawnInput(["merge-base", headSha, ontoSha], resolvedCwd).catch(() => ({ code: null, stdout: "", stderr: "" }));
        if (mb.code !== 0) {
          return jsonResponse(req, res, {
            error: `Cannot find merge-base between HEAD and ${onto}: ${(mb.stderr || "").trim()}`,
          }, 400);
        }
        const mergeBase = (mb.stdout || "").trim();
        if (!mergeBase) {
          return jsonResponse(req, res, { error: `No common ancestor between HEAD and ${onto}` }, 400);
        }
        return jsonResponse(req, res, await devReplayPreview(resolvedCwd, ontoSha, mergeBase, headSha));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/preview-restack  { cwd, onto, upstream, branch }  → FileMergePreview[]
    // Mirrors `preview_restack` (commands/read.rs): only the layer's own
    // commits, `upstream..branch`, replayed onto `onto`.
    if (url.pathname === "/api/preview-restack" && req.method === "POST") {
      const { cwd, onto, upstream, branch } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const resolvedCwd = resolve(cwd);
      try {
        for (const r of [onto, upstream, branch]) {
          if (typeof r !== "string") throw new Error("Missing onto, upstream or branch");
          if (r.startsWith("-")) throw new Error(`invalid ref: ${r}`);
        }
        const ontoSha = await devRevParseVerify(resolvedCwd, onto);
        const upstreamSha = await devRevParseVerify(resolvedCwd, upstream);
        const tipSha = await devRevParseVerify(resolvedCwd, branch);
        return jsonResponse(req, res, await devReplayPreview(resolvedCwd, ontoSha, upstreamSha, tipSha));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/preview-cherry-pick  { cwd, commit }  → FileMergePreview[]
    if (url.pathname === "/api/preview-cherry-pick" && req.method === "POST") {
      const { cwd, commit } = await readBody(req);
      if (!cwd || !commit) return jsonResponse(req, res, { error: "Missing cwd or commit" }, 400);
      if (refusedRef(req, res, commit)) return;
      const resolvedCwd = resolve(cwd);
      try {
        const commitSha = await devRevParseVerify(resolvedCwd, commit);
        await devRevParseVerify(resolvedCwd, "HEAD");
        let parent;
        try {
          parent = await devRevParseVerify(resolvedCwd, `${commitSha}^`);
        } catch {
          return jsonResponse(req, res, {
            error: `Cannot preview cherry-pick of root commit ${commit} (no parent to diff against)`,
          }, 400);
        }
        return jsonResponse(req, res, await devBuild3WayPreview(resolvedCwd, parent, "HEAD", commitSha));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/read-file  { cwd, path }
    if (url.pathname === "/api/read-file" && req.method === "POST") {
      const { cwd, path } = await readBody(req);
      const fullPath = openedFileOf(req, res, cwd, path);
      if (fullPath === null) return;
      // Read bytes and decode strictly, mirroring the Rust `read_file`, which is
      // `std::fs::read_to_string` and rejects anything that is not valid UTF-8.
      // `readFileSync(..., "utf-8")` instead substitutes U+FFFD and succeeds, and
      // that divergence is not cosmetic: a non-UTF-8 conflicted file made every
      // conflict in a repo unresolvable in the packaged app while loading fine
      // under `pnpm dev:web`, so manual QA could not reproduce it (issue #188).
      // The error string matches Rust's `format!("Failed to read {}: {}", …)`
      // so both backends fail identically, not just succeed identically.
      let content;
      try {
        const bytes = readFileSync(fullPath);
        content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch (e) {
        const reason = e instanceof TypeError
          ? "stream did not contain valid UTF-8"
          : e.message;
        return jsonResponse(req, res, { error: `Failed to read ${path}: ${reason}` }, 400);
      }
      return jsonResponse(req, res, { path, content });
    }

    // POST /api/write-file  { cwd, path, content }
    if (url.pathname === "/api/write-file" && req.method === "POST") {
      const { cwd, path, content, noFollow } = await readBody(req);
      const fullPath = openedFileToWrite(req, res, cwd, path);
      if (fullPath === null) return;
      if (noFollow && crossesSymlink(resolve(cwd), path)) {
        return jsonResponse(req, res, { error: `refusing to write through a symlink: ${path}` }, 400);
      }
      try { writeFileSync(fullPath, content, "utf-8"); }
      catch (e) { return jsonResponse(req, res, { error: `Failed to write ${path}: ${e.message}` }, 500); }
      return jsonResponse(req, res, { ok: true });
    }

    // POST /api/read-file-at-revision  { cwd, rev, path }
    //
    // Mirrors the Tauri `read_file_at_revision` command (v1.6.2 image diff).
    // - rev === ""  → read working tree from disk
    // - rev != ""  → git show <rev>:<path> as bytes
    //
    // Response: { bytesBase64, byteLength, mime, absent }.
    if (url.pathname === "/api/read-file-at-revision" && req.method === "POST") {
      const { cwd, rev, path } = await readBody(req);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      if (!path || !path.trim()) return jsonResponse(req, res, { error: "path must not be empty" }, 400);

      const mime = guessMimeFromExt(path);

      if (!rev || !rev.trim()) {
        const fullPath = openedFileOf(req, res, cwd, path);
        if (fullPath === null) return;
        try {
          const bytes = readFileSync(fullPath);
          return jsonResponse(req, res, {
            bytesBase64: bytes.toString("base64"),
            byteLength: bytes.length,
            mime,
            absent: false,
          });
        } catch (e) {
          if (e.code === "ENOENT") {
            return jsonResponse(req, res, { bytesBase64: "", byteLength: 0, mime, absent: true });
          }
          return jsonResponse(req, res, { error: `Failed to read ${path}: ${e.message}` }, 500);
        }
      }

      // git show <rev>:<path> — bytes
      if (orRefuse(req, res, () => checkRevision(rev)) === null) return;
      const spec = `${rev}:${path}`;
      try {
        const bytes = execFileSync(GIT, ["show", "--end-of-options", spec], { cwd: dir.path, stdio: ["ignore", "pipe", "pipe"] });
        return jsonResponse(req, res, {
          bytesBase64: bytes.toString("base64"),
          byteLength: bytes.length,
          mime,
          absent: false,
        });
      } catch (e) {
        const stderr = e.stderr ? e.stderr.toString() : "";
        if (
          stderr.includes("exists on disk, but not in") ||
          stderr.includes("does not exist") ||
          stderr.includes("unknown revision") ||
          stderr.includes("Path ")
        ) {
          return jsonResponse(req, res, { bytesBase64: "", byteLength: 0, mime, absent: true });
        }
        return jsonResponse(req, res, { error: `git show ${spec} failed: ${stderr.trim() || e.message}` }, 500);
      }
    }

    // POST /api/folder-diff  { cwd, refA, refB }
    //
    // Mirrors the Tauri `folder_diff` command (v1.6.3 folder diff).
    // Aggregates file changes from `git diff -z --numstat/--name-status
    // --find-renames` into a recursive folder tree with adds/dels/files_changed
    // propagated up to every ancestor.
    //
    // Ref semantics:
    //   - both empty          → `git diff HEAD`           (working tree vs HEAD)
    //   - refA set, refB empty → `git diff <refA>`          (working tree vs refA)
    //   - both set            → `git diff <refA> <refB>`  (refB relative to refA)
    //
    // Response: single root FolderDiffNode with camelCase keys to match the
    // Tauri struct's `rename_all = "camelCase"` serialization.
    if (url.pathname === "/api/folder-diff" && req.method === "POST") {
      const { cwd, refA, refB } = await readBody(req);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;

      const refs = [];
      const a = (refA || "").trim();
      const b = (refB || "").trim();
      if (!a && !b) refs.push("HEAD");
      else if (!b) refs.push(a);
      else { refs.push(a); refs.push(b); }
      if (orRefuse(req, res, () => refs.map(checkRevision)) === null) return;

      const runDiff = (kind) => {
        const args = ["diff", "-z", kind, "--find-renames", "--end-of-options", ...refs, "--"];
        try {
          return execFileSync(GIT, args, { cwd: dir.path, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
        } catch (e) {
          const stderr = e.stderr ? e.stderr.toString() : e.message;
          throw new Error(`git diff ${kind} failed: ${stderr.trim()}`);
        }
      };

      let nameStatusText, numstatText;
      try {
        nameStatusText = runDiff("--name-status");
        numstatText = runDiff("--numstat");
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 500);
      }

      // Parse `--name-status -z` → list of { newPath, status, oldPath? }
      const parseNameStatus = (s) => {
        const tokens = s.split("\0").filter((t) => t.length > 0);
        const out = [];
        let i = 0;
        while (i < tokens.length) {
          const statusFull = tokens[i];
          const letter = (statusFull.charAt(0) || "M").toUpperCase();
          if (letter === "R" || letter === "C") {
            if (i + 2 < tokens.length) {
              out.push({ newPath: tokens[i + 2], status: letter, oldPath: tokens[i + 1] });
              i += 3;
            } else break;
          } else {
            if (i + 1 < tokens.length) {
              out.push({ newPath: tokens[i + 1], status: letter, oldPath: null });
              i += 2;
            } else break;
          }
        }
        return out;
      };

      // Parse `--numstat -z` → Map<newPath, { additions, deletions, binary }>
      const parseNumstat = (s) => {
        const tokens = s.split("\0");
        const out = new Map();
        let i = 0;
        while (i < tokens.length) {
          const head = tokens[i];
          if (!head) { i += 1; continue; }
          const parts = head.split("\t");
          if (parts.length < 2) { i += 1; continue; }
          const addsStr = parts[0];
          const delsStr = parts[1];
          const binary = addsStr === "-" && delsStr === "-";
          const additions = binary ? 0 : Number.parseInt(addsStr, 10) || 0;
          const deletions = binary ? 0 : Number.parseInt(delsStr, 10) || 0;
          const pathPart = parts.length >= 3 ? parts.slice(2).join("\t") : "";
          if (!pathPart) {
            // Rename header: consume next two non-empty tokens as old/new.
            let j = i + 1;
            const collected = [];
            while (j < tokens.length && collected.length < 2) {
              if (tokens[j]) collected.push(tokens[j]);
              j += 1;
            }
            if (collected.length === 2) {
              out.set(collected[1], { additions, deletions, binary });
              i = j;
            } else break;
          } else {
            out.set(pathPart, { additions, deletions, binary });
            i += 1;
          }
        }
        return out;
      };

      const nameStatus = parseNameStatus(nameStatusText);
      const numstat = parseNumstat(numstatText);

      const makeNode = (path, name, kind) => ({
        path, name, kind,
        status: null, oldPath: null,
        filesChanged: 0, additions: 0, deletions: 0,
        binary: false, children: [],
      });

      const root = makeNode("", "", "folder");

      for (const entry of nameStatus) {
        const stats = numstat.get(entry.newPath) || { additions: 0, deletions: 0, binary: false };
        const segments = entry.newPath.split("/");
        if (segments.length === 0) continue;

        root.filesChanged += 1;
        root.additions += stats.additions;
        root.deletions += stats.deletions;

        let cursor = root;
        for (let idx = 0; idx < segments.length; idx++) {
          const seg = segments[idx];
          const isLast = idx === segments.length - 1;
          const fullPath = segments.slice(0, idx + 1).join("/");
          let child = cursor.children.find((c) => c.name === seg);
          if (!child) {
            child = makeNode(fullPath, seg, isLast ? "file" : "folder");
            cursor.children.push(child);
          }
          child.filesChanged += 1;
          child.additions += stats.additions;
          child.deletions += stats.deletions;
          if (isLast) {
            child.status = entry.status;
            child.oldPath = entry.oldPath;
            child.binary = stats.binary;
            child.filesChanged = 1; // file's own count
          }
          cursor = child;
        }
      }

      // Sort: folders before files, then alphabetical.
      const sortNode = (node) => {
        node.children.sort((a, b) => {
          const af = a.kind === "folder";
          const bf = b.kind === "folder";
          if (af !== bf) return af ? -1 : 1;
          return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        });
        for (const c of node.children) sortNode(c);
      };
      sortNode(root);

      return jsonResponse(req, res, root);
    }

    // POST /api/list-repo-dir  { cwd, dir, includeIgnored }
    //
    // Mirrors the Tauri `list_repo_dir` command (Files view, v3.11.2) through
    // devListRepoDir() above. Response: { entries, truncated }, camelCase like
    // the Rust struct's `rename_all = "camelCase"`.
    if (url.pathname === "/api/list-repo-dir" && req.method === "POST") {
      const { cwd, dir = "", includeIgnored = false } = await readBody(req);
      try {
        const opened = repoRegistry.requireOpened(cwd).path;
        if (inGitFolder(opened)) throw new Error(`inside the git folder: ${opened}`);
        return jsonResponse(req, res, await devListRepoDir(opened, dir, includeIgnored === true));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/reveal-in-file-manager  { cwd, path }
    //
    // Stands in for the Tauri `reveal_in_file_manager` (v3.11.2), which opens
    // the OS file manager: only the packaged app on the user's desktop session
    // can do that. The route validates the path exactly as the Rust command
    // does (opened folder, then existence), so a bad path fails the same way
    // under `pnpm dev:web`, and then it only logs.
    if (url.pathname === "/api/reveal-in-file-manager" && req.method === "POST") {
      const { cwd, path } = await readBody(req);
      const full = openedFileOf(req, res, cwd, path);
      if (full === null) return;
      if (!existsSync(full)) return jsonResponse(req, res, { error: `Path not found: ${path}` }, 400);
      console.info(`[dev] revealInFileManager: ${full}`);
      return jsonResponse(req, res, { ok: true });
    }

    // GET /api/list-dir?path=/some/dir  — list directories for folder picker
    if (url.pathname === "/api/list-dir" && req.method === "GET") {
      const dirPath = resolve(url.searchParams.get("path") || homedir());
      // Names that, at the home-directory level on macOS, live behind TCC
      // gating — probing `<name>/.git` triggers a permission prompt that
      // some unsigned/dev builds re-ask on every invocation. Mirror the
      // Rust backend's guard so the dev server behaves consistently.
      const MACOS_TCC_PROTECTED = new Set([
        "Documents", "Desktop", "Downloads",
        "Pictures", "Movies", "Music", "Library",
      ]);
      const atHome = dirPath === homedir();
      try {
        const entries = readdirSync(dirPath, { withFileTypes: true });
        const dirs = entries
          .filter((e) => {
            if (!e.isDirectory()) return false;
            // Hide hidden dirs (except common ones)
            if (e.name.startsWith(".") && e.name !== ".git") return false;
            // Hide node_modules, vendor, etc.
            if (["node_modules", "__pycache__", ".Trash"].includes(e.name)) return false;
            return true;
          })
          .map((e) => ({
            name: e.name,
            path: join(dirPath, e.name),
            isGitRepo: (() => {
              if (atHome && MACOS_TCC_PROTECTED.has(e.name)) return false;
              try { statSync(join(dirPath, e.name, ".git")); return true; } catch { return false; }
            })(),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));

        const parentDir = dirname(dirPath);
        return jsonResponse(req, res, {
          current: dirPath,
          parent: parentDir !== dirPath ? parentDir : null,
          home: homedir(),
          dirs,
        });
      } catch (err) {
        return jsonResponse(req, res, { error: `Cannot read directory: ${err.message}` }, 400);
      }
    }

    // GET /api/git-status?cwd=<path>&pathspec=<path>
    if (url.pathname === "/api/git-status" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const pathspec = url.searchParams.get("pathspec") || "";
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);

      try {
        const resolvedCwd = resolve(cwd);
        // Discrete args so the optional pathspec can be passed after `--`
        // without string interpolation (v2.21.0 monorepo scope).
        // `--no-optional-locks` mirrors `git_status_cli` in
        // src-tauri/src/commands/read.rs (parity reference): a read-only
        // status must not rewrite `.git/index`, which the v3.10.0 watcher
        // would classify as an `index` change and refresh on.
        // `--untracked-files=all` mirrors the same function and the libgit2
        // fast path (issue #181): git's default collapses a never-staged
        // directory into a single `newfolder/` entry the sidebar cannot
        // expand. Keep both flags, and their order, in sync with read.rs.
        // `core.quotePath=false` without `-z`: see read.rs too.
        const statusArgs = [
          "-c", "core.quotePath=false",
          "--no-optional-locks",
          "status",
          "--porcelain=v2",
          "--branch",
          "--untracked-files=all",
        ];
        if (pathspec) statusArgs.push("--", pathspec);
        const statusRun = await gitSpawnInput(statusArgs, resolvedCwd);
        // execFileSync used to throw here: the message is git's stderr, else
        // the exit description.
        if (statusRun.code !== 0) {
          return jsonResponse(req, res, { error: statusRun.stderr || `git status exited with ${statusRun.code}` }, 500);
        }
        const stdout = statusRun.stdout;

        let branch = "unknown";
        let remote = null;
        let ahead = 0;
        let behind = 0;
        const staged = [];
        const unstaged = [];
        const untracked = [];
        const conflicted = [];

        // `# branch.ab` comes only with an upstream that resolves: without it, the
        // configured upstream is gone (deleted on the remote, pruned) and counts as
        // none, as in Rust's git_status (libgit2 `upstream()` fails).
        let sawAb = false;
        const lines = stdout.split("\n");
        for (const line of lines) {
          if (line.startsWith("# branch.head ")) {
            branch = line.substring("# branch.head ".length).trim();
          } else if (line.startsWith("# branch.ab ")) {
            sawAb = true;
            const parts = line.split(/\s+/);
            if (parts.length >= 4) {
              ahead = parseInt(parts[2].substring(1)) || 0;
              behind = parseInt(parts[3].substring(1)) || 0;
            }
          } else if (line.startsWith("# branch.upstream ")) {
            remote = line.substring("# branch.upstream ".length).trim();
          } else if (line.startsWith("u ")) {
            // conflicted — porcelain v2 unmerged format:
            // u <xy> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            // All fields separated by spaces (no tabs)
            const parts = line.split(/\s+/);
            if (parts.length >= 11) {
              conflicted.push(parts.slice(10).join(" "));
            }
          } else if (line.startsWith("1 ")) {
            // ordinary changed entry — porcelain v2 format:
            // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            // All fields separated by spaces (9 fields total)
            const fields = line.split(/\s+/);
            if (fields.length < 9) continue;
            const xy = fields[1];
            const path = fields.slice(8).join(" ");

            if (xy.length < 2) continue;
            const stagedChar = xy[0];
            const unstagedChar = xy[1];

            if (stagedChar !== ".") {
              const status =
                { A: "added", M: "modified", D: "deleted", R: "renamed" }[stagedChar] || "modified";
              staged.push({ path, status, oldPath: null });
            }

            if (unstagedChar !== ".") {
              const status = { M: "modified", D: "deleted" }[unstagedChar] || "modified";
              unstaged.push({ path, status, oldPath: null });
            }
          } else if (line.startsWith("2 ")) {
            // renamed/copied entry — porcelain v2 format:
            // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\t<origPath>
            // Metadata separated by spaces, path and origPath by tab
            const tabIdx = line.indexOf("\t");
            const metaPart = tabIdx >= 0 ? line.substring(0, tabIdx) : line;
            const fields = metaPart.split(/\s+/);
            if (fields.length < 10) continue;
            const xy = fields[1];
            const path = fields.slice(9).join(" ");
            const origPath = tabIdx >= 0 ? line.substring(tabIdx + 1) : null;

            if (xy.length < 2) continue;
            const stagedChar = xy[0];
            const unstagedChar = xy[1];

            if (stagedChar !== ".") {
              const status =
                { A: "added", M: "modified", D: "deleted", R: "renamed" }[stagedChar] || "modified";
              staged.push({ path, status, oldPath: origPath });
            }

            if (unstagedChar !== ".") {
              const status = { M: "modified", D: "deleted" }[unstagedChar] || "modified";
              unstaged.push({ path, status, oldPath: origPath });
            }
          } else if (line.startsWith("? ")) {
            const path = line.substring("? ".length);
            if (path) untracked.push(path);
          }
        }

        if (!sawAb) remote = null;

        // If upstream exists but ahead/behind are 0, try rev-list as fallback
        if (remote && ahead === 0 && behind === 0) {
          try {
            const abOut = (await gitSpawn(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], resolvedCwd)).trim();
            const [a, b] = abOut.split(/\s+/).map(Number);
            if (!isNaN(a)) ahead = a;
            if (!isNaN(b)) behind = b;
          } catch {
            // upstream may not exist, ignore
          }
        }

        // ── Remote branch existence (no upstream configured) ───────────────
        // Mirror git_status_cli: when there's no `@{u}`, the branch may still
        // be on a remote. Detect a matching remote-tracking ref and compute
        // ahead/behind against it so the UI doesn't offer to "publish" an
        // already-pushed branch. `remote` stays null — a first push still needs
        // --set-upstream.
        let remoteBranchExists = remote != null;
        if (remote == null && branch && branch !== "unknown") {
          try {
            const remotesOut = await gitSpawnInput(["remote"], resolvedCwd);
            const names = (remotesOut.stdout || "")
              .split("\n").map((s) => s.trim()).filter(Boolean);
            const ordered = [
              ...(names.includes("origin") ? ["origin"] : []),
              ...names.filter((n) => n !== "origin"),
            ];
            for (const remoteName of ordered) {
              const candidate = `${remoteName}/${branch}`;
              const rp = await gitSpawnInput([
                "rev-parse", "--verify", "--quiet", `refs/remotes/${candidate}`,
              ], resolvedCwd);
              if (rp.code === 0) {
                remoteBranchExists = true;
                const rl = await gitSpawnInput([
                  "rev-list", "--left-right", "--count", `${candidate}...HEAD`,
                ], resolvedCwd);
                if (rl.code === 0) {
                  const [b, a] = (rl.stdout || "").trim().split(/\s+/).map(Number);
                  if (!isNaN(b)) behind = b;
                  if (!isNaN(a)) ahead = a;
                }
                break;
              }
            }
          } catch {
            // no remotes / detached — leave remoteBranchExists = false
          }
        }

        // ── Triangular / fork workflow ─────────────────────────────────────
        // Mirror git_status_cli: resolve @{push}; only report a separate push
        // remote (+ ahead count) when it differs from the upstream.
        let pushRemote = null;
        let aheadPush = 0;
        let pushTracked = false;
        try {
          const pr = await gitSpawnInput(["rev-parse", "--abbrev-ref", "@{push}"], resolvedCwd);
          if (pr.code === 0) {
            const pushRef = (pr.stdout || "").trim();
            const upstreamRef = remote || "";
            pushTracked = pushRef !== "";
            if (pushRef && pushRef !== upstreamRef) {
              const rl = await gitSpawnInput(["rev-list", "--count", `${pushRef}..HEAD`], resolvedCwd);
              if (rl.code === 0) aheadPush = parseInt((rl.stdout || "").trim(), 10) || 0;
              pushRemote = pushRef;
            }
          }
        } catch {
          // no push remote configured — leave (null, 0)
        }

        // Mirrors pushes_to_address (read.rs).
        let pushToAddress = false;
        if (!pushTracked) {
          try {
            const to = await gitSpawnInput(["for-each-ref", "--format=%(push:remotename)", `refs/heads/${branch}`], resolvedCwd);
            const name = (to.stdout || "").replace(/[\r\n]+$/, "");
            pushToAddress = remoteIsAddress(resolvedCwd, name, GIT);
          } catch {
            pushToAddress = true;
          }
        }

        let mainCommitCount = 1;
        const remoteRef = `origin/${branch}`;
        for (const base of ["main", "master", "origin/main", "origin/master"]) {
          try {
            const countOut = (await gitSpawn(["rev-list", "--count", `${base}..${remoteRef}`], resolvedCwd)).trim();
            const count = parseInt(countOut, 10);
            if (!isNaN(count)) {
              mainCommitCount = count;
              break;
            }
          } catch {
            // base or remote ref may not exist, try next
          }
        }

        return jsonResponse(req, res, { branch, remote, remoteBranchExists, ahead, behind, mainCommitCount, pushRemote, pushToAddress, aheadPush, staged, unstaged, untracked, conflicted });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // v4 Files mode — read-only, mirrors src-tauri/src/commands/task_changes.rs.
    // GET /api/task-changes?cwd=<path> — mirrors task_changes
    // GET /api/task-file-diff?cwd=<path>&path=<file>&mergeBase=<sha>&oldPath=<file> — mirrors task_file_diff
    if ((url.pathname === "/api/task-changes" || url.pathname === "/api/task-file-diff") && req.method === "GET") {
      const q = (name) => url.searchParams.get(name);
      const wantsDiff = url.pathname === "/api/task-file-diff";
      const missing = ["cwd", ...(wantsDiff ? ["path", "mergeBase"] : [])].filter((name) => q(name) === null);
      if (missing.length > 0) return jsonResponse(req, res, { error: `Missing ${missing.join(", ")} param` }, 400);
      try {
        // Only the diff parses hunks: the list must not need packages/core/dist.
        const core = wantsDiff ? await loadDevCore() : null;
        const deps = {
          safeRepoPath,
          openedFile: (path) => openedFile(repoRegistry.requireOpened(q("cwd")), path, { safeRepoPath, git: GIT }),
          repoRelativePath,
          patchConfig: PATCH_CONFIG,
          patchFlags: PATCH_FLAGS,
          truncateDiffOutput,
          parseDiffHunks: (text) => devParseDiffHunks(core, text),
        };
        const value = wantsDiff
          ? await devTaskFileDiff(q("cwd"), q("path"), q("mergeBase"), q("oldPath") ?? undefined, deps)
          : await devTaskChanges(q("cwd"), deps);
        return jsonResponse(req, res, value);
      } catch (err) {
        // A request refused before running (invalid cwd, merge base or path) is a 400.
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, err.status === 400 ? 400 : 500);
      }
    }

    // v4 Integration mode — GET /api/git-ahead-behind?cwd=<path>&ref=<ref> — mirrors git_ahead_behind
    if (url.pathname === "/api/git-ahead-behind" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const ref = url.searchParams.get("ref");
      if (cwd === null || ref === null) return jsonResponse(req, res, { error: "Missing cwd or ref param" }, 400);
      try {
        return jsonResponse(req, res, await devGitAheadBehind(cwd, ref, { safeRepoPath }));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, err.status === 400 ? 400 : 500);
      }
    }

    // v4 — GET /api/predict-merge?cwd=<path>&ours=<oid>&theirs=<oid> — mirrors predict_merge
    if (url.pathname === "/api/predict-merge" && req.method === "GET") {
      const [cwd, ours, theirs] = ["cwd", "ours", "theirs"].map((k) => url.searchParams.get(k));
      if (cwd === null || ours === null || theirs === null) return jsonResponse(req, res, { error: "Missing cwd, ours or theirs param" }, 400);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      try {
        return jsonResponse(req, res, await devPredictMerge(dir.path, ours, theirs, { gitVersion: gitVersionOnce }));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, err.status === 400 ? 400 : 500);
      }
    }

    // GET /api/git-diff?cwd=<path>&path=<file>&staged=<bool>
    if (url.pathname === "/api/git-diff" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const path = url.searchParams.get("path");
      const staged = url.searchParams.get("staged") === "true";

      if (!cwd || !path) return jsonResponse(req, res, { error: "Missing cwd or path param" }, 400);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;

      // Every branch below hands `path` to git, and the untracked fallback
      // runs `git diff --no-index`, which reads whatever file it names. Refuse
      // anything resolving outside the repo first, like Rust's `git_diff`.
      let gitPath;
      try {
        const guarded = safeRepoPath(cwd, path);
        const root = realpathSync.native(cwd);
        if (guarded === root) throw new Error("path must not be the repository root");
        if (inGitFolder(guarded)) throw new Error(`inside the git folder: ${path}`);
        gitPath = repoRelativePath(cwd, root, path, guarded);
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }

      try {
        const resolvedCwd = dir.path;

        // ── Directory: list new files inside instead of diffing ──────────
        if (path.endsWith("/")) {
          const absDir = join(resolvedCwd, path);
          let raw = [];
          try {
            const r = spawnSync(GIT, ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "--", absDir], {
              cwd: resolvedCwd, encoding: "utf-8",
            });
            raw = (r.stdout || "").trim().split("\n").filter(Boolean);
          } catch { /* ignore */ }
          // Two independent signals, either is enough: an own `.git` (a
          // directory for a plain clone, a file for a worktree or an absorbed
          // submodule), or git answering with the directory instead of its
          // contents. Mirrors `git_diff_directory` in read.rs (issue #183);
          // `nestedRepo` is omitted when false, as the Rust side skips None.
          const nested = existsSync(join(absDir, ".git")) || (raw.length === 1 && raw[0] === path);
          return jsonResponse(req, res, {
            path,
            hunks: [],
            isDirectory: true,
            newFiles: nested ? [] : raw,
            ...(nested ? { nestedRepo: true } : {}),
          });
        }

        // git_diff's CLI fallback: raw content, user patch config pinned away.
        const args = [
          "--literal-pathspecs", ...PATCH_CONFIG, "diff", ...(staged ? ["--cached"] : []), "--no-textconv", ...PATCH_FLAGS,
          "--", gitPath,
        ];
        let stdout;
        let truncatedFromBytes;
        try {
          // Stream via spawn — execSync's default 1 MB cap blows up on large files
          // (lockfiles, generated assets, big migrations…).
          ({ text: stdout, truncatedFromBytes } = truncateDiffOutput(await gitSpawnBytes(args, resolvedCwd)));
        } catch { stdout = ""; }

        // ── New untracked file: fall back to --no-index diff (all lines green) ──
        //
        // Guard: only for genuinely UNTRACKED files, mirroring the Rust
        // `git_diff`. A tracked file whose change is already staged also
        // yields an empty unstaged `git diff`; without the check the fallback
        // renders the entire file as an addition instead of showing no
        // unstaged change. Drift found by tests/parity/git-diff (issue #183).
        if (!stdout.trim() && !staged) {
          const absFile = join(resolvedCwd, gitPath);
          const tracked =
            spawnSync(GIT, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", gitPath], {
              cwd: resolvedCwd,
              encoding: "utf-8",
            }).status === 0;
          // The link itself, not what it leads to: that may be nothing. Deleted,
          // from the index too, there is nothing left to read.
          const found = lstatSync(absFile, { throwIfNoEntry: false });
          // `--no-index` reads the file itself: the rules of `read_file`.
          if (!tracked && found && openedFileOf(req, res, cwd, path) === null) return;
          if (!tracked && found && !found.isDirectory()) {
            // Raw bytes, no maxBuffer cap: like the Rust side, read it all,
            // then truncate the same way as the plain diff. The repo-relative
            // path (as in Rust) keeps the header, hence the byte count and the
            // cut, identical on both sides.
            const r = spawnSync(GIT, [...PATCH_CONFIG, "diff", "--no-index", "--no-textconv", ...PATCH_FLAGS, "--", "/dev/null", gitPath], {
              cwd: resolvedCwd, maxBuffer: Infinity,
            });
            ({ text: stdout, truncatedFromBytes } = truncateDiffOutput(r.stdout || Buffer.alloc(0)));
          }
        }

        // Mirrors Rust's parse_diff_hunks. A "new file mode" line marks the
        // diff as an addition; like the Rust GitDiff shape, `status` is
        // omitted entirely when not detected (skip_serializing_if). The
        // phantom-context gotcha of issue #183 (AGENTS.md) is handled by the
        // bounded hunk body in devParseDiffHunks.
        const { hunks, status } = devParseDiffHunks(await loadDevCore(), stdout);

        return jsonResponse(req, res, {
          path,
          hunks,
          ...(status ? { status } : {}),
          ...(truncatedFromBytes !== undefined ? { truncatedFromBytes } : {}),
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/scan-secrets { cwd, config }
    // v3.5.0 — secrets scanner: extracts the staged diff's added lines with the SAME
    // header/hunk state machine as the Rust extractor (see
    // apps/desktop/src-tauri/src/commands/secrets.rs `extract_staged_added_lines`), then
    // scans them with the pure `@gitwand/core` engine (the same one mirrored in Rust). This
    // is the real dev-server route required by the project rule ("every #[tauri::command] gets
    // a real dev-server route, not a stub") and is locked in sync with Rust by the parity test.
    if (url.pathname === "/api/scan-secrets" && req.method === "POST") {
      try {
        const { cwd, config } = await readBody(req);
        if (!cwd || typeof cwd !== "string") {
          return jsonResponse(req, res, { error: "cwd must be a non-empty string" }, 400);
        }
        if (!config || typeof config !== "object") {
          return jsonResponse(req, res, { error: "config must be an object" }, 400);
        }

        if (!config.enabled) {
          return jsonResponse(req, res, []);
        }

        const resolvedCwd = resolve(cwd);
        let stdout;
        try {
          stdout = await gitSpawn(
            [...PATCH_CONFIG, "diff", "--cached", "--unified=0", "--no-textconv", ...PATCH_FLAGS, "--", "."],
            resolvedCwd,
          );
        } catch {
          stdout = "";
        }

        const files = [];
        let currentPath = null;
        let currentLines = [];
        let newLineNo = 0;

        const flush = () => {
          if (currentPath !== null && currentLines.length > 0) {
            files.push({ path: currentPath, addedLines: currentLines });
          }
          currentPath = null;
          currentLines = [];
        };

        const { classifyHunkLine, diffFileLineName, hunkBodyFromHeader, noHunkBody, parseHunkHeader, scanSecrets } =
          await loadDevCore();

        // Remaining body of the current hunk (core's hunk-body helpers, the twin of Rust's
        // HunkBody): inside it an added `++ token` is the line `+++ token`, a hunk line —
        // neither dropped nor read as a `+++ b/<path>` header (AGENTS.md diff-parsing gotcha).
        let body = noHunkBody();
        for (const line of stdout.split("\n")) {
          const kind = classifyHunkLine(body, line);
          if (kind) {
            if (kind === "add") {
              if (currentPath !== null) {
                currentLines.push({ line: newLineNo, text: line.slice(1) });
              }
              newLineNo++;
            }
            // `-`-prefixed removed lines are irrelevant for the added-lines-only scan surface.
          } else if (line.startsWith("diff --git ")) {
            body = noHunkBody();
            flush();
          } else if (line.startsWith("+++ ")) {
            const rest = line.slice("+++ ".length);
            // core's `diffFileLineName` (Rust `file_line_name`): trailing tab
            // and C-quoting handled.
            const raw = rest.endsWith("\t") ? rest.slice(0, -1) : rest;
            currentPath = diffFileLineName(rest, "b/") ?? (raw === "/dev/null" ? null : raw);
          } else if (line.startsWith("@@")) {
            newLineNo = parseHunkHeader(line)?.newStart ?? 0;
            body = hunkBodyFromHeader(line);
          }
        }
        flush();

        const scanConfig = {
          enabled: !!config.enabled,
          extraPatterns: Array.isArray(config.extraPatterns) ? config.extraPatterns : [],
          ignore: Array.isArray(config.ignore) ? config.ignore : [],
          entropyThreshold: typeof config.entropyThreshold === "number" ? config.entropyThreshold : 0,
        };

        const findings = scanSecrets(files, scanConfig);
        return jsonResponse(req, res, findings);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/repo-identity-key  { cwd } — mirrors repo_identity_key
    if (url.pathname === "/api/repo-identity-key" && req.method === "POST") {
      try {
        const { cwd } = await readBody(req);
        return jsonResponse(req, res, repoIdentityKey(cwd));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString().trim() || err.message }, 500);
      }
    }

    // POST /api/git-committer-ident  { cwd, identity? } — mirrors git_committer_ident
    if (url.pathname === "/api/git-committer-ident" && req.method === "POST") {
      try {
        const { cwd, identity } = await readBody(req);
        return jsonResponse(req, res, committerIdent(cwd, identity));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // POST /api/identity-commits      { cwd, base, identity? } — mirrors identity_commits.rs
    // POST /api/identity-rewrite      { cwd, base, head, identity? }
    // POST /api/identity-use-in-repo  { cwd, identity? }
    if (url.pathname === "/api/identity-commits" && req.method === "POST") {
      const { cwd, base, identity } = await readBody(req);
      const value = orRefuse(req, res, () => identityCommits(resolve(cwd), base, identity));
      return value && jsonResponse(req, res, value);
    }
    if (url.pathname === "/api/identity-rewrite" && req.method === "POST") {
      const { cwd, base, head, identity } = await readBody(req);
      const value = orRefuse(req, res, () => identityRewrite(resolve(cwd), base, head, identity));
      return value && jsonResponse(req, res, value);
    }
    if (url.pathname === "/api/identity-use-in-repo" && req.method === "POST") {
      const { cwd, identity } = await readBody(req);
      const value = orRefuse(req, res, () => identityUseInRepo(resolve(cwd), identity));
      return value && jsonResponse(req, res, value);
    }

    // GET /api/git-get-user?cwd=<path>
    if (url.pathname === "/api/git-get-user" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        const { execSync } = await import("child_process");
        const name = execSync("git config user.name", { cwd: resolvedCwd, encoding: "utf8" }).trim();
        const email = execSync("git config user.email", { cwd: resolvedCwd, encoding: "utf8" }).trim();
        return jsonResponse(req, res, { name, email });
      } catch (err) {
        return jsonResponse(req, res, { name: "", email: "" });
      }
    }

    // GET /api/git-log?cwd=<path>&count=<n>&all=<bool>&author=<email>&offset=<n>&branch=<name>
    if (url.pathname === "/api/git-log" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const count = parseInt(url.searchParams.get("count") || "50");
      const offset = parseInt(url.searchParams.get("offset") || "0");
      // Default: current branch only (like `git log`). Pass `all=true` for all refs.
      const all = url.searchParams.get("all") === "true";
      const author = url.searchParams.get("author") || "";
      const branch = url.searchParams.get("branch") || "";
      const since = url.searchParams.get("since") || "";

      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      const dir = openedDir(req, res, cwd);
      if (!dir || refusedRef(req, res, branch)) return;

      try {
        const resolvedCwd = dir.path;
        const format = "%h%x1f%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1f%P%x1f%D%x1e";
        const args = ["log"];
        // `--exclude` before `--all`: keep v3.8 snapshot refs out of history.
        if (all) args.push("--exclude=refs/gitwand/snapshots/*", "--all");
        if (author) args.push(`--author=${author}`);
        if (since) args.push(`--since=${since}`);
        if (offset > 0) args.push(`--skip=${offset}`);
        args.push(`-n${count}`);
        if (branch) args.push(branch);
        args.push(`--format=${format}`);
        // stash@{1+} are only in the reflog, not reachable via --all alone.
        if (all) {
          try {
            const stashHashes = execFileSync(GIT, ["stash", "list", "--format=%H"], { cwd: resolvedCwd, encoding: "utf-8" })
              .trim().split("\n").filter(Boolean);
            args.push(...stashHashes);
          } catch (_) { /* no stashes */ }
        }
        // Stream via spawn — execSync's default 1 MB cap can be exceeded with
        // large `count` values or commits with very long bodies.
        const stdout = await gitSpawn(args, resolvedCwd);

        const entries = [];
        const records = stdout.split("\x1e");
        for (const record of records) {
          const trimmed = record.trim();
          if (!trimmed) continue;
          const fields = trimmed.split("\x1f");
          if (fields.length < 9) continue;

          entries.push({
            hash: fields[0],
            hashFull: fields[1],
            author: fields[2],
            email: fields[3],
            date: fields[4],
            message: fields[5],
            body: fields[6].trim(),
            parents: fields[7].trim().split(/\s+/).filter(Boolean),
            refs: fields[8].trim(),
          });
        }

        return jsonResponse(req, res, entries.filter((e) => !e.message.startsWith("index on ") && !e.message.startsWith("untracked files on ")));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-rev-count?cwd=<path>&branch=<name>&all=<bool>&pathspec=<path>
    // v2.21.0 monorepo scope — count reachable commits (optionally scoped).
    if (url.pathname === "/api/git-rev-count" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const branch = url.searchParams.get("branch") || "";
      const all = url.searchParams.get("all") === "true";
      const pathspec = url.searchParams.get("pathspec") || "";

      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      if (refusedRef(req, res, branch)) return;

      try {
        const resolvedCwd = resolve(cwd);
        const args = ["rev-list", "--count"];
        // `--exclude` before `--all`: keep v3.8 snapshot refs out of history.
        if (all) args.push("--exclude=refs/gitwand/snapshots/*", "--all");
        else args.push(branch || "HEAD");
        // Discrete args — `--` then the pathspec, never interpolated.
        if (pathspec) args.push("--", pathspec);
        let count = 0;
        try {
          const stdout = execFileSync(GIT, args, { cwd: resolvedCwd, encoding: "utf-8" });
          count = parseInt(stdout.trim(), 10) || 0;
        } catch (_) {
          // Empty repo (no HEAD) → 0, mirroring the Rust command.
          count = 0;
        }
        return jsonResponse(req, res, count);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-refs-fingerprint?cwd=<path>
    // Mirrors git_refs_fingerprint (read.rs): every ref but the Time Machine
    // snapshots, every worktree's HEAD and branch, the stash entries. Only
    // compared for equality.
    if (url.pathname === "/api/git-refs-fingerprint" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        // Thousands of tags exceed the default 1 MiB output buffer.
        const big = { cwd: resolvedCwd, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 };
        const refs = execFileSync(GIT, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"], big)
          .split("\n")
          .filter((line) => line && !line.split(" ").slice(1).join(" ").startsWith("refs/gitwand/snapshots/"));
        const worktrees = execFileSync(GIT, ["worktree", "list", "--porcelain"], big);
        let stashes = "";
        try {
          stashes = execFileSync(GIT, ["stash", "list", "--format=%H"], { ...big, stdio: ["ignore", "pipe", "ignore"] });
        } catch (_) {
          // As in the Rust command: no stash list, nothing to add.
        }
        const fp = createHash("sha256")
          .update(refs.join("\n"))
          .update("\0")
          .update(worktrees)
          .update("\0")
          .update(stashes)
          .digest("hex")
          .slice(0, 16);
        return jsonResponse(req, res, fp);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/path-exists?cwd=<path>&rel=<relpath>
    // v2.21.0 monorepo scope — validate a persisted scope path still exists.
    if (url.pathname === "/api/path-exists" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const rel = url.searchParams.get("rel");

      if (!cwd || !rel) return jsonResponse(req, res, false);

      try {
        return jsonResponse(req, res, existsSync(safeRepoPath(cwd, rel)));
      } catch {
        // Out of the repository: it does not exist here. A refused `cwd` never
        // comes this far, and is an error.
        return jsonResponse(req, res, false);
      }
    }

    // POST /api/git-stage  { cwd, paths }
    if (url.pathname === "/api/git-stage" && req.method === "POST") {
      const { cwd, paths } = await readBody(req);
      if (!cwd || !paths) return jsonResponse(req, res, { error: "Missing cwd or paths" }, 400);
      if (paths.length === 0) return jsonResponse(req, res, { ok: true });
      try {
        const resolvedCwd = resolve(cwd);
        // `--literal-pathspecs`, here and below: see `git_literal_cmd` in git/cmd.rs.
        // Remove stale index.lock if present (can happen after a crash)
        const lockFile = `${resolvedCwd}/.git/index.lock`;
        try { rmSync(lockFile, { force: true }); } catch { /* ignore */ }
        execFileSync(GIT, ["--literal-pathspecs", "add", "--", ...paths], { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        const detail = err.stderr?.toString().trim() || err.stdout?.toString().trim() || err.message;
        return jsonResponse(req, res, { error: detail }, 500);
      }
    }

    // POST /api/git-unstage  { cwd, paths }
    if (url.pathname === "/api/git-unstage" && req.method === "POST") {
      const { cwd, paths } = await readBody(req);
      if (!cwd || !paths) return jsonResponse(req, res, { error: "Missing cwd or paths" }, 400);
      // Without a name, `git reset` unstages everything.
      if (paths.length === 0) return jsonResponse(req, res, { ok: true });
      try {
        const resolvedCwd = resolve(cwd);
        execFileSync(GIT, ["--literal-pathspecs", "reset", "HEAD", "--", ...paths], { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        const detail = err.stderr?.toString().trim() || err.stdout?.toString().trim() || err.message;
        return jsonResponse(req, res, { error: detail }, 500);
      }
    }

    // GET /api/git-tracked-ignored?cwd=<path>
    // Mirrors git_tracked_ignored (tracked_ignored.rs): tracked paths that match
    // an ignore rule, capped at 500, with the uncapped total.
    if (url.pathname === "/api/git-tracked-ignored" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const out = execFileSync(
          GIT,
          ["ls-files", "-z", "-c", "-i", "--exclude-standard"],
          { cwd: resolve(cwd), encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 },
        );
        const all = out.split("\0").filter(Boolean);
        const CAP = 500;
        return jsonResponse(req, res, {
          paths: all.slice(0, CAP),
          total: all.length,
          truncated: all.length > CAP,
        });
      } catch (err) {
        const detail = err.stderr?.toString().trim() || err.message;
        return jsonResponse(req, res, { error: `git ls-files failed: ${detail}` }, 500);
      }
    }

    // POST /api/git-untrack-paths  { cwd, paths }
    // Mirrors git_untrack_paths (tracked_ignored.rs): `git rm --cached` with the
    // pathspecs on stdin, literal, tolerant of paths that are no longer tracked.
    if (url.pathname === "/api/git-untrack-paths" && req.method === "POST") {
      const { cwd, paths } = await readBody(req);
      if (!cwd || !Array.isArray(paths)) return jsonResponse(req, res, { error: "Missing cwd or paths" }, 400);
      if (paths.length === 0) return jsonResponse(req, res, { ok: true });
      try {
        const resolvedCwd = resolve(cwd);
        // The repo itself goes through the shared guard; the pathspecs get the
        // lexical check only (see validateUntrackPathspec).
        safeRepoPath(resolvedCwd, ".");
        for (const p of paths) validateUntrackPathspec(p);
        execFileSync(
          GIT,
          [
            "--literal-pathspecs", "rm", "--cached", "--quiet", "--ignore-unmatch",
            "--pathspec-from-file=-", "--pathspec-file-nul",
          ],
          { cwd: resolvedCwd, input: paths.map((p) => `${p}\0`).join(""), encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
        );
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        const detail = err.stderr?.toString().trim() || err.message;
        return jsonResponse(req, res, { error: `git rm --cached failed: ${detail}` }, 500);
      }
    }

    // POST /api/git-stage-patch  { cwd, patch }
    if (url.pathname === "/api/git-stage-patch" && req.method === "POST") {
      const { cwd, patch } = await readBody(req);
      if (!cwd || !patch) return jsonResponse(req, res, { error: "Missing cwd or patch" }, 400);
      const lossy = lossyPatchError(patch, "+");
      if (lossy) return jsonResponse(req, res, { error: lossy }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        execSync("git apply --cached --unidiff-zero --whitespace=nowarn -", {
          cwd: resolvedCwd,
          input: patch,
          encoding: "utf-8",
        });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-unstage-patch  { cwd, patch }
    if (url.pathname === "/api/git-unstage-patch" && req.method === "POST") {
      const { cwd, patch } = await readBody(req);
      if (!cwd || !patch) return jsonResponse(req, res, { error: "Missing cwd or patch" }, 400);
      const lossy = lossyPatchError(patch, "-");
      if (lossy) return jsonResponse(req, res, { error: lossy }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        execSync("git apply --cached --reverse --unidiff-zero --whitespace=nowarn -", {
          cwd: resolvedCwd,
          input: patch,
          encoding: "utf-8",
        });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-commit  { cwd, message, identity? }
    if (url.pathname === "/api/git-commit" && req.method === "POST") {
      const { cwd, message, identity } = await readBody(req);
      if (!cwd || !message) return jsonResponse(req, res, { error: "Missing cwd or message" }, 400);
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const resolvedCwd = resolve(cwd);
        execFileSync("git", [...as, "commit", "-m", message], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        const hash = execSync("git rev-parse --short HEAD", {
          cwd: resolvedCwd,
          encoding: "utf-8",
        }).trim();
        return jsonResponse(req, res, { hash });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-commit-fixup  { cwd, target, identity? }
    // POST /api/git-rebase-autosquash  { cwd, base, identity? }
    if (url.pathname === "/api/git-commit-fixup" && req.method === "POST") {
      const { cwd, target, identity } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const value = orRefuse(req, res, () => commitFixup(resolve(cwd), target, identity));
      return value && jsonResponse(req, res, value);
    }
    if (url.pathname === "/api/git-rebase-autosquash" && req.method === "POST") {
      const { cwd, base, identity } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const value = orRefuse(req, res, () => rebaseAutosquash(resolve(cwd), base, identity));
      return value && jsonResponse(req, res, value);
    }

    // POST /api/git-amend-commit  { cwd, message }
    if (url.pathname === "/api/git-amend-commit" && req.method === "POST") {
      const { cwd, message, identity } = await readBody(req);
      if (!cwd || !message) return jsonResponse(req, res, { error: "Missing cwd or message" }, 400);
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const resolvedCwd = resolve(cwd);
        execFileSync("git", [...as, "commit", "--amend", "-m", message], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        const hash = execSync("git rev-parse --short HEAD", {
          cwd: resolvedCwd,
          encoding: "utf-8",
        }).trim();
        return jsonResponse(req, res, { hash });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-split-commit  { cwd, firstPatch, firstMessage, secondMessage }
    // Splits HEAD commit into two. Requires clean working tree.
    // Workflow: reset --mixed HEAD^ → apply firstPatch → commit firstMessage
    //         → add -A . → commit secondMessage
    // On any failure, rolls back to the original HEAD via git reset --hard.
    if (url.pathname === "/api/git-split-commit" && req.method === "POST") {
      const { cwd, firstPatch, firstMessage, secondMessage, identity } = await readBody(req);
      if (!cwd || !firstPatch || !firstMessage || !secondMessage) {
        return jsonResponse(req, res, { error: "Missing cwd, firstPatch, firstMessage, or secondMessage" }, 400);
      }
      const lossy = lossyPatchError(firstPatch, "+");
      if (lossy) return jsonResponse(req, res, { error: lossy }, 400);
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      const resolvedCwd = resolve(cwd);
      let originalSha = null;
      let author;
      const rollback = () => {
        if (!originalSha) return;
        try {
          execFileSync("git", ["reset", "--hard", originalSha], {
            cwd: resolvedCwd,
            encoding: "utf-8",
          });
        } catch {
          // best-effort
        }
      };
      try {
        // 1. Save original HEAD
        originalSha = execSync("git rev-parse HEAD", {
          cwd: resolvedCwd,
          encoding: "utf-8",
        }).trim();

        // 2. Precondition: clean working tree
        const status = execSync("git status --porcelain", {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        if (status.trim().length > 0) {
          return jsonResponse(
            req,
            res,
            {
              error:
                "Working tree must be clean before splitting a commit — commit, stash, or discard your changes first.",
            },
            400,
          );
        }

        // 2b. Precondition: HEAD must be a non-merge commit. `git reset --mixed
        // HEAD^` on a merge would silently follow the first-parent only and
        // drop the second parent from history — flattening the merge. Refuse.
        const parentsLine = execSync("git rev-list --parents -n 1 HEAD", {
          cwd: resolvedCwd,
          encoding: "utf-8",
        }).trim();
        // Format: "<sha> <parent1> [<parent2> …]"
        const parentCount = Math.max(0, parentsLine.split(/\s+/).length - 1);
        if (parentCount === 0) {
          return jsonResponse(
            req,
            res,
            { error: "Cannot split the root commit — it has no parent to reset onto." },
            400,
          );
        }
        if (parentCount > 1) {
          return jsonResponse(
            req,
            res,
            {
              error:
                "Cannot split a merge commit — splitting would flatten the merge and drop one of its parents from history.",
            },
            400,
          );
        }

        // Both halves stay by the author of the commit.
        author = { ...process.env, ...authorOfHead(resolvedCwd) };

        // 3. Undo HEAD, changes become unstaged
        execFileSync("git", ["reset", "--mixed", "HEAD^"], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }

      // On failure we dump the patch we fed to `git apply` — a failed apply
      // reports a single line of stderr, so the patch content is the only
      // way to diagnose format regressions (phantom context lines, missing
      // `new file mode`, etc.). Written lazily inside the catch branch below
      // so the happy path stays silent.
      let debugPatchPath = null;

      try {
        // 4. Stage first patch
        execSync("git apply --cached --unidiff-zero --whitespace=nowarn -", {
          cwd: resolvedCwd,
          input: firstPatch,
          encoding: "utf-8",
        });

        // 5. Commit A
        execFileSync("git", [...as, "commit", "-m", firstMessage], {
          env: author,
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        const firstHash = execSync("git rev-parse --short HEAD", {
          cwd: resolvedCwd,
          encoding: "utf-8",
        }).trim();

        // 6. Stage everything remaining (working tree ↔ index = inverse of firstPatch)
        execFileSync("git", ["add", "-A", "."], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });

        // 7. Commit B
        execFileSync("git", [...as, "commit", "-m", secondMessage], {
          env: author,
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        const secondHash = execSync("git rev-parse --short HEAD", {
          cwd: resolvedCwd,
          encoding: "utf-8",
        }).trim();

        return jsonResponse(req, res, { firstHash, secondHash });
      } catch (err) {
        rollback();
        const detail = err.stderr?.toString().trim() || err.stdout?.toString().trim() || err.message;
        try {
          const { writeFileSync, mkdirSync } = await import("node:fs");
          const { tmpdir } = await import("node:os");
          const { join } = await import("node:path");
          const dir = join(tmpdir(), "gitwand-split-debug");
          mkdirSync(dir, { recursive: true });
          debugPatchPath = join(dir, `patch-${Date.now()}.diff`);
          writeFileSync(debugPatchPath, firstPatch, "utf-8");
        } catch {
          // Best effort — don't mask the real error with a dump failure.
        }
        console.error(
          `[split-commit] apply failed: ${detail}\n` +
          `  patch kept at: ${debugPatchPath ?? "(not saved)"}\n` +
          `  head was: ${originalSha ?? "?"}`,
        );
        return jsonResponse(req, res, { error: detail, debugPatchPath }, 500);
      }
    }

    // POST /api/git-push  { cwd, setUpstream?, force? }
    if (url.pathname === "/api/git-push" && req.method === "POST") {
      const { cwd, setUpstream, force, leaseBranch, leaseSha } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        const args = ["push"];
        if (setUpstream) args.push("--set-upstream", "origin", "HEAD");
        // `git_push` validates the lease before anything runs, forced or not.
        const hasBranch = leaseBranch != null;
        const hasSha = leaseSha != null;
        if (hasBranch !== hasSha) {
          return jsonResponse(req, res, { error: "lease_branch and lease_sha must be given together" }, 400);
        }
        if (hasBranch) {
          try { devForceWithLeaseArg(leaseBranch, leaseSha); }
          catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
        }
        if (force) {
          if (hasBranch) {
            // force_with_lease_arg() in src-tauri/src/commands/ops.rs, on the
            // branch the push updates (`push_destination`).
            try {
              devForceWithLeaseArg(leaseBranch, leaseSha);
              // A publish pushes `HEAD` to origin under the local name.
              const dest = setUpstream ? { kind: "none" } : devPushDestination(resolvedCwd, String(leaseBranch));
              if (dest.kind === "unmapped") return jsonResponse(req, res, { error: UNMAPPED_PUSH_DEST }, 400);
              args.push(devForceWithLeaseArg(dest.kind === "branch" ? dest.name : leaseBranch, leaseSha));
            } catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
          } else {
            // `git_push`: the tip must also have been integrated locally —
            // except for a branch pushed under another name, whose reflog git
            // would not find.
            args.push("--force-with-lease");
            const head = spawnSync(GIT, ["symbolic-ref", "-q", "HEAD"], {
              cwd: resolvedCwd,
              encoding: "utf-8",
            });
            const headRef = head.status === 0 ? (head.stdout || "").trim() : "";
            const headName = headRef.startsWith("refs/heads/") ? headRef.slice("refs/heads/".length) : "";
            const dest = headName ? devPushDestination(resolvedCwd, headName) : { kind: "none" };
            // `git_push`: an unreadable destination is refused, not pushed on a bare lease.
            if (dest.kind === "unmapped") return jsonResponse(req, res, { error: UNMAPPED_PUSH_DEST }, 400);
            const renamed = dest.kind === "branch" && dest.name !== headName;
            const v = await combinedGitVersion();
            const hasIfIncludes = v && (v[0] > 2 || (v[0] === 2 && v[1] >= 30));
            // `push.useForceIfIncludes=true` would bring the check back: negate it.
            if (hasIfIncludes) args.push(renamed ? "--no-force-if-includes" : "--force-if-includes");
          }
        }
        const r = spawnSync(GIT, args, { cwd: resolvedCwd, encoding: "utf-8" });
        const out = ((r.stdout || "") + (r.stderr || "")).trim();
        if (r.error) return jsonResponse(req, res, { success: false, message: r.error.message });
        return jsonResponse(req, res, { success: r.status === 0, message: out });
      } catch (err) {
        return jsonResponse(req, res, { success: false, message: ((err.stdout || "") + (err.stderr || "")).toString().trim() || err.message });
      }
    }

    // POST /api/git-fetch  { cwd }
    if (url.pathname === "/api/git-fetch" && req.method === "POST") {
      const { cwd } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        execSync("git fetch --prune 2>&1", {
          cwd: resolvedCwd,
          encoding: "utf-8",
          shell: true,
          timeout: 15000,
        });
        return jsonResponse(req, res, { success: true });
      } catch (err) {
        return jsonResponse(req, res, { success: false, message: ((err.stdout || "") + (err.stderr || "")).toString().trim() || err.message });
      }
    }

    // GET /api/git-fetch-stream?cwd=..
    // Dev-mode SSE equivalent of the Tauri `git_fetch` Channel (v3.10.0):
    // streams `{stage,percent,message}` progress, then a final
    // `{result: GitPushPullResult}`. Reuses the clone parser — `git fetch
    // --progress` emits the same vocabulary.
    if (url.pathname === "/api/git-fetch-stream" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      // `git_fetch`'s `remote`: one remote instead of the default.
      const remote = url.searchParams.get("remote");
      const resolvedCwd = resolve(cwd);
      if (remote !== null) {
        try {
          checkListedRemote(resolvedCwd, remote, GIT);
        } catch (e) {
          // The first message of the stream, as the refusal of its folder.
          res.writeHead(200, devSseHeaders(req));
          return res.end(`data: ${JSON.stringify({ error: e.message })}\n\n`);
        }
      }
      const sseOrigin = req.headers.origin;
      const sseAllowOrigin = sseOrigin && ALLOWED_ORIGINS.has(sseOrigin) ? sseOrigin : "";
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...(sseAllowOrigin ? { "Access-Control-Allow-Origin": sseAllowOrigin, Vary: "Origin" } : {}),
      });
      // Mirrors git_fetch's `refs_changed` (#287): compare every ref before
      // and after, so the frontend only forces a log reload when one moved.
      // The client may leave while the fingerprint is read: remember it, and
      // kill git (once spawned) from the same handler.
      let clientGone = false;
      let proc = null;
      req.on("close", () => { clientGone = true; try { proc?.kill(); } catch (_) {} });
      const refsBefore = await devRefFingerprint(resolvedCwd);
      if (clientGone) return;
      proc = spawn(GIT, ["fetch", "--prune", "--progress", ...(remote !== null ? [remote] : [])], {
        cwd: resolvedCwd,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let allStderr = "";
      let carry = "";
      // Decode via a StringDecoder rather than `chunk.toString()` per chunk:
      // a multi-byte UTF-8 character (a non-ASCII branch/remote/user name in
      // git's --progress output) can land on a chunk boundary, and decoding
      // each raw chunk independently would corrupt both halves into
      // replacement characters even though the full byte sequence is valid
      // once assembled. StringDecoder buffers an incomplete trailing
      // sequence internally and only emits it once complete.
      const decoder = new StringDecoder("utf8");
      proc.stderr.on("data", (chunk) => {
        const text = decoder.write(chunk);
        allStderr += text;
        const combined = carry + text;
        const parts = combined.split(/[\r\n]/);
        carry = parts.pop() ?? "";
        for (const part of parts) {
          const prog = devParseCloneProgress(part);
          if (prog && !res.writableEnded) res.write(`data: ${JSON.stringify(prog)}\n\n`);
        }
      });
      proc.on("close", async (code) => {
        allStderr += decoder.end();
        if (res.writableEnded) return;
        const prog = devParseCloneProgress(carry);
        if (prog) res.write(`data: ${JSON.stringify(prog)}\n\n`);
        const success = code === 0;
        if (success) res.write(`data: ${JSON.stringify({ stage: "done", percent: 100, message: "Fetch complete" })}\n\n`);
        const refsAfter = await devRefFingerprint(resolvedCwd);
        if (res.writableEnded) return;
        const result = { success, message: success ? "" : allStderr.trim() };
        if (refsBefore !== null && refsAfter !== null) result.refsChanged = refsBefore !== refsAfter;
        res.write(`data: ${JSON.stringify({ result })}\n\n`);
        res.end();
      });
      return;
    }

    // POST /api/git-merge  { cwd, branch, noFf? }
    if (url.pathname === "/api/git-merge" && req.method === "POST") {
      const { cwd, branch, noFf, identity } = await readBody(req);
      if (!cwd || !branch) return jsonResponse(req, res, { success: false, message: "Missing cwd or branch" }, 400);
      if (refusedRef(req, res, branch)) return;
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const resolvedCwd = resolve(cwd);
        // --no-ff always creates a merge commit, which otherwise opens an
        // editor for the commit message; --no-edit keeps it non-interactive.
        const args = noFf ? ["merge", branch, "--no-ff", "--no-edit"] : ["merge", branch];
        const stdout = execFileSync(GIT, [...as, ...args], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        return jsonResponse(req, res, { success: true, message: stdout.trim() || "Merge completed" });
      } catch (err) {
        // Merge conflicts are not fatal — check if it's a conflict vs real error
        const stderr = (err.stderr || "").toString();
        const stdout = (err.stdout || "").toString();
        const combined = stderr + stdout;
        const isConflict = combined.includes("CONFLICT") || combined.includes("Automatic merge failed");
        return jsonResponse(req, res, {
          success: false,
          conflicts: isConflict,
          message: isConflict ? "Merge conflicts detected" : (stderr || stdout || err.message || "Merge failed").trim(),
        });
      }
    }

    // POST /api/git-merge-continue  { cwd }

    // POST /api/git-merge-abort  { cwd }

    // POST /api/git-cherry-pick  { cwd, hashes, noCommit? }
    if (url.pathname === "/api/git-cherry-pick" && req.method === "POST") {
      const { cwd, hashes, noCommit, identity } = await readBody(req);
      if (!cwd || !Array.isArray(hashes) || hashes.length === 0)
        return jsonResponse(req, res, { success: false, message: "Missing cwd or hashes" }, 400);
      if (refusedRef(req, res, ...hashes)) return;
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const resolvedCwd = resolve(cwd);
        const { spawnSync } = await import("child_process");
        const result = spawnSync("git", [...as, "cherry-pick", ...(noCommit ? ["--no-commit"] : []), ...hashes], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        const stdout = result.stdout || "";
        const stderr = result.stderr || "";
        const combined = stdout + stderr;
        const hasConflicts = combined.includes("CONFLICT") || combined.includes("conflict");
        const success = result.status === 0;
        return jsonResponse(req, res, {
          success,
          conflicts: hasConflicts,
          message: success ? stdout.trim() : (stderr.trim() || stdout.trim() || "Cherry-pick failed"),
        });
      } catch (err) {
        return jsonResponse(req, res, { success: false, message: err.message || "Cherry-pick failed" });
      }
    }

    // POST /api/git-cherry-pick-abort  { cwd }

    // POST /api/git-cherry-pick-continue  { cwd }

    // POST /api/git-pull  { cwd, strategy?, autostash? }  strategy: "merge" | "rebase" | "ff-only"
    if (url.pathname === "/api/git-pull" && req.method === "POST") {
      const { cwd, strategy, autostash, identity } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const resolvedCwd = resolve(cwd);
        // Explicit strategy flag so the user's pull-mode choice wins over the
        // ambient `pull.rebase` git config (parity with the Rust git_pull cmd).
        const flag = strategy === "rebase" ? "--rebase"
          : strategy === "ff-only" ? "--ff-only" : "--no-rebase";
        const r = spawnSync(GIT, [...as, "pull", flag, ...(autostash ? ["--autostash"] : [])], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        if (r.error) throw r.error;
        return jsonResponse(req, res, { success: r.status === 0, message: (r.stdout + r.stderr).trim() });
      } catch (err) {
        return jsonResponse(req, res, { success: false, message: err.message });
      }
    }

    // POST /api/git-fast-forward-to-upstream  { cwd }
    // Mirror of the Rust `git_fast_forward_to_upstream`: re-check every repo-side
    // condition in the same order, then `merge --ff-only --no-stat @{upstream}`.
    // A refusal is a normal result ({ fastForwarded: false, reason }), not an error.
    if (url.pathname === "/api/git-fast-forward-to-upstream" && req.method === "POST") {
      const { cwd } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        const g = (args) => spawnSync(GIT, args, { cwd: resolvedCwd, encoding: "utf-8" });
        const refused = (reason, behind = 0) => jsonResponse(req, res, { fastForwarded: false, reason, behind });

        const gd = g(["rev-parse", "--git-dir"]);
        if (gd.status !== 0) return jsonResponse(req, res, { error: (gd.stderr || "").trim() || "not a git repository" }, 500);
        const gitDir = isAbsolute(gd.stdout.trim()) ? gd.stdout.trim() : join(resolvedCwd, gd.stdout.trim());
        if (["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"]
          .some((f) => existsSync(join(gitDir, f)))) return refused("operation");

        if (g(["symbolic-ref", "-q", "HEAD"]).status !== 0) return refused("detached");
        const up = g(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
        if (up.status !== 0 || !up.stdout.trim()) return refused("noUpstream");

        const counts = g(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
        let ahead = 0, behind = 0;
        if (counts.status === 0) {
          const [a, b] = counts.stdout.trim().split(/\s+/).map((n) => parseInt(n, 10) || 0);
          ahead = a ?? 0;
          behind = b ?? 0;
        }
        if (behind === 0) return refused("upToDate");

        const st = g(["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=no"]);
        let trackedEdits = st.status !== 0;
        let conflicts = false;
        for (const line of (st.stdout || "").split("\n")) {
          if (line.length < 3) continue;
          trackedEdits = true;
          if (["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(line.slice(0, 2))) conflicts = true;
        }
        if (conflicts) return refused("conflicts", behind);
        if (ahead > 0) return refused("localCommits", behind);
        if (trackedEdits) return refused("trackedEdits", behind);

        const br = g(["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim() || null;
        const m = g(["merge", "--ff-only", "--no-stat", "@{upstream}"]);
        if (m.status === 0) return jsonResponse(req, res, { fastForwarded: true, behind, branch: br });
        return jsonResponse(req, res, {
          fastForwarded: false,
          reason: "gitRefused",
          stderr: ((m.stderr || "").trim() || (m.stdout || "").trim()),
          behind,
          branch: br,
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // ── Guided bisect — logic in dev-bisect.mjs (mirror of commands/bisect.rs).
    // Errors → `{ error }`, 400.
    if (url.pathname === "/api/git-bisect-status" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        return jsonResponse(req, res, devBisectStatus(resolve(cwd)));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 400);
      }
    }
    if (url.pathname === "/api/git-bisect-start" && req.method === "POST") {
      const body = await readBody(req);
      const cwd = body.cwd;
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        return jsonResponse(req, res, devBisectStart(resolve(cwd), body.bad, body.good, body.keepOrder === true));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 400);
      }
    }
    if (url.pathname === "/api/git-bisect-mark" && req.method === "POST") {
      const body = await readBody(req);
      const cwd = body.cwd;
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        return jsonResponse(req, res, devBisectMark(resolve(cwd), body.verdict, body.expected ?? null));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 400);
      }
    }
    if (url.pathname === "/api/git-bisect-reset" && req.method === "POST") {
      const body = await readBody(req);
      const cwd = body.cwd;
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        return jsonResponse(req, res, (devBisectReset(resolve(cwd), body.stay === true), null));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 400);
      }
    }

    // POST /api/git-repo-state  { cwd }
    if (url.pathname === "/api/git-repo-state" && req.method === "POST") {
      const { cwd } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        const { execSync: es } = await import("node:child_process");
        const fs = await import("node:fs");
        const path = await import("node:path");

        // Resolve .git dir
        const gitDirRaw = es("git rev-parse --git-dir", { cwd: resolvedCwd, encoding: "utf-8" }).trim();
        const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.join(resolvedCwd, gitDirRaw);

        const readTrimmed = (p) => { try { return fs.readFileSync(p, "utf-8").trim(); } catch { return null; } };
        const readU32 = (p) => { const s = readTrimmed(p); return s ? (parseInt(s, 10) || 0) : 0; };
        // `git status` is the one long child here: it is awaited so a slow
        // repository does not hold the server (the short rev-parse stays sync).
        const hasConflict = async () => {
          const r = await gitSpawnInput(["status", "--porcelain"], resolvedCwd).catch(() => null);
          if (!r || r.code !== 0) return false;
          return r.stdout.split("\n").some(l => ["DD","AU","UD","UA","DU","AA","UU"].includes(l.slice(0,2)));
        };

        const rebaseMerge = path.join(gitDir, "rebase-merge");
        if (fs.existsSync(rebaseMerge)) {
          const isInteractive = fs.existsSync(path.join(rebaseMerge, "interactive"));
          return jsonResponse(req, res, {
            state: isInteractive ? "rebase_interactive" : "rebase",
            hasConflict: await hasConflict(),
            operationHead: readTrimmed(path.join(gitDir, "REBASE_HEAD")),
            targetBranch: (readTrimmed(path.join(rebaseMerge, "head-name")) || "").replace("refs/heads/", "") || null,
            step: readU32(path.join(rebaseMerge, "msgnum")),
            total: readU32(path.join(rebaseMerge, "end")),
          });
        }
        const rebaseApply = path.join(gitDir, "rebase-apply");
        if (fs.existsSync(rebaseApply)) {
          return jsonResponse(req, res, {
            state: "rebase",
            hasConflict: await hasConflict(),
            operationHead: readTrimmed(path.join(gitDir, "REBASE_HEAD")),
            targetBranch: (readTrimmed(path.join(rebaseApply, "head-name")) || "").replace("refs/heads/", "") || null,
            step: readU32(path.join(rebaseApply, "next")),
            total: readU32(path.join(rebaseApply, "last")),
          });
        }
        for (const [head, state] of [["MERGE_HEAD","merge"],["CHERRY_PICK_HEAD","cherry_pick"],["REVERT_HEAD","revert"]]) {
          const headFile = path.join(gitDir, head);
          if (fs.existsSync(headFile)) {
            return jsonResponse(req, res, { state, hasConflict: await hasConflict(), operationHead: readTrimmed(headFile), targetBranch: null, step: 0, total: 0 });
          }
        }
        const bisect = devBisectRepoState(resolvedCwd, gitDir);
        if (bisect) return jsonResponse(req, res, bisect);
        return jsonResponse(req, res, { state: "clean", hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ── Stacked branches (v3.14.0) ──────────────────────────────────────────
    // The logic lives in dev-stack-service.mjs, the mirror of
    // src-tauri/src/stack/. Bodies carry the wrappers' camelCase argument
    // names; results and nested arguments are in serde's snake_case, as
    // Tauri sends them. Errors → `{ error }`, 400.
    const STACK_ROUTES = {
      "/api/stack-status": (b) => devStackStatus(b.cwd, b.configuredTrunk, b.mergedParents),
      "/api/stack-set-parent": (b) => devStackSetParent(b.cwd, b.branch, b.parent, b.configuredTrunk),
      "/api/stack-unset": (b) => devStackUnset(b.cwd, b.branch),
      "/api/stack-delete-merged-parent": (b) => devStackDeleteMergedParent(b.cwd, b.branch, b.tip),
      "/api/stack-restack-plan": (b) => devStackRestackPlan(b.cwd, b.branch, b.configuredTrunk, b.mergedParents),
      "/api/git-restack": (b) => devGitRestack(b.cwd, b.branch, b.configuredTrunk, b.mergedParents, b.previewed, b.identity),
    };
    if (Object.hasOwn(STACK_ROUTES, url.pathname) && req.method === "POST") {
      const body = await readBody(req);
      if (typeof body.cwd !== "string" || !body.cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        return jsonResponse(req, res, STACK_ROUTES[url.pathname]({ ...body, cwd: resolve(body.cwd) }) ?? null);
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/git-push-branch  { cwd, branch, leaseSha }  -> { success, message }
    // Mirrors `git_push_branch` (commands/ops.rs): force-push one local branch
    // to its configured upstream under `--force-with-lease`, without checking
    // it out. Refusals are errors (400); a push git rejects is `success: false`.
    if (url.pathname === "/api/git-push-branch" && req.method === "POST") {
      const { cwd, branch, leaseSha } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const resolvedCwd = resolve(cwd);
      try {
        devValidateBranchName(branch);
        const config = (v) => {
          const k = `branch.${branch}.${v}`;
          const r = spawnSync(GIT, ["config", "--get", k], { cwd: resolvedCwd, encoding: "utf-8" });
          if (r.error) throw new Error(`Failed to read ${k}: ${r.error.message}`);
          // Exit 1: not set. Anything else cannot be evaluated, which must not
          // read as "no upstream".
          if (r.status === 0) return (r.stdout || "").trim() || null;
          if (r.status === 1) return null;
          throw new Error(`git config ${k}: ${(r.stderr || "").trim()}`);
        };
        const remote = config("remote");
        const merge = config("merge");
        if (remote === null || merge === null) throw new Error(`${branch} has no upstream`);
        if (remote.startsWith("-")) throw new Error(`invalid remote: ${remote}`);
        if (!merge.startsWith("refs/heads/")) throw new Error(`${branch} has no upstream branch under refs/heads/`);
        const remoteBranch = merge.slice("refs/heads/".length);
        // C-1: never onto a local branch or a remote branch of another name.
        const block = devPushBlock(branch, remote, merge);
        if (block !== null) throw new Error(block);
        const lease = devForceWithLeaseArg(remoteBranch, leaseSha);
        const refspec = `refs/heads/${branch}:refs/heads/${remoteBranch}`;
        const r = spawnSync(GIT, ["push", lease, remote, refspec], { cwd: resolvedCwd, encoding: "utf-8" });
        if (r.error) throw new Error(`Failed to run git push: ${r.error.message}`);
        const stderr = (r.stderr || "").trim();
        const stdout = (r.stdout || "").trim();
        const success = r.status === 0;
        return jsonResponse(req, res, { success, message: success && stdout ? stdout : stderr });
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/git-rebase-onto  { cwd, onto }  -> { conflict }
    if (url.pathname === "/api/git-rebase-onto" && req.method === "POST") {
      const { cwd, onto, identity } = await readBody(req);
      if (!cwd || !onto) return jsonResponse(req, res, { error: "Missing cwd or onto" }, 400);
      const target = String(onto).trim();
      if (!target) return jsonResponse(req, res, { error: "rebase target must not be empty" }, 400);
      // A ref starting with "-" would be read by git as an option. Mirrors the
      // Rust guard; every other argument is positional, never interpolated.
      if (target.startsWith("-")) {
        return jsonResponse(req, res, { error: `invalid rebase target: ${target}` }, 400);
      }
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      const r = spawnSync(GIT, [...as, "rebase", target], {
        cwd: resolve(cwd),
        encoding: "utf-8",
        env: { ...process.env, GIT_EDITOR: "true", EDITOR: "true", GIT_TERMINAL_PROMPT: "0" },
      });
      if (r.status === 0) return jsonResponse(req, res, { conflict: false });
      const stderr = (r.stderr || "").trim();
      const stdout = (r.stdout || "").trim();
      const halted = /CONFLICT|could not apply/.test(stderr) || /CONFLICT|could not apply/.test(stdout);
      if (halted) return jsonResponse(req, res, { conflict: true });
      return jsonResponse(req, res, { error: `git rebase failed: ${stderr || stdout}` }, 400);
    }

    // POST /api/git-rebase-action  { cwd, action: "continue"|"abort"|"skip" }

    // POST /api/git-operation-action  { cwd, operation, action } -> { halted }
    // Mirrors the Rust git_operation_action: three outcomes, not two. Replaces
    // the five per-operation routes, which each ran a shell string (forbidden
    // by AGENTS.md) and disagreed on how failure was reported.
    if (url.pathname === "/api/git-operation-action" && req.method === "POST") {
      const { cwd, operation, action, identity } = await readBody(req);
      const OPS = { merge: "merge", cherry_pick: "cherry-pick", revert: "revert", rebase: "rebase" };
      const ACTIONS = { continue: "--continue", abort: "--abort", skip: "--skip" };
      const op = OPS[operation];
      const act = ACTIONS[action];
      if (!cwd || !op || !act) {
        return jsonResponse(req, res, { error: "Missing cwd or invalid operation/action" }, 400);
      }
      if (op === "merge" && act === "--skip") {
        return jsonResponse(req, res, { error: "git merge has no --skip" }, 400);
      }
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      const r = spawnSync(GIT, [...as, op, act], {
        cwd: resolve(cwd),
        encoding: "utf-8",
        env: {
          ...process.env,
          GIT_EDITOR: "true",
          EDITOR: "true",
          GIT_MERGE_AUTOEDIT: "no",
          GIT_TERMINAL_PROMPT: "0",
          // The halted check below matches git's own words; pin the locale so
          // it does not depend on how git was built (design §3).
          LC_ALL: "C",
          LANGUAGE: "",
        },
      });
      if (r.status === 0) return jsonResponse(req, res, { halted: false });
      const stderr = (r.stderr || "").trim();
      const stdout = (r.stdout || "").trim();
      if (/CONFLICT|could not apply/.test(stderr) || /CONFLICT|could not apply/.test(stdout)) {
        return jsonResponse(req, res, { halted: true });
      }
      return jsonResponse(req, res, { error: `git ${op} ${act} failed: ${stderr || stdout}` }, 500);
    }

    // Rust's io wording (`e.to_string()`) for the usual POSIX failures; any
    // other keeps Node's message (the two differ there). POSIX only: on
    // Windows Node's errno is libuv's, not the OS error number.
    function rustIoWording(e) {
      const RUST_IO = {
        ENOENT: "No such file or directory",
        ENOTDIR: "Not a directory",
        EACCES: "Permission denied",
        ELOOP: "Too many levels of symbolic links",
        ENAMETOOLONG: "File name too long",
      };
      return process.platform !== "win32" && RUST_IO[e.code] && typeof e.errno === "number"
        ? `${RUST_IO[e.code]} (os error ${Math.abs(e.errno)})`
        : e.message;
    }

    // As Rust's `git_config_failure`: the error of a `git config` that failed
    // otherwise than "unset" (exit 1): git's stderr, never an empty message.
    function devGitConfigFailure(r) {
      const stderr = (r.stderr || "").trim();
      if (stderr) return stderr;
      return r.status === null ? "git config was killed by a signal" : `git config exited with ${r.status}`;
    }

    // The commit template's path as git resolves it, like Rust's
    // `commit_template_path_inner`: `git config --path` expands `~/` and
    // `~user/` as `git commit` does; a relative path is relative to the top of
    // the working tree (the cwd in a bare repository); exit status 1 means
    // unset; any other failure (an unknown `~user`) is an error. With the
    // directory git config was read from, where the rest is read too.
    // -> { configDir, path: string | null } | { error }
    function devCommitTemplatePath(rawCwd) {
      const ioWording = rustIoWording;
      // As Rust's `safe_repo_dir(cwd)`: an existing absolute directory,
      // canonicalized (so the bare-repository fallback below matches Rust's).
      // Not trimmed (a directory name may end with a space); blank is empty.
      const cwd = typeof rawCwd === "string" ? rawCwd : "";
      if (!cwd.trim()) return { error: "invalid cwd: cwd must not be empty" };
      // Only the one line ending git prints after a value.
      const withoutLineEnd = (s) => (s || "").replace(/\r?\n$/, "");
      // Absolute as Rust's `Path::is_absolute`: on Windows a drive or UNC
      // prefix is required (`/foo` and `\\foo` are rooted, not absolute).
      const WIN_ABSOLUTE = /^[A-Za-z]:[\\/]|^[\\/]{2}/;
      const absolute = (p) => (process.platform === "win32" ? WIN_ABSOLUTE.test(p) : isAbsolute(p));
      if (!absolute(cwd)) return { error: `invalid cwd: cwd must be absolute (got: ${cwd})` };
      let at;
      try {
        at = realpathSync(cwd);
        if (!statSync(at).isDirectory()) return { error: "invalid cwd: not a directory" };
      } catch (e) {
        return { error: `invalid cwd: cwd does not resolve: ${ioWording(e)}` };
      }
      // The directory a relative template is relative to, as Rust's
      // `repo_base_dir`: the top of the working tree, or a bare repository's
      // own directory; git's error otherwise (used only for a relative value).
      const baseDir = () => {
        const t = spawnSync(GIT, ["rev-parse", "--show-toplevel"], { cwd: at, encoding: "utf-8" });
        if (t.error) return { error: ioWording(t.error) };
        const shown = t.status === 0 ? withoutLineEnd(t.stdout) : "";
        if (shown) return { dir: shown };
        const b = spawnSync(GIT, ["rev-parse", "--is-bare-repository"], { cwd: at, encoding: "utf-8" });
        const d = spawnSync(GIT, ["rev-parse", "--absolute-git-dir"], { cwd: at, encoding: "utf-8" });
        const gitDir = d.status === 0 ? withoutLineEnd(d.stdout) : "";
        if (b.status === 0 && (b.stdout || "").trim() === "true" && gitDir) return { dir: gitDir };
        return { error: (t.stderr || "").trim() || "git rev-parse --show-toplevel failed" };
      };
      const base = baseDir();
      // From that base: an `:(optional)` relative value is checked where
      // `git commit` resolves it, not in a subfolder the client named.
      const configDir = base.dir ?? at;
      const r = spawnSync(GIT, ["config", "--path", "commit.template"], { cwd: configDir, encoding: "utf-8" });
      // git could not be run at all: its spawn error, in Rust's wording.
      if (r.error) return { error: ioWording(r.error) };
      if (r.status !== 0) {
        // Unset, or an `:(optional)` file that does not exist: nothing to import.
        if (r.status === 1) return { configDir, path: null };
        return { error: devGitConfigFailure(r) };
      }
      // Only the line ending git prints: spaces of a quoted value are the path's.
      const raw = withoutLineEnd(r.stdout);
      if (!raw) return { configDir, path: null };
      if (absolute(raw)) return { configDir, path: raw };
      if (base.error !== undefined) return { error: base.error };
      const top = base.dir;
      // As Rust's `Path::join`: the raw components, not normalized (`..` is
      // left to the OS, which follows symlinks), with one separator.
      if (process.platform === "win32") {
        // A prefix of its own (`D:foo`, `\\\\srv\\share`) replaces `top`; a
        // rooted `/foo` keeps only `top`'s prefix (its drive or UNC share).
        if (/^[A-Za-z]:|^[\\/]{2}/.test(raw)) return { configDir, path: raw };
        if (/^[\\/]/.test(raw)) {
          const prefix = /^[\\/]{2}[^\\/]+[\\/][^\\/]+|^[A-Za-z]:/.exec(top)?.[0] ?? "";
          return { configDir, path: prefix + raw };
        }
        return { configDir, path: /[\\/]$/.test(top) ? top + raw : top + sep + raw };
      }
      return { configDir, path: top.endsWith(sep) ? top + raw : top + sep + raw };
    }

    // As Rust's `config_entries`: every git config entry whose key matches
    // `pattern`, read in `dir`, in git's order (the last one wins); `git
    // commit` checks each of them, not only the last one.
    // -> { entries: { key, value: Buffer | null }[] } | { error }
    function devConfigEntries(dir, pattern) {
      // `-z`: each entry is `key\nvalue\0`, or `key\0` for a key with no value.
      // Bytes: a value need not be UTF-8 (the key is git's own, ASCII).
      const r = spawnSync(GIT, ["config", "-z", "--get-regexp", pattern], { cwd: dir });
      if (r.error) return { error: rustIoWording(r.error) };
      if (r.status !== 0) {
        if (r.status === 1) return { entries: [] };
        return { error: devGitConfigFailure({ status: r.status, stderr: r.stderr.toString("utf-8") }) };
      }
      const entries = [];
      const out = r.stdout;
      for (let start = 0; start < out.length; ) {
        let end = out.indexOf(0, start);
        if (end < 0) end = out.length;
        const entry = out.subarray(start, end);
        start = end + 1;
        if (entry.length === 0) continue;
        const nl = entry.indexOf(0x0a);
        entries.push(
          nl < 0
            ? { key: entry.toString("utf-8"), value: null }
            : { key: entry.subarray(0, nl).toString("utf-8"), value: entry.subarray(nl + 1) },
        );
      }
      return { entries };
    }

    // As Rust's `comment_prefix_from`: the comment prefix one entry sets.
    // -> { prefix: string | null } | { error }
    function devCommentPrefixFrom({ key, value }, modern) {
      if (value === null) return { error: `missing value for '${key}'` };
      if (/^auto$/i.test(value.toString("latin1"))) return { prefix: null };
      if (!modern && value.length !== 1) return { error: "core.commentChar should only be one character" };
      if (value.length === 0) return { error: `${key} must have at least one character` };
      if (value.includes(0x0a)) return { error: `${key} cannot contain newline` };
      // A prefix that is not UTF-8 starts no line of a UTF-8 template: none.
      try {
        return { prefix: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value) };
      } catch {
        return { prefix: null };
      }
    }

    // As Rust's `template_cleanup_inner`: the comment prefix, `commit.verbose`
    // and the cleanup mode `git commit` applies to an edited template, read where the
    // template's path was. From git 2.45 `core.commentChar` and
    // `core.commentString` are aliases, the last one set wins; an older git
    // reads `core.commentChar` only, one byte long. `#` when unset, null for
    // `auto` (any case); cleanup `strip` (for `default` or unset too),
    // `whitespace`, `verbatim` or `scissors`; git's error for a value it
    // refuses. -> { prefix: string | null, verbose, cleanup } | { error }
    // Each key's entries are checked in git's order; across keys the order is
    // fixed (comment keys, verbose, cleanup), as in Rust.
    async function devTemplateCleanup(dir, content) {
      const v = await gitVersionOnce();
      // An unparsable version is a current git (see Rust). The old-git branch
      // below is unit-tested on the Rust side (`comment_prefix_tests`).
      const modern = v === null || v[0] > 2 || (v[0] === 2 && v[1] >= 45);
      const c = devConfigEntries(dir, modern ? "^core\\.comment(char|string)$" : "^core\\.commentchar$");
      if (c.error !== undefined) return c;
      // Each entry is checked, as git does while it reads them; the last wins.
      let prefix = "#";
      let auto = false;
      for (const entry of c.entries) {
        auto = entry.value !== null && /^auto$/i.test(entry.value.toString("latin1"));
        const one = devCommentPrefixFrom(entry, modern);
        if (one.error !== undefined) return one;
        prefix = one.prefix;
      }
      // `auto` picks its character once the config is read, from the template.
      const autoFailure = () =>
        auto && !devAutoCommentCharFree(content)
          ? { error: "unable to select a comment character that is not used\nin the current commit message" }
          : null;
      // Read with the rest of git's config too, before the cleanup mode.
      const vb = devCommitVerbose(dir);
      if (vb.error !== undefined) return vb;
      const verbose = vb.verbose;
      const m = devConfigEntries(dir, "^commit\\.cleanup$");
      if (m.error !== undefined) return m;
      // A key with no value is refused wherever it is; only the last value's
      // mode is checked, as `git commit` reads it once the config is read.
      const valueless = m.entries.find((e) => e.value === null);
      if (valueless) return { error: `missing value for '${valueless.key}'` };
      const last = m.entries[m.entries.length - 1];
      if (!last) return autoFailure() ?? { prefix, verbose, cleanup: "strip" };
      const mode = last.value.toString("utf-8");
      // A template is loaded for the editor, where `default` strips.
      if (mode === "default" || mode === "strip") return autoFailure() ?? { prefix, verbose, cleanup: "strip" };
      if (mode === "whitespace" || mode === "verbatim" || mode === "scissors") return autoFailure() ?? { prefix, verbose, cleanup: mode };
      return { error: `Invalid cleanup mode ${mode}` };
    }

    // As Rust's `auto_comment_char_free`: git's `adjust_comment_line_char`
    // finds a character (`#` when the message holds none, else the first of
    // `#;@!$%^&|:` that starts no line), or stops on none left.
    function devAutoCommentCharFree(message) {
      if (!message.includes("#")) return true;
      const used = new Set([message[0]]);
      for (let i = 0; i + 1 < message.length; i++) {
        if (message[i] === "\n" || message[i] === "\r") used.add(message[i + 1]);
      }
      return [..."#;@!$%^&|:"].some((c) => !used.has(c));
    }

    // As Rust's `commit_verbose_inner`: `commit.verbose` as `git commit`
    // reads it (a bool or a number, the last one set; above 0 is verbose),
    // normalized by `git config --bool-or-int` (older gits know it too; `--type=` is 2.18+), whose error is git's.
    // -> { verbose: boolean } | { error }
    function devCommitVerbose(dir) {
      const r = spawnSync(GIT, ["config", "--bool-or-int", "--get", "commit.verbose"], { cwd: dir, encoding: "utf-8" });
      if (r.error) return { error: rustIoWording(r.error) };
      if (r.status !== 0) {
        if (r.status === 1) return { verbose: false };
        return { error: devGitConfigFailure(r) };
      }
      const value = (r.stdout || "").trim();
      if (value === "true") return { verbose: true };
      if (value === "false") return { verbose: false };
      return { verbose: /^[+-]?\d+$/.test(value) && Number(value) > 0 };
    }

    // POST /api/read-commit-template  { cwd }
    //   -> { content: null } when unset, else { content, commentPrefix, cleanup, verbose }
    // Mirrors commands::read::read_commit_template: the path comes from git
    // config, never from the client, and only a small regular file is read.
    if (url.pathname === "/api/read-commit-template" && req.method === "POST") {
      // An empty cwd gets Rust's message from devCommitTemplatePath.
      const { cwd } = await readBody(req);
      const found = devCommitTemplatePath(cwd);
      if (found.error !== undefined) return jsonResponse(req, res, { error: found.error }, 400);
      const path = found.path;
      if (path === null) return jsonResponse(req, res, { content: null });
      // As Rust: opened once (non-blocking, so a FIFO does not hang the
      // open), checked and read through that descriptor, never past the cap.
      const MAX = 64 * 1024;
      let fd = null;
      try {
        fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
        const st = fstatSync(fd);
        const notSmall = () =>
          jsonResponse(req, res, { error: `Commit template is not a small regular file: ${path}` }, 400);
        if (!st.isFile() || st.size > MAX) return notSmall();
        const buf = Buffer.alloc(MAX + 1);
        let n = 0;
        for (let got; n < buf.length && (got = readSync(fd, buf, n, buf.length - n, null)) > 0; ) n += got;
        if (n > MAX) return notSmall();
        const bytes = buf.subarray(0, n);
        // As Rust's `read_to_string`: refuse a file that is not valid UTF-8
        // (no U+FFFD substitution), and keep a BOM as it is.
        let content;
        try {
          content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          return jsonResponse(req, res, { error: `Failed to read commit template ${path}: stream did not contain valid UTF-8` }, 400);
        }
        const how = await devTemplateCleanup(found.configDir, content);
        if (how.error !== undefined) return jsonResponse(req, res, { error: how.error }, 400);
        return jsonResponse(req, res, { content, commentPrefix: how.prefix, cleanup: how.cleanup, verbose: how.verbose });
      } catch (e) {
        return jsonResponse(req, res, { error: `Failed to read commit template ${path}: ${e.message}` }, 400);
      } finally {
        if (fd !== null) closeSync(fd);
      }
    }

    // POST /api/git-config-identity  { cwd } -> [name, email]
    // Mirrors commands::read::git_config_identity, including its refusal: an
    // unset name or email is an error, not an empty pair. Same audit finding.
    if (url.pathname === "/api/git-config-identity" && req.method === "POST") {
      const { cwd } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const at = resolve(cwd);
      const read = (key) =>
        (spawnSync(GIT, ["config", key], { cwd: at, encoding: "utf-8" }).stdout || "").trim();
      const name = read("user.name");
      const email = read("user.email");
      if (!name || !email) {
        return jsonResponse(
          req,
          res,
          { error: "git user.name or user.email is not configured" },
          500,
        );
      }
      return jsonResponse(req, res, [name, email]);
    }

    // GET /api/git-file-diff?cwd=<path>&path=<file>&from=<hash>&to=<hash>
    if (url.pathname === "/api/git-file-diff" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const filePath = url.searchParams.get("path");
      const fromHash = url.searchParams.get("from");
      const toHash = url.searchParams.get("to");
      if (!cwd || !filePath) return jsonResponse(req, res, { error: "Missing params" }, 400);
      // Step for step `git_file_diff` (src-tauri/src/commands/read.rs), same
      // messages: an empty revision, one starting with `-` (git would read it
      // as an option) or holding a control character (it would split the
      // batch request below) is refused.
      for (const [name, rev] of [["fromHash", fromHash], ["toHash", toHash]]) {
        if (!rev || rev.trim() === "") return jsonResponse(req, res, { error: `${name} must not be empty` }, 400);
        if (rev.startsWith("-") || /[\u0000-\u001f\u007f-\u009f]/.test(rev)) {
          return jsonResponse(req, res, { error: `invalid ${name}: ${rev}` }, 400);
        }
      }
      let gitPath;
      let fromName = null;
      let toName = null;
      try {
        const guarded = pathInCommits(repoRegistry.requireOpened(cwd), filePath, { safeRepoPath });
        const root = realpathSync.native(cwd);
        if (guarded === root) throw new Error("path must not be the repository root");
        gitPath = repoRelativePath(cwd, root, filePath, guarded);
        const fp = url.searchParams.get("fromPath");
        const tp = url.searchParams.get("toPath");
        if (fp !== null) fromName = historicalPath("fromPath", fp);
        if (tp !== null) toName = historicalPath("toPath", tp);
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
      const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
      try {
        const resolvedCwd = resolve(cwd);
        // `path` is relative to `cwd`, the log's names to the top level, where
        // everything below runs — from the path git prints, not a resolved one.
        const shown = spawnSync(GIT, ["rev-parse", "--show-toplevel", "--show-prefix"], {
          cwd: resolvedCwd, encoding: "utf-8",
        });
        if (shown.status !== 0) throw new Error(`not a git repository: ${(shown.stderr || "").trim()}`);
        const [top = "", prefix = ""] = (shown.stdout || "").split("\n");
        const ownPath = prefix + gitPath;
        fromName ??= ownPath;
        toName ??= ownPath;

        // Both revisions and both names in one `cat-file --batch-check`; a
        // name holding a newline cannot travel in that line-based request and
        // is looked up on its own.
        const names = [fromName, toName];
        const revs = [fromHash, toHash];
        const request =
          revs.map((r) => `${r}^{commit}\n`).join("") +
          names.map((n, i) => (n.includes("\n") ? "" : `${revs[i]}^{commit}:${n}\n`)).join("");
        const batch = spawnSync(GIT, ["cat-file", "--batch-check"], { cwd: top, encoding: "utf-8", input: request });
        if (batch.status !== 0) throw new Error(`git cat-file failed: ${(batch.stderr || "").trim()}`);
        const lines = (batch.stdout || "").split("\n");
        let li = 0;
        // `(oid, type)`, or null for `missing` / `ambiguous`.
        const checkLine = (line) => {
          if (line === undefined || line.endsWith(" missing") || line.endsWith(" ambiguous")) return null;
          const [oid, kind] = line.split(" ");
          return kind === undefined ? null : { oid, kind };
        };
        const commits = revs.map((r) => {
          const found = checkLine(lines[li++]);
          if (!found || found.kind !== "commit") throw badRequest(`unknown revision: ${r}`);
          return found.oid;
        });
        const [fromType, toType] = names.map((n, i) => {
          if (n.includes("\n")) {
            const r = spawnSync(GIT, ["cat-file", "-t", `${commits[i]}:${n}`], { cwd: top, encoding: "utf-8" });
            return r.status === 0 ? (r.stdout || "").trim() : null;
          }
          return checkLine(lines[li++])?.kind ?? null;
        });
        const [from, to] = commits;
        if (fromType === null && toType === null) throw badRequest(`${filePath} not found at either commit`);
        if (fromType === "tree" || toType === "tree") {
          throw badRequest(`${filePath} is a directory, not a file`);
        }
        // Literal pathspecs; external diff, colour and textconv off — the
        // output is parsed, never shown as is.
        const args = [...PATCH_CONFIG, "--literal-pathspecs", "diff", "--no-textconv", ...PATCH_FLAGS];
        if (fromName !== toName && fromType !== null && toType !== null) {
          // Renamed in between: blob to blob, so the hunks are the content change.
          args.push(`${from}:${fromName}`, `${to}:${toName}`);
        } else {
          // One name, or only one side holds the file: a plain pathspec diff.
          args.push(from, to, "--", fromType !== null ? fromName : toName);
        }
        // Stream via spawn, then cap like the Rust side: a whole-file rewrite
        // between two distant commits can be large.
        const { text: stdout, truncatedFromBytes } = truncateDiffOutput(
          await gitSpawnBytes(args, top),
        );

        // Bounded hunk bodies: `--- x`/`+++ x` inside a hunk is content, and a
        // "" past the counts never becomes a phantom context line (which would
        // make `git apply` reject the patch). See devParseDiffHunks.
        const { hunks } = devParseDiffHunks(await loadDevCore(), stdout);

        const body = { path: filePath, hunks };
        if (truncatedFromBytes !== undefined) body.truncatedFromBytes = truncatedFromBytes;
        return jsonResponse(req, res, body);
      } catch (err) {
        // Identical revisions exit 0 with no output and never land here. Report
        // a failure (400 for a revision git cannot resolve), as the Rust command
        // does, rather than an empty diff that reads as "no changes".
        return jsonResponse(req, res, { error: err.message }, err.status ?? 500);
      }
    }

    // POST /api/git-discard  { cwd, paths, untracked? }
    // Pour les fichiers non-suivis (untracked), utiliser git clean -f
    // Pour les fichiers suivis modifiés, utiliser git restore (ou checkout --)
    if (url.pathname === "/api/git-discard" && req.method === "POST") {
      const { cwd, paths, untracked, snapshotsEnabled } = await readBody(req);
      if (!cwd || !paths) return jsonResponse(req, res, { error: "Missing cwd or paths" }, 400);
      // Without a name, `git clean -f` deletes every untracked file.
      if (paths.length === 0) return jsonResponse(req, res, { ok: true, snapshot: null });
      try {
        const resolvedCwd = resolve(cwd);
        const snapshot = snapshotBefore(resolvedCwd, snapshotsEnabled, "discard", `Discard ${paths.length} file(s)`);
        if (untracked) {
          // Fichiers non-suivis → git clean -f
          execFileSync(GIT, ["--literal-pathspecs", "clean", "-f", "--", ...paths], { cwd: resolvedCwd, encoding: "utf-8" });
        } else {
          // Fichiers suivis modifiés → git restore
          execFileSync(GIT, ["--literal-pathspecs", "restore", "--", ...paths], { cwd: resolvedCwd, encoding: "utf-8" });
          // A submodule pointer change is not reset by `git restore`; reset the
          // submodule's working HEAD to the index SHA for any declared submodule.
          const subPaths = new Set(
            existsSync(join(resolvedCwd, ".gitmodules")) ? declaredPaths(gitmodulesEntries(resolvedCwd, GIT)) : [],
          );
          const toReset = paths.filter((p) => subPaths.has(p));
          if (toReset.length) {
            const r = spawnSync(GIT, ["--literal-pathspecs", "submodule", "update", "--force", "--", ...toReset], {
              cwd: resolvedCwd,
              encoding: "utf-8",
            });
            if (r.status !== 0) {
              throw new Error(`git submodule update failed: ${r.stderr || r.error?.message || "unknown error"}`);
            }
          }
        }
        return jsonResponse(req, res, { ok: true, snapshot });
      } catch (err) {
        return jsonResponse(req, res, { error: err.message, stderr: err.stderr }, 500);
      }
    }

    // POST /api/git-gitignore  { cwd, path }
    // Ajoute le chemin au fichier .gitignore du repo
    if (url.pathname === "/api/git-gitignore" && req.method === "POST") {
      const { cwd, path: filePath } = await readBody(req);
      if (!cwd || !filePath) return jsonResponse(req, res, { error: "Missing cwd or path" }, 400);
      // Mirrors the guard in the Rust `git_add_to_gitignore` (issue #183): the
      // entry becomes one line of a config file, so a newline inside it would
      // silently add rules the user never asked for.
      if (/[\r\n]/.test(filePath)) {
        return jsonResponse(req, res, { error: "gitignore entry must be a single line" }, 400);
      }
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      const gitignorePath = orRefuse(req, res, () => writable(safeRepoPath(dir.path, ".gitignore"), ".gitignore"));
      if (gitignorePath === null) return;
      try {
        // Lire le .gitignore existant (ou créer vide)
        // latin1 maps each byte to one character and back: a file that is not
        // UTF-8 keeps its bytes. Mirrors the Rust side.
        const entry = Buffer.from(filePath, "utf-8").toString("latin1");
        let existing = "";
        try { existing = readFileSync(gitignorePath, "latin1"); }
        catch (e) { if (e.code !== "ENOENT") throw e; }
        // Vérifier si l'entrée existe déjà
        const lines = existing.split(/\r?\n/);
        if (!lines.includes(entry)) {
          const newContent = existing.endsWith("\n") || existing === ""
            ? existing + entry + "\n"
            : existing + "\n" + entry + "\n";
          writeFileSync(gitignorePath, newContent, "latin1");
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-show?cwd=<path>&hash=<commit>
    if (url.pathname === "/api/git-show" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const hash = url.searchParams.get("hash");
      if (!cwd || !hash) return jsonResponse(req, res, { error: "Missing cwd or hash param" }, 400);
      // Rust's `validate_revision("hash", …)`.
      if (!hash.trim()) return jsonResponse(req, res, { error: "hash must not be empty" }, 400);
      if (hash.startsWith("-") || /\p{Cc}/u.test(hash)) {
        return jsonResponse(req, res, { error: `invalid hash: ${hash}` }, 400);
      }

      try {
        const resolvedCwd = resolve(cwd);
        // Use -m --first-parent to handle merge commits (otherwise diff is empty/combined).
        // Stream stdout via spawn — execSync's maxBuffer (10 MB) is exceeded by large
        // merge commits in monorepos and causes a 500.
        const stdout = await gitSpawn(
          [
            ...PATCH_CONFIG,
            "-c", "log.diffMerges=first-parent",
            "-c", "log.showRoot=true",
            "show", "-m", "--first-parent", "--format=", "--no-show-signature", "--no-textconv",
            ...PATCH_FLAGS,
            hash,
          ],
          resolvedCwd,
        );

        // Rust's `git_show` parses with `parse_multi_file_diff`, no cap.
        const diffs = devParseMultiFileDiff(await loadDevCore(), stdout);

        return jsonResponse(req, res, diffs);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-combined-diff  { cwd, hashes, paths? }  → CombinedDiff
    // Mirrors `git_combined_diff` (commands/combined.rs + combined/): see
    // `devCombinedDiff`. Refused input → 400, any other failure → 500.
    if (url.pathname === "/api/git-combined-diff" && req.method === "POST") {
      const { cwd, hashes, paths } = await readBody(req);
      const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
      if (typeof cwd !== "string" || !cwd || !strings(hashes) || (paths != null && !strings(paths))) {
        return jsonResponse(req, res, { error: "Missing cwd or hashes" }, 400);
      }
      try {
        return jsonResponse(req, res, await devCombinedDiff(resolve(cwd), hashes, paths ?? null));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, err instanceof CombinedInputError ? 400 : 500);
      }
    }

    // GET /api/git-file-lineage?cwd=<path>&path=<root-relative file>
    // Mirrors `git_file_lineage` (commands/combined.rs + combined/lineage.rs):
    // see `devFileLineage`. Refused input → 400, any other failure → 500.
    if (url.pathname === "/api/git-file-lineage" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const path = url.searchParams.get("path");
      if (!cwd || path === null) return jsonResponse(req, res, { error: "Missing cwd or path" }, 400);
      try {
        return jsonResponse(req, res, await devFileLineage(resolve(cwd), path));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, err instanceof CombinedInputError ? 400 : 500);
      }
    }

    // GET /api/git-branches?cwd=<path>&defaultBranch=<name>
    if (url.pathname === "/api/git-branches" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        // Settings > Git > Default Branch is tried first (#136).
        const mainName = resolveDefaultBranchName(resolvedCwd, url.searchParams.get("defaultBranch"));

        // KEEP IN SYNC with git_branches in src-tauri/src/commands/ops.rs —
        // same positional field order and date format must be used in both.
        // Passed as a single argv element (no shell) — `mainName` can come
        // from a user-configured setting, so it must never be interpolated
        // into a shell string.
        const format = `%(HEAD)%(refname)\x1f%(upstream:short)\x1f%(upstream:track,nobracket)\x1f%(objectname:short) %(subject)\x1f%(committerdate:iso-strict)\x1f%(ahead-behind:${mainName})\x1f%(symref)`;
        const branchResult = spawnSync(GIT, ["branch", "-a", `--format=${format}`], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        if (branchResult.status !== 0) {
          throw new Error(branchResult.stderr || `git branch exited with ${branchResult.status}`);
        }
        const stdout = branchResult.stdout;

        const mainCounts = new Map();
        const rawBranches = [];
        for (const line of stdout.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          const isCurrent = trimmed.startsWith("*");
          const rest = isCurrent ? trimmed.substring(1) : trimmed;
          const parts = rest.split("\x1f");
          if (parts.length < 4) continue;

          const fullRef = parts[0];
          const upstream = parts[1] || null;
          const trackInfo = parts[2] || "";
          const lastCommit = parts[3] || "";
          const lastCommitDate = parts[4] || "";
          const mainCount = parseInt((parts[5] || "0").split(/\s+/)[0], 10) || 0;

          // Skip symbolic refs (`refs/remotes/<remote>/HEAD`) — not branches.
          // KEEP IN SYNC with ops.rs.
          if (parts[6]) continue;

          let ahead = 0, behind = 0;
          for (const part of trackInfo.split(", ")) {
            if (part.startsWith("ahead ")) ahead = parseInt(part.substring(6)) || 0;
            if (part.startsWith("behind ")) behind = parseInt(part.substring(7)) || 0;
          }

          // Classify from the full refname (any remote, not only "origin") and
          // strip it to the display name: refs/heads/x → x, refs/remotes/o/x → o/x.
          const isRemote = fullRef.startsWith("refs/remotes/");
          const cleanName = isRemote
            ? fullRef.slice("refs/remotes/".length)
            : fullRef.replace(/^refs\/heads\//, "");

          mainCounts.set(cleanName, mainCount);

          rawBranches.push({
            name: cleanName,
            isCurrent,
            isRemote,
            upstream,
            ahead,
            behind,
            mainCommitCount: 0,
            lastCommit,
            lastCommitDate,
          });
        }

        const branches = rawBranches.map((b) => {
          if (b.isRemote) {
            b.mainCommitCount = mainCounts.get(b.name) || 0;
          } else if (b.upstream) {
            b.mainCommitCount = mainCounts.get(b.upstream) || 0;
          } else {
            b.mainCommitCount = 0;
          }
          return b;
        });

        return jsonResponse(req, res, branches);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-create-branch  { cwd, name, checkout, startPoint? }
    if (url.pathname === "/api/git-create-branch" && req.method === "POST") {
      const { cwd, name, checkout, startPoint } = await readBody(req);
      if (!cwd || !name) return jsonResponse(req, res, { error: "Missing cwd or name" }, 400);
      if (refusedRef(req, res, name, startPoint ?? "")) return;
      try {
        const resolvedCwd = resolve(cwd);
        const sp = startPoint ? [startPoint] : [];
        if (checkout) {
          execFileSync(GIT, ["checkout", "-b", name, ...sp], { cwd: resolvedCwd });
        } else {
          execFileSync(GIT, ["branch", name, ...sp], { cwd: resolvedCwd });
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-switch-branch  { cwd, name }
    if (url.pathname === "/api/git-switch-branch" && req.method === "POST") {
      const { cwd, name, snapshotsEnabled } = await readBody(req);
      if (!cwd || !name) return jsonResponse(req, res, { error: "Missing cwd or name" }, 400);
      if (refusedRef(req, res, name)) return;
      try {
        const resolvedCwd = resolve(cwd);
        // `origin/-f` is listed as `-f`, which drops uncommitted changes.
        const snapshot = snapshotBefore(resolvedCwd, snapshotsEnabled, "checkout", `Switch to ${name}`);
        // `--`: without a branch of that name, git would restore a file of it.
        execFileSync(GIT, ["checkout", name, "--"], { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, { ok: true, snapshot });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-delete-branch  { cwd, name, force }
    if (url.pathname === "/api/git-delete-branch" && req.method === "POST") {
      const { cwd, name, force } = await readBody(req);
      if (!cwd || !name) return jsonResponse(req, res, { error: "Missing cwd or name" }, 400);
      if (refusedRef(req, res, name)) return;
      try {
        const resolvedCwd = resolve(cwd);
        const flag = force ? "-D" : "-d";
        execFileSync(GIT, ["branch", flag, name], { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-delete-remote-branch  { cwd, remote, name }
    if (url.pathname === "/api/git-delete-remote-branch" && req.method === "POST") {
      const { cwd, remote, name } = await readBody(req);
      if (!cwd || remote == null || !name) return jsonResponse(req, res, { error: "Missing cwd, remote, or name" }, 400);
      const dir = openedDir(req, res, cwd);
      if (!dir || refusedRemote(req, res, dir.path, remote) || refusedRef(req, res, name)) return;
      try {
        const resolvedCwd = dir.path;
        // The remote chose this name.
        devValidateBranchName(name);
        execFileSync("git", ["push", remote, "--delete", `refs/heads/${name}`], { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-rename-branch  { cwd, oldName, newName }
    if (url.pathname === "/api/git-rename-branch" && req.method === "POST") {
      const { cwd, oldName, newName } = await readBody(req);
      if (!cwd || !oldName || !newName) return jsonResponse(req, res, { error: "Missing cwd, oldName or newName" }, 400);
      if (refusedRef(req, res, oldName, newName)) return;
      try {
        const resolvedCwd = resolve(cwd);
        execFileSync(GIT, ["branch", "-m", oldName, newName], { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-stash  { cwd, message? }
    if (url.pathname === "/api/git-stash" && req.method === "POST") {
      const { cwd, message, identity } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const resolvedCwd = resolve(cwd);
        const args = ["stash", "push", "--include-untracked"];
        const trimmed = typeof message === "string" ? message.trim() : "";
        if (trimmed) {
          args.push("-m", trimmed);
        }
        execFileSync("git", [...as, ...args], { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-stash-pop  { cwd }
    if (url.pathname === "/api/git-stash-pop" && req.method === "POST") {
      const { cwd } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        execSync("git stash pop", { cwd: resolvedCwd, encoding: "utf-8", shell: true });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-stash-list?cwd=<path>
    // Returns StashEntry[] — empty array when there are no stashes (not an error).
    if (url.pathname === "/api/git-stash-list" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        const out = execFileSync(
          "git",
          ["stash", "list", "--format=%H%x09%gd%x09%gs%x09%aI"],
          { cwd: resolvedCwd, encoding: "utf-8" },
        );
        // Mirror git_stash_list (Rust) parsing exactly so the parity test holds:
        //   - "On <branch>: <custom-message>"           → branch, custom message
        //   - "WIP on <branch>: <sha> <commit-subject>" → branch, subject (sha dropped)
        //   - "untracked files on <branch>: …"          → skipped (internal commit)
        const entries = [];
        out
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .forEach((line, i) => {
            const [hash, , subjectRaw, dateRaw] = line.split("\t");
            const subject = subjectRaw ?? "";
            if (subject.startsWith("untracked files on ")) return;
            // Strict ISO 8601 straight from git (%aI), same placeholder as the
            // Rust `git_stash_list` — see #151. Previously %ct + toISOString(),
            // which produced a valid but *different* ISO string (and used the
            // committer date where Rust used the author date).
            const date = dateRaw ?? "";
            let branch = "";
            let message = subject;
            if (subject.startsWith("On ")) {
              const colon = subject.indexOf(": ");
              if (colon !== -1) {
                branch = subject.slice(3, colon);
                message = subject.slice(colon + 2);
              }
            } else if (subject.startsWith("WIP on ")) {
              const colon = subject.indexOf(": ");
              if (colon !== -1) {
                branch = subject.slice(7, colon);
                const rest = subject.slice(colon + 2);
                // drop the leading "<sha> " from the commit message portion
                const sp = rest.indexOf(" ");
                message = sp !== -1 ? rest.slice(sp + 1) : rest;
              }
            }
            entries.push({ index: i, hash, message, branch, date });
          });
        return jsonResponse(req, res, entries);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-stash-apply  { cwd, index }
    if (url.pathname === "/api/git-stash-apply" && req.method === "POST") {
      const { cwd, index } = await readBody(req);
      if (!cwd || typeof index !== "number") {
        return jsonResponse(req, res, { error: "Missing cwd or index" }, 400);
      }
      try {
        const resolvedCwd = resolve(cwd);
        execFileSync("git", ["stash", "apply", `stash@{${index}}`], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-stash-drop  { cwd, index }
    if (url.pathname === "/api/git-stash-drop" && req.method === "POST") {
      const { cwd, index } = await readBody(req);
      if (!cwd || typeof index !== "number") {
        return jsonResponse(req, res, { error: "Missing cwd or index" }, 400);
      }
      try {
        const resolvedCwd = resolve(cwd);
        execFileSync("git", ["stash", "drop", `stash@{${index}}`], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-stash-clear  { cwd }
    if (url.pathname === "/api/git-stash-clear" && req.method === "POST") {
      const { cwd } = await readBody(req);
      if (!cwd) {
        return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      }
      try {
        const resolvedCwd = resolve(cwd);
        execFileSync("git", ["stash", "clear"], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-stash-show?cwd=<path>&index=<n>
    if (url.pathname === "/api/git-stash-show" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const idx = url.searchParams.get("index");
      if (!cwd || idx === null) {
        return jsonResponse(req, res, { error: "Missing cwd or index" }, 400);
      }
      try {
        const resolvedCwd = resolve(cwd);
        // The resolved GIT, streamed (no 1 MB maxBuffer), like /api/git-show.
        const out = await gitSpawn(
          [
            ...PATCH_CONFIG, "-c", "stash.showIncludeUntracked=true",
            "stash", "show", "-p", "--no-textconv", ...PATCH_FLAGS, `stash@{${parseInt(idx, 10)}}`,
          ],
          resolvedCwd,
        );
        return jsonResponse(req, res, { diff: out });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Git blame ────────────────────────────────────────
    if (req.method === "GET" && url.pathname === "/api/git-blame") {
      const cwd = url.searchParams.get("cwd");
      const filePath = url.searchParams.get("path");
      const algorithm = url.searchParams.get("algorithm") || "histogram";
      if (!cwd || !filePath) return jsonResponse(req, res, { error: "cwd and path required" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        const out = spawnSync(GIT, ["blame", "--porcelain", `--diff-algorithm=${algorithm}`, "--", filePath],
          { cwd: resolvedCwd, encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
        const raw = out.stdout || "";
        const lines = raw.split("\n");
        const blameLines = [];
        // Porcelain compaction: the metadata block (author/author-time/summary)
        // is only emitted the FIRST time a commit is seen in the output; later
        // hunks for the same commit carry just the header + content line. Carry
        // the metadata forward from the first sighting so it matches the Rust
        // backend (both the CLI parser in commands/read.rs and the libgit2 fast
        // path in git/libgit2.rs, which always resolves full commit metadata).
        const metaCache = new Map();
        let i = 0;
        while (i < lines.length) {
          const headerMatch = lines[i].match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)/);
          if (!headerMatch) { i++; continue; }
          const hash = headerMatch[1];
          const origLine = parseInt(headerMatch[2], 10);
          const finalLine = parseInt(headerMatch[3], 10);
          i++;
          let author = "";
          let authorDate = "";
          let summary = "";
          while (i < lines.length && !lines[i].startsWith("\t")) {
            if (lines[i].startsWith("author ")) author = lines[i].slice(7);
            else if (lines[i].startsWith("author-time ")) authorDate = lines[i].slice(12);
            else if (lines[i].startsWith("summary ")) summary = lines[i].slice(8);
            i++;
          }
          const content = i < lines.length ? lines[i].slice(1) : "";
          i++;

          if (!author && !authorDate && !summary) {
            const cached = metaCache.get(hash);
            if (cached) ({ author, authorDate, summary } = cached);
          } else {
            metaCache.set(hash, { author, authorDate, summary });
          }
          // 7 chars, matching the Rust backend (commands/read.rs: hash_full[..7]),
          // which is the path the shipped app actually uses.
          blameLines.push({ hash: hash.slice(0, 7), hashFull: hash, finalLine, origLine, author, authorDate, summary, content });
        }
        return jsonResponse(req, res, blameLines);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Git file log ───────────────────────────────────────
    if (req.method === "GET" && url.pathname === "/api/git-file-log") {
      const cwd = url.searchParams.get("cwd");
      const filePath = url.searchParams.get("path");
      const count = parseInt(url.searchParams.get("count") || "50", 10);
      if (!cwd || !filePath) return jsonResponse(req, res, { error: "cwd and path required" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        // Mirrors `git_file_log`: names included (`--name-only -z`), literal pathspec.
        const out = spawnSync(GIT, [
          "-c", "diff.relative=false", "--literal-pathspecs", "log", "--follow", "--name-only", "-z", "-n", String(count),
          FILE_LOG_NAMED_FORMAT, "--", filePath,
        ], { cwd: resolvedCwd, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 }); // as git-author-line-stats: Rust has no cap
        // Same failure as the Rust command, never an empty history.
        if (out.error) return jsonResponse(req, res, { error: `git log failed: ${out.error.message}` }, 500);
        if (out.status !== 0) return jsonResponse(req, res, { error: `git log failed: ${out.stderr || ""}` }, 500);
        return jsonResponse(req, res, parseFileLogNamed(out.stdout || ""));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-file-log-pickaxe?cwd=&path=&search=&mode=S|G
    if (req.method === "GET" && url.pathname === "/api/git-file-log-pickaxe") {
      const cwd = url.searchParams.get("cwd");
      const filePath = url.searchParams.get("path");
      const search = url.searchParams.get("search") || "";
      const mode = url.searchParams.get("mode") === "G" ? "-G" : "-S";
      if (!cwd || !filePath || !search) return jsonResponse(req, res, { error: "cwd, path, search required" }, 400);
      try {
        // Mirrors `git_file_log_pickaxe`: same named output as the file log.
        const out = spawnSync(GIT, [
          "-c", "diff.relative=false", "--literal-pathspecs", "log", "--follow", "--name-only", "-z", mode, search,
          FILE_LOG_NAMED_FORMAT, "--", filePath,
        ], { cwd: resolve(cwd), encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 });
        // Same failure as the Rust command, never an empty history.
        if (out.error) return jsonResponse(req, res, { error: `git log pickaxe failed: ${out.error.message}` }, 500);
        if (out.status !== 0) return jsonResponse(req, res, { error: `git log pickaxe failed: ${out.stderr || ""}` }, 500);
        return jsonResponse(req, res, parseFileLogNamed(out.stdout || ""));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-file-log-range?cwd=&path=&startLine=&endLine=
    if (req.method === "GET" && url.pathname === "/api/git-file-log-range") {
      const cwd = url.searchParams.get("cwd");
      const filePath = url.searchParams.get("path");
      const startLine = url.searchParams.get("startLine") || "1";
      const endLine = url.searchParams.get("endLine") || "1";
      if (!cwd || !filePath) return jsonResponse(req, res, { error: "cwd and path required" }, 400);
      try {
        const fmt = "%H\n%h\n%an\n%aI\n%s\n%b\n---END---";
        const range = `${startLine},${endLine}:${filePath}`;
        const out = spawnSync(GIT, ["log", "-L", range, `--format=${fmt}`],
          { cwd: resolve(cwd), encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
        return jsonResponse(req, res, parseFileLog(out.stdout || ""));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── GitHub REST API endpoints (no gh binary needed) ──────

    // POST /api/github-device-start — MOCK device flow (dev:web only).
    // Returns a static user code + verification URL. The frontend opens the URL
    // and starts polling; see /api/github-device-poll below.
    if (url.pathname === "/api/github-device-start" && req.method === "POST") {
      _mockGithubPolls = 0;
      // NOTE: verification_uri intentionally does NOT point at the real
      // github.com/login/device — this is a fake flow and a real code is never
      // issued. Sending the user to GitHub with a bogus code only confuses.
      return jsonResponse(req, res, {
        device_code: "mock-device-code",
        user_code: "DEV-MOCK",
        verification_uri: "about:blank#gitwand-dev-mock",
        verification_uri_complete: "",
        expires_in: 900,
        interval: 1,
      });
    }

    // POST /api/github-device-poll — MOCK: "pending" twice, then "success".
    // No real token is stored; this only unblocks UI iteration in dev:web.
    if (url.pathname === "/api/github-device-poll" && req.method === "POST") {
      _mockGithubPolls += 1;
      if (_mockGithubPolls < 3) {
        return jsonResponse(req, res, { status: "pending", login: "", error: "" });
      }
      return jsonResponse(req, res, { status: "success", login: "dev-user", error: "" });
    }

    // POST /api/github-token-present — MOCK: never "logged in" in dev:web.
    if (url.pathname === "/api/github-token-present" && req.method === "POST") {
      return jsonResponse(req, res, false);
    }

    // GET /api/gh-current-user — returns the authenticated GitHub login
    if (url.pathname === "/api/gh-current-user" && req.method === "GET") {
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token found. Run: gh auth login" }, 401);
        const resp = await githubFetch("/user", token);
        if (!resp.ok) {
          const text = await resp.text();
          return jsonResponse(req, res, { error: `GitHub API ${resp.status}: ${text}` }, 500);
        }
        const data = await resp.json();
        return jsonResponse(req, res, data.login ?? "");
      } catch (err) {
        console.error("[gh-current-user]", err.message);
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-my-prs  { repos, taskRepos }  -> MyPrsRepo[]
    // Mirrors `gh_my_prs` (commands/gh.rs); github.com origins only, like
    // `devGhBaseNwo`.
    if (url.pathname === "/api/gh-my-prs" && req.method === "POST") {
      try {
        const { repos, taskRepos } = await readBody(req);
        const paths = (v) => Array.isArray(v) && v.every((p) => typeof p === "string" && p !== "");
        if (!paths(repos) || !paths(taskRepos)) return jsonResponse(req, res, { error: "Missing repos or taskRepos" }, 400);
        return jsonResponse(req, res, await devGhMyPrs(repos, taskRepos));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 500);
      }
    }

    // POST /api/gh-task-prs  { cwd, branches }  -> TaskBranchPr[]
    // Mirrors `gh_task_prs` (commands/gh.rs); github.com origins only.
    if (url.pathname === "/api/gh-task-prs" && req.method === "POST") {
      const { cwd, branches } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      if (!Array.isArray(branches) || !branches.every((b) => typeof b === "string")) {
        return jsonResponse(req, res, { error: "Missing branches" }, 400);
      }
      try {
        return jsonResponse(req, res, await devGhTaskPrs(resolve(cwd), branches));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // GET /api/gh-list-prs?cwd=<path>&state=<open|closed|all>
    if (url.pathname === "/api/gh-list-prs" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const state = url.searchParams.get("state") || "open";
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      // `rest_list_prs`: one page of `limit + offset` (at most 100), then the
      // slice — the per-PR enrichment below runs for `limit` PRs at most, not
      // for a whole (parent) repo's list.
      // `gh_list_prs`: `limit.unwrap_or(10)`.
      const limit = Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "", 10) || 10);
      const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "", 10) || 0);
      const perPage = Math.min(100, Math.max(1, limit + offset));
      const apiState = state === "closed" || state === "merged" ? "closed" : state === "all" ? "all" : "open";
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token found. Run: gh auth login" }, 401);
        // `rest_list_prs`: the base repo (the fork parent for a fork), or the
        // fork lookup's error — a list built from origin would show numbers
        // every per-PR route then resolves in the parent.
        const nwo = await devRestBaseNwo(resolve(cwd), token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo from git remote origin" }, 400);
        // `list_page_plan`: start at the page holding `offset`.
        const merged = state === "merged";
        const firstPage = Math.floor(offset / perPage) + 1;
        const skipped = (firstPage - 1) * perPage;
        let fetched = [];
        if (merged) {
          // `merged_prs_page`: the search API pages merged PRs directly; each
          // number is then read as a pull request.
          const numbers = [];
          // The search API serves its first 1 000 results only.
          for (let page = firstPage; (page - 1) * perPage < 1000; page++) {
            const resp = await githubFetch(
              `/search/issues?q=${encodeURIComponent(`repo:${nwo} type:pr is:merged`)}&sort=updated&order=desc&per_page=${perPage}&page=${page}`,
              token,
            );
            if (!resp.ok) {
              const text = await resp.text();
              return jsonResponse(req, res, { error: `GitHub API ${resp.status}: ${text}` }, 500);
            }
            const items = (await resp.json())?.items ?? [];
            numbers.push(...items.map((i) => i.number));
            if (items.length < perPage || skipped + numbers.length >= limit + offset) break;
          }
          // Only the numbers the slice keeps are read as pull requests.
          for (const n of numbers.slice(offset - skipped, offset - skipped + limit)) {
            const resp = await githubFetch(`/repos/${nwo}/pulls/${n}`, token);
            if (!resp.ok) {
              const text = await resp.text();
              return jsonResponse(req, res, { error: `GitHub API ${resp.status}: ${text}` }, 500);
            }
            fetched.push(await resp.json());
          }
        } else {
          for (let page = firstPage; page < firstPage + 10; page++) {
            const resp = await githubFetch(
              `/repos/${nwo}/pulls?state=${apiState}&per_page=${perPage}&page=${page}&sort=updated&direction=desc`,
              token,
            );
            if (!resp.ok) {
              const text = await resp.text();
              return jsonResponse(req, res, { error: `GitHub API ${resp.status}: ${text}` }, 500);
            }
            const chunk = (await resp.json()) ?? [];
            fetched = fetched.concat(chunk);
            if (chunk.length < perPage || skipped + fetched.length >= limit + offset) break;
          }
        }
        const from = merged ? 0 : Math.max(0, offset - skipped);
        const raw = fetched.slice(from, from + limit);
        const prs = raw.map((pr) => ({
          number: pr.number,
          title: pr.title,
          state: pr.state,
          author: pr.user?.login ?? "",
          branch: pr.head?.ref ?? "",
          base: pr.base?.ref ?? "",
          draft: pr.draft ?? false,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
          url: pr.html_url,
          additions: pr.additions ?? 0,
          deletions: pr.deletions ?? 0,
          labels: (pr.labels ?? []).map((l) => l.name),
          assignees: (pr.assignees ?? []).map((a) => a.login).filter(Boolean),
          review_requested: (pr.requested_reviewers ?? []).map((r) => r.login).filter(Boolean),
          // `rest_pr_cross_repo`: the head is in another repository (a deleted fork too).
          crossRepo: pr.head?.repo
            ? String(pr.head.repo.full_name ?? "").toLowerCase() !== String(pr.base?.repo?.full_name ?? "").toLowerCase()
            : pr.head?.repo === null,
          // GitHub REST API /pulls does not expose reviewDecision (GraphQL-only via gh CLI).
          review_decision: "",
          // mergeable_state from list is null/unknown — filled in below via per-PR fetch.
          merge_state_status: "",
          // filled in below via check-runs API (parallel, one call per PR).
          checks_rollup: "",
          _head_sha: pr.head?.sha ?? "",
          _pr_number: pr.number,
        }));
        // Parallel enrichment: CI check-runs + per-PR mergeable_state.
        // The list endpoint returns mergeable_state null/unknown — need per-PR fetch.
        // Mirrors Rust rest_rollup_for_sha + rest_mergeable_state in github_api.rs.
        await Promise.all(prs.map(async (pr) => {
          const sha = pr._head_sha;
          const num = pr._pr_number;
          delete pr._head_sha;
          delete pr._pr_number;
          await Promise.all([
            // CI rollup
            (async () => {
              if (!sha) return;
              try {
                const r = await githubFetch(`/repos/${nwo}/commits/${sha}/check-runs?per_page=100`, token);
                if (!r.ok) return;
                const d = await r.json();
                const runs = d.check_runs ?? [];
                if (runs.length === 0) return;
                let pending = false;
                for (const run of runs) {
                  const outcome = (run.conclusion ?? "").toUpperCase();
                  if (["FAILURE","ERROR","CANCELLED","TIMED_OUT","ACTION_REQUIRED","STALE"].includes(outcome)) {
                    pr.checks_rollup = "FAILURE"; return;
                  }
                  if (!["SUCCESS","NEUTRAL","SKIPPED"].includes(outcome)) pending = true;
                  if (run.status && run.status !== "completed" && !run.conclusion) pending = true;
                }
                pr.checks_rollup = pending ? "PENDING" : "SUCCESS";
              } catch { /* best-effort */ }
            })(),
            // Mergeable state (list returns null/unknown — fetch single PR)
            (async () => {
              if (!num) return;
              try {
                const r = await githubFetch(`/repos/${nwo}/pulls/${num}`, token);
                if (!r.ok) return;
                const d = await r.json();
                const state = (d.mergeable_state ?? "").toUpperCase();
                if (state && state !== "UNKNOWN") pr.merge_state_status = state;
              } catch { /* best-effort */ }
            })(),
          ]);
        }));
        return jsonResponse(req, res, prs);
      } catch (err) {
        console.error("[gh-list-prs]", err.message);
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-count?cwd=<path>&state=<open|closed|merged|all>
    // Lightweight counter — single REST call with `per_page=1` reading the
    // `Link: rel="last"` header to derive the total. Avoids fetching the
    // PR objects themselves (mirrors the Rust `gh_pr_count` which uses a
    // GraphQL totalCount edge).
    if (url.pathname === "/api/gh-pr-count" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const stateRaw = (url.searchParams.get("state") || "open").toLowerCase();
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      // REST API doesn't have a "merged" filter — merged PRs live under
      // state=closed with merged_at != null. For "merged" the count needs
      // a one-page scan; for now we map merged → closed (over-counts by
      // the # of closed-but-not-merged PRs, acceptable for the dashboard
      // hint). TODO Phase 2: tighten via /search?q=is:merged.
      const state =
        stateRaw === "merged" ? "closed" :
        stateRaw === "all" ? "all" :
        stateRaw === "closed" ? "closed" : "open";
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, 0);
        // `rest_pr_count`: the base repo, like the list — and its error when
        // the fork lookup fails, as Rust returns it (`ghPrCount` shows 0 for
        // any failure, on both backends).
        let nwo;
        try { nwo = await devRestBaseNwo(resolve(cwd), token); }
        catch (e) { return jsonResponse(req, res, { error: e.message }, 500); }
        if (!nwo) return jsonResponse(req, res, 0);
        const resp = await githubFetch(`/repos/${nwo}/pulls?state=${state}&per_page=1`, token);
        if (!resp.ok) return jsonResponse(req, res, 0);
        const linkHeader = resp.headers.get("link") || "";
        // Parse `<...&page=N>; rel="last"` to extract the total page count
        // (which equals total items when per_page=1).
        const m = linkHeader.match(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/);
        if (m) return jsonResponse(req, res, parseInt(m[1], 10));
        // No Link header → fewer than per_page items on the first page;
        // count what we got.
        const data = await resp.json();
        return jsonResponse(req, res, Array.isArray(data) ? data.length : 0);
      } catch (err) {
        console.error("[gh-pr-count]", err.message);
        return jsonResponse(req, res, 0);
      }
    }

    // GET /api/gh-pr-freshness?cwd=<path>
    // Cheap "has the open-PR list changed?" probe for the branch-badge
    // background-drain cache (mirrors Rust `gh_pr_freshness_signal`): the
    // single most-recently-updated open PR plus the open PR count. Returns
    // null when the repo has zero open PRs or the token/remote can't be
    // resolved — the frontend treats that the same as "cache stale, redrain".
    if (url.pathname === "/api/gh-pr-freshness" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, null);
        // `rest_pr_freshness_signal`: the base repo, like the list — and its
        // error when the fork lookup fails, as Rust returns it
        // (`ghPrFreshnessSignal` reads any failure as "no signal").
        let nwo;
        try { nwo = await devRestBaseNwo(resolve(cwd), token); }
        catch (e) { return jsonResponse(req, res, { error: e.message }, 500); }
        if (!nwo) return jsonResponse(req, res, null);
        const topResp = await githubFetch(`/repos/${nwo}/pulls?state=open&per_page=1&page=1&sort=updated&direction=desc`, token);
        if (!topResp.ok) return jsonResponse(req, res, null);
        const topData = await topResp.json();
        if (!Array.isArray(topData) || topData.length === 0) return jsonResponse(req, res, null);
        // Count via the same Link-header trick as /api/gh-pr-count.
        const countResp = await githubFetch(`/repos/${nwo}/pulls?state=open&per_page=1`, token);
        let openCount = topData.length;
        if (countResp.ok) {
          const linkHeader = countResp.headers.get("link") || "";
          const m = linkHeader.match(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/);
          if (m) openCount = parseInt(m[1], 10);
        }
        return jsonResponse(req, res, {
          number: topData[0].number,
          updated_at: topData[0].updated_at,
          open_count: openCount,
        });
      } catch (err) {
        console.error("[gh-pr-freshness]", err.message);
        return jsonResponse(req, res, null);
      }
    }

    // POST /api/gh-create-pr
    // Body: { cwd, title, body, base?, head?, draft?, reviewers? }
    // Creates the PR via REST, then requests reviewers in a second call
    // (GitHub requires a POST to /requested_reviewers after creation).
    if (url.pathname === "/api/gh-create-pr" && req.method === "POST") {
      const payload = await readBody(req);
      const { cwd, title, body: prBody, base, head, draft, reviewers } = payload;
      if (!cwd || !title) return jsonResponse(req, res, { error: "Missing cwd or title" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token found. Run: gh auth login" }, 401);
        const repoCwd = resolve(cwd);
        const nwo = getRepoNwo(repoCwd);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo from git remote origin" }, 400);

        // Resolve head: default to current branch (git symbolic-ref HEAD)
        let headBranch = (head ?? "").trim();
        if (!headBranch) {
          const r = spawnSync(GIT, ["symbolic-ref", "--short", "HEAD"], { cwd: repoCwd, encoding: "utf-8" });
          if (r.status !== 0) return jsonResponse(req, res, { error: "Could not determine current branch" }, 500);
          headBranch = r.stdout.trim();
        }
        if (!headBranch) return jsonResponse(req, res, { error: "Empty head branch" }, 400);

        // Resolve base: explicit → repo's default branch on GitHub
        let baseBranch = (base ?? "").trim();
        if (!baseBranch) {
          const repoResp = await githubFetch(`/repos/${nwo}`, token);
          if (repoResp.ok) {
            const info = await repoResp.json();
            baseBranch = info.default_branch ?? "main";
          } else {
            baseBranch = "main";
          }
        }

        if (baseBranch === headBranch) {
          return jsonResponse(req, res, { error: `Base and head branches are the same (${headBranch})` }, 400);
        }

        // Create the PR
        const createResp = await fetch(`https://api.github.com/repos/${nwo}/pulls`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({
            title,
            body: prBody ?? "",
            base: baseBranch,
            head: headBranch,
            draft: draft === true,
          }),
        });
        if (!createResp.ok) {
          const text = await createResp.text();
          return jsonResponse(req, res, { error: `GitHub API ${createResp.status}: ${text}` }, 500);
        }
        const pr = await createResp.json();

        // Request reviewers (user logins and org/team-slug supported)
        const cleaned = Array.isArray(reviewers)
          ? reviewers.map((r) => String(r).trim().replace(/^@/, "")).filter(Boolean)
          : [];
        if (cleaned.length > 0) {
          const users = cleaned.filter((r) => !r.includes("/"));
          const teams = cleaned
            .filter((r) => r.includes("/"))
            .map((r) => r.split("/", 2)[1])
            .filter(Boolean);
          try {
            const rvResp = await fetch(
              `https://api.github.com/repos/${nwo}/pulls/${pr.number}/requested_reviewers`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${token}`,
                  Accept: "application/vnd.github+json",
                  "Content-Type": "application/json",
                  "X-GitHub-Api-Version": "2022-11-28",
                },
                body: JSON.stringify({ reviewers: users, team_reviewers: teams }),
              },
            );
            if (!rvResp.ok) {
              // PR was created — log the reviewer failure but don't surface it as a hard error.
              const text = await rvResp.text();
              console.warn(`[gh-create-pr] reviewers request failed: ${rvResp.status} ${text}`);
            }
          } catch (rvErr) {
            console.warn("[gh-create-pr] reviewers request threw:", rvErr.message);
          }
        }

        return jsonResponse(req, res, {
          number: pr.number,
          title: pr.title,
          state: pr.state,
          author: pr.user?.login ?? "",
          branch: pr.head?.ref ?? headBranch,
          base: pr.base?.ref ?? baseBranch,
          draft: pr.draft ?? false,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
          url: pr.html_url,
          additions: pr.additions ?? 0,
          deletions: pr.deletions ?? 0,
          labels: (pr.labels ?? []).map((l) => l.name),
        });
      } catch (err) {
        console.error("[gh-create-pr]", err.message);
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-issue-available?cwd=<path> — mirrors `gh_issue_available`:
    // a local check (origin is a GitHub remote), no request.
    if (url.pathname === "/api/gh-issue-available" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      return jsonResponse(req, res, getRepoNwo(resolve(cwd)) !== null);
    }

    // GET /api/gh-issue-targets?cwd=<path> — mirrors `gh_issue_targets`.
    if (url.pathname === "/api/gh-issue-targets" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        return jsonResponse(req, res, await devIssueTargets(resolve(cwd), token, true));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // POST /api/gh-create-issue { cwd, input } — mirrors `gh_create_issue`.
    if (url.pathname === "/api/gh-create-issue" && req.method === "POST") {
      const { cwd, input } = await readBody(req);
      if (!cwd || !input) return jsonResponse(req, res, { error: "Missing cwd or input" }, 400);
      // Checked before any call, as in Rust: a blank title costs no request.
      const built = devIssuePayload(input);
      if (built.error) return jsonResponse(req, res, { error: built.error }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const target = devResolveIssueTarget(await devIssueTargets(resolve(cwd), token), input.repo);
        if (target.error) return jsonResponse(req, res, { error: target.error }, 400);
        let resp;
        try {
          resp = await githubFetch(`/repos/${target.repo}/issues`, token, undefined, {
            method: "POST",
            body: JSON.stringify(built.payload),
          });
        } catch (err) {
          // The request may have left before the failure: as in Rust, say so.
          return jsonResponse(req, res, { error: MAY_HAVE_BEEN_CREATED + err.message }, 502);
        }
        const created = await resp.json().catch(() => ({}));
        if (!resp.ok) return jsonResponse(req, res, { error: devCreateFailure(resp.status, created) }, resp.status);
        return jsonResponse(req, res, { number: created.number, url: created.html_url || "" });
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // GET /api/gh-gitwand-writable — mirrors `gh_gitwand_writable`: the
    // dev-server writes with the `gh` token, so a token is enough.
    if (url.pathname === "/api/gh-gitwand-writable" && req.method === "GET") {
      // getGithubToken() spawns `gh auth token`: reused for
      // 30 s, as the Rust side does, so tab switches don't block the server.
      const now = Date.now();
      if (!devGitwandWritable || now - devGitwandWritable.at > 30_000) {
        devGitwandWritable = { ok: !!(await getGithubToken()), at: now };
      }
      return jsonResponse(req, res, devGitwandWritable.ok);
    }

    // POST /api/gh-create-gitwand-issue { input } — mirrors
    // `gh_create_gitwand_issue` (#301), on GITWAND_DEV_REPORT_REPO when set.
    if (url.pathname === "/api/gh-create-gitwand-issue" && req.method === "POST") {
      const { input } = await readBody(req);
      const built = devGitwandReport(input, process.env);
      if (built.error) return jsonResponse(req, res, { error: built.error }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        let resp;
        try {
          resp = await githubFetch(`/repos/${built.repo}/issues`, token, undefined, {
            method: "POST",
            body: JSON.stringify(built.payload),
          });
        } catch (err) {
          return jsonResponse(req, res, { error: MAY_HAVE_BEEN_CREATED + err.message }, 502);
        }
        const created = await resp.json().catch(() => ({}));
        if (!resp.ok) return jsonResponse(req, res, { error: devCreateFailure(resp.status, created) }, resp.status);
        return jsonResponse(req, res, { number: created.number, url: created.html_url || "" });
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // GET /api/gh-list-{labels,milestones,assignees}?cwd=<path>&repo=<owner/repo>
    // — mirror `gh_list_labels` / `gh_list_milestones` / `gh_list_assignees`.
    // (The condition below names each route literally: commandRegistry.test
    // reads the served routes from `url.pathname === "…"` comparisons.)
    if (
      (url.pathname === "/api/gh-list-labels" ||
        url.pathname === "/api/gh-list-milestones" ||
        url.pathname === "/api/gh-list-assignees") &&
      req.method === "GET"
    ) {
      const issuePicker = {
        "/api/gh-list-labels": { suffix: "labels", query: "", pages: 3, map: devLabelsFrom },
        "/api/gh-list-milestones": { suffix: "milestones", query: "state=open&", pages: 1, map: devMilestonesFrom },
        "/api/gh-list-assignees": { suffix: "assignees", query: "", pages: 3, map: devAssigneesFrom },
      }[url.pathname];
      const cwd = url.searchParams.get("cwd");
      const repo = url.searchParams.get("repo");
      if (!cwd || !repo) return jsonResponse(req, res, { error: "Missing cwd or repo" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const target = devResolveIssueTarget(await devIssueTargets(resolve(cwd), token), repo);
        if (target.error) return jsonResponse(req, res, { error: target.error }, 400);
        const items = await devGithubPages(`/repos/${target.repo}/${issuePicker.suffix}`, issuePicker.query, token, issuePicker.pages);
        return jsonResponse(req, res, issuePicker.map(items));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // GET /api/gh-issue-templates?cwd=<path>&repo=<owner/repo> — mirrors
    // `gh_issue_templates` (#301): the target's template files. github.com
    // only, like every issue route of this server (Rust reads Enterprise).
    if (url.pathname === "/api/gh-issue-templates" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const repo = url.searchParams.get("repo");
      if (!cwd || !repo) return jsonResponse(req, res, { error: "Missing cwd or repo" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const target = devResolveIssueTarget(await devIssueTargets(resolve(cwd), token), repo);
        if (target.error) return jsonResponse(req, res, { error: target.error }, 400);
        // Each read bounded at 30 s, as Rust's.
        const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
        const get = async (nwo, path) => {
          const resp = await githubFetch(path ? `/repos/${nwo}/contents/${path}` : `/repos/${nwo}/contents`, token, undefined, bounded());
          if (resp.status === 404) return null;
          if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
          return resp.json();
        };
        const isPublic = async (nwo) => {
          const resp = await githubFetch(`/repos/${nwo}`, token, undefined, bounded());
          if (resp.status === 404) return false;
          if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
          return (await resp.json())?.private === false;
        };
        return jsonResponse(req, res, await devTemplateFiles(target.repo, isPublic, get));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // GET /api/gh-reviewer-candidates?cwd=<path>
    // Lists assignees (users with push access) for autocomplete.
    if (url.pathname === "/api/gh-reviewer-candidates" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // `gh_list_reviewer_candidates` / `reviewer_candidates_repo`: the
        // target named by the create form (origin or the base repo), else
        // the base repo, whose PRs the detail requests reviewers on.
        const base = await devRestBaseNwo(resolve(cwd), token);
        if (!base) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const origin = getRepoNwo(resolve(cwd));
        // "origin": the create form's default target (`ORIGIN_TARGET`).
        const target = url.searchParams.get("repo") === "origin" ? origin : url.searchParams.get("repo");
        const same = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();
        if (target && !same(target, origin) && !same(target, base)) {
          return jsonResponse(req, res, { error: `${target} is neither this repository nor its parent` }, 400);
        }
        const nwo = target || base;
        // Up to 3 pages of 100, read like the Rust `api_get_pages` (an error
        // page fails the call instead of returning partial data).
        const items = await devGithubPages(`/repos/${nwo}/assignees`, "", token, 3);
        return jsonResponse(req, res, devAssigneesFrom(items));
      } catch (err) {
        console.error("[gh-reviewer-candidates]", err.message);
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-detail?cwd=<path>&number=<n>
    if (url.pathname === "/api/gh-pr-detail" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token);
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const pr = await resp.json();
        return jsonResponse(req, res, {
          number: pr.number,
          title: pr.title,
          body: pr.body ?? "",
          state: pr.state,
          author: pr.user?.login ?? "",
          branch: pr.head?.ref ?? "",
          base: pr.base?.ref ?? "",
          draft: pr.draft ?? false,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
          merged_at: pr.merged_at ?? "",
          url: pr.html_url,
          additions: pr.additions ?? 0,
          deletions: pr.deletions ?? 0,
          changed_files: pr.changed_files ?? 0,
          comments: pr.comments ?? 0,
          review_comments: pr.review_comments ?? 0,
          labels: (pr.labels ?? []).map((l) => l.name),
          reviewers: (pr.requested_reviewers ?? []).map((r) => r.login ?? ""),
          mergeable: pr.mergeable_state ?? "unknown",
          merge_state_status: (pr.mergeable_state ?? "").toUpperCase(),
          checks_status: "",
          head_sha: pr.head?.sha ?? "",
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-diff?cwd=<path>&number=<n>
    if (url.pathname === "/api/gh-pr-diff" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token, "application/vnd.github.v3.diff");
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const diff = await resp.text();
        return jsonResponse(req, res, { diff });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-checks?cwd=<path>&number=<n>
    if (url.pathname === "/api/gh-pr-checks" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        // Get PR head SHA first
        const prResp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token);
        if (!prResp.ok) return jsonResponse(req, res, { error: `GitHub API ${prResp.status}` }, 500);
        const pr = await prResp.json();
        const sha = pr.head?.sha;
        if (!sha) return jsonResponse(req, res, []);
        // Get check runs for that commit
        const checksResp = await githubFetch(`/repos/${nwo}/commits/${sha}/check-runs?per_page=100`, token);
        if (!checksResp.ok) {
          // Same split as the Rust `checks_unavailable`: a 403/404 that is
          // neither a rate limit nor an org's OAuth app restriction means the
          // checks are not visible (fine-grained token without Checks: read) →
          // no checks; anything else is a failure. (GitLab, Bitbucket and Azure
          // checks have no dev-server route: see commandRegistry.ts.)
          const body = await checksResp.text();
          if (
            (checksResp.status === 403 || checksResp.status === 404) &&
            !/rate limit|OAuth App access restrictions/i.test(body)
          ) {
            return jsonResponse(req, res, []);
          }
          return jsonResponse(req, res, { error: `GitHub API ${checksResp.status}` }, 500);
        }
        const data = await checksResp.json();
        return jsonResponse(req, res, (data.check_runs ?? []).map((c) => ({
          name: c.name,
          state: c.status === "completed" ? c.conclusion : c.status,
          conclusion: c.conclusion ?? "",
          details_url: c.html_url ?? "",
          commit_sha: sha,
        })));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-job-log-tail?cwd=<path>&jobId=<n>  — mirrors `gh_job_log_tail`:
    // the last 64 KiB of a GitHub Actions job log, from the first full line.
    if (url.pathname === "/api/gh-job-log-tail" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const rawId = url.searchParams.get("jobId");
      if (!cwd || !rawId) return jsonResponse(req, res, { error: "Missing cwd or jobId" }, 400);
      const jobId = /^[0-9]{1,15}$/.test(rawId) ? Number(rawId) : 0;
      if (jobId <= 0) return jsonResponse(req, res, { error: "Invalid job id." }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The base repo, as the annotations route resolves it (`gh_base_target`).
        const nwo = await devRestBaseNwo(resolve(cwd), token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        // The 30 s of the Rust command (`JOB_LOG_TIMEOUT`), over the whole download.
        const resp = await githubFetch(`/repos/${nwo}/actions/jobs/${jobId}/logs`, token, undefined, {
          signal: AbortSignal.timeout(JOB_LOG_TIMEOUT_MS),
        });
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const declared = Number(resp.headers.get("content-length") ?? 0);
        if (declared > JOB_LOG_READ_MAX) return jsonResponse(req, res, { error: "The job log is too large to read." }, 500);
        // Read as it comes, keeping the last cap + 1 bytes (a 50 MB log never sits in memory).
        const keep = JOB_LOG_TAIL_BYTES + 1;
        let ring = Buffer.alloc(0);
        let total = 0;
        for await (const chunk of resp.body ?? []) {
          total += chunk.length;
          if (total > JOB_LOG_READ_MAX) return jsonResponse(req, res, { error: "The job log is too large to read." }, 500);
          ring = Buffer.concat([ring, chunk]);
          if (ring.length > keep * 2) ring = ring.subarray(ring.length - keep);
        }
        if (ring.length > keep) ring = ring.subarray(ring.length - keep);
        return jsonResponse(req, res, devLogTail(ring, JOB_LOG_TAIL_BYTES));
      } catch (e) {
        if (e?.name === "TimeoutError" || e?.name === "AbortError") {
          return jsonResponse(req, res, { error: "Reading the job log timed out." }, 500);
        }
        return jsonResponse(req, res, { error: e?.message ?? String(e) }, 500);
      }
    }

    // GET /api/gh-check-annotations?cwd=<path>&number=<n>  (v2.18)
    if (url.pathname === "/api/gh-check-annotations" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        // PR head SHA
        const prResp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token);
        if (!prResp.ok) return jsonResponse(req, res, { error: `GitHub API ${prResp.status}` }, 500);
        const pr = await prResp.json();
        const sha = pr.head?.sha;
        if (!sha) return jsonResponse(req, res, []);
        // Check runs with annotation counts
        const checksResp = await githubFetch(`/repos/${nwo}/commits/${sha}/check-runs?per_page=100`, token);
        if (!checksResp.ok) return jsonResponse(req, res, { error: `GitHub API ${checksResp.status}` }, 500);
        const data = await checksResp.json();
        const annotated = (data.check_runs ?? [])
          .filter((c) => (c.output?.annotations_count ?? 0) > 0)
          .slice(0, 20); // mirror the Rust MAX_ANNOTATED_RUNS cap
        const annotations = [];
        for (const run of annotated) {
          const annResp = await githubFetch(`/repos/${nwo}/check-runs/${run.id}/annotations?per_page=100`, token);
          if (!annResp.ok) continue; // annotations expired — skip run
          const items = await annResp.json();
          for (const a of items ?? []) {
            annotations.push({
              check_name: run.name ?? "",
              path: a.path ?? "",
              start_line: a.start_line ?? 0,
              end_line: Math.max(a.end_line ?? 0, a.start_line ?? 0),
              level: a.annotation_level === "failure" || a.annotation_level === "warning"
                ? a.annotation_level : "notice",
              title: a.title ?? "",
              message: a.message ?? "",
            });
          }
        }
        return jsonResponse(req, res, annotations);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── PR Review Comments ────────────────────────────────

    // GET /api/gh-pr-comments?cwd=<path>&number=<n>
    if (url.pathname === "/api/gh-pr-comments" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        // Fetch all review comments (paginated — up to 200)
        const resp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}/comments?per_page=100`, token);
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const raw = await resp.json();
        return jsonResponse(req, res, raw.map((c) => ({
          id: c.id,
          body: c.body,
          author: c.user?.login ?? "",
          created_at: c.created_at,
          updated_at: c.updated_at,
          path: c.path,
          line: c.line ?? null,
          original_line: c.original_line ?? null,
          side: c.side ?? "RIGHT",
          start_line: c.start_line ?? null,
          start_side: c.start_side ?? null,
          in_reply_to_id: c.in_reply_to_id ?? null,
          diff_hunk: c.diff_hunk ?? "",
          url: c.html_url ?? "",
        })));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-issue-comments?cwd=<path>&number=<n>
    // Issue-level (conversation) comments — not anchored to a diff line.
    if (url.pathname === "/api/gh-pr-issue-comments" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await githubFetch(`/repos/${nwo}/issues/${prNumber}/comments?per_page=100`, token);
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const raw = await resp.json();
        return jsonResponse(req, res, raw.map((c) => ({
          id: c.id,
          body: c.body,
          author: c.user?.login ?? "",
          created_at: c.created_at,
          updated_at: c.updated_at,
          path: "",
          line: null,
          original_line: null,
          side: "RIGHT",
          start_line: null,
          start_side: null,
          in_reply_to_id: null,
          diff_hunk: "",
          url: c.html_url ?? "",
        })));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-attachment-urls?cwd=<path>&number=<n>
    // Signed URLs of the PR's uploaded files, from `body_html` (#302) —
    // mirrors `gh_pr_attachment_urls` / `signed_attachment_urls` in Rust.
    if (url.pathname === "/api/gh-pr-attachment-urls" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      // The Rust command takes an i64: refuse here what it cannot receive.
      if (!/^\d+$/.test(number)) return jsonResponse(req, res, { error: "Invalid number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const paths = [
          `/repos/${nwo}/issues/${prNumber}`,
          `/repos/${nwo}/issues/${prNumber}/comments?per_page=100`,
          `/repos/${nwo}/pulls/${prNumber}/comments?per_page=100`,
          `/repos/${nwo}/pulls/${prNumber}/reviews?per_page=100`,
        ];
        // Best effort, like `signed_urls_from_fetches`: one failed endpoint
        // does not cost the others' URLs; all failing is the error.
        const htmls = [];
        let firstError = null;
        let anyOk = false;
        // Visibility alongside the bodies, best effort (null when unreadable),
        // read from the PR's base repository as the Rust command does.
        const [repoResult, ...fetches] = await Promise.allSettled([
          githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token).then((r) => (r.ok ? r.json() : null)),
          ...paths.map(async (p) => {
            const resp = await githubFetch(p, token, "application/vnd.github.html+json");
            if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
            return resp.json();
          }),
        ]);
        const priv = repoResult.status === "fulfilled" ? repoResult.value?.base?.repo?.private : undefined;
        const isPrivate = typeof priv === "boolean" ? priv : null;
        for (const f of fetches) {
          if (f.status === "rejected") {
            firstError ??= f.reason?.message ?? String(f.reason);
            continue;
          }
          anyOk = true;
          const v = f.value;
          for (const item of Array.isArray(v) ? v : [v]) if (typeof item?.body_html === "string") htmls.push(item.body_html);
        }
        if (!anyOk) return jsonResponse(req, res, { error: firstError }, 500);
        const urls = [];
        for (const html of htmls) {
          for (const m of html.matchAll(/\ssrc="([^"]*)"/g)) {
            if (!m[1].startsWith("https://private-user-images.githubusercontent.com/")) continue;
            // Same references as `decode_html_entities` in Rust.
            const u = m[1].replace(/&(#x[0-9a-f]+|#[0-9]+|amp|quot|apos|lt|gt);/gi, (all, n) => {
              const named = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" }[n.toLowerCase()];
              if (named) return named;
              const code = n[1] === "x" || n[1] === "X" ? parseInt(n.slice(2), 16) : parseInt(n.slice(1), 10);
              return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : all;
            });
            if (!urls.includes(u)) urls.push(u);
          }
        }
        return jsonResponse(req, res, { private: isPrivate, urls, complete: firstError === null });
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // ─── Issues (detail / comments / comment / state) ─────────────────────
    // GET /api/gh-issue-detail?cwd=<path>&number=<n>
    if (url.pathname === "/api/gh-issue-detail" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const nwo = getRepoNwo(resolve(cwd));
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await githubFetch(`/repos/${nwo}/issues/${number}`, token);
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const i = await resp.json();
        return jsonResponse(req, res, {
          number: i.number,
          title: i.title,
          body: i.body ?? "",
          state: i.state,
          author: i.user?.login ?? "",
          assignees: (i.assignees ?? []).map((a) => a.login),
          labels: (i.labels ?? []).map((l) => l.name),
          url: i.html_url ?? "",
          createdAt: i.created_at,
          updatedAt: i.updated_at,
          milestone: i.milestone?.title ?? "",
          comments: i.comments ?? 0,
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-issue-comments?cwd=<path>&number=<n>
    if (url.pathname === "/api/gh-issue-comments" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const nwo = getRepoNwo(resolve(cwd));
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await githubFetch(`/repos/${nwo}/issues/${number}/comments?per_page=100`, token);
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const raw = await resp.json();
        return jsonResponse(req, res, raw.map((c) => ({
          id: c.id,
          body: c.body,
          author: c.user?.login ?? "",
          created_at: c.created_at,
          updated_at: c.updated_at,
          url: c.html_url ?? "",
        })));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-issue-comment  { cwd, number, body }
    if (url.pathname === "/api/gh-issue-comment" && req.method === "POST") {
      const body = await readBody(req);
      const { cwd, number, body: commentBody, pr } = body;
      if (!cwd || !number || !commentBody) return jsonResponse(req, res, { error: "Missing required fields" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // `gh_issue_add_comment` with `pr`: the PR's repo (the base repo),
        // after reading the PR there, as `rest_pr_add_conversation_comment`.
        let nwo;
        if (pr) {
          const prNumber = devPrNumber(number);
          if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
          nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
          const prResp = nwo ? await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token) : null;
          if (prResp && !prResp.ok) {
            return jsonResponse(req, res, { error: `GitHub API ${prResp.status} (fetching PR #${prNumber})` }, prResp.status);
          }
        } else {
          nwo = getRepoNwo(resolve(cwd));
        }
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await fetch(`https://api.github.com/repos/${nwo}/issues/${number}/comments`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({ body: commentBody }),
        });
        if (!resp.ok) {
          const text = await resp.text();
          return jsonResponse(req, res, { error: `GitHub API ${resp.status}: ${text}` }, 500);
        }
        const c = await resp.json();
        return jsonResponse(req, res, {
          id: c.id, body: c.body, author: c.user?.login ?? "",
          created_at: c.created_at, updated_at: c.updated_at, url: c.html_url ?? "",
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-issue-state  { cwd, number, state }  (state = "closed" | "open")
    if (url.pathname === "/api/gh-issue-state" && req.method === "POST") {
      const body = await readBody(req);
      const { cwd, number, state } = body;
      if (!cwd || !number || !state) return jsonResponse(req, res, { error: "Missing required fields" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const nwo = getRepoNwo(resolve(cwd));
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await fetch(`https://api.github.com/repos/${nwo}/issues/${number}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({ state }),
        });
        if (!resp.ok) {
          const text = await resp.text();
          return jsonResponse(req, res, { error: `GitHub API ${resp.status}: ${text}` }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-pr-comment  — create or reply
    // Body: { cwd, number, body, path, line, side, start_line?, start_side?, in_reply_to_id? }
    if (url.pathname === "/api/gh-pr-comment" && req.method === "POST") {
      const body = await readBody(req);
      const { cwd, number, body: commentBody, path: filePath, line, side, start_line, start_side, in_reply_to_id } = body;
      if (!cwd || !number || !commentBody) return jsonResponse(req, res, { error: "Missing required fields" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // `gh_pr_create_comment`: the repo the PR lives in (`get_pr_json`).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        // Get PR head commit SHA
        const prResp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token);
        if (!prResp.ok) return jsonResponse(req, res, { error: `GitHub API ${prResp.status}` }, 500);
        const pr = await prResp.json();
        const commit_id = pr.head?.sha;
        const payload = in_reply_to_id
          ? { body: commentBody, in_reply_to: in_reply_to_id }
          : { body: commentBody, commit_id, path: filePath, line: line ?? 1, side: side ?? "RIGHT",
              ...(start_line ? { start_line, start_side: start_side ?? "RIGHT" } : {}) };
        const resp = await fetch(`https://api.github.com/repos/${nwo}/pulls/${prNumber}/comments`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify(payload),
        });
        if (!resp.ok) {
          const text = await resp.text();
          return jsonResponse(req, res, { error: `GitHub API ${resp.status}: ${text}` }, 500);
        }
        const c = await resp.json();
        return jsonResponse(req, res, {
          id: c.id, body: c.body, author: c.user?.login ?? "",
          created_at: c.created_at, updated_at: c.updated_at,
          path: c.path, line: c.line ?? null, original_line: c.original_line ?? null,
          side: c.side ?? "RIGHT", start_line: c.start_line ?? null, start_side: c.start_side ?? null,
          in_reply_to_id: c.in_reply_to_id ?? null, diff_hunk: c.diff_hunk ?? "", url: c.html_url ?? "",
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // PATCH /api/gh-pr-comment?id=<n>  — edit comment body
    // Body: { cwd, body }
    if (url.pathname === "/api/gh-pr-comment" && req.method === "PATCH") {
      const id = url.searchParams.get("id");
      const body = await readBody(req);
      const { cwd, body: newBody, number } = body;
      if (!id || !cwd || !newBody) return jsonResponse(req, res, { error: "Missing id, cwd or body" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // `gh_pr_update_comment`: the repo the PR lives in (`get_pr_json`).
        // `gh_pr_update_comment` takes the PR number (the wrapper requires it).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await fetch(`https://api.github.com/repos/${nwo}/pulls/comments/${id}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({ body: newBody }),
        });
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const c = await resp.json();
        return jsonResponse(req, res, { id: c.id, body: c.body, updated_at: c.updated_at });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // DELETE /api/gh-pr-comment?cwd=<path>&id=<n>
    if (url.pathname === "/api/gh-pr-comment" && req.method === "DELETE") {
      const cwd = url.searchParams.get("cwd");
      const id = url.searchParams.get("id");
      const number = url.searchParams.get("number");
      if (!cwd || !id) return jsonResponse(req, res, { error: "Missing cwd or id" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // `gh_pr_delete_comment`: the repo the PR lives in (`get_pr_json`).
        // `gh_pr_delete_comment` takes the PR number (the wrapper requires it).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await fetch(`https://api.github.com/repos/${nwo}/pulls/comments/${id}`, {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
        if (!resp.ok && resp.status !== 204) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── PR Reviews ────────────────────────────────────────

    // GET /api/gh-pr-reviews?cwd=<path>&number=<n>
    if (url.pathname === "/api/gh-pr-reviews" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}/reviews?per_page=100`, token);
        if (!resp.ok) return jsonResponse(req, res, { error: `GitHub API ${resp.status}` }, 500);
        const raw = await resp.json();
        // Map to the frontend `PrReview` shape (parity with the Tauri
        // `map_reviews`), instead of leaking the raw GitHub object.
        return jsonResponse(req, res, raw.map((r) => ({
          id: r.id,
          state: r.state,
          body: r.body ?? "",
          user: { login: r.user?.login ?? "", avatar_url: r.user?.avatar_url ?? "" },
          submitted_at: r.submitted_at,
          html_url: r.html_url,
        })));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-pr-submit-review
    // Body: { cwd, number, event, body, comments? }
    // event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"
    // comments: [{ path, line, side, start_line?, start_side?, body }]
    if (url.pathname === "/api/gh-pr-submit-review" && req.method === "POST") {
      const body = await readBody(req);
      const { cwd, number, event: reviewEvent, body: reviewBody, comments = [] } = body;
      if (!cwd || !number || !reviewEvent) return jsonResponse(req, res, { error: "Missing cwd, number, or event" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);

        // Get PR head SHA (required by GitHub API)
        const prResp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token);
        if (!prResp.ok) return jsonResponse(req, res, { error: `GitHub API ${prResp.status}` }, 500);
        const pr = await prResp.json();
        const commitId = pr.head.sha;

        const payload = { commit_id: commitId, event: reviewEvent };
        if (reviewBody) payload.body = reviewBody;
        if (comments.length > 0) payload.comments = comments;

        const resp = await fetch(`https://api.github.com/repos/${nwo}/pulls/${prNumber}/reviews`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        if (!resp.ok) {
          const errBody = await resp.json().catch(() => ({}));
          console.warn("[gh-pr-submit-review] GitHub error", resp.status, errBody);
          // GitHub's 422 body for reviews uses two shapes:
          //   { message: "...", errors: ["Can not approve your own pull request"] }   ← array of strings
          //   { message: "...", errors: [{ message: "...", code: "..." }] }           ← array of objects
          // Handle both and fall back to stringifying the body.
          let detail = "";
          if (Array.isArray(errBody.errors) && errBody.errors.length > 0) {
            const first = errBody.errors[0];
            const text = typeof first === "string" ? first : (first?.message || first?.code || JSON.stringify(first));
            if (text) detail = ` — ${text}`;
          }
          const message = `${errBody.message || `GitHub API ${resp.status}`}${detail}`;
          return jsonResponse(req, res, { error: message }, resp.status);
        }
        const review = await resp.json();
        return jsonResponse(req, res, review);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Phase 9.4 Intelligence ────────────────────────────

    // GET /api/gh-pr-conflict-preview?cwd=<path>&number=<n>
    // Fetches PR head via git fetch, then runs git merge-tree to detect conflicts
    // without touching the working tree.
    if (url.pathname === "/api/gh-pr-conflict-preview" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);

        // Get PR base branch + head SHA from GitHub API
        const prResp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}`, token);
        if (!prResp.ok) return jsonResponse(req, res, { error: `GitHub API ${prResp.status}` }, 500);
        const pr = await prResp.json();
        // Names from GitHub's answer.
        const baseBranch = pr.base.ref;
        devValidateBranchName(baseBranch);
        const headSha = checkRevision(pr.head.sha);
        const absPath = resolve(cwd);

        // The PR's head and base come from the repo it lives in: for a fork,
        // its parent — fetched by URL, as `rest_checkout_pr` does — not origin,
        // whose same-numbered `pull/<n>/head` is another PR (#262).
        const origin = getRepoNwo(absPath);
        const remote = nwo === origin ? "origin" : `https://github.com/${nwo}.git`;
        // Scratch refs named per request: two previews of the same PR at once
        // must not delete each other's. Forced (`+`): a PR head is
        // force-pushed.
        const scratch = `${prNumber}-${process.hrtime.bigint()}`;
        const fetchRes = spawnSync(GIT, ["fetch", "--quiet", remote, `+refs/pull/${prNumber}/head:refs/pr-preview/head-${scratch}`], {
          cwd: absPath, encoding: "utf-8",
        });
        // If fetch fails (e.g., no network access to remote), fall back to using headSha directly
        const prRef = fetchRes.status === 0 ? `refs/pr-preview/head-${scratch}` : headSha;
        // The two fetched refs are scratch: deleted once merge-tree has run,
        // so a fork's parent history does not stay in the user's repo (and in
        // every `--all` walk, the Git Tree's included).
        const dropScratchRefs = () => {
          for (const ref of [`refs/pr-preview/head-${scratch}`, `refs/pr-preview/base-${scratch}`]) {
            spawnSync(GIT, ["update-ref", "-d", ref], { cwd: absPath, encoding: "utf-8" });
          }
        };

        // Fetch base branch too (may already be current)
        let baseRef = `origin/${baseBranch}`;
        if (remote === "origin") {
          spawnSync(GIT, ["fetch", "--quiet", "origin", `refs/heads/${baseBranch}`], { cwd: absPath, encoding: "utf-8" });
        } else {
          // The parent's base branch, never origin's same-named one (another
          // history); its fetch failing is the answer.
          const baseFetch = spawnSync(
            GIT,
            ["fetch", "--quiet", remote, `+refs/heads/${baseBranch}:refs/pr-preview/base-${scratch}`],
            { cwd: absPath, encoding: "utf-8" },
          );
          if (baseFetch.status !== 0) {
            dropScratchRefs();
            return jsonResponse(req, res, {
              error: `Could not fetch ${baseBranch} from ${nwo}: ${(baseFetch.stderr || "").trim()}`,
            }, 500);
          }
          baseRef = `refs/pr-preview/base-${scratch}`;
        }

        // Find merge base
        const mbRes = spawnSync(GIT, ["merge-base", baseRef, prRef], { cwd: absPath, encoding: "utf-8" });
        if (mbRes.status !== 0) {
          dropScratchRefs();
          return jsonResponse(req, res, { error: "Cannot find merge-base" }, 500);
        }
        const mergeBase = mbRes.stdout.trim();

        // Run git merge-tree (read-only)
        const mtRes = spawnSync(GIT, ["merge-tree", mergeBase, baseRef, prRef], { cwd: absPath, encoding: "utf-8" });
        dropScratchRefs();
        const output = mtRes.stdout || "";

        // Parse output: lines starting with "changed in both" or conflict markers
        const conflicting = [];
        const clean = [];
        let currentFile = null;
        let conflictCount = 0;
        let isConflict = false;

        for (const line of output.split("\n")) {
          if (line.startsWith("changed in both")) {
            isConflict = true;
            continue;
          }
          if (isConflict && line.startsWith("  base")) { isConflict = false; continue; }
          // Detect file paths in merge-tree output (lines like "  result <oid> <mode>\t<path>")
          const fileMatch = line.match(/^added in (?:local|remote)|^removed in (?:local|remote)|^\+{7}|^={7}|^<{7}|^>{7}/);
          if (fileMatch && currentFile) conflictCount++;

          // Check for +++ markers (conflict content)
          if (line.startsWith("+<<<<<<< ") || line.startsWith("<<<<<<< ")) {
            if (currentFile) conflictCount++;
          }
        }

        // Simpler approach: use git-diff to find what merge-tree would conflict on
        // Use GitHub API mergeability instead of parsing merge-tree output (more reliable)
        const mergeability = pr.mergeable;
        const mergeState = pr.mergeable_state;

        // Get the list of files changed in this PR
        const prFilesResp = await githubFetch(`/repos/${nwo}/pulls/${prNumber}/files?per_page=100`, token);
        const prFiles = prFilesResp.ok ? await prFilesResp.json() : [];

        // For each file, check if it also has local changes on base (potential conflict)
        // Run git diff between merge-base and base to find overlapping files
        const baseDiffRes = spawnSync(GIT, ["diff", "--name-only", mergeBase, baseRef], {
          cwd: absPath, encoding: "utf-8",
        });
        const prDiffRes = spawnSync(GIT, ["diff", "--name-only", mergeBase, prRef], {
          cwd: absPath, encoding: "utf-8",
        });

        const baseChangedFiles = new Set((baseDiffRes.stdout || "").trim().split("\n").filter(Boolean));
        const prChangedFiles = new Set((prDiffRes.stdout || "").trim().split("\n").filter(Boolean));

        const overlapping = [...prChangedFiles].filter((f) => baseChangedFiles.has(f));
        const nonOverlapping = [...prChangedFiles].filter((f) => !baseChangedFiles.has(f));

        // If GitHub says CONFLICTING, the overlapping files are the likely conflicts
        const isConflicting = mergeability === false || mergeState === "dirty" || mergeState === "blocked";
        const conflictingFiles = isConflicting ? overlapping : [];

        return jsonResponse(req, res, {
          mergeable: mergeability,
          mergeableState: mergeState,
          conflictingFiles,
          cleanFiles: isConflicting ? nonOverlapping : [...prChangedFiles],
          overlappingFiles: overlapping,
          totalPrFiles: prFiles.length,
          summary: isConflicting
            ? `⚠️ ${conflictingFiles.length} fichier(s) en conflit probable`
            : `✅ Pas de conflit détecté`,
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-hotspots?cwd=<path>&paths=file1,file2,...
    // For each file path, count merge commits that touched it — "conflict hotspot" score.
    if (url.pathname === "/api/gh-pr-hotspots" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const pathsParam = url.searchParams.get("paths");
      if (!cwd || !pathsParam) return jsonResponse(req, res, { error: "Missing cwd or paths" }, 400);
      try {
        const absPath = resolve(cwd);
        const paths = pathsParam.split(",").filter(Boolean);
        const hotspots = paths.map((filePath) => {
          // Count merge commits that touched this file
          const mergeLogRes = spawnSync(
            GIT,
            ["--literal-pathspecs", "log", "--merges", "--oneline", "--", filePath],
            { cwd: absPath, encoding: "utf-8" },
          );
          const mergeCommits = (mergeLogRes.stdout || "").trim().split("\n").filter(Boolean);
          // Also count total commits touching this file
          const totalLogRes = spawnSync(
            GIT,
            ["--literal-pathspecs", "log", "--oneline", "--", filePath],
            { cwd: absPath, encoding: "utf-8" },
          );
          const totalCommits = (totalLogRes.stdout || "").trim().split("\n").filter(Boolean);
          // Last commit that touched this file
          const lastCommitRes = spawnSync(
            GIT,
            ["--literal-pathspecs", "log", "-1", "--format=%h %s", "--", filePath],
            { cwd: absPath, encoding: "utf-8" },
          );
          return {
            path: filePath,
            mergeCount: mergeCommits.length,
            totalCount: totalCommits.length,
            // Hotspot score: merge commits / total commits (files that are always involved in merges)
            score: totalCommits.length > 0 ? Math.round((mergeCommits.length / totalCommits.length) * 100) : 0,
            lastChange: lastCommitRes.stdout.trim(),
          };
        });
        return jsonResponse(req, res, hotspots);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-file-count?cwd=<path>
    // Returns total number of tracked files in the repo.
    if (url.pathname === "/api/git-file-count" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const r = spawnSync(GIT, ["ls-files", "--cached"], { cwd: resolve(cwd), encoding: "utf-8" });
        const count = (r.stdout || "").trim().split("\n").filter(Boolean).length;
        return jsonResponse(req, res, { count });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-file-history?cwd=<path>&paths=file1,file2,...
    // For each file, fetch the last 3 closed PRs that touched it + their review comments.
    if (url.pathname === "/api/gh-pr-file-history" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const pathsParam = url.searchParams.get("paths");
      if (!cwd || !pathsParam) return jsonResponse(req, res, { error: "Missing cwd or paths" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const nwo = getRepoNwo(resolve(cwd));
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const paths = pathsParam.split(",").filter(Boolean);

        // Get all review comments (last 100) and filter by path
        const commentsResp = await githubFetch(
          `/repos/${nwo}/pulls/comments?per_page=100&sort=updated&direction=desc`,
          token,
        );
        const allComments = commentsResp.ok ? await commentsResp.json() : [];

        const result = {};
        for (const filePath of paths) {
          const fileComments = allComments.filter((c) => c.path === filePath);
          // Unique reviewers
          const reviewers = [...new Set(fileComments.map((c) => c.user?.login).filter(Boolean))];
          result[filePath] = {
            reviewCommentCount: fileComments.length,
            reviewers,
            // Most recent comment
            lastComment: fileComments[0]
              ? { author: fileComments[0].user?.login, body: fileComments[0].body?.slice(0, 80), pr_number: fileComments[0].pull_request_url?.match(/\/(\d+)$/)?.[1] }
              : null,
          };
        }
        return jsonResponse(req, res, result);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Claude Code CLI (dev mirror) ─────────────────────
    //
    // When spawning the `claude` binary, we strip API-key env vars (see
    // `claudeSpawnEnv` at module scope) so the CLI uses the user's OAuth
    // subscription instead of a stale key that may be lying around in
    // their shell. Matches the Rust backend.

    //
    // Wraps the user's locally-installed `claude` binary so GitWand can
    // piggyback on their Claude Max/Pro subscription without implementing
    // OAuth. Mirrors the Rust commands `detect_claude_cli`, `claude_cli_prompt`
    // and `claude_cli_login`.

    // GET/POST /api/ai-api-key — mirrors ai_api_key_hint / ai_api_key_set.
    // The Rust backend keeps the key in the OS keychain; dev:web keeps it in
    // this process's memory only, and likewise never returns it — just a hint.
    if (url.pathname === "/api/ai-api-key") {
      if (req.method === "GET") return jsonResponse(req, res, { info: devAiKeyInfo() });
      if (req.method === "POST") {
        const { key, endpoint } = await readBody(req);
        const trimmed = String(key ?? "").trim();
        if (!trimmed) {
          devAiApiKey = "";
          devAiApiKeyOrigin = null;
          return jsonResponse(req, res, { info: null });
        }
        // Bound to the endpoint's origin, like `ai_api_key_set`.
        if (!String(endpoint ?? "").trim()) {
          return jsonResponse(req, res, { error: "An AI endpoint is required to store the API key" }, 400);
        }
        let origin;
        try { origin = parseAiEndpoint(String(endpoint).trim()).origin; }
        catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
        devAiApiKey = trimmed;
        devAiApiKeyOrigin = origin;
        return jsonResponse(req, res, { info: devAiKeyInfo() });
      }
    }

    // GET /api/image-proxy?u=<url> — mirrors the `gwimg:` scheme
    // (commands/image_proxy.rs): http(s) only, no credentials, 5 MiB and 20 s
    // at most, served only when the answer is an image.
    if (url.pathname === "/api/image-proxy" && req.method === "GET") {
      // Images of the dev page only: another site the developer has open
      // could otherwise make this server fetch internal URLs. Browsers send
      // Sec-Fetch-Site; a request without it (tests, curl) is not a page.
      // A page that names itself (Origin, Referer) must be the dev page's;
      // another localhost port is same-site, so that header alone does not
      // tell. An image without a referrer (no-referrer, as Avatar asks) from
      // another local site still passes: dev-only.
      const fromPage = req.headers.origin || (() => {
        try { return req.headers.referer ? new URL(req.headers.referer).origin : null; } catch { return null; }
      })();
      if (req.headers["sec-fetch-site"] === "cross-site" || (fromPage && !ALLOWED_ORIGINS.has(fromPage))) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("image request from another page refused");
      }
      const target = url.searchParams.get("u") ?? "";
      let u;
      try {
        if (/[\s\x00-\x1f\x7f]/.test(target)) throw new Error("control characters");
        u = new URL(target);
        if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) throw new Error("not http(s)");
        if (u.username || u.password) throw new Error("credentials");
      } catch (e) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": DEV_IMAGE_CSP });
        return res.end(`bad image URL: ${e.message}`);
      }
      try {
        // Redirects followed by hand: 3 at most, http(s) only, as curl's
        // --max-redirs 3 --proto-redir =http,https in the app.
        const signal = AbortSignal.timeout(20_000);
        let upstream;
        let next = u;
        for (let hop = 0; ; hop++) {
          upstream = await fetch(next.href, { headers: { Accept: "image/*" }, redirect: "manual", signal });
          const location = upstream.status >= 300 && upstream.status < 400 ? upstream.headers.get("location") : null;
          if (!location) break;
          await upstream.body?.cancel().catch(() => {}); // the hop's body is not read
          if (hop >= 3) throw new Error("too many redirects");
          next = new URL(location, next);
          if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error("redirect to a non-http(s) URL");
          if (next.username || next.password) throw new Error("redirect with credentials");
        }
        const type = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        if (!upstream.ok || !/^image\/[a-z0-9.+-]+$/.test(type)) throw new Error(`answered ${upstream.status} ${type}`);
        // Read as it comes and stop past 5 MiB: a chunked answer announces
        // no size. Mirrors run_curl_capped.
        const LIMIT = 5 * 1024 * 1024;
        const parts = [];
        let size = 0;
        for await (const chunk of upstream.body ?? []) {
          size += chunk.length;
          if (size > LIMIT) {
            await upstream.body.cancel().catch(() => {});
            throw new Error("image larger than 5 MiB");
          }
          parts.push(chunk);
        }
        const body = Buffer.concat(parts);
        if (body.length === 0) throw new Error("empty image");
        res.writeHead(200, {
          // CORS of the dev server's allowed origins only; its JSON
          // Content-Type is replaced by the image's.
          ...corsHeaders(req),
          "Content-Type": type,
          "Cache-Control": "max-age=3600",
          "X-Content-Type-Options": "nosniff",
          // As gwimg: an SVG opened as a page runs nothing on this origin.
          "Content-Security-Policy": DEV_IMAGE_CSP,
        });
        return res.end(body);
      } catch (e) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": DEV_IMAGE_CSP });
        return res.end(`image request failed: ${e.message}`);
      }
    }

    // GET /api/ai-allowed-endpoints -> { origins } — mirrors ai_allowed_endpoints.
    if (url.pathname === "/api/ai-allowed-endpoints" && req.method === "GET") {
      return jsonResponse(req, res, { origins: [...devAllowedAiOrigins].sort() });
    }

    // POST /api/ai-revoke-endpoint { origin } — mirrors ai_revoke_endpoint:
    // any endpoint of the origin revokes it, an unknown one is not an error.
    if (url.pathname === "/api/ai-revoke-endpoint" && req.method === "POST") {
      const { origin } = await readBody(req);
      let parsed;
      try { parsed = parseAiEndpoint(String(origin ?? "").trim()); }
      catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
      devAllowedAiOrigins.delete(parsed.origin);
      return jsonResponse(req, res, { ok: true });
    }

    // POST /api/ai-http-request { method, url, body?, auth, timeoutSecs? }
    // Mirrors commands::ai_http::ai_http_request: validation, key binding and
    // error text included. Answers { status, body } whatever the upstream status.
    // The open-endpoint gate (`check_open_endpoint_with`) passes loopback and
    // the known providers, as in the app. The app asks about any other
    // origin; the dev server has no dialog to show, so it refuses it unless
    // GITWAND_DEV_AI_ORIGINS lists it (comma-separated origins).
    if (url.pathname === "/api/ai-http-request" && req.method === "POST") {
      const { method, url: target, body, auth, timeoutSecs } = await readBody(req);
      let parsed;
      try { parsed = parseAiEndpoint(target); }
      catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
      if (method !== "GET" && method !== "POST") {
        return jsonResponse(req, res, { error: `Unsupported method: ${method}` }, 400);
      }
      if (!devAiOriginAllowed(parsed)) {
        return jsonResponse(req, res, {
          error: `dev:web refuses AI requests to ${parsed.origin}: the app would ask first, and this server cannot. Allow it with GITWAND_DEV_AI_ORIGINS=${parsed.origin}`,
        }, 403);
      }
      const headers = { Accept: "application/json" };
      if (auth === "anthropic" || auth === "bearer") {
        if (!devAiApiKey) return jsonResponse(req, res, { error: "No AI API key configured" }, 400);
        // The key goes to the origin it is bound to, nowhere else.
        if (devAiApiKeyOrigin !== parsed.origin) {
          return jsonResponse(req, res, {
            error: `The stored AI API key is tied to ${devAiApiKeyOrigin}; enter it again in Settings to use it with ${parsed.origin}`,
          }, 400);
        }
        if (auth === "anthropic") {
          headers["x-api-key"] = devAiApiKey;
          headers["anthropic-version"] = "2023-06-01";
        } else {
          headers.Authorization = `Bearer ${devAiApiKey}`;
        }
      } else if (auth !== "none") {
        return jsonResponse(req, res, { error: `Unknown AI auth scheme: ${auth}` }, 400);
      }
      if (body !== undefined && body !== null) headers["Content-Type"] = "application/json";
      // No timeout given = a completion: generous ceiling, as COMPLETION_TIMEOUT_SECS.
      const COMPLETION_TIMEOUT_SECS = 30 * 60;
      const secs = Math.min(COMPLETION_TIMEOUT_SECS, Math.max(1, Number(timeoutSecs) || COMPLETION_TIMEOUT_SECS));
      try {
        const upstream = await fetch(parsed.href, {
          method,
          headers,
          body: body ?? undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(secs * 1000),
        });
        return jsonResponse(req, res, { status: upstream.status, body: await upstream.text() });
      } catch (e) {
        return jsonResponse(req, res, { error: `AI request failed: ${e.message}` }, 502);
      }
    }

    // GET/POST /api/telemetry-state — mirrors telemetry_get_state /
    // telemetry_set_enabled. dev:web never sends telemetry; the toggle is
    // kept in memory so the Settings UI can be exercised.
    if (url.pathname === "/api/telemetry-state") {
      if (req.method === "POST") {
        const { enabled } = await readBody(req);
        devTelemetryEnabled = enabled !== false;
        return jsonResponse(req, res, { ok: true });
      }
      const forced = ["DO_NOT_TRACK", "GITWAND_NO_TELEMETRY"].some((k) =>
        ["1", "true", "yes"].includes(String(process.env[k] ?? "").trim().toLowerCase()));
      return jsonResponse(req, res, { enabled: devTelemetryEnabled, forced_off_by_env: forced });
    }

    // GET/POST /api/software-rendering — mirrors software_rendering_get_state /
    // software_rendering_set_enabled. dev:web has no webview to switch; the
    // toggle is kept in memory so the Settings UI can be exercised.
    if (url.pathname === "/api/software-rendering") {
      if (req.method === "POST") {
        const { enabled } = await readBody(req);
        devSoftwareRendering = enabled === true;
        return jsonResponse(req, res, { ok: true });
      }
      return jsonResponse(req, res, {
        supported: process.platform === "linux",
        enabled: devSoftwareRendering,
        auto_enabled: false,
      });
    }

    // GET /api/claude-cli-detect
    if (url.pathname === "/api/claude-cli-detect" && req.method === "GET") {
      try {
        const CLAUDE = resolveBin("claude");
        // `resolveBin` falls back to the bare name on PATH; if nothing
        // matches, we consider it not found.
        const exists = (() => {
          try {
            return existsSync(CLAUDE);
          } catch { return false; }
        })();

        // Also try explicit PATH lookup via `which`.
        let resolved = exists ? CLAUDE : "";
        if (!resolved) {
          try {
            const r = await spawnCapture(process.platform === "win32" ? "where" : "which", ["claude"], { timeoutMs: Infinity });
            if (r.code === 0 && r.stdout.trim()) {
              resolved = r.stdout.split(/\r?\n/)[0].trim();
            }
          } catch { /* ignore */ }
        }

        if (!resolved) {
          return jsonResponse(req, res, {
            found: false,
            path: "",
            version: "",
            logged_in: false,
            status: "not_found",
            detail: "Binaire `claude` introuvable. Installez-le avec `npm install -g @anthropic-ai/claude-code`.",
          });
        }

        let version = "";
        try {
          const r = await spawnCapture(resolved, ["--version"], { timeoutMs: Infinity });
          if (r.code === 0) version = r.stdout.trim();
        } catch { /* ignore */ }

        // Ping to check auth.
        let loggedIn = false;
        let status = "error";
        let detail = "";
        try {
          const r = await spawnCapture(resolved, ["-p", "ping", "--output-format", "text"], { env: claudeSpawnEnv, timeoutMs: Infinity });
          if (r.code === 0) {
            loggedIn = true;
            status = "ok";
          } else {
            const combined = (r.stderr || r.stdout || "").trim();
            const lower = combined.toLowerCase();
            const authy = lower.includes("login") || lower.includes("authenticat") || lower.includes("unauthor") || lower.includes("api key");
            status = authy ? "not_logged_in" : "error";
            detail = combined;
          }
        } catch (err) {
          detail = `Impossible d'exécuter claude: ${err.message}`;
        }

        return jsonResponse(req, res, {
          found: true,
          path: resolved,
          version,
          logged_in: loggedIn,
          status,
          detail,
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/claude-cli-prompt  { prompt, systemPrompt?, outputFormat?, model?, effort? } — runs in a fresh private dir
    if (url.pathname === "/api/claude-cli-prompt" && req.method === "POST") {
      try {
        const body = await readBody(req);
        const CLAUDE = resolveBin("claude");
        const fullPrompt = body.systemPrompt && body.systemPrompt.trim()
          ? `# System\n${body.systemPrompt.trim()}\n\n# User\n${(body.prompt || "").trim()}`
          : (body.prompt || "");
        const fmt = body.outputFormat || "text";
        // v2.17 — explicit per-provider model selection.
        // Prompt on stdin, never argv; tools that act or reach the network
        // denied. Mirrors claude_cli_prompt_inner.
        const claudeArgs = ["-p", "--output-format", fmt];
        if (body.model && String(body.model).trim()) {
          claudeArgs.push("--model", String(body.model).trim());
        }
        const claudeEffort = validEffort(body.effort);
        if (claudeEffort) claudeArgs.push("--effort", claudeEffort);
        const claudeCapsNow = await claudeCaps(CLAUDE);
        claudeArgs.push(...claudeLockdownArgs(claudeCapsNow));
        // Fresh per-run directory, never the repository (spawnAiSync).
        const r = spawnAiSync(CLAUDE, claudeArgs, {
          input: fullPrompt.replace(/\0/g, ""),
          encoding: "utf-8",
          maxBuffer: 20 * 1024 * 1024,
          env: aiSpawnEnv("claude"),
        });
        if (r.status !== 0) {
          const detail = (r.stderr || r.stdout || "").trim() || "Claude CLI a échoué sans message";
          return jsonResponse(req, res, { error: detail }, 500);
        }
        return res.writeHead(200, { ...corsHeaders(req), "Content-Type": "text/plain" }).end(r.stdout);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Codex CLI provider (v2.0) ─────────────────────────
    // GET /api/codex-cli-detect
    if (url.pathname === "/api/codex-cli-detect" && req.method === "GET") {
      try {
        const CODEX = resolveBin("codex");
        const exists = (() => {
          try { return existsSync(CODEX); } catch { return false; }
        })();
        let resolved = exists ? CODEX : "";
        if (!resolved) {
          try {
            const r = spawnSync(process.platform === "win32" ? "where" : "which", ["codex"], { encoding: "utf-8" });
            if (r.status === 0 && r.stdout.trim()) {
              resolved = r.stdout.split(/\r?\n/)[0].trim();
            }
          } catch { /* ignore */ }
        }

        if (!resolved) {
          return jsonResponse(req, res, {
            found: false,
            path: "",
            version: "",
            logged_in: false,
            status: "not_found",
            detail: "Binaire `codex` introuvable. Installez-le avec `npm install -g @openai/codex`.",
          });
        }

        let version = "";
        try {
          const r = spawnSync(resolved, ["--version"], { encoding: "utf-8" });
          if (r.status === 0) version = r.stdout.trim();
        } catch { /* ignore */ }

        let loggedIn = false;
        let status = "error";
        let detail = "";
        try {
          const r = spawnSync(resolved, ["exec", "ping"], { encoding: "utf-8" });
          if (r.status === 0) {
            loggedIn = true;
            status = "ok";
          } else {
            const combined = (r.stderr || r.stdout || "").trim();
            const lower = combined.toLowerCase();
            const authy = lower.includes("login") || lower.includes("authenticat") || lower.includes("unauthor") || lower.includes("api key") || lower.includes("openai_api_key");
            status = authy ? "not_logged_in" : "error";
            detail = combined;
          }
        } catch (err) {
          detail = `Impossible d'exécuter codex: ${err.message}`;
        }

        return jsonResponse(req, res, {
          found: true,
          path: resolved,
          version,
          logged_in: loggedIn,
          status,
          detail,
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/codex-cli-prompt  { prompt, systemPrompt?, model?, effort? } — runs in a fresh private dir
    if (url.pathname === "/api/codex-cli-prompt" && req.method === "POST") {
      try {
        const body = await readBody(req);
        const CODEX = resolveBin("codex");
        const fullPrompt = body.systemPrompt && body.systemPrompt.trim()
          ? `# System\n${body.systemPrompt.trim()}\n\n# User\n${(body.prompt || "").trim()}`
          : (body.prompt || "");
        // v2.17 — model flag precedes the positional prompt on `codex exec`.
        // Read-only sandbox, prompt on stdin (`-`). Mirrors codex_cli_prompt_inner.
        // --ignore-user-config: no MCP server or plugin from the user's
        // config. Mirrors codex_cli_prompt_inner.
        // Mirrors the Rust check: a Codex without --ignore-user-config is
        // refused rather than run with the user's MCP servers.
        const cxRefusal = devLockdownError(CODEX, ["exec", "--help"], ["--ignore-user-config"],
          "This Codex CLI cannot run without your config.toml: update it (`npm i -g @openai/codex` or your package manager)", "codex");
        if (cxRefusal) return jsonResponse(req, res, { error: cxRefusal }, 500);
        const codexArgs = ["exec", "--sandbox", "read-only", "--ignore-user-config"];
        if (body.model && String(body.model).trim()) {
          codexArgs.push("--model", String(body.model).trim());
        }
        const codexEffort = validEffort(body.effort);
        if (codexEffort) codexArgs.push("-c", `model_reasoning_effort=${codexEffort}`);
        codexArgs.push("-");
        // Fresh per-run git repository, never the repository (trusted
        // projects' .codex/config.toml runs MCP servers). Mirrors codex_cli_prompt_inner.
        const r = spawnAiSync(CODEX, codexArgs, {
          input: fullPrompt.replace(/\0/g, ""),
          env: aiSpawnEnv("codex"),
          encoding: "utf-8",
          maxBuffer: 20 * 1024 * 1024,
        }, { gitRepo: true });
        if (r.status !== 0) {
          const detail = (r.stderr || r.stdout || "").trim() || "Codex CLI a échoué sans message";
          return jsonResponse(req, res, { error: detail }, 500);
        }
        return res.writeHead(200, { ...corsHeaders(req), "Content-Type": "text/plain" }).end(r.stdout);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/codex-models  → { models: { id, name, efforts }[] }
    // `codex debug models` dumps the JSON catalog (refreshed, or bundled when
    // offline) — same filtering and ordering as the Rust `parse_codex_models`.
    if (url.pathname === "/api/codex-models" && req.method === "GET") {
      try {
        const CODEX = resolveBin("codex");
        const r = spawnSync(CODEX, ["debug", "models"], { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024, timeout: 15000 });
        if (r.status !== 0) {
          return jsonResponse(req, res, { models: [] });
        }
        const entries = JSON.parse(r.stdout || "{}").models ?? [];
        const models = entries
          .filter((m) => (m.visibility ?? "list") === "list" && typeof m.slug === "string" && m.slug.trim())
          .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
          .map((m) => ({
            id: m.slug.trim(),
            name: (m.display_name || "").trim() || m.slug.trim(),
            efforts: (m.supported_reasoning_levels ?? [])
              .map((l) => l?.effort)
              .filter((e) => EFFORT_LEVELS.includes(e)),
          }));
        return jsonResponse(req, res, { models });
      } catch {
        return jsonResponse(req, res, { models: [] });
      }
    }

    // ─── opencode CLI provider (v2.17) ─────────────────────
    // GET /api/opencode-cli-detect
    if (url.pathname === "/api/opencode-cli-detect" && req.method === "GET") {
      try {
        // The same lookup as the runs (`devOpencodeBin`, Rust's `resolve_opencode_binary` order).
        const resolved = devOpencodeBin() ?? "";

        if (!resolved) {
          return jsonResponse(req, res, {
            found: false,
            path: "",
            version: "",
            logged_in: false,
            status: "not_found",
            detail: "Binaire `opencode` introuvable. Installez-le avec `npm install -g opencode-ai` ou `curl -fsSL https://opencode.ai/install | bash`.",
          });
        }

        let version = "";
        try {
          const r = spawnSync(resolved, ["--version"], { encoding: "utf-8" });
          if (r.status === 0) version = r.stdout.trim();
        } catch { /* ignore */ }

        return jsonResponse(req, res, {
          found: true,
          path: resolved,
          version,
          logged_in: false,
          status: "detected",
          detail: "",
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/opencode-cli-prompt  { prompt, systemPrompt?, model? } — runs in a fresh private dir
    if (url.pathname === "/api/opencode-cli-prompt" && req.method === "POST") {
      try {
        const body = await readBody(req);
        const OPENCODE = resolveBin("opencode");
        const fullPrompt = body.systemPrompt && body.systemPrompt.trim()
          ? `# System\n${body.systemPrompt.trim()}\n\n# User\n${(body.prompt || "").trim()}`
          : (body.prompt || "");
        const ocArgs = ["run"];
        if (body.model && String(body.model).trim()) {
          ocArgs.push("--model", String(body.model).trim());
        }
        const prompt = fullPrompt.replace(/\0/g, "");
        // Runs via spawnAiSync in a fresh per-run directory, never the
        // repository (opencode.json MCP servers, .opencode plugins).
        // Mirrors opencode_cli_prompt_inner / opencode_run_cmd.
        const ocOpts = {
          env: {
            ...aiSpawnEnv("opencode"),
            OPENCODE_PERMISSION: '{"edit":"deny","bash":"deny","webfetch":"deny"}',
            OPENCODE_DISABLE_PROJECT_CONFIG: "1",
            OPENCODE_CONFIG_CONTENT: devOpencodeConfigContent(OPENCODE),
          },
          encoding: "utf-8",
          maxBuffer: 20 * 1024 * 1024,
        };
        // Prompt on stdin, off argv, no argv fallback. Mirrors `opencode_result`:
        // a refused or empty answer is an error.
        const r = spawnAiSync(OPENCODE, ocArgs, { ...ocOpts, input: prompt });
        const ocStdout = String(r.stdout || "");
        const ocStderr = String(r.stderr || "").trim();
        const STDIN_HINT = "opencode n'a pas lu le prompt sur stdin (version trop ancienne ?) — mettez opencode à jour";
        // Same order as opencode_result (ai.rs).
        if (r.status === 0 && ocStdout.trim()) {
          return res.writeHead(200, { ...corsHeaders(req), "Content-Type": "text/plain" }).end(ocStdout);
        }
        let ocError;
        if (`${ocStderr}${ocStdout}`.includes("You must provide a message")) ocError = STDIN_HINT;
        else if (r.status !== 0) ocError = ocStderr || ocStdout.trim() || "opencode CLI a échoué sans message";
        else if (stderrLooksLikeError(ocStderr)) ocError = ocStderr;
        else {
          const tail = ocStderr ? ocStderr.split("\n").slice(-5).join("\n") : "";
          ocError = tail ? `${STDIN_HINT}\n${tail}` : STDIN_HINT;
        }
        return jsonResponse(req, res, { error: ocError }, 500);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/opencode-models  → { models: string[] }
    if (url.pathname === "/api/opencode-models" && req.method === "GET") {
      try {
        const OPENCODE = resolveBin("opencode");
        const r = spawnSync(OPENCODE, ["models"], { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 });
        if (r.status !== 0) {
          return jsonResponse(req, res, { models: [] });
        }
        const models = (r.stdout || "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && l.includes("/"));
        return jsonResponse(req, res, { models });
      } catch {
        return jsonResponse(req, res, { models: [] });
      }
    }

    // GET /api/copilot-cli-detect
    if (url.pathname === "/api/copilot-cli-detect" && req.method === "GET") {
      try {
        const COPILOT = resolveBin("copilot");
        const exists = (() => {
          try { return existsSync(COPILOT); } catch { return false; }
        })();
        let resolved = exists ? COPILOT : "";
        if (!resolved) {
          try {
            const r = spawnSync(process.platform === "win32" ? "where" : "which", ["copilot"], { encoding: "utf-8" });
            if (r.status === 0 && r.stdout.trim()) {
              resolved = r.stdout.split(/\r?\n/)[0].trim();
            }
          } catch { /* ignore */ }
        }

        if (!resolved) {
          return jsonResponse(req, res, {
            found: false,
            path: "",
            version: "",
            logged_in: false,
            status: "not_found",
            detail: "Binaire `copilot` introuvable. Installez-le avec `npm install -g @github/copilot`.",
          });
        }

        let version = "";
        try {
          const r = spawnSync(resolved, ["--version"], { encoding: "utf-8" });
          if (r.status === 0) version = r.stdout.trim();
        } catch { /* ignore */ }

        return jsonResponse(req, res, {
          found: true,
          path: resolved,
          version,
          logged_in: false,
          status: "detected",
          detail: "",
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/copilot-cli-prompt  { prompt, systemPrompt?, model?, effort? } — runs in a fresh private dir
    if (url.pathname === "/api/copilot-cli-prompt" && req.method === "POST") {
      try {
        const body = await readBody(req);
        const COPILOT = resolveBin("copilot");
        const cpRefusal = devLockdownError(COPILOT, ["--help"], ["--available-tools", "--disable-builtin-mcps"],
          "This Copilot CLI cannot restrict its tools: update it with `copilot update`", "copilot");
        if (cpRefusal) return jsonResponse(req, res, { error: cpRefusal }, 500);
        const fullPrompt = body.systemPrompt && body.systemPrompt.trim()
          ? `# System\n${body.systemPrompt.trim()}\n\n# User\n${(body.prompt || "").trim()}`
          : (body.prompt || "");
        // Mirrors copilot_prompt_args: only the file viewer, no built-in MCP,
        // the prompt in the run directory's prompt.md, never on the argv.
        const cpArgs = [
          "--no-color", "-s", "--no-ask-user", "--no-custom-instructions", "--disable-builtin-mcps",
          "--available-tools", "view", "--deny-tool=shell", "--deny-tool=write", "--deny-tool=url",
        ];
        if (body.model && String(body.model).trim()) {
          cpArgs.push("--model", String(body.model).trim());
        }
        const cpEffort = validEffort(body.effort);
        if (cpEffort) cpArgs.push("--reasoning-effort", cpEffort);
        cpArgs.push("-p", "Read the file prompt.md in the current directory and do exactly what it asks. Reply with your answer only.");
        const cpEnv = aiSpawnEnv("copilot");
        delete cpEnv.COPILOT_ALLOW_ALL;
        const r = spawnAiSync(COPILOT, cpArgs, { // fresh per-run dir — mirrors ai_prompt_cmd
          env: cpEnv,
          encoding: "utf-8",
          input: "",
          timeout: 5 * 60 * 1000,
          maxBuffer: 20 * 1024 * 1024,
        }, { files: { "prompt.md": fullPrompt } });
        if (r.status !== 0) {
          const detail = (r.stderr || r.stdout || "").trim() || "Copilot CLI a échoué sans message";
          return jsonResponse(req, res, { error: detail }, 500);
        }
        return res.writeHead(200, { ...corsHeaders(req), "Content-Type": "text/plain" }).end(r.stdout);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/copilot-models  → { models: string[] }
    // Copilot has no `models` command; the list is the `model` setting's
    // `- "<id>"` lines in `copilot help config` — same parse as the Rust side.
    if (url.pathname === "/api/copilot-models" && req.method === "GET") {
      try {
        const COPILOT = resolveBin("copilot");
        const r = spawnSync(COPILOT, ["help", "config"], { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024, timeout: 15000 });
        if (r.status !== 0) {
          return jsonResponse(req, res, { models: [] });
        }
        const lines = (r.stdout || "").split(/\r?\n/);
        const start = lines.findIndex((l) => l.trimStart().startsWith("`model`:"));
        const models = [];
        if (start !== -1) {
          for (const l of lines.slice(start + 1)) {
            const m = l.trim().match(/^- "([^"]+)"$/);
            if (!m) break;
            models.push(m[1]);
          }
        }
        return jsonResponse(req, res, { models });
      } catch {
        return jsonResponse(req, res, { models: [] });
      }
    }

    // GET /api/antigravity-cli-detect
    if (url.pathname === "/api/antigravity-cli-detect" && req.method === "GET") {
      try {
        const AGY = resolveBin("agy");
        const exists = (() => {
          try { return existsSync(AGY); } catch { return false; }
        })();
        let resolved = exists ? AGY : "";
        if (!resolved) {
          try {
            const r = spawnSync(process.platform === "win32" ? "where" : "which", ["agy"], { encoding: "utf-8" });
            if (r.status === 0 && r.stdout.trim()) {
              resolved = r.stdout.split(/\r?\n/)[0].trim();
            }
          } catch { /* ignore */ }
        }

        if (!resolved) {
          return jsonResponse(req, res, {
            found: false,
            path: "",
            version: "",
            logged_in: false,
            status: "not_found",
            detail: "Binaire `agy` introuvable. Installez-le avec `curl -fsSL https://antigravity.google/cli/install.sh | bash`.",
          });
        }

        let version = "";
        try {
          const r = spawnSync(resolved, ["--version"], { encoding: "utf-8" });
          if (r.status === 0) version = r.stdout.trim();
        } catch { /* ignore */ }

        return jsonResponse(req, res, {
          found: true,
          path: resolved,
          version,
          logged_in: false,
          status: "detected",
          detail: "",
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/antigravity-models  → { models: { id, name }[] }
    if (url.pathname === "/api/antigravity-models" && req.method === "GET") {
      try {
        const AGY = resolveBin("agy");
        const r = spawnSync(AGY, ["models"], { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024, timeout: 15000 });
        if (r.status !== 0) {
          return jsonResponse(req, res, { models: [] });
        }
        // `<id>\t<name>` per line; the "Fetching available models..." banner has no tab.
        const models = (r.stdout || "")
          .split(/\r?\n/)
          .map((l) => l.split("\t"))
          .filter((parts) => parts.length >= 2 && parts[0].trim())
          .map(([id, name]) => ({ id: id.trim(), name: name.trim() || id.trim() }));
        return jsonResponse(req, res, { models });
      } catch {
        return jsonResponse(req, res, { models: [] });
      }
    }

    // POST /api/antigravity-cli-prompt  { prompt, systemPrompt?, model? } — runs in a fresh private dir
    if (url.pathname === "/api/antigravity-cli-prompt" && req.method === "POST") {
      try {
        const body = await readBody(req);
        const AGY = resolveBin("agy");
        const agyRefusal = devLockdownError(AGY, ["--help"], ["--input-format", "--mode"],
          "This Antigravity CLI cannot read a prompt from stdin nor run in plan mode: update it with `agy update`", "antigravity");
        if (agyRefusal) return jsonResponse(req, res, { error: agyRefusal }, 500);
        const fullPrompt = body.systemPrompt && body.systemPrompt.trim()
          ? `# System\n${body.systemPrompt.trim()}\n\n# User\n${(body.prompt || "").trim()}`
          : (body.prompt || "");
        // Mirrors antigravity_cli_prompt: plan mode (a headless run denies
        // commands, edits and URL fetches there), the prompt as one
        // stream-json turn on stdin, never on the argv.
        const agyArgs = ["--mode", "plan", "--input-format", "stream-json", "--output-format", "stream-json"];
        if (body.model && String(body.model).trim()) {
          agyArgs.push("--model", String(body.model).trim());
        }
        agyArgs.push("-p=");
        const r = spawnAiSync(AGY, agyArgs, { // fresh per-run dir — mirrors ai_prompt_cmd
          env: aiSpawnEnv("antigravity"),
          encoding: "utf-8",
          input: JSON.stringify({ event: "user", message: { content: fullPrompt } }) + "\n",
          timeout: 5 * 60 * 1000,
          maxBuffer: 20 * 1024 * 1024,
        });
        let result = null;
        for (const line of String(r.stdout || "").split("\n")) {
          try {
            const v = JSON.parse(line.trim());
            if (v?.event === "result") result = v.result;
          } catch { /* not JSON */ }
        }
        if (r.status === 0 && result?.status === "SUCCESS") {
          return res.writeHead(200, { ...corsHeaders(req), "Content-Type": "text/plain" }).end(result.response ?? "");
        }
        const detail = result?.error || (r.stderr || "").trim() || "Antigravity CLI a échoué sans message";
        return jsonResponse(req, res, { error: detail }, 500);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/claude-cli-login  (opens a terminal with `claude login`)
    if (url.pathname === "/api/claude-cli-login" && req.method === "POST") {
      try {
        const CLAUDE = resolveBin("claude");
        if (process.platform === "darwin") {
          const script = `tell application "Terminal" to do script "${CLAUDE.replace(/"/g, '\\"')} login"`;
          spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" }).unref();
        } else if (process.platform === "win32") {
          spawn("cmd", ["/c", "start", "cmd", "/k", `"${CLAUDE}" login`], { detached: true, stdio: "ignore" }).unref();
        } else {
          const inner = `${CLAUDE} login; echo; read -p 'Press enter to close...'`;
          const tried = [
            ["gnome-terminal", ["--", "sh", "-c", inner]],
            ["konsole", ["-e", "sh", "-c", inner]],
            ["xfce4-terminal", ["-e", inner]],
            ["kitty", ["sh", "-c", inner]],
            ["alacritty", ["-e", "sh", "-c", inner]],
            ["x-terminal-emulator", ["-e", "sh", "-c", inner]],
          ];
          let ok = false;
          for (const [prog, args] of tried) {
            try {
              spawn(prog, args, { detached: true, stdio: "ignore" }).unref();
              ok = true;
              break;
            } catch { /* try next */ }
          }
          if (!ok) {
            return jsonResponse(req, res, { error: "Aucun terminal compatible trouvé. Ouvrez un terminal et tapez: claude login" }, 500);
          }
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-merge-pr  { cwd, number, method, matchHeadSha?, keepBranch? }
    if (url.pathname === "/api/gh-merge-pr" && req.method === "POST") {
      try {
        const { cwd, number, method, matchHeadSha, keepBranch } = await readBody(req);
        if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const mergeFlag = method === "squash" ? "--squash"
          : method === "rebase" ? "--rebase"
          : "--merge";
        if (matchHeadSha != null && (typeof matchHeadSha !== "string" || !/^[0-9a-f]{40}$/.test(matchHeadSha))) {
          return jsonResponse(req, res, { error: "invalid head sha" }, 400);
        }
        const mergeArgs = ["pr", "merge", String(prNumber), mergeFlag];
        if (matchHeadSha != null) mergeArgs.push("--match-head-commit", matchHeadSha);
        if (keepBranch !== true) mergeArgs.push("--delete-branch");
        const spawn = await ghMergeSpawn(resolve(cwd), prNumber, mergeArgs);
        const r = spawnSync(GH, spawn.args, {
          cwd: resolve(cwd),
          env: spawn.env,
          encoding: "utf-8",
        });
        if (r.status !== 0) {
          return jsonResponse(req, res, { error: spawnFailureDetail(r, "gh pr merge failed") }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-pr-ready  { cwd, number }
    if (url.pathname === "/api/gh-pr-ready" && req.method === "POST") {
      try {
        const { cwd, number } = await readBody(req);
        if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const spawn = await ghMergeSpawn(resolve(cwd), prNumber, ["pr", "ready", String(prNumber)]);
        const r = spawnSync(GH, spawn.args, { cwd: resolve(cwd), env: spawn.env, encoding: "utf-8" });
        if (r.status !== 0) {
          return jsonResponse(req, res, { error: spawnFailureDetail(r, "gh pr ready failed") }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-enable-auto-merge  { cwd, number, method }
    if (url.pathname === "/api/gh-enable-auto-merge" && req.method === "POST") {
      try {
        const { cwd, number, method } = await readBody(req);
        if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const mergeFlag = method === "squash" ? "--squash"
          : method === "rebase" ? "--rebase"
          : "--merge";
        // Through ghMergeSpawn: an already-mergeable PR is merged at once and
        // then gets the same --delete-branch local cleanup.
        const spawn = await ghMergeSpawn(resolve(cwd), prNumber, ["pr", "merge", String(prNumber), "--auto", mergeFlag, "--delete-branch"]);
        const r = spawnSync(GH, spawn.args, { cwd: resolve(cwd), env: spawn.env, encoding: "utf-8" });
        if (r.status !== 0) {
          const detail = spawnFailureDetail(r, "gh pr merge --auto failed");
          return jsonResponse(req, res, { error: detail }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-disable-auto-merge  { cwd, number }
    if (url.pathname === "/api/gh-disable-auto-merge" && req.method === "POST") {
      try {
        const { cwd, number } = await readBody(req);
        if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const r = spawnSync(GH, ["pr", "merge", String(prNumber), "--disable-auto"], {
          cwd: resolve(cwd),
          env: await ghPrEnv(resolve(cwd), prNumber),
          encoding: "utf-8",
        });
        if (r.status !== 0) {
          const detail = spawnFailureDetail(r, "gh pr merge --disable-auto failed");
          return jsonResponse(req, res, { error: detail }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gl-enable-auto-merge  { cwd, iid, method }
    // Queue a MR to merge when its pipeline succeeds, via `glab mr merge
    // --when-pipeline-succeeds`. Mirrors `gl_enable_auto_merge_inner`
    // (src-tauri/src/commands/gitlab.rs): no token path, `glab`-only.
    if (url.pathname === "/api/gl-enable-auto-merge" && req.method === "POST") {
      try {
        const { cwd, iid, method } = await readBody(req);
        if (!cwd || !iid) return jsonResponse(req, res, { error: "Missing cwd or iid" }, 400);
        const args = ["mr", "merge", String(iid), "--when-pipeline-succeeds"];
        if (method === "squash") args.push("--squash");
        else if (method === "rebase") args.push("--rebase");
        args.push("--yes", "--remove-source-branch");
        const r = spawnSync(GLAB, args, { cwd: resolve(cwd), encoding: "utf-8" });
        if (r.status !== 0) {
          const detail = spawnFailureDetail(r, "glab mr merge --when-pipeline-succeeds failed");
          return jsonResponse(req, res, { error: detail }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gl-disable-auto-merge  { cwd, iid }
    // Cancel a queued merge-when-pipeline-succeeds. `glab mr update` has no
    // unset-auto-merge flag, and `merge_when_pipeline_succeeds` is not an
    // attribute of the merge request update endpoint either, so this goes
    // through GitLab's dedicated cancel route, mirroring
    // `gl_disable_auto_merge_inner`. No request body, so no `-f` flag.
    if (url.pathname === "/api/gl-disable-auto-merge" && req.method === "POST") {
      try {
        const { cwd, iid } = await readBody(req);
        if (!cwd || !iid) return jsonResponse(req, res, { error: "Missing cwd or iid" }, 400);
        const endpoint = `projects/:fullpath/merge_requests/${Number(iid)}/cancel_merge_when_pipeline_succeeds`;
        const r = spawnSync(
          GLAB,
          ["api", "-X", "POST", endpoint],
          { cwd: resolve(cwd), encoding: "utf-8" },
        );
        if (r.status !== 0) {
          const detail = spawnFailureDetail(r, "glab api cancel_merge_when_pipeline_succeeds failed");
          return jsonResponse(req, res, { error: detail }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-pr-review-threads?cwd=&number=  → [{ thread_id, root_comment_id, resolved }]
    if (url.pathname === "/api/gh-pr-review-threads" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const number = url.searchParams.get("number");
      if (!cwd || !number) return jsonResponse(req, res, { error: "Missing cwd or number" }, 400);
      try {
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const [owner, name] = nwo.split("/");
        const query = "query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved comments(first: 1) { nodes { databaseId } } } } } } }";
        const out = [];
        let after = null;
        for (let page = 0; page < 20; page++) {
          const data = await githubGraphql(token, query, { owner, name, n: prNumber, after });
          const threads = data?.repository?.pullRequest?.reviewThreads;
          for (const t of threads?.nodes ?? []) {
            const root = t.comments?.nodes?.[0]?.databaseId;
            if (root == null) continue;
            out.push({ thread_id: t.id, root_comment_id: root, resolved: !!t.isResolved });
          }
          if (!threads?.pageInfo?.hasNextPage) break;
          after = threads.pageInfo.endCursor;
        }
        return jsonResponse(req, res, out);
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // POST /api/gh-set-review-thread-resolved  { cwd, threadId, resolved }
    if (url.pathname === "/api/gh-set-review-thread-resolved" && req.method === "POST") {
      try {
        const { threadId, resolved } = await readBody(req);
        if (!threadId) return jsonResponse(req, res, { error: "Missing threadId" }, 400);
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        const mutation = resolved
          ? "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }"
          : "mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }";
        await githubGraphql(token, mutation, { id: threadId });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // POST /api/gh-branch-pr  { cwd, branch, state }  -> BranchPr | null
    // Mirrors `gh_branch_pr` (commands/gh.rs) on its gh CLI path: the same
    // argument checks (state `open`, `merged` or `closed`), `gh pr list --head`,
    // then only the PRs whose head repo belongs to origin's owner (`--head` has
    // no owner); `merged` never falls back to an unmerged PR, `closed` takes the
    // first one that did not merge, and each answer carries `is_draft`. PRs
    // are listed from the base repo (the fork parent when origin is a fork),
    // as `gh_base_cmd` does; github.com origins only, like every dev-server gh
    // route.
    if (url.pathname === "/api/gh-branch-pr" && req.method === "POST") {
      const { cwd, branch, state } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const resolvedCwd = resolve(cwd);
      try {
        if (typeof branch !== "string" || branch.startsWith("-")) throw new Error(`invalid branch name: ${branch}`);
        if (state !== "open" && state !== "merged" && state !== "closed") throw new Error(`invalid PR state: ${state}`);
        const nwo = getRepoNwo(resolvedCwd);
        const baseNwo = await devGhBaseNwo(resolvedCwd);
        const r = await ghSpawn([
          "pr", "list", "--state", state, "--head", branch,
          "--json", "number,baseRefName,headRefOid,mergedAt,url,headRepositoryOwner,mergeCommit,isDraft",
          "--limit", "100",
        ], { cwd: resolvedCwd, env: ghRepoEnv(baseNwo) });
        if (r.error) throw new Error(`Failed to run gh pr list (is GitHub CLI installed?): ${r.error.message}`);
        if (r.code !== 0) throw new Error(`gh pr list failed: ${r.stderr || ""}`);
        const owner = nwo ? nwo.split("/")[0] : "";
        if (!owner) throw new Error("Could not resolve the owner of this repository's origin");
        return jsonResponse(req, res, devParseGhBranchPr(r.stdout || "", state, owner));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/gh-pr-set-base  { cwd, number, base }  -> null
    // Mirrors `gh_pr_set_base` (commands/gh.rs) on its gh CLI path:
    // `gh api -X PATCH repos/<nwo>/pulls/<n> -f base=<base>`, <nwo> being the
    // base repo (`gh_base_nwo`: the fork parent when origin is a fork), else
    // the repo gh itself picks.
    if (url.pathname === "/api/gh-pr-set-base" && req.method === "POST") {
      const { cwd, number, base } = await readBody(req);
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const resolvedCwd = resolve(cwd);
      try {
        if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`invalid PR number: ${number}`);
        if (typeof base !== "string" || base === "") throw new Error("base must not be empty");
        if (base.startsWith("-")) throw new Error(`invalid branch name: ${base}`);
        let nwo = await devGhBaseNwo(resolvedCwd);
        const env = nwo ? { ...process.env, GH_HOST: "github.com" } : process.env;
        if (!nwo) {
          const v = spawnSync(GH, ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], {
            cwd: resolvedCwd, encoding: "utf-8", timeout: 20_000,
          });
          nwo = v.status === 0 ? (v.stdout || "").trim() : "";
          if (!nwo) throw new Error("Could not resolve the GitHub owner/repo of this repository");
        }
        const r = spawnSync(GH, ["api", "-X", "PATCH", `repos/${nwo}/pulls/${number}`, "-f", `base=${base}`], {
          cwd: resolvedCwd, encoding: "utf-8", env,
        });
        if (r.error) throw new Error(`gh api write: ${r.error.message}`);
        if (r.status !== 0) throw new Error(devGhApiFailure("gh api PATCH", r.stderr || "", r.stdout || ""));
        return jsonResponse(req, res, null);
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }

    // POST /api/gh-dismiss-review  { cwd, number, reviewId, message } (B4, v3.6.0)
    if (url.pathname === "/api/gh-dismiss-review" && req.method === "POST") {
      try {
        const { cwd, number, reviewId, message } = await readBody(req);
        if (!cwd || !number || !reviewId) return jsonResponse(req, res, { error: "Missing cwd, number, or reviewId" }, 400);
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await fetch(`https://api.github.com/repos/${nwo}/pulls/${prNumber}/reviews/${reviewId}/dismissals`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ message: message || "", event: "DISMISS" }),
        });
        if (!resp.ok) {
          const body = await resp.text().catch(() => "");
          return jsonResponse(req, res, { error: `GitHub API ${resp.status}${body ? `: ${body}` : ""}` }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/gh-request-reviewers  { cwd, number, logins } (B4, v3.6.0)
    if (url.pathname === "/api/gh-request-reviewers" && req.method === "POST") {
      try {
        const { cwd, number, logins } = await readBody(req);
        if (!cwd || !number || !Array.isArray(logins)) return jsonResponse(req, res, { error: "Missing cwd, number, or logins" }, 400);
        const token = await getGithubToken();
        if (!token) return jsonResponse(req, res, { error: "No GitHub token" }, 401);
        // The repo PR `number` lives in (`get_pr_json`: the base repo).
        const prNumber = devPrNumber(number);
        if (prNumber === null) return jsonResponse(req, res, { error: "Missing or invalid PR number" }, 400);
        const nwo = await resolvePrNwo(resolve(cwd), prNumber, token);
        if (!nwo) return jsonResponse(req, res, { error: "Could not determine GitHub repo" }, 400);
        const resp = await fetch(`https://api.github.com/repos/${nwo}/pulls/${prNumber}/requested_reviewers`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reviewers: logins }),
        });
        if (!resp.ok) {
          const body = await resp.text().catch(() => "");
          return jsonResponse(req, res, { error: `GitHub API ${resp.status}${body ? `: ${body}` : ""}` }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-interactive-rebase  { cwd, base, todoLines }
    // Starts an interactive rebase with a custom todo list.
    // Writes a temp file and uses GIT_SEQUENCE_EDITOR to inject it.
    // Uses async spawn (NOT spawnSync) to avoid blocking the event loop.
    if (url.pathname === "/api/git-interactive-rebase" && req.method === "POST") {
      try {
        const { cwd, base, todoLines, identity } = await readBody(req);
        if (!cwd || !base || !todoLines) {
          return jsonResponse(req, res, { error: "Missing cwd, base, or todoLines" }, 400);
        }
        const dir = openedDir(req, res, cwd);
        if (!dir || refusedRef(req, res, base)) return;
        const lines = orRefuse(req, res, () => todoLines.map((line) => (checkRebaseStep(line), line)));
        if (lines === null) return;
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
        const resolvedCwd = dir.path;
        const todoContent = lines.join("\n") + "\n";
        const tmpFile = join(tmpdir(), `gitwand-rebase-todo-${Date.now()}.txt`);
        writeFileSync(tmpFile, todoContent, "utf-8");

        const editorCmd = process.platform === "win32"
          ? `copy /Y "${tmpFile}"`
          : `cp "${tmpFile}"`;

        console.log("[rebase] Starting: git rebase -i", base, "in", resolvedCwd);

        const result = await new Promise((resolveP, rejectP) => {
          const child = spawn(GIT, [...as, "rebase", "-i", base], {
            cwd: resolvedCwd,
            env: {
              ...process.env,
              GIT_SEQUENCE_EDITOR: editorCmd,
              GIT_EDITOR: "true",
              EDITOR: "true",
            },
            stdio: ["pipe", "pipe", "pipe"],
          });
          // Close stdin immediately so git never blocks waiting for input
          child.stdin.end();

          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => { stdout += d.toString(); });
          child.stderr.on("data", (d) => { stderr += d.toString(); });

          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            rejectP(new Error("Rebase timed out after 30s"));
          }, 30_000);

          child.on("close", (code) => {
            clearTimeout(timer);
            console.log("[rebase] Done, exit code:", code, "stderr:", stderr.slice(0, 200));
            resolveP({ code, stdout, stderr });
          });
          child.on("error", (err) => {
            clearTimeout(timer);
            console.error("[rebase] spawn error:", err);
            rejectP(err);
          });
        });

        // Clean up temp file
        try { unlinkSync(tmpFile); } catch { /* ignore */ }

        if (result.code !== 0) {
          const stderr = result.stderr ?? "";
          const stdout = result.stdout ?? "";
          // Match the Rust git_interactive_rebase: git writes conflict markers
          // to either stream depending on version/locale.
          const blob = stderr + stdout;
          if (blob.includes("CONFLICT") || blob.includes("could not apply")) {
            return jsonResponse(req, res, { ok: true, conflict: true });
          }
          return jsonResponse(req, res, { error: stderr || "Rebase failed" }, 500);
        }
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        console.error("[rebase] Error:", err);
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-exec  { cwd, args }
    // Generic git command execution — mirrors the Rust `git_exec` Tauri command.
    // Used by useCommitMessage to get the staged diff.
    if (url.pathname === "/api/git-exec" && req.method === "POST") {
      try {
        const { cwd: execCwd, args } = await readBody(req);
        if (!args || !Array.isArray(args) || args.length === 0) {
          return jsonResponse(req, res, { error: "No arguments provided" }, 400);
        }
        const dir = openedDir(req, res, execCwd);
        if (!dir) return;
        const remotes = () => remoteNames(dir.path, GIT);
        if (orRefuse(req, res, () => checkGitExec(args, remotes) ?? true) === null) return;
        // Without a repository `git diff` compares any two files it is given.
        if (args.includes("diff") && !isInRepository(dir.path)) {
          return jsonResponse(req, res, { error: `not a git repository: ${dir.path}` }, 400);
        }
        // 20 MiB per stream, as before: past it the answer is exitCode -1.
        return jsonResponse(req, res, await gitSpawnCapped(args, dir.path, 20 * 1024 * 1024));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-hooks-trust  { cwd } — mirrors worktree_trust.rs
    if (url.pathname === "/api/worktree-hooks-trust" && req.method === "POST") {
      try {
        const { cwd } = await readBody(req);
        return jsonResponse(req, res, devTrustStatus(resolve(cwd)));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-hooks-trust-set  { cwd, hash } — 409 when the hooks changed
    if (url.pathname === "/api/worktree-hooks-trust-set" && req.method === "POST") {
      try {
        const { cwd, hash } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        devTrustSet(dir.path, String(hash ?? ""));
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, err.stale ? 409 : 500);
      }
    }

    // The guardrails of a task (see dev-guardrails.mjs, mirror of commands/guardrails.rs).
    const guardrails = async (answer) => {
      try {
        const { cwd, rules } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (dir) jsonResponse(req, res, answer(dir.path, rules ?? null));
      } catch (err) {
        jsonResponse(req, res, { error: err.message }, 500);
      }
    };
    if (url.pathname === "/api/guardrails-get" && req.method === "POST") return guardrails((cwd) => devGuardrailsGet(cwd));
    if (url.pathname === "/api/guardrails-set" && req.method === "POST") return guardrails((cwd, rules) => devGuardrailsSet(cwd, rules));
    if (url.pathname === "/api/guardrails-set-defaults" && req.method === "POST") return guardrails((cwd, rules) => devGuardrailsSetDefaults(cwd, rules));
    if (url.pathname === "/api/guardrails-events" && req.method === "GET") {
      return jsonResponse(req, res, devGuardEvents((id) => (devPtys.has(id) ? true : devEndedPtys.has(id) ? false : null)));
    }

    // POST /api/worktree-stop-processes  { cwd, path, killForeign } — best-effort
    // mirror of worktree_stop_processes (see dev-worktree-processes.mjs)
    if (url.pathname === "/api/worktree-stop-processes" && req.method === "POST") {
      try {
        const { cwd, path, killForeign } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const left = await devStopProcessesIn(dir.path, resolve(String(path ?? "")), killForeign === true, devPtys);
        return jsonResponse(req, res, left);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-resolve-base  { cwd } — mirrors worktree_resolve_base
    if (url.pathname === "/api/worktree-resolve-base" && req.method === "POST") {
      try {
        const { cwd } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const main = mainWorktreeRoot(dir.path);
        return jsonResponse(req, res, {
          base: devResolveBase(main),
          dir: devShownDir(main, devReadSettings(main)),
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-create  { cwd, name, base?, branch?, path?, kind, confirmedDir?, pathFromSettings? } — mirrors worktree_create
    if (url.pathname === "/api/worktree-create" && req.method === "POST") {
      try {
        const { cwd, name, base, branch, path, kind, source, confirmedDir, pathFromSettings } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        checkWorktreePlace(dir.path, { path, confirmedDir, pathFromSettings });
        // A PR is resolved here, where the forge is (as `worktree_create` does).
        const resolved = source?.kind === "pr" ? await devResolvePrSource(dir.path, source.number) : source ?? null;
        return jsonResponse(req, res, devCreateWorktree(dir.path, { name, base, branch, path, kind, source: resolved, confirmedDir, pathFromSettings }));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-url  { cwd, path, hash } — mirrors worktree_url
    if (url.pathname === "/api/worktree-url" && req.method === "POST") {
      try {
        const { cwd, path, hash } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const value = devWorktreeUrl(dir.path, resolve(String(path ?? "")), String(hash ?? ""), { baseEnv: claudeSpawnEnv });
        return jsonResponse(req, res, value);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-guard  { cwd, path } — mirrors worktree_guard
    if (url.pathname === "/api/worktree-guard" && req.method === "POST") {
      try {
        const { cwd, path } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        return jsonResponse(req, res, devWorktreeGuardWithIgnored(dir.path, resolve(String(path ?? ""))));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-remove-prepare  { cwd, path, killForeign } — mirrors worktree_remove_prepare
    if (url.pathname === "/api/worktree-remove-prepare" && req.method === "POST") {
      try {
        const { cwd, path, killForeign } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const repo = dir.path;
        const value = await devRemovePrepare(repo, resolve(String(path ?? "")), {
          createSnapshot,
          stop: (wt) => devStopProcessesIn(repo, wt, killForeign === true, devPtys),
        });
        return jsonResponse(req, res, value);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-remove  { cwd, path, opts } — mirrors worktree_remove
    if (url.pathname === "/api/worktree-remove" && req.method === "POST") {
      try {
        const { cwd, path, opts } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        return jsonResponse(req, res, devRemoveWorktree(dir.path, resolve(String(path ?? "")), opts ?? {}));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-merge-back-check  { cwd, path, target? } — mirrors worktree_merge_back_check
    if (url.pathname === "/api/worktree-merge-back-check" && req.method === "POST") {
      try {
        const { cwd, path, target } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        return jsonResponse(req, res, devMergeBackCheck(dir.path, resolve(String(path ?? "")), target ?? null));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-merge-back-prepare  { cwd, path, target } — mirrors worktree_merge_back_prepare
    if (url.pathname === "/api/worktree-merge-back-prepare" && req.method === "POST") {
      try {
        const { cwd, path, target, identity } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const repo = dir.path;
        const value = await devMergeBackPrepare(repo, resolve(String(path ?? "")), String(target ?? ""), {
          identity,
          createSnapshot,
          stop: (wt) => devStopProcessesIn(repo, wt, false, devPtys),
        });
        return jsonResponse(req, res, value);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-merge-back-squash  { cwd, path, target } — mirrors worktree_merge_back_squash
    if (url.pathname === "/api/worktree-merge-back-squash" && req.method === "POST") {
      try {
        const { cwd, path, target } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        return jsonResponse(req, res, devMergeBackSquash(dir.path, resolve(String(path ?? "")), String(target ?? "")));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-merge-back-fast-forward  { cwd, path, target } — mirrors worktree_merge_back_fast_forward
    if (url.pathname === "/api/worktree-merge-back-fast-forward" && req.method === "POST") {
      try {
        const { cwd, path, target } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        return jsonResponse(req, res, devMergeBackFastForward(dir.path, resolve(String(path ?? "")), String(target ?? "")));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/snapshot-restore-as-worktree  { cwd, id, name?, confirmedDir? } — mirrors snapshot_restore_as_worktree
    if (url.pathname === "/api/snapshot-restore-as-worktree" && req.method === "POST") {
      try {
        const { cwd, id, name, confirmedDir } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        checkWorktreePlace(dir.path, { confirmedDir });
        return jsonResponse(req, res, devRestoreAsWorktree(dir.path, String(id ?? ""), name ?? null, { listSnapshots, applySnapshotState }, confirmedDir));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/worktree-unlock  { cwd, path } — mirrors worktree_unlock
    if (url.pathname === "/api/worktree-unlock" && req.method === "POST") {
      try {
        const { cwd, path } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        devUnlockWorktree(dir.path, resolve(String(path ?? "")));
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // v4 task registry and agent lock — mirror src-tauri/src/commands/worktree_tasks.rs.
    // Bodies are the Tauri payloads verbatim; the lock's pid is this process.
    // POST /api/tasks-sync  { cwd, listed } — mirrors tasks_sync
    // POST /api/task-rename  { cwd, id, name? } — mirrors task_rename
    // POST /api/task-archive | /api/task-restore | /api/task-forget  { cwd, id }
    // POST /api/task-dismiss-pr  { cwd, id, number } — mirrors task_dismiss_pr
    // POST /api/worktree-agent-lock  { cwd, path, active } — mirrors worktree_agent_lock
    if (req.method === "POST" && /^\/api\/(tasks-sync|task-rename|task-archive|task-restore|task-forget|task-dismiss-pr|worktree-agent-lock)$/.test(url.pathname)) {
      try {
        const b = await readBody(req);
        const dir = openedDir(req, res, b.cwd);
        if (!dir) return;
        const cwd = dir.path;
        let value = {};
        switch (url.pathname) {
          case "/api/tasks-sync": value = devTasksSync(cwd, Array.isArray(b.listed) ? b.listed : []); break;
          case "/api/task-rename": devTaskRename(cwd, b.id, b.name); break;
          case "/api/task-archive": devTaskArchive(cwd, b.id); break;
          case "/api/task-restore": devTaskRestore(cwd, b.id); break;
          case "/api/task-forget": devTaskForget(cwd, b.id); break;
          case "/api/task-dismiss-pr": devTaskDismissPr(cwd, b.id, b.number); break;
          default: value = devWorktreeAgentLock(cwd, b.path, b.active === true);
        }
        return jsonResponse(req, res, value);
      } catch (err) {
        // A request refused before running (invalid cwd, id, path or number) is a 400.
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, err.status === 400 ? 400 : 500);
      }
    }

    // POST /api/read-gitwandrc  { cwd }
    // Searches: .gitwandrc → .gitwandrc.json → package.json#gitwand
    if (url.pathname === "/api/read-gitwandrc" && req.method === "POST") {
      try {
        const { cwd } = await readBody(req);
        const text = gitwandrcText(cwd, (name) => {
          try {
            return openedFile(repoRegistry.requireOpened(cwd), name, { safeRepoPath, git: GIT });
          } catch (e) {
            // Many homes hold one, which says nothing about GitWand.
            if (name === "package.json" && e.message.startsWith(UNTRACKED)) return null;
            throw Object.assign(e, { refused: true });
          }
        });
        return res.writeHead(200, { ...corsHeaders(req), "Content-Type": "text/plain" }).end(text);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, err.refused ? 400 : 500);
      }
    }

    // POST /api/write-gitwandrc  { cwd, content }
    // Mirror of read-gitwandrc: writes .gitwandrc.json if present,
    // otherwise .gitwandrc (JSONC-friendly default). Validates content
    // as JSON before persisting — fails loudly on malformed input.
    if (url.pathname === "/api/write-gitwandrc" && req.method === "POST") {
      try {
        const { cwd, content } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        if (typeof content !== "string") {
          return jsonResponse(req, res, { error: "content must be a string" }, 400);
        }
        // Validate JSON shape — same guard as the Rust path.
        try {
          JSON.parse(content);
        } catch (e) {
          return jsonResponse(req, res, { error: `Invalid JSON for .gitwandrc: ${e.message}` }, 400);
        }
        const name = existsSync(join(dir.path, ".gitwandrc.json")) ? ".gitwandrc.json" : ".gitwandrc";
        const target = openedFileToWrite(req, res, cwd, name);
        if (target === null) return;
        writeFileSync(target, content, "utf-8");
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Git Hooks ──────────────────────────────────────────────

    const HOOK_NAMES_ORDER = [
      "pre-commit","prepare-commit-msg","commit-msg","post-commit",
      "pre-push","pre-rebase","post-checkout","post-merge",
      "pre-receive","update","post-receive","post-update","post-rewrite",
      "applypatch-msg","pre-applypatch","post-applypatch","pre-auto-gc","sendemail-validate",
    ];

    // GET /api/git-hook-list?cwd=<path>
    if (url.pathname === "/api/git-hook-list" && req.method === "GET") {
      try {
        const dir = openedDir(req, res, url.searchParams.get("cwd"));
        if (!dir) return;
        const hooksDir = orRefuse(req, res, () => safeRepoPath(dir.path, ".git/hooks"));
        if (hooksDir === null) return;
        if (!existsSync(hooksDir)) return jsonResponse(req, res, []);
        const files = readdirSync(hooksDir).filter(f => !f.endsWith(".sample"));
        const seen = new Set();
        const entries = [];
        for (const fname of files) {
          const isDisabled = fname.endsWith(".disabled");
          const name = isDisabled ? fname.slice(0, -".disabled".length) : fname;
          if (seen.has(name)) continue;
          seen.add(name);
          const fpath = join(hooksDir, fname);
          const executable = ((statSync(fpath, { throwIfNoEntry: false })?.mode ?? 0) & 0o111) !== 0;
          // A link out of the repository is listed, but what it holds is not shown.
          let content = "";
          try { content = readFileSync(safeRepoPath(dir.path, `.git/hooks/${fname}`), "utf-8"); } catch { /* no preview */ }
          const preview = content.split("\n").find(l => l.trim()) || "";
          entries.push({ name, enabled: !isDisabled, executable, preview: preview.slice(0, 80) });
        }
        entries.sort((a, b) => {
          const ai = HOOK_NAMES_ORDER.indexOf(a.name);
          const bi = HOOK_NAMES_ORDER.indexOf(b.name);
          if (ai >= 0 && bi >= 0) return ai - bi;
          if (ai >= 0) return -1;
          if (bi >= 0) return 1;
          return a.name.localeCompare(b.name);
        });
        return jsonResponse(req, res, entries);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-hook-read-pre-commit  { cwd } — mirrors git_hook_read_pre_commit
    if (url.pathname === "/api/git-hook-read-pre-commit" && req.method === "POST") {
      const dir = openedDir(req, res, (await readBody(req)).cwd);
      if (!dir) return;
      try {
        const hook = safeRepoPath(dir.path, ".git/hooks/pre-commit");
        const isFile = statSync(hook, { throwIfNoEntry: false })?.isFile() ?? false;
        return jsonResponse(req, res, isFile ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(hook)) : null);
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 400);
      }
    }

    // POST /api/git-hook-toggle  { cwd, name, enabled }
    if (url.pathname === "/api/git-hook-toggle" && req.method === "POST") {
      try {
        const { cwd, name, enabled } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        if (!name || name.includes("/") || name.includes("\\") || name.includes(".")) {
          return jsonResponse(req, res, { error: `Invalid hook name: ${name}` }, 400);
        }
        const hooksDir = orRefuse(req, res, () => safeRepoPath(dir.path, ".git/hooks"));
        if (hooksDir === null) return;
        const enabledPath = join(hooksDir, name);
        const disabledPath = join(hooksDir, `${name}.disabled`);
        if (enabled && existsSync(disabledPath)) renameSync(disabledPath, enabledPath);
        else if (!enabled && existsSync(enabledPath)) renameSync(enabledPath, disabledPath);
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-hook-create  { cwd, name, content }
    if (url.pathname === "/api/git-hook-create" && req.method === "POST") {
      try {
        const { cwd, name, content } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        if (!name || name.includes("/") || name.includes("\\") || name.includes(".")) {
          return jsonResponse(req, res, { error: `Invalid hook name: ${name}` }, 400);
        }
        const hooksDir = orRefuse(req, res, () => safeRepoPath(dir.path, ".git/hooks"));
        if (hooksDir === null) return;
        mkdirSync(hooksDir, { recursive: true });
        const script = content.startsWith("#!") ? content : `#!/usr/bin/env bash\n${content}`;
        const hook = orRefuse(req, res, () => writable(safeRepoPath(dir.path, `.git/hooks/${name}`), name));
        if (hook === null) return;
        writeFileSync(hook, script, { mode: 0o755 });
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-hook-delete  { cwd, name }
    if (url.pathname === "/api/git-hook-delete" && req.method === "POST") {
      try {
        const { cwd, name } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        if (!name || name.includes("/") || name.includes("\\") || name.includes(".")) {
          return jsonResponse(req, res, { error: `Invalid hook name: ${name}` }, 400);
        }
        const hooksDir = orRefuse(req, res, () => safeRepoPath(dir.path, ".git/hooks"));
        if (hooksDir === null) return;
        const enabledPath = join(hooksDir, name);
        const disabledPath = join(hooksDir, `${name}.disabled`);
        if (existsSync(enabledPath)) unlinkSync(enabledPath);
        if (existsSync(disabledPath)) unlinkSync(disabledPath);
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Opened repositories ────────────────────────────────────
    // `commands/repo_registry.rs`. No dialog here: the page passes the folder
    // its own picker returned.

    // POST /api/repo-open  { purpose, path }
    if (url.pathname === "/api/repo-open" && req.method === "POST") {
      return serveRegistry(req, res, (b) => repoRegistry.open(b.purpose, b.path));
    }

    // POST /api/repo-pick-parent  { path }
    if (url.pathname === "/api/repo-pick-parent" && req.method === "POST") {
      return serveRegistry(req, res, (b) => repoRegistry.pickParent(b.path));
    }

    // POST /api/repo-admit-listed  { reason, paths }
    if (url.pathname === "/api/repo-admit-listed" && req.method === "POST") {
      return serveRegistry(req, res, (b) => repoRegistry.admitListed(b.reason, b.paths));
    }

    // POST /api/repo-admission-check  { paths, without? }
    if (url.pathname === "/api/repo-admission-check" && req.method === "POST") {
      return serveRegistry(req, res, (b) => repoRegistry.check(b.paths, b.without));
    }

    // GET /api/repo-registry
    if (url.pathname === "/api/repo-registry" && req.method === "GET") {
      return serveRegistry(req, res, () => ({ repos: repoRegistry.list(), setAside: null }));
    }

    // POST /api/repo-registry-forget  { path }
    if (url.pathname === "/api/repo-registry-forget" && req.method === "POST") {
      return serveRegistry(req, res, (b) => repoRegistry.forget(b.path));
    }

    // ─── Workspaces ─────────────────────────────────────────────

    // GET /api/workspace-read?path=<dir>
    if (url.pathname === "/api/workspace-read" && req.method === "GET") {
      try {
        const file = openedFileOf(req, res, url.searchParams.get("path"), ".gitwand-workspace.json");
        if (file === null) return;
        if (!existsSync(file)) return jsonResponse(req, res, { error: "No workspace file found" }, 404);
        return jsonResponse(req, res, JSON.parse(readFileSync(file, "utf-8")));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/workspace-wip-all  { repos: [{ path, name }] }
    if (url.pathname === "/api/workspace-wip-all" && req.method === "POST") {
      try {
        const { repos } = await readBody(req);
        const items = repos.map(repo => {
          try {
            const cwd = repoRegistry.requireOpened(repo.path).path;
            const branch = currentBranch((...args) =>
              execFileSync(GIT, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim());

            let ahead = 0, behind = 0, has_no_upstream = false;
            try {
              const ab = execSync("git rev-list --left-right --count HEAD...@{upstream}", { cwd, encoding: "utf-8" }).trim().split(/\s+/);
              ahead = parseInt(ab[0]) || 0;
              behind = parseInt(ab[1]) || 0;
            } catch {
              has_no_upstream = true;
            }

            const statusOut = execSync("git status --porcelain", { cwd, encoding: "utf-8" });
            let staged_count = 0, unstaged_count = 0, untracked_count = 0;
            for (const line of statusOut.split("\n").filter(l => l.length >= 2)) {
              const x = line[0], y = line[1];
              if (x === "?" && y === "?") {
                untracked_count++;
              } else {
                if (x !== " " && x !== "?" && x !== "!") staged_count++;
                if (y !== " " && y !== "?" && y !== "!") unstaged_count++;
              }
            }

            let last_commit_at = "";
            try {
              last_commit_at = execSync("git log -1 --format=%cI", { cwd, encoding: "utf-8" }).trim();
            } catch {}

            const changed_files = [];
            const seenFiles = new Set();
            for (const line of statusOut.split("\n")) {
              if (line.length < 4) continue;
              if (line[0] === "?" && line[1] === "?") continue; // skip untracked
              const pathPart = line.slice(3).trim();
              const rawPath = pathPart.includes(" -> ")
                ? pathPart.split(" -> ").pop()
                : pathPart;
              // Strip surrounding double-quotes git adds for filenames with spaces
              const filePath = rawPath ? rawPath.replace(/^"|"$/g, "") : null;
              if (filePath && !seenFiles.has(filePath)) {
                seenFiles.add(filePath);
                changed_files.push(filePath);
              }
            }
            changed_files.sort();

            return {
              path: repo.path, name: repo.name, branch,
              ahead, behind,
              staged_count, unstaged_count, untracked_count,
              last_commit_at, has_no_upstream,
              changed_files,
              error: null,
            };
          } catch (e) {
            return {
              path: repo.path, name: repo.name, branch: "",
              ahead: 0, behind: 0,
              staged_count: 0, unstaged_count: 0, untracked_count: 0,
              last_commit_at: "", has_no_upstream: false,
              changed_files: [],
              error: gitSaid(e),
            };
          }
        });
        return jsonResponse(req, res, items);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/workspace-prs-all  { repos: [{ path, name }] }
    if (url.pathname === "/api/workspace-prs-all" && req.method === "POST") {
      try {
        const { repos } = await readBody(req);
        const results = await Promise.all(repos.map(async (repo) => {
          try {
            const cwd = repoRegistry.requireOpened(repo.path).path;
            // v2.16: re-enriched with CI / review / comment fields so the
            // Launchpad notification diff (useLaunchpadNotifications) can detect
            // CI flips, review requests and new comments. Mirror of the Rust
            // change in `commands/workspace.rs`. This runs on the background
            // Launchpad poller (~60 s), so the extra cost is acceptable.
            // The base repo (`gh_base_cmd`):
            // the numbers the nudge then comments on resolve there (#262).
            const r = spawnSync(
              GH,
              [
                "pr", "list", "--state", "open",
                "--json", "number,title,state,author,headRefName,baseRefName,isDraft,createdAt,updatedAt,url,labels,assignees,reviewRequests,reviewDecision,mergeStateStatus,statusCheckRollup,comments",
                "--limit", "10",
              ],
              { cwd, encoding: "utf-8", env: ghRepoEnv(await devGhBaseNwo(cwd)) },
            );
            if (r.error) throw r.error;
            if (r.status !== 0) throw new Error((r.stderr || "gh pr list failed").trim());
            const raw = r.stdout;
            const ghPrs = JSON.parse(raw || "[]");
            const prs = ghPrs.map(pr => ({
              number: pr.number,
              title: pr.title ?? "",
              state: pr.state ?? "",
              author: pr.author?.login ?? "",
              branch: pr.headRefName ?? "",
              base: pr.baseRefName ?? "",
              draft: pr.isDraft ?? false,
              created_at: pr.createdAt ?? "",
              updated_at: pr.updatedAt ?? "",
              url: pr.url ?? "",
              additions: pr.additions ?? 0,
              deletions: pr.deletions ?? 0,
              labels: (pr.labels ?? []).map(l => l.name),
              assignees: (pr.assignees ?? []).map(a => a.login).filter(Boolean),
              review_requested: (pr.reviewRequests ?? [])
                .map(rr => rr.login)
                .filter(Boolean),
              review_decision: pr.reviewDecision ?? "",
              merge_state_status: pr.mergeStateStatus ?? "",
              checks_rollup: (pr.statusCheckRollup ?? [])
                .map(c => c.conclusion)
                .find(c => !!c) ?? "",
              comment_count: (pr.comments ?? []).length,
            }));
            return { repo_path: repo.path, repo_name: repo.name, prs, error: null };
          } catch (e) {
            return {
              repo_path: repo.path, repo_name: repo.name,
              prs: [],
              error: e.message,
            };
          }
        }));
        return jsonResponse(req, res, results);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gh-list-issues?cwd=<path>&filter=<""|assigned|mentioned|created>&limit=<n>
    if (url.pathname === "/api/gh-list-issues" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const filter = url.searchParams.get("filter") || "";
      const limit = url.searchParams.get("limit") || "100";
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      try {
        let cmd = `gh issue list --state open --json number,title,state,author,assignees,labels,url,createdAt,updatedAt,milestone --limit ${parseInt(limit)}`;
        if (filter === "assigned") cmd += " --assignee @me";
        else if (filter === "created") cmd += " --author @me";
        else if (filter === "mentioned") cmd += " --search mentions:@me";
        const raw = execSync(cmd, { cwd: resolve(cwd), encoding: "utf-8" });
        const ghIssues = JSON.parse(raw || "[]");
        const issues = ghIssues.map((issue) => ({
          number: issue.number,
          title: issue.title ?? "",
          state: issue.state ?? "",
          author: issue.author?.login ?? "",
          assignees: (issue.assignees ?? []).map((a) => a.login).filter(Boolean),
          labels: (issue.labels ?? []).map((l) => l.name),
          url: issue.url ?? "",
          createdAt: issue.createdAt ?? "",
          updatedAt: issue.updatedAt ?? "",
          milestone: issue.milestone?.title ?? "",
        }));
        return jsonResponse(req, res, issues);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/gl-list-issues — dev mock (no glab in dev:web)
    if (url.pathname === "/api/gl-list-issues" && req.method === "GET") {
      return jsonResponse(req, res, [
        {
          number: 101, title: "[mock] GitLab issue", state: "open", author: "devuser",
          assignees: ["devuser"], labels: ["mock"], url: "https://gitlab.com/mock/repo/-/issues/101",
          createdAt: "2026-06-01T00:00:00Z", updatedAt: "2026-06-20T00:00:00Z", milestone: "",
        },
      ]);
    }

    // GET /api/bb-list-issues — dev mock (no curl creds in dev:web)
    if (url.pathname === "/api/bb-list-issues" && req.method === "GET") {
      return jsonResponse(req, res, [
        {
          number: 5, title: "[mock] Bitbucket issue", state: "new", author: "devuser",
          assignees: [], labels: [], url: "https://bitbucket.org/mock/repo/issues/5",
          createdAt: "2026-06-01T00:00:00Z", updatedAt: "2026-06-19T00:00:00Z", milestone: "",
        },
      ]);
    }

    // GET /api/git-worktree-status-all?cwd=<path>
    if (url.pathname === "/api/git-worktree-status-all" && req.method === "GET") {
      try {
        const dir = openedDir(req, res, url.searchParams.get("cwd"));
        if (!dir) return;
        const cwd = dir.path;
        const raw = execSync("git worktree list --porcelain", { cwd, encoding: "utf-8" });
        const worktrees = [];
        let cur = null;
        for (const line of raw.split("\n")) {
          if (line.startsWith("worktree ")) {
            if (cur) worktrees.push(cur);
            cur = { path: line.slice("worktree ".length) };
          } else if (cur && line.startsWith("branch ")) {
            cur.branch = line.slice("branch ".length).replace("refs/heads/", "");
          } else if (cur && line === "detached") {
            cur.branch = "(detached)";
          }
        }
        if (cur) worktrees.push(cur);

        const CONFLICT_CODES = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);
        const statuses = worktrees.map((wt, index) => {
          try {
            // The first is the main one. Another repository may be at the place
            // of a linked one: nothing runs there.
            if (index > 0 && existsSync(wt.path)) checkStillLinked(cwd, wt.path);
            const branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: wt.path, encoding: "utf-8" }).trim();
            let ahead = 0, behind = 0, has_upstream = false;
            try {
              const ab = execSync("git rev-list --left-right --count HEAD...@{upstream}", { cwd: wt.path, encoding: "utf-8" }).trim().split(/\s+/);
              ahead = parseInt(ab[0]) || 0; behind = parseInt(ab[1]) || 0;
              has_upstream = true;
            } catch {}
            const statusLines = execSync("git status --porcelain --untracked-files=no", { cwd: wt.path, encoding: "utf-8" }).trim().split("\n").filter(Boolean);
            const conflicted = statusLines.filter(l => l.length >= 2 && CONFLICT_CODES.has(l.slice(0, 2))).length;
            const modified = statusLines.filter(l => l.length >= 2 && !CONFLICT_CODES.has(l.slice(0, 2))).length;
            return { path: wt.path, name: wt.branch || branch, branch, ahead, behind, has_upstream, modified, conflicted, error: null };
          } catch (e) {
            return { path: wt.path, name: wt.branch || "", branch: "", ahead: 0, behind: 0, has_upstream: false, modified: 0, conflicted: 0, error: e.message };
          }
        });
        return jsonResponse(req, res, statuses);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Worktrees ──────────────────────────────────────────────

    // GET /api/git-worktree-list?cwd=<path>
    if (url.pathname === "/api/git-worktree-list" && req.method === "GET") {
      try {
        const dir = openedDir(req, res, url.searchParams.get("cwd"));
        if (!dir) return;
        const cwd = dir.path;
        const listRun = await gitSpawnInput(["worktree", "list", "--porcelain"], cwd);
        if (listRun.code !== 0) {
          return jsonResponse(req, res, { error: listRun.stderr || `git worktree list exited with ${listRun.code}` }, 500);
        }
        const raw = listRun.stdout;
        const entries = [];
        let current = null;
        for (const line of raw.split("\n")) {
          if (line.startsWith("worktree ")) {
            if (current) entries.push(current);
            current = { path: line.slice("worktree ".length), branch: "", head: "", is_main: false, is_locked: false, lock_reason: null, is_bare: false, is_prunable: false, prunable_reason: null };
          } else if (current) {
            if (line === "main") current.is_main = true;
            else if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
            else if (line.startsWith("branch ")) {
              const full = line.slice("branch ".length);
              current.branch = full.startsWith("refs/heads/") ? full.slice("refs/heads/".length) : full;
            } else if (line === "bare") current.is_bare = true;
            else if (line.startsWith("locked")) {
              current.is_locked = true;
              const reason = line.slice("locked".length).trim();
              if (reason) current.lock_reason = reason;
            } else if (line.startsWith("prunable")) {
              current.is_prunable = true;
              const reason = line.slice("prunable".length).trim();
              if (reason) current.prunable_reason = reason;
            } else if (line === "detached") current.branch = "(detached HEAD)";
          }
        }
        if (current) entries.push(current);
        // Fallback git < 2.36 : marquer le premier comme main si aucun ne l'est
        if (entries.length && entries.every(e => !e.is_main)) entries[0].is_main = true;
        return jsonResponse(req, res, entries);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-worktree-add  { cwd, path, branch, new_branch? }
    if (url.pathname === "/api/git-worktree-add" && req.method === "POST") {
      try {
        const { cwd, path: wtPath, branch, new_branch } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const resolvedCwd = dir.path;
        const target = orRefuse(req, res, () => {
          for (const rev of [branch, new_branch]) if (rev) checkRevision(rev);
          const target = newFolder(wtPath, { worktree: true });
          repoRegistry.checkNewWorktree(dir.path, target);
          return target;
        });
        if (target === null) return;
        mkdirSync(dirname(target), { recursive: true });

        // Argument array, like the Rust command: no shell, no interpolation.
        const args = ["worktree", "add"];
        if (new_branch) args.push("-b", new_branch);
        args.push("--", target, branch);
        execFileSync("git", args, { cwd: resolvedCwd, encoding: "utf-8" });
        const resolvedBranch = new_branch || branch;
        let head = "";
        try { head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtPath, encoding: "utf-8" }).trim(); } catch {}
        return jsonResponse(req, res, { path: wtPath, branch: resolvedBranch, head, is_main: false, is_locked: false, lock_reason: null, is_bare: false, is_prunable: false, prunable_reason: null });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-worktree-remove  { cwd, path, force? }
    if (url.pathname === "/api/git-worktree-remove" && req.method === "POST") {
      try {
        const { cwd, path: wtPath, force } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const resolvedCwd = dir.path;
        // Mirrors git_worktree_remove_impl: an untouchable worktree is refused.
        if (!isAbsolute(String(wtPath))) {
          return jsonResponse(req, res, { error: `the worktree path must be absolute: ${wtPath}` }, 400);
        }
        try {
          const report = devWorktreeGuard(resolvedCwd, resolve(String(wtPath)));
          if (report.untouchable) {
            return jsonResponse(req, res, { error: `untouchable: ${wtPath} (${report.reasons.join(", ")}) — GitWand will not remove or modify it.` }, 500);
          }
        } catch { /* not a linked worktree: git answers below */ }
        const args = ["worktree", "remove"];
        if (force) args.push("--force");
        args.push("--", wtPath);
        execFileSync("git", args, { cwd: resolvedCwd, encoding: "utf-8" });
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-worktree-prune  { cwd, paths } — mirrors git_worktree_prune
    if (url.pathname === "/api/git-worktree-prune" && req.method === "POST") {
      try {
        const { cwd, paths } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        // Mirrors git_worktree_prune, refused where a repair is.
        if (!isCheckoutOfEntry(dir)) {
          return jsonResponse(req, res, { error: `worktrees are forgotten from the repository or one of its worktrees, not from a folder in it: ${dir.path}` }, 400);
        }
        const relativePath = paths.find((p) => !isAbsolute(String(p)));
        if (relativePath !== undefined) {
          return jsonResponse(req, res, { error: `the worktree path must be absolute: ${relativePath}` }, 400);
        }
        const failed = [];
        for (const path of paths) {
          try {
            devForgetNamedWorktree(dir.path, String(path));
          } catch (err) {
            failed.push((err.stderr?.toString() || err.message).trim());
          }
        }
        if (failed.length) throw new Error(failed.join("\n"));
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-worktree-repair  { cwd, paths? }
    if (url.pathname === "/api/git-worktree-repair" && req.method === "POST") {
      try {
        const { cwd, paths = [] } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        // Mirrors git_worktree_repair: a folder inside may hold files that look
        // like a repository, whose links git would write.
        if (!isCheckoutOfEntry(dir)) {
          return jsonResponse(req, res, { error: `worktrees are repaired from the repository or one of its worktrees, not from a folder in it: ${dir.path}` }, 400);
        }
        const relativePath = paths.find((p) => !isAbsolute(String(p)));
        if (relativePath !== undefined) {
          return jsonResponse(req, res, { error: `the worktree path must be absolute: ${relativePath}` }, 400);
        }
        const stranger = paths.find((p) => !isWorktreeOf(dir, String(p)));
        if (stranger !== undefined) {
          return jsonResponse(req, res, { error: `not a worktree of this repository: ${stranger}` }, 400);
        }
        const taken = placeTaken(dir, paths);
        if (taken !== null) {
          return jsonResponse(req, res, { error: `another worktree is now at a place this repository still lists, repairing would take it over: ${taken}` }, 400);
        }
        execFileSync("git", ["worktree", "repair", "--", ...paths.map(String)], { cwd: dir.path, encoding: "utf-8" });
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Agent Sessions ─────────────────────────────────────────

    // GET /api/agent-session-list?cwd=<path>
    if (url.pathname === "/api/agent-session-list" && req.method === "GET") {
      try {
        const cwd = url.searchParams.get("cwd");
        if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
        const wtRaw = execSync("git worktree list --porcelain", { cwd, encoding: "utf-8" });
        const worktrees = [];
        let cur = {};
        for (const line of wtRaw.split("\n")) {
          if (line.startsWith("worktree ")) {
            if (cur.path) worktrees.push(cur);
            cur = { path: line.slice(9).trim() };
          } else if (line.startsWith("branch ")) {
            cur.branch = line.slice(7).trim().replace("refs/heads/", "");
          }
        }
        if (cur.path) worktrees.push(cur);

        const AGENT_DIRS = { claude: ".claude", cursor: ".cursor", windsurf: ".windsurf" };
        const sessions = [];
        for (const [index, wt] of worktrees.entries()) {
          // Another repository may be at a place this one still lists.
          if (index > 0 && !isWorktreeOf({ path: cwd }, wt.path)) continue;
          let tool = null;
          for (const [name, dir] of Object.entries(AGENT_DIRS)) {
            if (existsSync(join(wt.path, dir))) { tool = name; break; }
          }
          if (!tool && existsSync(join(wt.path, ".mcp.json"))) tool = "other";
          if (!tool) continue;

          let ahead = 0, behind = 0;
          try {
            const ab = execSync("git rev-list --left-right --count HEAD...@{upstream}", { cwd: wt.path, encoding: "utf-8" }).trim().split(/\s+/);
            ahead = parseInt(ab[0]) || 0; behind = parseInt(ab[1]) || 0;
          } catch {}

          let modified = 0;
          try {
            const st = execSync("git status --porcelain --untracked-files=no", { cwd: wt.path, encoding: "utf-8" });
            modified = st.split("\n").filter(Boolean).length;
          } catch {}

          let branch = wt.branch || "";
          try { branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: wt.path, encoding: "utf-8" }).trim(); } catch {}

          sessions.push({ path: wt.path, branch, tool, active: false, ahead, behind, modified });
        }
        return jsonResponse(req, res, sessions);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/agent-session-launch  { cwd, tool }
    if (url.pathname === "/api/agent-session-launch" && req.method === "POST") {
      try {
        const { cwd, tool } = await readBody(req);
        const dir = openedDir(req, res, cwd);
        if (!dir) return;
        const binary = tool === "cursor" ? "cursor" : tool === "windsurf" ? "windsurf" : "claude";
        spawn(binary, [], { cwd: dir.path, detached: true, stdio: "ignore" }).unref();
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ─── Submodules ─────────────────────────────────────────────

    // GET /api/git-check-embedded-repo?cwd=<path>&path=<relative path>
    if (url.pathname === "/api/git-check-embedded-repo" && req.method === "GET") {
      try {
        if (!url.searchParams.get("cwd")) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
        const cwd = repoRegistry.requireOpened(url.searchParams.get("cwd"));
        const { state } = repoRegistry.embeddedRepo(cwd, url.searchParams.get("path"), { safeRepoPath, GIT });
        return jsonResponse(req, res, state);
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 400);
      }
    }

    // GET /api/git-submodule-list?cwd=<path>
    if (url.pathname === "/api/git-submodule-list" && req.method === "GET") {
      try {
        const cwd = url.searchParams.get("cwd");
        if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
        const gitmodulesPath = join(cwd, ".gitmodules");
        if (!existsSync(gitmodulesPath)) return jsonResponse(req, res, []);

        const declared = gitmodulesEntries(cwd, GIT);
        const urls = byPath(declared, "url");
        const branches = byPath(declared, "branch");
        const entries = submoduleStates(cwd, GIT).map(({ path, sha, mark }) => ({
          path,
          url: urls.get(path) ?? "",
          sha,
          branch: branches.get(path) ?? null,
          status: mark === "-" ? "uninitialized" : mark === "+" ? "modified" : "clean",
        }));
        return jsonResponse(req, res, entries);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-submodule-check-updates?cwd=<path>
    // Fetches each initialized submodule and reports those whose tracked
    // branch is ahead of the checked-out commit. Mirrors the Tauri
    // `git_submodule_check_updates` command.
    if (url.pathname === "/api/git-submodule-check-updates" && req.method === "GET") {
      try {
        const cwd = url.searchParams.get("cwd");
        if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
        const gitmodulesPath = join(cwd, ".gitmodules");
        if (!existsSync(gitmodulesPath)) return jsonResponse(req, res, []);

        const pathToBranch = byPath(gitmodulesEntries(cwd, GIT), "branch");
        const updates = [];
        for (const { path: p, mark } of submoduleStates(cwd, GIT)) {
          if (mark === "-") continue;
          let subDir;
          try { subDir = repoRegistry.submoduleOf(repoRegistry.requireOpened(cwd), p, { safeRepoPath, GIT }); } catch { continue; }
          if (subDir === null) continue;
          const branch = pathToBranch.get(p) || null;
          try {
            let upstream;
            if (branch) {
              // `.gitmodules` comes with the clone.
              if (!devIsBranchName(branch)) continue;
              spawnSync(GIT, ["fetch", "--quiet", "origin", `refs/heads/${branch}`], { cwd: subDir, encoding: "utf-8" });
              upstream = `origin/${branch}`;
            } else {
              spawnSync(GIT, ["fetch", "--quiet", "origin"], { cwd: subDir, encoding: "utf-8" });
              const head = spawnSync(GIT, ["rev-parse", "--abbrev-ref", "origin/HEAD"], { cwd: subDir, encoding: "utf-8" });
              if (head.status !== 0) continue;
              upstream = head.stdout.trim();
            }
            if (!upstream) continue;
            const cnt = spawnSync(GIT, ["rev-list", "--count", `HEAD..${upstream}`], { cwd: subDir, encoding: "utf-8" });
            if (cnt.status !== 0) continue;
            const behind = parseInt(cnt.stdout.trim(), 10);
            if (behind > 0) updates.push({ path: p, behind, branch });
          } catch { /* offline / unreachable — skip */ }
        }
        return jsonResponse(req, res, updates);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-submodule-init  { cwd }
    if (url.pathname === "/api/git-submodule-init" && req.method === "POST") {
      try {
        const { cwd } = await readBody(req);
        execSync("git submodule init", { cwd: resolve(cwd), encoding: "utf-8" });
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-submodule-update  { cwd, init, recursive }
    if (url.pathname === "/api/git-submodule-update" && req.method === "POST") {
      try {
        const { cwd, init, recursive } = await readBody(req);
        let cmd = "git submodule update";
        if (init) cmd += " --init";
        if (recursive) cmd += " --recursive";
        execSync(cmd, { cwd: resolve(cwd), encoding: "utf-8", shell: true });
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-submodule-update-one  { cwd, path }
    if (url.pathname === "/api/git-submodule-update-one" && req.method === "POST") {
      try {
        const { cwd, path: smPath } = await readBody(req);
        safeRepoPath(resolve(cwd), smPath);
        repoRegistry.submoduleOf(repoRegistry.requireOpened(cwd), smPath, { safeRepoPath, GIT });
        // The exit code was discarded here: the route answered {} whatever git
        // did, so a failed submodule update reported success under dev:web
        // while the Rust command propagated the error. Found by parity.
        const r = spawnSync(GIT, ["--literal-pathspecs", "submodule", "update", "--remote", "--rebase", "--init", "--", smPath], {
          cwd: resolve(cwd),
          encoding: "utf-8",
        });
        if (r.status !== 0) {
          const msg = (r.stderr || r.stdout || "").toString().trim();
          return jsonResponse(req, res, { error: msg || `git submodule update failed` }, 500);
        }
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-submodule-add  { cwd, url, path }
    if (url.pathname === "/api/git-submodule-add" && req.method === "POST") {
      try {
        const { cwd, url: smUrl, path: smPath } = await readBody(req);
        for (const [what, arg] of [["url", smUrl], ["path", smPath]]) {
          if (String(arg).startsWith("-")) return jsonResponse(req, res, { error: `invalid submodule ${what}: ${arg}` }, 400);
        }
        const reserved = newFolderNameError(smPath);
        if (reserved) return jsonResponse(req, res, { error: reserved }, 400);
        const local = submoduleUrlError(cwd, String(smUrl), GIT);
        if (local) return jsonResponse(req, res, { error: local }, 400);
        // Argument array, like the Rust command: no shell, no interpolation.
        execFileSync(GIT, ["--literal-pathspecs", "submodule", "add", "--", smUrl, smPath], { cwd: resolve(cwd), encoding: "utf-8" });
        return jsonResponse(req, res, {});
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-submodule-branches?cwd=<path>&path=<submodulePath>
    // Mirrors the Tauri `git_submodule_branches` command (v2.15.1).
    if (url.pathname === "/api/git-submodule-branches" && req.method === "GET") {
      try {
        const cwd = url.searchParams.get("cwd");
        if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
        const subPath = url.searchParams.get("path") || "";
        const subDir = repoRegistry.submoduleOf(repoRegistry.requireOpened(cwd), subPath, { safeRepoPath, GIT });
        if (!existsSync(join(cwd, subPath))) return jsonResponse(req, res, []);
        // Any other folder may hold a repository nobody opened (`is_gitlink`).
        const inIndex = spawnSync(GIT, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", subPath], { cwd, encoding: "utf-8" });
        if (inIndex.status !== 0) throw new Error(`git ls-files failed: ${(inIndex.stderr || "").trim()}`);
        const isGitlink = (entry) => entry.startsWith("160000 ") && entry.slice(entry.indexOf("\t") + 1) === subPath;
        if (!inIndex.stdout.split("\0").some(isGitlink)) throw new Error(`not a submodule of this repository: ${subPath}`);
        if (subDir === null) return jsonResponse(req, res, []);
        // spawnSync (no shell) — the `%(HEAD)` format token contains parens
        // that break /bin/sh if passed through execSync's string form.
        const r = spawnSync(GIT, ["branch", "--format=%(HEAD)%(refname:short)"], { cwd: subDir, encoding: "utf-8" });
        if (r.status !== 0) {
          return jsonResponse(req, res, { error: (r.stderr || "git branch failed").trim() }, 500);
        }
        const raw = r.stdout || "";
        const branches = [];
        for (const line of raw.split("\n")) {
          const trimmed = line.replace(/\s+$/, "");
          if (!trimmed) continue;
          const isCurrent = trimmed.startsWith("*");
          const name = trimmed.replace(/^\*/, "").trim();
          if (!name) continue;
          branches.push({ name, isCurrent });
        }
        return jsonResponse(req, res, branches);
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // GET /api/git-commit-submodule-changes?cwd=<path>
    // Mirrors the Tauri `git_commit_submodule_changes` command (v2.15.1).
    if (url.pathname === "/api/git-commit-submodule-changes" && req.method === "GET") {
      try {
        const cwd = url.searchParams.get("cwd");
        if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
        const gitmodulesPath = join(cwd, ".gitmodules");
        if (!existsSync(gitmodulesPath)) return jsonResponse(req, res, {});

        const subPaths = declaredPaths(gitmodulesEntries(cwd, GIT));
        if (subPaths.length === 0) return jsonResponse(req, res, {});

        const raw = execFileSync(
          GIT,
          ["--literal-pathspecs", "log", "--format=GWCOMMIT:%H", "--raw", "-z", "--no-abbrev", "--no-renames", "--", ...subPaths],
          { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 },
        );
        const map = {};
        let current = null;
        // With `-z`, a change is two tokens: its modes and hashes, then its path.
        const tokens = raw.split("\0");
        for (let i = 0; i < tokens.length; i++) {
          const token = tokens[i].replace(/^\n+/, "");
          if (token.startsWith("GWCOMMIT:")) {
            current = token.slice("GWCOMMIT:".length);
            continue;
          }
          if (!token.startsWith(":")) continue;
          const meta = token.slice(1);
          const path = tokens[++i];
          if (path === undefined) break;
          const fields = meta.split(/\s+/);
          if (fields.length < 4) continue;
          const [srcMode, dstMode, , newSha] = fields;
          if (srcMode !== "160000" && dstMode !== "160000") continue;
          if (/^0+$/.test(newSha)) continue;
          if (!current) continue;
          (map[current] ||= []).push({ path, pointedSha: newSha });
        }
        return jsonResponse(req, res, map);
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }

    // GET /api/git-remote-is-address?cwd=<path>&remote=<name> — mirrors git_remote_is_address
    if (url.pathname === "/api/git-remote-is-address" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        return jsonResponse(req, res, remoteIsAddress(cwd, url.searchParams.get("remote") ?? "", GIT));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-remote-info?cwd=<path>
    // Mirrors the Tauri `git_remote_info` command: parses the first
    // `(fetch)` line from `git remote -v`, detects the hosting provider,
    // and extracts owner/repo from SSH or HTTPS URLs.
    if (url.pathname === "/api/git-remote-info" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        // A git that cannot even start is the same "git remote failed" as a
        // non-zero exit (spawnSync reported both through `status`).
        const r = await gitSpawnInput(["remote", "-v"], resolvedCwd).catch(() => ({ code: null, stderr: "", stdout: "" }));
        if (r.code !== 0) {
          return jsonResponse(req, res, { error: r.stderr || "git remote failed" }, 500);
        }
        const lines = (r.stdout || "").split("\n");
        // Prefer `origin` over whatever sorts first — `git remote -v` lists
        // remotes alphabetically, so a `fork` remote would otherwise shadow
        // `origin` and target the wrong repo. Mirrors the Rust command.
        let name = "";
        let remoteUrl = "";
        let firstName = "";
        let firstUrl = "";
        for (const line of lines) {
          if (!line.includes("(fetch)")) continue;
          const parts = line.split(/\s+/).filter(Boolean);
          if (parts.length < 2) continue;
          if (parts[0] === "origin") {
            name = parts[0];
            remoteUrl = parts[1];
            break;
          }
          if (!firstUrl) {
            firstName = parts[0];
            firstUrl = parts[1];
          }
        }
        if (!remoteUrl) {
          name = firstName;
          remoteUrl = firstUrl;
        }
        if (!remoteUrl) {
          return jsonResponse(req, res, { error: "No remote found" }, 404);
        }
        // Mirrors `detect_provider()` in src-tauri/src/git/parse.rs — keep the
        // branch order identical. Locked by tests/parity/git-remote-info.test.mjs
        // and tests/parity/gitea-remote-info.test.mjs. The gitea arm matches the
        // bare substrings "gitea"/"forgejo" anywhere in the URL, including the
        // repo name, so it must come after azure: an Azure DevOps repo merely
        // named `forgejo-mirror` would otherwise misdetect as gitea. Cursor
        // Origin matches on `origin.cursor.com` (its git host) and NOT on a
        // bare `cursor.com`, which is the web UI.
        let provider = "unknown";
        if (remoteUrl.includes("github.com")) provider = "github";
        else if (remoteUrl.includes("origin.cursor.com")) provider = "cursor";
        else if (remoteUrl.includes("gitlab")) provider = "gitlab";
        else if (remoteUrl.includes("bitbucket")) provider = "bitbucket";
        else if (remoteUrl.includes("dev.azure.com") || remoteUrl.includes("visualstudio.com")) provider = "azure";
        else if (remoteUrl.includes("codeberg.org") || remoteUrl.includes("gitea") || remoteUrl.includes("forgejo")) provider = "gitea";
        // NOTE: the Rust command additionally falls back to a `glab`/`gh auth
        // status --hostname <host>` CLI probe when the substring chain above
        // still lands on "unknown" (self-hosted forge on a hostname that
        // doesn't contain "gitlab" — issue #168). That fallback is
        // deliberately NOT mirrored here: dev-server.mjs never shells out to
        // `glab` (see the "no glab in dev:web" mock at /api/gl-list-issues),
        // so an unrecognized host just stays "unknown" in web-dev mode.

        // Extract owner/repo — SSH (git@host:owner/repo.git) or HTTPS.
        let owner = "";
        let repo = "";
        const sshMatch = remoteUrl.match(/^git@[^:]+:(.+?)\/(.+?)(?:\.git)?$/);
        if (sshMatch) {
          owner = sshMatch[1];
          repo = sshMatch[2];
        } else {
          const httpsMatch = remoteUrl.match(/^https?:\/\/[^/]+\/(.+?)\/(.+?)(?:\.git)?$/);
          if (httpsMatch) {
            owner = httpsMatch[1];
            repo = httpsMatch[2];
          }
        }
        return jsonResponse(req, res, { name, url: remoteUrl, provider, owner, repo });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/check-remote-reachable  { url, timeoutMs }
    // Mirrors the Tauri `check_remote_reachable` command — TCP-connect probe
    // to the host extracted from a git remote URL. Returns { reachable: bool }.
    // Never throws on network failures: an unreachable host is a normal result.
    if (url.pathname === "/api/check-remote-reachable" && req.method === "POST") {
      const body = await readBody(req);
      const targetUrl = String(body?.url ?? "").trim();
      const timeoutMs = Math.max(250, Number(body?.timeoutMs ?? 2000) || 2000);
      const parsed = parseRemoteHostPort(targetUrl);
      if (!parsed) {
        return jsonResponse(req, res, { reachable: false });
      }
      const reachable = await tcpProbe(parsed.host, parsed.port, timeoutMs);
      return jsonResponse(req, res, { reachable });
    }

    // ── Commit context-menu operations (v1.9) ────────────────────────────

    // POST /api/git-checkout-commit  { cwd, sha }
    if (url.pathname === "/api/git-checkout-commit" && req.method === "POST") {
      const { cwd, sha, snapshotsEnabled } = await readBody(req);
      if (!cwd || !sha) return jsonResponse(req, res, { error: "Missing cwd or sha" }, 400);
      if (refusedRef(req, res, sha)) return;
      try {
        const snapshot = snapshotBefore(resolve(cwd), snapshotsEnabled, "checkout", `Checkout ${sha}`);
        execFileSync(GIT, ["checkout", sha, "--"], { cwd: resolve(cwd) });
        return jsonResponse(req, res, { ok: true, snapshot });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-reset-to-commit  { cwd, sha, mode }
    if (url.pathname === "/api/git-reset-to-commit" && req.method === "POST") {
      const { cwd, sha, mode, snapshotsEnabled } = await readBody(req);
      if (!cwd || !sha) return jsonResponse(req, res, { error: "Missing cwd or sha" }, 400);
      if (refusedRef(req, res, sha)) return;
      const RESET_FLAGS = { soft: "--soft", mixed: "--mixed", hard: "--hard", keep: "--keep" };
      const flag = RESET_FLAGS[mode];
      if (!flag) return jsonResponse(req, res, { error: `Unknown reset mode: ${mode}` }, 400);
      try {
        const snapshot = snapshotBefore(resolve(cwd), snapshotsEnabled, "reset", `Reset ${mode} to ${sha}`);
        execFileSync(GIT, ["reset", flag, sha, "--"], {
          cwd: resolve(cwd),
          stdio: ["ignore", "pipe", "pipe"],
          // resetKeepBlockedFiles matches git's English wording; pin the
          // locale for --keep only, other modes keep translated messages.
          env: flag === "--keep" ? { ...process.env, LC_ALL: "C", LANGUAGE: "" } : process.env,
        });
        return jsonResponse(req, res, { ok: true, snapshot });
      } catch (err) {
        const stderr = err.stderr?.toString() || "";
        if (flag === "--keep") {
          const files = resetKeepBlockedFiles(stderr);
          if (files) return jsonResponse(req, res, { error: `reset-keep-blocked:${files.join("\n")}` }, 500);
        }
        return jsonResponse(req, res, { error: stderr || err.message }, 500);
      }
    }

    // ─── Snapshots (v3.8 Time Machine) ──────────────────────

    // GET /api/snapshot-list?cwd=…
    if (url.pathname === "/api/snapshot-list" && req.method === "GET") {
      const dir = openedDir(req, res, url.searchParams.get("cwd"));
      if (!dir) return;
      try {
        return jsonResponse(req, res, listSnapshots(dir.path));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/snapshot-create  { cwd, kind, label }
    if (url.pathname === "/api/snapshot-create" && req.method === "POST") {
      const { cwd, kind, label } = await readBody(req);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      try {
        return jsonResponse(req, res, createSnapshot(dir.path, kind ?? "manual", label ?? ""));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/snapshot-restore  { cwd, id }
    if (url.pathname === "/api/snapshot-restore" && req.method === "POST") {
      const { cwd, id } = await readBody(req);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      if (!id) return jsonResponse(req, res, { error: "Missing id" }, 400);
      try {
        return jsonResponse(req, res, restoreSnapshot(dir.path, id));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/snapshot-prune  { cwd, maxAgeDays, maxCount, maxTurnsPerWorktree? }
    if (url.pathname === "/api/snapshot-prune" && req.method === "POST") {
      const { cwd, maxAgeDays, maxCount, maxTurnsPerWorktree } = await readBody(req);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      try {
        return jsonResponse(req, res, {
          deleted: pruneSnapshots(
            dir.path,
            maxAgeDays ?? 14,
            maxCount ?? 200,
            maxTurnsPerWorktree ?? DEFAULT_TURNS_PER_WORKTREE,
          ),
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/snapshot-capture-turn  { cwd, worktree, session, label } — mirrors snapshot_capture_turn
    if (url.pathname === "/api/snapshot-capture-turn" && req.method === "POST") {
      const { cwd, worktree, session, label } = await readBody(req);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      // The Tauri command refuses a payload it cannot deserialise into
      // `SnapshotWorktree` / `SnapshotSession`; so does this. Options may be
      // null or absent; `startedAtMs` is a u64, `turn` a u32, `ptySession` an i64.
      const isUint = (v, max) => Number.isSafeInteger(v) && v >= 0 && v <= max;
      const optional = (v, ok) => v === undefined || v === null || ok(v);
      if (
        typeof worktree?.path !== "string" || typeof worktree?.name !== "string" ||
        !optional(worktree?.branch, (v) => typeof v === "string") ||
        typeof session?.key !== "string" || typeof session?.agent !== "string" ||
        !optional(session?.ptySession, (v) => Number.isSafeInteger(v)) ||
        !isUint(session?.startedAtMs, Number.MAX_SAFE_INTEGER) || !isUint(session?.turn, 0xffffffff) ||
        typeof label !== "string"
      ) {
        return jsonResponse(req, res, { error: "Missing or invalid worktree, session or label" }, 400);
      }
      try {
        return jsonResponse(req, res, captureAgentTurn(dir.path, worktree, session, label));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/snapshot-compare?cwd=…&id=… — mirrors snapshot_compare
    if (url.pathname === "/api/snapshot-compare" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const id = url.searchParams.get("id");
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      if (!id) return jsonResponse(req, res, { error: "Missing id" }, 400);
      try {
        return jsonResponse(req, res, compareSnapshot(dir.path, id));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/snapshot-compare-many  { cwd, ids } — mirrors snapshot_compare_many
    if (url.pathname === "/api/snapshot-compare-many" && req.method === "POST") {
      const { cwd, ids } = await readBody(req);
      // The Tauri command refuses a payload it cannot deserialise into a
      // `Vec<String>`; so does this.
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      if (!Array.isArray(ids) || !ids.every((v) => typeof v === "string")) {
        return jsonResponse(req, res, { error: "Invalid ids" }, 400);
      }
      try {
        return jsonResponse(req, res, compareSnapshots(dir.path, ids));
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-revert-commit  { cwd, sha, mainline? }
    if (url.pathname === "/api/git-revert-commit" && req.method === "POST") {
      const { cwd, sha, mainline, identity } = await readBody(req);
      if (!cwd || !sha) return jsonResponse(req, res, { error: "Missing cwd or sha" }, 400);
      if (refusedRef(req, res, sha)) return;
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const args = ["revert", "--no-edit"];
        if (mainline != null) { args.push("-m", String(mainline)); }
        args.push(sha);
        const out = spawnSync(GIT, [...as, ...args], { cwd: resolve(cwd), encoding: "utf-8" });
        const hasConflicts = (out.stderr || "").includes("CONFLICT") || (out.stdout || "").includes("CONFLICT");
        return jsonResponse(req, res, {
          success: out.status === 0,
          message: out.status === 0 ? (out.stdout || "") : (out.stderr || ""),
          conflicts: hasConflicts,
        });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-create-tag  { cwd, name, sha, message? }
    if (url.pathname === "/api/git-create-tag" && req.method === "POST") {
      const { cwd, name, sha, message, force, identity } = await readBody(req);
      if (!cwd || !name || !sha) return jsonResponse(req, res, { error: "Missing cwd, name, or sha" }, 400);
      if (refusedRef(req, res, name, sha)) return;
      const as = orRefuse(req, res, () => identityArgs(identity));
      if (as === null) return;
      try {
        const text = message?.trim();
        const args = ["tag", ...(force ? ["-f"] : []), ...(text ? ["-a"] : []), name, sha, ...(text ? ["-m", text] : [])];
        execFileSync(GIT, [...as, ...args], { cwd: resolve(cwd) });

        // Auto-push to remote directly as requested (v2.16)
        // We try 'origin' first, then fall back to the first available remote.
        try {
          const remotes = execFileSync(GIT, ["remote"], { cwd: resolve(cwd) }).toString().trim().split("\n").filter(Boolean);
          const remote = remotes.includes("origin") ? "origin" : remotes[0];
          if (remote) {
            execFileSync(GIT, ["push", ...(force ? ["--force"] : []), remote, `refs/tags/${name}`], { cwd: resolve(cwd) });
          }
        } catch {
          // Ignore push errors (missing remote, offline, etc.)
        }

        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ── Tags manager (v1.9) ───────────────────────────────────────────────────

    // GET /api/git-list-tags?cwd=<path>
    if (url.pathname === "/api/git-list-tags" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        // Use \x1f (unit separator) — same as git_log, safe in Node child_process args
        const SEP = "\x1f";
        const fmt = `%(refname:short)${SEP}%(objecttype)${SEP}%(objectname:short)${SEP}%(*objectname:short)${SEP}%(taggerdate:iso-strict)${SEP}%(creatordate:iso-strict)${SEP}%(contents:subject)`;
        const out = spawnSync(GIT, ["tag", "-l", "--sort=-version:refname", "--sort=-creatordate", `--format=${fmt}`], { cwd: resolve(cwd), encoding: "utf-8" });
        const tags = (out.stdout || "").split("\n").map(line => {
          const parts = line.split(SEP);
          if (parts.length < 7) return null;
          const name = parts[0].trim();
          if (!name) return null;
          const isAnnotated = parts[1].trim() === "tag";
          const hash = isAnnotated && parts[3].trim() ? parts[3].trim() : parts[2].trim();
          const date = isAnnotated && parts[4].trim() ? parts[4].trim() : parts[5].trim();
          return { name, hash, is_annotated: isAnnotated, date, message: parts[6].trim() };
        }).filter(Boolean);
        return jsonResponse(req, res, tags);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-unpushed-tags?cwd=<path>&remote=<remote>
    if (url.pathname === "/api/git-unpushed-tags" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const remote = url.searchParams.get("remote") ?? "origin";
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const dir = openedDir(req, res, cwd);
      if (!dir || refusedRemote(req, res, dir.path, remote)) return;
      try {
        const repoCwd = dir.path;
        // local tags
        const localR = spawnSync(GIT, ["tag", "-l"], { cwd: repoCwd, encoding: "utf-8" });
        const localTags = new Set(
          (localR.stdout || "").split("\n").map(s => s.trim()).filter(Boolean)
        );
        if (localTags.size === 0) return jsonResponse(req, res, []);
        // remote tags
        const remoteR = spawnSync(GIT, ["ls-remote", "--tags", "--refs", remote], { cwd: repoCwd, encoding: "utf-8" });
        const remoteTags = new Set(
          (remoteR.stdout || "")
            .split("\n")
            .map(l => { const p = l.split("\t")[1]; return p ? p.replace("refs/tags/", "").trim() : ""; })
            .filter(Boolean)
        );
        const unpushed = [...localTags].filter(t => !remoteTags.has(t)).sort();
        return jsonResponse(req, res, unpushed);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-delete-tag  { cwd, name }
    if (url.pathname === "/api/git-delete-tag" && req.method === "POST") {
      const { cwd, name } = await readBody(req);
      if (!cwd || !name) return jsonResponse(req, res, { error: "Missing cwd or name" }, 400);
      if (refusedRef(req, res, name)) return;
      try {
        execFileSync(GIT, ["tag", "-d", name], { cwd: resolve(cwd) });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-push-tags  { cwd, remote, mode, tagName? }
    if (url.pathname === "/api/git-push-tags" && req.method === "POST") {
      const { cwd, remote, mode, tagName } = await readBody(req);
      if (!cwd || remote == null) return jsonResponse(req, res, { error: "Missing cwd or remote" }, 400);
      const dir = openedDir(req, res, cwd);
      if (!dir || refusedRemote(req, res, dir.path, remote) || refusedRef(req, res, tagName ?? "")) return;
      try {
        const args = ["push", remote];
        if (mode === "single" && tagName) { args.push(`refs/tags/${tagName}`); }
        else if (mode === "follow") { args.push("--follow-tags"); }
        else { args.push("--tags"); }
        execFileSync(GIT, args, { cwd: dir.path });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // POST /api/git-delete-remote-tag  { cwd, remote, name }
    if (url.pathname === "/api/git-delete-remote-tag" && req.method === "POST") {
      const { cwd, remote, name } = await readBody(req);
      if (!cwd || remote == null || !name) return jsonResponse(req, res, { error: "Missing cwd, remote, or name" }, 400);
      const dir = openedDir(req, res, cwd);
      if (!dir || refusedRemote(req, res, dir.path, remote)) return;
      try {
        execFileSync(GIT, ["push", remote, "--delete", `refs/tags/${name}`], { cwd: dir.path });
        return jsonResponse(req, res, { ok: true });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-shortlog?cwd=...
    // Mirror of Rust git_shortlog — full-history per-author summary.
    if (url.pathname === "/api/git-shortlog" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const r = spawnSync(GIT, ["shortlog", "-sne", "--exclude=refs/gitwand/snapshots/*", "--all"], {
        cwd: resolve(cwd),
        encoding: "utf-8",
      });
      if (r.status !== 0) {
        const detail = (r.stderr || r.stdout || "").trim() || "git shortlog failed";
        return jsonResponse(req, res, { error: detail }, 500);
      }
      const entries = [];
      for (const line of r.stdout.split("\n")) {
        const trimmed = line.trimStart();
        const tabIdx = trimmed.indexOf("\t");
        if (tabIdx < 0) continue;
        const count = parseInt(trimmed.slice(0, tabIdx).trim(), 10);
        if (Number.isNaN(count)) continue;
        const rest = trimmed.slice(tabIdx + 1).trim();
        const lt = rest.lastIndexOf("<");
        const gt = rest.lastIndexOf(">");
        if (lt < 0 || gt <= lt) continue;
        const name = rest.slice(0, lt).trim();
        const email = rest.slice(lt + 1, gt);
        entries.push({ name, email, count });
      }
      entries.sort((a, b) => b.count - a.count);
      return jsonResponse(req, res, entries);
    }

    // GET /api/git-author-line-stats?cwd=...
    // Mirror of Rust git_author_line_stats — per-author insertions/deletions.
    if (url.pathname === "/api/git-author-line-stats" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const r = spawnSync(
        GIT,
        ["log", "--exclude=refs/gitwand/snapshots/*", "--all", "--no-merges", "--numstat", "--pretty=format:%x00%ae"],
        { cwd: resolve(cwd), encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 },
      );
      if (r.status !== 0) {
        const detail = (r.stderr || r.stdout || "").trim() || "git log --numstat failed";
        return jsonResponse(req, res, { error: detail }, 500);
      }
      const totals = new Map(); // email -> { added, deleted }
      let current = "";
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("\0")) {
          current = line.slice(1);
          continue;
        }
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const added = parseInt(parts[0], 10) || 0;
        const deleted = parseInt(parts[1], 10) || 0;
        if (added === 0 && deleted === 0) continue;
        const e = totals.get(current) || { added: 0, deleted: 0 };
        e.added += added;
        e.deleted += deleted;
        totals.set(current, e);
      }
      const stats = [...totals.entries()].map(([email, v]) => ({ email, ...v }));
      stats.sort((a, b) => b.added + b.deleted - (a.added + a.deleted));
      return jsonResponse(req, res, stats);
    }

    // GET /api/git-branch-top-authors?cwd=...&branches=a,b,c&defaultBranch=<name>
    // Mirror of Rust git_branch_top_authors — top contributor per branch.
    if (url.pathname === "/api/git-branch-top-authors" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      const resolvedCwd = resolve(cwd);
      const branches = (url.searchParams.get("branches") || "")
        .split(",")
        .map((b) => b.trim())
        .filter(Boolean);
      // Settings > Git > Default Branch is tried first (#136); mirrors
      // resolve_default_branch in Rust.
      const base = resolveDefaultBranchName(resolvedCwd, url.searchParams.get("defaultBranch"));
      // Top author for a revspec, or null.
      const shortlogTop = (branch, revspec) => {
        try { checkRevision(branch); } catch { return null; }
        const r = spawnSync(GIT, ["shortlog", "-sne", revspec], {
          cwd: resolvedCwd,
          encoding: "utf-8",
        });
        if (r.status !== 0) return null;
        let top = null;
        for (const line of r.stdout.split("\n")) {
          const trimmed = line.trimStart();
          const tabIdx = trimmed.indexOf("\t");
          if (tabIdx < 0) continue;
          const count = parseInt(trimmed.slice(0, tabIdx).trim(), 10);
          if (Number.isNaN(count)) continue;
          const rest = trimmed.slice(tabIdx + 1).trim();
          const lt = rest.lastIndexOf("<");
          const gt = rest.lastIndexOf(">");
          if (lt < 0 || gt <= lt) continue;
          const name = rest.slice(0, lt).trim();
          const email = rest.slice(lt + 1, gt);
          if (!top || count > top.count) top = { branch, name, email, count };
        }
        return top;
      };
      const results = [];
      for (const branch of branches) {
        // Commits unique to the branch first; fall back to full history.
        const top =
          shortlogTop(branch, `${base}..${branch}`) ?? shortlogTop(branch, branch);
        if (top) results.push(top);
      }
      return jsonResponse(req, res, results);
    }

    // ─── Clone & Fork (v2.0) ──────────────────────────────
    // Synchronous shell-outs — see Rust mirror in lib.rs for the rationale
    // around deferring real-time progress. Returns the destination path on
    // success so the caller can openTab/openRepo immediately.

    // POST /api/git-clone  { url, dest }
    if (url.pathname === "/api/git-clone" && req.method === "POST") {
      const { url: gitUrl, dest } = await readBody(req);
      const u = (gitUrl || "").trim();
      const d = (dest || "").trim();
      if (!u) return jsonResponse(req, res, { error: "Empty URL" }, 400);
      if (!d) return jsonResponse(req, res, { error: "Empty destination" }, 400);
      if (!isValidCloneUrl(u)) return jsonResponse(req, res, { error: "Unsupported clone URL" }, 400);
      let target;
      try { target = repoRegistry.cloneDestination(d); }
      catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
      // `--`: see the git-clone-stream route below.
      const r = spawnSync(GIT, ["clone", "--", u, target], { encoding: "utf-8" });
      if (r.status !== 0) {
        const detail = (r.stderr || r.stdout || "").trim() || "git clone failed";
        return jsonResponse(req, res, { error: detail }, 500);
      }
      repoRegistry.registerClone(target);
      return jsonResponse(req, res, { dest: d });
    }

    // GET /api/git-clone-stream?url=..&dest=..
    // Dev-mode SSE equivalent of the Tauri `git_clone` Channel (v3.10.0):
    // streams `{stage,percent,message}` progress, then `{done: dest}` or
    // `{error}`.
    if (url.pathname === "/api/git-clone-stream" && req.method === "GET") {
      const u = (url.searchParams.get("url") || "").trim();
      const d = (url.searchParams.get("dest") || "").trim();
      if (!u || !d) {
        return jsonResponse(req, res, { error: "Empty URL or destination" }, 400);
      }
      if (!isValidCloneUrl(u)) {
        return jsonResponse(req, res, { error: "Unsupported clone URL" }, 400);
      }
      const sseOrigin = req.headers.origin;
      const sseAllowOrigin = sseOrigin && ALLOWED_ORIGINS.has(sseOrigin) ? sseOrigin : "";
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...(sseAllowOrigin ? { "Access-Control-Allow-Origin": sseAllowOrigin, Vary: "Origin" } : {}),
      });
      let target;
      try { target = repoRegistry.cloneDestination(d); }
      catch (e) {
        // An `EventSource` client cannot read a failing status: say it here.
        res.end(`data: ${JSON.stringify({ error: e.message })}\n\n`);
        return;
      }
      // `--` before the positionals: without it a URL like
      // `--upload-pack=<cmd>` is parsed as an option, not as a repository.
      const proc = spawn(GIT, ["clone", "--progress", "--", u, target], { stdio: ["ignore", "ignore", "pipe"] });
      let allStderr = "";
      let carry = "";
      // See the git-fetch-stream route above for why this uses StringDecoder
      // rather than `chunk.toString()` per chunk (multi-byte UTF-8 chars can
      // land on a chunk boundary).
      const decoder = new StringDecoder("utf8");
      proc.stderr.on("data", (chunk) => {
        const text = decoder.write(chunk);
        allStderr += text;
        const combined = carry + text;
        const parts = combined.split(/[\r\n]/);
        carry = parts.pop() ?? "";
        for (const part of parts) {
          const prog = devParseCloneProgress(part);
          if (prog && !res.writableEnded) res.write(`data: ${JSON.stringify(prog)}\n\n`);
        }
      });
      proc.on("close", (code) => {
        allStderr += decoder.end();
        if (res.writableEnded) return;
        const prog = devParseCloneProgress(carry);
        if (prog) res.write(`data: ${JSON.stringify(prog)}\n\n`);
        if (code === 0) {
          // Before "done": the page opens the folder as soon as it hears it.
          repoRegistry.registerClone(target);
          res.write(`data: ${JSON.stringify({ done: d })}\n\n`);
        } else {
          const detail = allStderr.trim() || "git clone failed";
          res.write(`data: ${JSON.stringify({ error: detail })}\n\n`);
        }
        res.end();
      });
      req.on("close", () => { try { proc.kill(); } catch (_) {} });
      return;
    }

    // POST /api/gh-fork  { url, parentDir }
    if (url.pathname === "/api/gh-fork" && req.method === "POST") {
      const { url: ghUrl, parentDir } = await readBody(req);
      const u = (ghUrl || "").trim();
      const parent = (parentDir || "").trim();
      if (!u) return jsonResponse(req, res, { error: "Empty URL" }, 400);
      if (u.startsWith("-")) return jsonResponse(req, res, { error: "Invalid URL" }, 400);
      if (!parent) return jsonResponse(req, res, { error: "Empty destination" }, 400);
      // Mirror of Rust `repo_name_from_url`: strip trailing slash + .git, then
      // take the last segment after `/`, `\` or `:`. Lets us return the final path
      // without parsing gh's stdout (which varies by version + locale).
      const repoName = repoNameFromUrl(u);
      if (!repoName) {
        return jsonResponse(req, res, { error: "Could not derive repo name from URL" }, 400);
      }
      const finalPath = `${parent.replace(/\/+$/, "")}/${repoName}`;
      let target;
      try { target = repoRegistry.cloneDestination(finalPath); }
      catch (e) { return jsonResponse(req, res, { error: e.message }, 400); }
      const r = spawnSync(
        GH,
        ["repo", "fork", u, "--clone", "--remote-name=upstream"],
        { cwd: dirname(target), encoding: "utf-8" },
      );
      if (r.status !== 0) {
        const detail = (r.stderr || r.stdout || "").trim() || "gh repo fork failed";
        return jsonResponse(req, res, { error: detail }, 500);
      }
      repoRegistry.registerClone(target);
      return jsonResponse(req, res, { dest: finalPath });
    }

    // GET /api/pr-files?cwd=<path>&pr=<number>
    if (url.pathname === "/api/pr-files" && req.method === "GET") {
      const repoPath = url.searchParams.get("cwd");
      const prNumber = url.searchParams.get("pr");
      if (!repoPath || !prNumber) {
        return jsonResponse(req, res, { error: "Missing cwd or pr parameter" }, 400);
      }
      try {
        const raw = execFileSync(
          GH,
          ["pr", "view", prNumber, "--json", "files", "--jq", "[.files[].path]"],
          { cwd: repoPath, env: await ghPrEnv(repoPath, prNumber), encoding: "utf-8" }
        );
        return jsonResponse(req, res, JSON.parse(raw.trim() || "[]"));
      } catch (err) {
        console.error("[pr-files]", err.message);
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/git-merge-base?cwd=<path>&ref1=<ref>&ref2=<ref>
    // Mirrors the Tauri `git_merge_base` command: returns the SHA of the
    // best common ancestor between ref1 and ref2 (`git merge-base ref1 ref2`).
    if (url.pathname === "/api/git-merge-base" && req.method === "GET") {
      const cwd = url.searchParams.get("cwd");
      const ref1 = url.searchParams.get("ref1");
      const ref2 = url.searchParams.get("ref2");
      if (!cwd || !ref1 || !ref2) return jsonResponse(req, res, { error: "Missing cwd, ref1 or ref2" }, 400);
      if (refusedRef(req, res, ref1, ref2)) return;
      try {
        const result = spawnSync(GIT, ["merge-base", ref1, ref2], { cwd: resolve(cwd), encoding: "utf-8" });
        if (result.status !== 0) return jsonResponse(req, res, { sha: "" });
        return jsonResponse(req, res, { sha: result.stdout.trim() });
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // GET /api/detect-monorepo?cwd=<path>
    // Mirrors the Tauri `detect_monorepo` command (v2.21.0 monorepo scope).
    // Precedence: pnpm > cargo > go.work > nx > turbo > npm/yarn
    // Returns { is_monorepo, manager, packages: [{ name, path, version }] }
    if (url.pathname === "/api/detect-monorepo" && req.method === "GET") {
      const cwdParam = url.searchParams.get("cwd");
      if (!cwdParam) return jsonResponse(req, res, { error: "Missing cwd param" }, 400);

      const dir = openedDir(req, res, cwdParam);
      if (!dir) return;
      const cwdResolved = dir.path;

      const fileExists = (relPath) => shownFile(dir, relPath) !== null;

      function safeReadText(relPath) {
        try { return readFileSync(shownFile(dir, relPath), "utf-8"); } catch { return null; }
      }

      function safeReadJson(relPath) {
        try { return JSON.parse(safeReadText(relPath)); } catch { return null; }
      }

      // Read name/version from a package.json at relDir
      function pkgMeta(relDir) {
        const pkg = safeReadJson(join(relDir, "package.json").replace(/\\/g, "/"));
        return {
          name: (pkg && pkg.name) ? String(pkg.name) : basename(relDir),
          version: (pkg && pkg.version) ? String(pkg.version) : "",
        };
      }

      // Expand a simple glob pattern like "packages/*" → immediate subdirs that
      // contain a package.json. Only supports single `*` at the last segment.
      function expandGlob(pattern) {
        const noSlash = pattern.replace(/\/\*\*?$/, "").replace(/\*$/, "");
        const baseRel = noSlash.replace(/\\/g, "/");
        const baseAbs = join(cwdResolved, baseRel);
        if (!baseAbs.startsWith(cwdResolved + sep) && baseAbs !== cwdResolved) return [];
        const results = [];
        try {
          const entries = readdirSync(baseAbs, { withFileTypes: true });
          for (const e of entries) {
            if (!e.isDirectory()) continue;
            const subRel = baseRel ? `${baseRel}/${e.name}` : e.name;
            if (fileExists(`${subRel}/package.json`)) {
              const meta = pkgMeta(subRel);
              results.push({ name: meta.name, path: subRel, version: meta.version });
            }
          }
        } catch { /* dir missing — return empty */ }
        return results;
      }

      try {
        // ── 1. pnpm ────────────────────────────────────────────────────────
        if (fileExists("pnpm-workspace.yaml")) {
          const content = safeReadText("pnpm-workspace.yaml") || "";
          // Parse only the `packages:` block — stop at the next top-level key.
          // A top-level YAML key is a non-empty line that starts with a word
          // character (not whitespace, not `#`, not `-`).
          const globs = [];
          let inPackages = false;
          for (const line of content.split("\n")) {
            const trimmed = line.trim();
            if (trimmed === "" || trimmed.startsWith("#")) continue;
            // Detect top-level key (no leading whitespace, ends with colon)
            const isTopLevel = /^\w/.test(line) && /:\s*$/.test(trimmed);
            if (isTopLevel) {
              if (/^packages\s*:/.test(trimmed)) { inPackages = true; continue; }
              if (inPackages) break; // hit the next top-level key → done
              inPackages = false;
              continue;
            }
            if (inPackages && trimmed.startsWith("- ")) {
              const pattern = trimmed.slice(2).trim().replace(/^['"]|['"]$/g, "");
              if (pattern) globs.push(pattern);
            }
          }
          const packages = globs.flatMap(expandGlob).sort((a, b) => a.name.localeCompare(b.name));
          return jsonResponse(req, res, { is_monorepo: true, manager: "pnpm", packages });
        }

        // ── 2. Cargo workspace ─────────────────────────────────────────────
        if (fileExists("Cargo.toml")) {
          const content = safeReadText("Cargo.toml") || "";
          if (content.includes("[workspace]")) {
            const packages = findCargoPackages(dir, content);
            return jsonResponse(req, res, { is_monorepo: true, manager: "cargo", packages });
          }
        }

        // ── 3. go.work ─────────────────────────────────────────────────────
        if (fileExists("go.work")) {
          const content = safeReadText("go.work") || "";
          const packages = findGoPackages(cwdResolved, content);
          return jsonResponse(req, res, { is_monorepo: true, manager: "go", packages });
        }

        // ── 4. nx ──────────────────────────────────────────────────────────
        if (fileExists("nx.json")) {
          const nxContent = safeReadText("nx.json") || "";
          const packages = findNxPackages(dir, nxContent);
          return jsonResponse(req, res, { is_monorepo: true, manager: "nx", packages });
        }

        // ── 5. turbo ───────────────────────────────────────────────────────
        if (fileExists("turbo.json")) {
          const pkgContent = safeReadText("package.json") || "";
          const packages = extractNpmWorkspacePackages(dir, pkgContent);
          return jsonResponse(req, res, { is_monorepo: true, manager: "turbo", packages });
        }

        // ── 6. npm / yarn ──────────────────────────────────────────────────
        if (fileExists("package.json")) {
          const pkgContent = safeReadText("package.json") || "";
          if (pkgContent.includes('"workspaces"')) {
            const packages = extractNpmWorkspacePackages(dir, pkgContent);
            if (packages.length > 0) {
              const manager = fileExists("yarn.lock") ? "yarn" : "npm";
              return jsonResponse(req, res, { is_monorepo: true, manager, packages });
            }
          }
        }

        return jsonResponse(req, res, { is_monorepo: false, manager: "", packages: [] });
      } catch (err) {
        // Never throw — return empty on unexpected error
        console.error("[detect-monorepo] error:", err);
        return jsonResponse(req, res, { is_monorepo: false, manager: "", packages: [] });
      }
    }

    // POST /api/git-branch-merged  { cwd, defaultBranch? }
    // Mirrors the Tauri `git_branch_merged` command: returns the list of
    // local branches fully merged into the default branch, excluding the
    // current branch and the default branch itself.
    if (url.pathname === "/api/git-branch-merged" && req.method === "POST") {
      const body = await readBody(req);
      const cwd = String(body?.cwd ?? "").trim();
      if (!cwd) return jsonResponse(req, res, { error: "Missing cwd" }, 400);
      try {
        const resolvedCwd = resolve(cwd);
        // Settings > Git > Default Branch is tried first, then the remote's
        // HEAD / main / master / the current branch (#136); mirrors
        // resolve_default_branch in Rust.
        const defaultBranch = resolveDefaultBranchName(resolvedCwd, body?.defaultBranch);
        const currentRef = spawnSync(GIT, ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: resolvedCwd, encoding: "utf-8" });
        const current = currentRef.stdout.trim();
        const result = spawnSync(GIT, ["branch", "--merged", defaultBranch], { cwd: resolvedCwd, encoding: "utf-8" });
        if (result.status !== 0) return jsonResponse(req, res, []);
        const merged = result.stdout
          .split("\n")
          .map((b) => b.replace(/^\*?\s+/, "").trim())
          .filter((b) => b && b !== defaultBranch && b !== current);
        return jsonResponse(req, res, merged);
      } catch (err) {
        return jsonResponse(req, res, { error: err.stderr?.toString() || err.message }, 500);
      }
    }

    // ── Agent hooks: event stream and the Claude settings.json hooks ──────────
    if (url.pathname === "/api/agent-hook-events" && req.method === "GET") {
      const sseOrigin = req.headers.origin;
      const sseAllowOrigin = sseOrigin && ALLOWED_ORIGINS.has(sseOrigin) ? sseOrigin : "";
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...(sseAllowOrigin ? { "Access-Control-Allow-Origin": sseAllowOrigin, Vary: "Origin" } : {}),
      });
      res.write(": agent-hook-events\n\n");
      res.write(`event: instance\ndata: ${AGENT_HOOK_INSTANCE}\n\n`);
      agentHookStreams.add(res);
      req.on("close", () => agentHookStreams.delete(res));
      return;
    }
    // Permission requests (agent_permissions.rs commands).
    if (url.pathname === "/api/agent-permissions-attach" && req.method === "POST") {
      req.resume();
      permissionHub.attach();
      return jsonResponse(req, res, null);
    }
    // Also the `pagehide` beacon (`navigator.sendBeacon`, no body), which
    // carries the page's Origin as any POST. The body, if any, is ignored.
    if (url.pathname === "/api/agent-permissions-detach" && req.method === "POST") {
      req.resume();
      permissionHub.detach(Date.now());
      return jsonResponse(req, res, null);
    }
    if (url.pathname === "/api/agent-permissions-pending" && req.method === "GET") {
      return jsonResponse(req, res, permissionHub.pending());
    }
    if (url.pathname === "/api/agent-permission-answer" && req.method === "POST") {
      const read = await readCappedBody(req, AGENT_PERMISSION_ANSWER_MAX_BODY);
      if (read.tooLarge) return jsonResponse(req, res, { error: "Body too large" }, 413);
      let body;
      try {
        body = read.bytes.length ? JSON.parse(read.bytes.toString("utf8")) : {};
      } catch {
        return jsonResponse(req, res, { error: "Invalid JSON body" }, 400);
      }
      const { requestId, decision, reason } = body ?? {};
      if (typeof requestId !== "string" || (reason != null && typeof reason !== "string")) {
        return jsonResponse(req, res, { error: "requestId (string) and an optional reason (string) are required" }, 400);
      }
      try {
        return jsonResponse(req, res, permissionHub.answerCommand(requestId, decision, reason ?? undefined));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 400);
      }
    }
    if (url.pathname === "/api/claude-hooks-status" && req.method === "GET") {
      return jsonResponse(req, res, devClaudeHooksStatus(devClaudeConfigDir()));
    }
    if (url.pathname === "/api/claude-hooks-install" && req.method === "POST") {
      try {
        return jsonResponse(req, res, devClaudeHooksInstall(devClaudeConfigDir()));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }
    if (url.pathname === "/api/claude-hooks-remove" && req.method === "POST") {
      try {
        return jsonResponse(req, res, devClaudeHooksRemove(devClaudeConfigDir()));
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 500);
      }
    }
    // The tray (macOS, Windows): no tray in dev:web, the list is dropped.
    if (url.pathname === "/api/tray-set-tasks" && req.method === "POST") {
      req.resume();
      return jsonResponse(req, res, { ok: true });
    }

    // ── Terminal PTY (dev echo) ───────────────────────────────────────────────
    if (url.pathname === "/api/terminal-open" && req.method === "GET") {
      const dir = openedDirOfStream(req, res, url.searchParams.get("cwd"));
      if (!dir) return;
      const shell = url.searchParams.get("shell") || process.env.SHELL || "/bin/zsh";
      // First-class agent: launch the named CLI directly rather than smuggling
      // it through `shell`. Mirrors the Rust backend's `agent` parameter.
      const agent = url.searchParams.get("agent") || "";
      const AGENT_PROGRAMS = { claude: "claude", codex: "codex", opencode: "opencode", vibe: "vibe", antigravity: "agy" };
      const known = Object.hasOwn(AGENT_PROGRAMS, agent);
      const program = known ? AGENT_PROGRAMS[agent] : shell;
      const resume = url.searchParams.get("resume");
      let resumeArgs = [];
      if (agent && resume !== null) {
        try {
          resumeArgs = terminalResumeArgs(agent, resume);
        } catch (err) {
          return jsonResponse(req, res, { error: err.message }, 400);
        }
      }
      const cols = Math.max(1, parseInt(url.searchParams.get("cols") || "80", 10));
      const rows = Math.max(1, parseInt(url.searchParams.get("rows") || "24", 10));
      const id = devPtyNextId++;
      // An agent of a workspace task starts with the task's guardrails, or not at all.
      let guardEnv = { ...claudeSpawnEnv, ...agentHookEnv(id) };
      let guardArgs = agent === "claude" ? claudeLaunchArgs() : [];
      if (known && url.searchParams.get("guarded") === "1") {
        try {
          const rules = devTabRules(dir.path);
          guardEnv = devGuardTab(guardEnv, id, dir.path, req.givenCwd, rules, { git: GIT, hooked: agent === "claude" && decides(rules), identity: JSON.parse(url.searchParams.get("identity") ?? "null") });
          if (agent === "codex") guardArgs = agentTabArgs(agent, codexHasNoDaemon(program, holdsGit(rules)), holdsGit(rules));
          if (agent === "claude") guardArgs = claudeLaunchArgs(decides(rules));
        } catch (err) {
          // In the stream: an EventSource cannot read the body of a refusal. Same prefix as `terminal.rs`.
          res.writeHead(200, devSseHeaders(req));
          res.end(`data: ${JSON.stringify({ error: `guardrails-refused: ${err.message}` })}\n\n`);
          return;
        }
      }
      res.writeHead(200, devSseHeaders(req));
      res.write(`data: ${JSON.stringify({ id })}\n\n`);
      // Real PTY via node-pty — handles echo, backspace, CRLF conversion,
      // unbuffered output, resize, and control sequences natively.
      let proc;
      try {
        // `claudeSpawnEnv` strips the API-key auth vars so secrets held by the
        // dev server don't leak into the terminal and `claude` uses its OAuth
        // session — same hygiene as the Rust backend's terminal_open.
        const args = agent === "claude" ? [...guardArgs, ...resumeArgs] : [...resumeArgs, ...guardArgs];
        proc = nodePty.spawn(program, args, { name: "xterm-256color", cols, rows, cwd: dir.path, env: guardEnv });
      } catch (spawnErr) {
        res.write(`data: ${JSON.stringify({ error: String(spawnErr) })}\n\n`);
        res.end();
        return;
      }
      // An agent dev:web does not run falls back to a shell, as an unknown agent does in Rust.
      const kind = known ? agent : "shell";
      devPtyTrack(id, proc, { cwd: dir.path, shown: req.givenCwd, kind, cols, rows }, req, res);
      return;
    }
    // GET /api/worktree-run-hook?cwd&path&hook&hash&cols&rows — mirrors
    // worktree_run_hook, same SSE protocol as /api/terminal-open.
    if (url.pathname === "/api/worktree-run-hook" && req.method === "GET") {
      const dir = openedDirOfStream(req, res, url.searchParams.get("cwd"));
      if (!dir) return;
      const cols = Math.max(1, parseInt(url.searchParams.get("cols") || "80", 10));
      const rows = Math.max(1, parseInt(url.searchParams.get("rows") || "24", 10));
      res.writeHead(200, devSseHeaders(req));
      let spec;
      try {
        spec = devSetupSpawn(
          dir.path,
          resolve(url.searchParams.get("path") || ""),
          url.searchParams.get("hook") || "",
          url.searchParams.get("hash") || "",
        );
      } catch (err) {
        res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
        res.end();
        return;
      }
      const id = devPtyNextId++;
      let proc;
      try {
        proc = nodePty.spawn(spec.program, spec.args, { name: "xterm-256color", cols, rows, cwd: spec.cwd, env: { ...claudeSpawnEnv, ...spec.env, ...agentHookEnv(id) } });
      } catch (spawnErr) {
        res.write(`data: ${JSON.stringify({ error: String(spawnErr) })}\n\n`);
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ id })}\n\n`);
      devPtyTrack(id, proc, { cwd: spec.cwd, shown: url.searchParams.get("path"), kind: "command", cols, rows }, req, res);
      if (spec.limit) devPtyLimit(id, spec.limit);
      return;
    }
    if (url.pathname === "/api/terminal-write" && req.method === "POST") {
      const { id, data } = await readBody(req);
      const entry = devPtys.get(id);
      // Validate the PTY still exists and the payload is a string. Without this,
      // a write to an already-exited PTY (or a non-string body) silently no-ops
      // via optional chaining yet returns {ok:true}, so the frontend believes a
      // keystroke was delivered when it was dropped. Mirrors the Rust backend's
      // "session not found" error from terminal_write.
      if (!entry || typeof data !== "string") {
        return jsonResponse(req, res, { ok: false, error: "session not found" }, 404);
      }
      // A run's stdin takes stream-json messages only, through run-send.
      if (entry.proc.run) {
        return jsonResponse(req, res, { ok: false, error: "a run takes messages through run_send" }, 409);
      }
      entry.proc.write(data);
      return jsonResponse(req, res, { ok: true });
    }
    if (url.pathname === "/api/terminal-resize" && req.method === "POST") {
      const { id, cols, rows } = await readBody(req);
      const entry = devPtys.get(id);
      if (entry && !entry.proc.run && cols > 0 && rows > 0) {
        entry.proc.resize(cols, rows);
        // Listed: a re-attaching page whose terminal is hidden (no size to
        // fit) lays the replay out at this size.
        entry.cols = cols;
        entry.rows = rows;
      }
      return jsonResponse(req, res, { ok: true });
    }
    if (url.pathname === "/api/terminal-close" && req.method === "POST") {
      const { id } = await readBody(req);
      const entry = devPtys.get(id);
      if (entry) {
        clearTimeout(entry.idleTimer);
        devPtys.delete(id);
        await devPtyEnd(entry);
      }
      // An ended session nobody attached to: closing it forgets it.
      devEndedPtys.delete(id);
      return jsonResponse(req, res, { ok: true });
    }
    // POST /api/terminal-stop { id }: ends a terminal's session but keeps its entry, so its exit reaches the stream.
    if (url.pathname === "/api/terminal-stop" && req.method === "POST") {
      const { id } = await readBody(req);
      const entry = devPtys.get(id);
      if (entry?.proc.run) return jsonResponse(req, res, { error: "a run is stopped through run_stop" }, 409);
      if (entry) {
        await devPtyStop(id, entry);
      }
      return jsonResponse(req, res, { ok: true });
    }
    // GET /api/terminal-list — mirrors terminal_list: live and ended, by id.
    if (url.pathname === "/api/terminal-list" && req.method === "GET") {
      devPruneEndedPtys();
      const list = [
        ...[...devPtys].map(([id, e]) => ({ id, cwd: e.shown, kind: e.kind, alive: true, exitCode: null, cols: e.cols, rows: e.rows })),
        ...[...devEndedPtys].map(([id, e]) => ({ id, cwd: e.shown, kind: e.kind, alive: false, exitCode: e.code, cols: e.cols, rows: e.rows })),
      ].sort((a, b) => a.id - b.id);
      return jsonResponse(req, res, list);
    }
    // GET /api/terminal-attach?id= — mirrors terminal_attach, same SSE
    // protocol as /api/terminal-open: `{id}`, the buffer as one `{replay}`,
    // then live `{chunk}`s, or `{eof}` for an ended session (then forgotten).
    if (url.pathname === "/api/terminal-attach" && req.method === "GET") {
      const id = Number(url.searchParams.get("id"));
      devPruneEndedPtys();
      res.writeHead(200, devSseHeaders(req));
      const live = devPtys.get(id);
      const ended = live ? undefined : devEndedPtys.get(id);
      if (!live && !ended) {
        devPtySend(res, { error: "session not found" });
        res.end();
        return;
      }
      devPtySend(res, { id });
      if (live) {
        // Replay and sink in one tick: every chunk reaches the page once.
        if (live.buffer.text) devPtySend(res, { replay: replayData(live.buffer) });
        devPtyAttachSink(id, live, req, res);
        return;
      }
      devEndedPtys.delete(id);
      if (ended.buffer.text) devPtySend(res, { replay: replayData(ended.buffer) });
      devPtySend(res, { eof: true, code: ended.code, timedOutAfter: ended.timedOutAfter });
      res.end();
      return;
    }

    // ── v4 background runs (mirror of commands/agent_runs.rs) ──────────────────
    // GET /api/run-agent-info?agent=claude|codex|vibe|opencode → { installed, supported, login, platformRefused }.
    if (url.pathname === "/api/run-agent-info" && req.method === "GET") {
      let agent;
      try {
        agent = parseAgent(url.searchParams.get("agent") || "");
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
      if (agent === "codex") {
        const platformRefused = codexPlatformRefusal(process.platform) !== null;
        const floor = await devCodexFloor();
        if (platformRefused) return jsonResponse(req, res, { installed: floor.installed, supported: false, login: "unknown", platformRefused });
        const login = floor.installed ? await devCodexLogin() : "unknown";
        return jsonResponse(req, res, { installed: floor.installed, supported: floor.supported, login, platformRefused });
      }
      if (agent === "vibe") {
        const floor = await devVibeFloor();
        const login = floor.installed ? devVibeLogin() : "unknown";
        return jsonResponse(req, res, { installed: floor.installed, supported: floor.supported, login, platformRefused: false });
      }
      if (agent === "opencode") {
        // OpenCode does not say how it is logged in: no process is spawned for it.
        const floor = await devOpencodeFloor();
        return jsonResponse(req, res, { installed: floor.installed, supported: floor.supported, login: "unknown", platformRefused: false });
      }
      const floor = await devClaudeFloor();
      const login = floor.installed ? await devClaudeLogin() : "unknown";
      return jsonResponse(req, res, { installed: floor.installed, supported: floor.supported, login, platformRefused: false });
    }
    // GET /api/run-actions-list?taskPath=<path> and /api/run-bots-list?taskPath=<path> → { repoRoot, files, truncated }:
    // the task's .gitwand/actions/*.md or .gitwand/bots/*.md (mirrors of run_actions_list / run_bots_list).
    if (url.pathname === "/api/run-actions-list" && req.method === "GET") {
      return serveRunDirListing(req, res, url, devListRunActions);
    }
    if (url.pathname === "/api/run-bots-list" && req.method === "GET") {
      return serveRunDirListing(req, res, url, devListRunBots);
    }
    // POST /api/run-bot-create { taskPath, name, text } → true, or false when the file exists (run_bot_create).
    if (url.pathname === "/api/run-bot-create" && req.method === "POST") {
      const body = await readBody(req);
      const dir = openedDir(req, res, body.taskPath);
      if (!dir) return;
      try {
        if (!devIsLinkedWorktree(dir.path)) throw new Error(OWN_WORKTREE_SENTENCE);
        return jsonResponse(req, res, devCreateBot(dir.path, body.name, body.text, { safeRepoPath }));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
    }
    // POST /api/run-start { taskPath, agent, prompt, level, maxTurns, maxBudgetUsd, resume } → { id }.
    // The prompt is in the body, never in a URL, and goes to the child's stdin.
    if (url.pathname === "/api/run-start" && req.method === "POST") {
      const body = await readBody(req);
      const dir = openedDir(req, res, body.taskPath);
      if (!dir) return;
      const cwd = dir.path;
      let id, level, limits, prompt, agent, vibeBin, opencodeBin, runEnv, runBaseEnv, settings;
      try {
        agent = parseAgent(body.agent);
        if (agent === "codex") {
          const why = codexPlatformRefusal(process.platform);
          if (why) throw new Error(why);
        }
        level = parseLevel(body.level);
        limits = checkAgentLimits(agent, body.maxTurns, body.maxBudgetUsd ?? null);
        prompt = checkMessage(body.prompt);
        if (body.resume) checkAgentSessionId(agent, body.resume);
        if (!devIsLinkedWorktree(cwd)) throw new Error(OWN_WORKTREE_SENTENCE);
        if (agent === "codex") {
          const floor = await devCodexFloor();
          if (!floor.installed) throw new Error(CODEX_INSTALL_SENTENCE);
          if (floor.checked === false) throw new Error("GitWand could not check this Codex (`codex exec --help` failed).");
          if (!floor.supported) throw new Error("Update Codex to run it in the background (`codex update`, or your package manager).");
        } else if (agent === "vibe") {
          const floor = await devVibeFloor();
          if (!floor.installed) throw new Error(VIBE_INSTALL_SENTENCE);
          if (floor.checked === false) throw new Error("GitWand could not check this Vibe (`vibe --help` failed).");
          if (!floor.supported) throw new Error("Update Vibe to run it in the background (`uv tool upgrade mistral-vibe`).");
          vibeBin = floor.bin;
        } else if (agent === "opencode") {
          const floor = await devOpencodeFloor();
          if (!floor.installed) throw new Error(OPENCODE_INSTALL_SENTENCE);
          if (floor.checked === false) throw new Error("GitWand could not check this OpenCode (`opencode --version` failed).");
          if (!floor.supported) throw new Error("Update OpenCode to run it in the background (`opencode upgrade`).");
          // A repository's plugins and custom tools run code even with the project config off.
          const why = opencodePluginRefusal(cwd);
          if (why) throw new Error(why);
          opencodeBin = floor.bin;
        } else {
          const floor = await devClaudeFloor();
          if (!floor.installed) throw new Error("Binaire `claude` introuvable. Installez-le avec `npm install -g @anthropic-ai/claude-code`.");
          if (floor.checked === false) throw new Error("GitWand could not check this Claude Code (`claude --help` failed).");
          if (!floor.supported) throw new Error("This Claude Code is too old for background runs. Update it (`claude update`) and try again.");
        }
        // The push block (D1) for the first turn; a follow-up turn (Codex, Vibe) builds it
        // again (`turnEnv`), as Rust's launch_turn does on every spawn.
        // OpenCode keeps the Anthropic keys (a provider credential for it).
        runBaseEnv = agent === "opencode" ? withoutHookEnv(process.env) : claudeSpawnEnv;
        id = devPtyNextId++;
        const hooked = agent === "claude" && decides(devTabRules(cwd));
        if (agent === "claude") settings = claudeLaunchArgs(hooked);
        runEnv = devGuardRun(runBaseEnv, id, cwd, { git: GIT, shown: body.taskPath, identity: body.identity, hooked });
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
      let proc;
      let vibeRunDir = null;
      // A new process: the folder may have been forgotten since the last one.
      const turnEnv = () => {
        repoRegistry.requireOpened(cwd);
        return devGuardRun(runBaseEnv, id, cwd, { git: GIT, shown: body.taskPath, identity: body.identity });
      };
      try {
        if (agent === "opencode") {
          // This server's environment without an outer GitWand's hook
          // variables; the Anthropic keys stay (a provider credential for
          // OpenCode). `spawnServeRun` removes OPENCODE_SERVER_PASSWORD, sets
          // the run's OPENCODE_PASSWORD and turns the project config off.
          proc = spawnServeRun({
            id,
            program: opencodeBin,
            cwd,
            env: runEnv,
            prompt,
            level,
            maxTurns: limits.maxTurns,
            resume: body.resume || null,
            hub: permissionHub,
          });
        } else if (agent === "vibe") {
          // One private directory per run, one subdirectory per turn (Vibe's `--output-dir`).
          vibeRunDir = devVibeRunDir();
          const uuid = body.resume || randomUUID();
          let turn = 0;
          let current = "";
          const newTurnDir = () => {
            current = join(vibeRunDir, `turn-${++turn}`);
            mkdirSync(current, { mode: 0o700 });
            return current;
          };
          const args = (session) => vibeRunArgs({ level, maxTurns: limits.maxTurns, maxBudgetUsd: limits.maxBudgetUsd, session, outDir: newTurnDir() });
          proc = spawnTurnRun({
            program: vibeBin,
            firstArgs: args(body.resume ? { resume: body.resume } : { new: uuid }),
            nextArgs: (thread) => args({ resume: thread }),
            cwd,
            env: { ...runEnv },
            nextEnv: turnEnv,
            prompt,
            knownThread: body.resume || null,
            watchFor: () => vibeWatch(uuid, current),
            // Vibe echoes the instruction as a user entry; the login kind is the only line GitWand adds.
            echo: () => null,
            preamble: agentLoginLine(devVibeLogin()),
          });
          const dir = vibeRunDir;
          proc.onExit(() => rmSync(dir, { recursive: true, force: true }));
        } else if (agent === "codex") {
          // No GitWand hooks for a Codex run, and no Claude API keys (`claudeSpawnEnv`).
          proc = spawnTurnRun({
            program: CODEX_BIN,
            firstArgs: codexRunArgs({ level, resume: body.resume || null }),
            nextArgs: (thread) => codexRunArgs({ level, resume: thread }),
            cwd,
            env: { ...runEnv },
            nextEnv: turnEnv,
            prompt,
            knownThread: body.resume || null,
            watchFor: (thread) => codexWatch(limits.maxTurns, thread),
            echo: userEchoLine,
          });
        } else {
          const args = claudeRunArgs({ level, maxTurns: limits.maxTurns, maxBudgetUsd: limits.maxBudgetUsd, resume: body.resume || null, settings });
          proc = spawnRun({ program: "claude", args, cwd, env: { ...runEnv, ...agentHookEnv(id) }, firstStdin: userMessageLine(prompt) });
        }
      } catch (e) {
        if (vibeRunDir) rmSync(vibeRunDir, { recursive: true, force: true });
        return jsonResponse(req, res, { error: String(e.message ?? e) }, 500);
      }
      devPtyTrack(id, proc, { cwd, shown: body.taskPath, kind: `run:${agent}`, cols: 0, rows: 0 }, null, null);
      return jsonResponse(req, res, { id });
    }
    // POST /api/run-send { id, text }: a follow-up. Claude: one stream-json user message; Codex and Vibe: the next turn; OpenCode: a prompt to its server.
    if (url.pathname === "/api/run-send" && req.method === "POST") {
      const { id, text } = await readBody(req);
      let clean;
      try {
        clean = checkMessage(text);
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 400);
      }
      const entry = devPtys.get(id);
      if (!entry) return jsonResponse(req, res, { error: "session not found" }, 404);
      if (!entry.proc.run) return jsonResponse(req, res, { error: "not a run" }, 409);
      try {
        // OpenCode first: its server's stdin must never receive a line.
        if (entry.proc.serve) await entry.proc.send(clean);
        else if (entry.proc.turns) await entry.proc.sendTurn(clean);
        else entry.proc.send(userMessageLine(clean));
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, e instanceof RepoNotOpened ? 400 : 409);
      }
      return jsonResponse(req, res, { ok: true });
    }
    // POST /api/run-stop { id }: kills the run's tree but keeps its entry, so its exit reaches the stream.
    if (url.pathname === "/api/run-stop" && req.method === "POST") {
      const { id } = await readBody(req);
      const entry = devPtys.get(id);
      if (entry && !entry.proc.run) return jsonResponse(req, res, { error: "not a run" }, 409);
      // An OpenCode run's Stop awaits its interrupt (1 s at most), as Rust's `run_stop`.
      if (entry) await entry.proc.kill();
      return jsonResponse(req, res, { ok: true });
    }

    // ── Live Repo watcher (dev equivalent of the Tauri Channel) ───────────────
    if (url.pathname === "/api/watch-repo" && req.method === "GET") {
      const dir = openedDirOfStream(req, res, url.searchParams.get("cwd"));
      if (!dir) return;
      const cwd = dir.path;
      const id = devWatchNextId++;
      const sseOrigin = req.headers.origin;
      const sseAllowOrigin = sseOrigin && ALLOWED_ORIGINS.has(sseOrigin) ? sseOrigin : "";
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...(sseAllowOrigin ? { "Access-Control-Allow-Origin": sseAllowOrigin, Vary: "Origin" } : {}),
      });
      res.write(`data: ${JSON.stringify({ id })}\n\n`);

      let batch = [];
      let quietTimer = null;
      let maxWaitTimer = null;
      const clearWatchTimers = () => {
        if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
        if (maxWaitTimer) { clearTimeout(maxWaitTimer); maxWaitTimer = null; }
      };
      const flush = (forceTruncated) => {
        clearWatchTimers();
        if (batch.length === 0) return;
        const ev = devCoalesceRepoPaths(batch);
        batch = [];
        if (ev) {
          if (forceTruncated) ev.truncated = true;
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
      };
      const push = (rel) => {
        // Classify at push time so noise never enters the batch (mirrors
        // watcher.rs's spawn_coalescer, Finding 1).
        if (!devClassifyPath(rel)) return;
        if (batch.length === 0) {
          maxWaitTimer = setTimeout(() => flush(false), DEV_WATCH_MAX_WAIT_MS);
        }
        batch.push(rel);
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => flush(false), DEV_WATCH_DEBOUNCE_MS);
        if (batch.length >= DEV_WATCH_MAX_RAW_BATCH) flush(true);
      };
      const watchers = [];
      try {
        watchers.push(
          watch(cwd, { recursive: true }, (_type, filename) => {
            if (!filename) return;
            push(String(filename).split(sep).join("/"));
          }),
        );
        // Linked worktrees keep their metadata outside the worktree, watch it
        // too, renamed to the `.git/<…>` form devClassifyPath understands.
        for (const dir of devExternalGitDirs(cwd)) {
          watchers.push(
            watch(dir, { recursive: true }, (_type, filename) => {
              if (!filename) return;
              push(`.git/${String(filename).split(sep).join("/")}`);
            }),
          );
        }
      } catch (err) {
        for (const w of watchers) { try { w.close(); } catch (_) {} }
        res.write(`data: ${JSON.stringify({ error: String(err) })}\n\n`);
        res.end();
        return;
      }
      const close = () => {
        for (const w of watchers) { try { w.close(); } catch (_) {} }
        clearWatchTimers();
        devWatchers.delete(id);
        if (!res.writableEnded) res.end();
      };
      devWatchers.set(id, { close });
      req.on("close", close);
      return;
    }
    if (url.pathname === "/api/watch-repo-stop" && req.method === "POST") {
      const { id } = await readBody(req);
      const entry = devWatchers.get(id);
      if (entry) entry.close();
      return jsonResponse(req, res, { ok: true });
    }

    // POST /api/scratch-worktree-create  { cwd, sourceBranch?, name? }
    if (url.pathname === "/api/scratch-worktree-create" && req.method === "POST") {
      const { cwd, sourceBranch, name } = await readBody(req);
      const dir = openedDir(req, res, cwd);
      if (!dir) return;
      const resolvedCwd = dir.path;
      const ts = Date.now();
      // Mirror the Rust slug rules: lowercase, non-alphanumeric runs → "-",
      // trimmed, capped at 48 chars. Falls back to a timestamp when empty.
      const slug = (name ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48)
        .replace(/-+$/g, "");
      let branchName = slug ? `gitwand-scratch-${slug}` : `gitwand-scratch-dev-${ts}`;
      if (slug && existsSync(join(resolve(resolvedCwd, ".."), branchName))) {
        branchName = `gitwand-scratch-${slug}-${Math.floor(ts / 1000)}`;
      }
      const scratchPath = join(resolve(resolvedCwd, ".."), branchName);
      // Same rule as Rust: a blank source means HEAD, i.e. an AI task.
      const fromHead = !sourceBranch?.trim();
      const ref = fromHead ? "HEAD" : sourceBranch.trim();
      const refused = orRefuse(req, res, () => {
        if (ref.startsWith("-")) throw new Error(`source ref does not resolve: ${ref}`);
        const target = newFolder(scratchPath, { worktree: true });
        repoRegistry.checkNewWorktree(resolvedCwd, target);
        return target;
      });
      if (refused === null) return;
      try {
        execFileSync("git", ["worktree", "add", "-b", branchName, scratchPath, "--", ref], { cwd: resolvedCwd, encoding: "utf-8" });
        // Mirror Rust: an AI task (no explicit source) records the commit it
        // starts from, for merge-back's base guard; `branch -D` drops it.
        if (fromHead) {
          try {
            const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: resolvedCwd, encoding: "utf-8" }).trim();
            let source = base;
            try {
              source = execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: resolvedCwd, encoding: "utf-8" }).trim() || base;
            } catch {}
            execFileSync("git", ["config", `branch.${branchName}.gitwandBase`, base], { cwd: resolvedCwd });
            execFileSync("git", ["config", `branch.${branchName}.gitwandSource`, source], { cwd: resolvedCwd });
          } catch (e) {
            // As Rust does: no half-created task left behind.
            try { execFileSync("git", ["worktree", "remove", "--force", scratchPath], { cwd: resolvedCwd }); } catch {}
            try { execFileSync("git", ["branch", "-D", branchName], { cwd: resolvedCwd }); } catch {}
            throw e;
          }
        } else {
          // A stale record a same-named branch may have left.
          for (const key of ["gitwandBase", "gitwandSource"]) {
            try { execFileSync("git", ["config", "--unset", `branch.${branchName}.${key}`], { cwd: resolvedCwd }); } catch {}
          }
        }
        return jsonResponse(req, res, {
          path: scratchPath,
          branch: branchName,
          source_branch: ref,
          created_at: Math.floor(ts / 1000),
        });
      } catch (e) {
        return jsonResponse(req, res, { error: e.message }, 500);
      }
    }

    // ── Gitea / Forgejo read routes ──────────────────────────────────────────
    //
    // Two real, deliberate differences from the packaged app, not oversights:
    //
    // 1. Auth: the Rust commands read the token from the OS keychain, which
    //    this Node process cannot reach. These routes read GITWAND_GITEA_TOKEN
    //    from the environment instead: export it before `pnpm dev:web` to
    //    exercise Gitea routes.
    // 2. API base: the Rust commands take the base URL (scheme, host, port,
    //    subpath) from the account's validated keychain entry, which this
    //    process also cannot reach, since it only sees the git remote, which
    //    carries no scheme. Guessing `https://` from the remote alone breaks
    //    a stock local Gitea (plain http, e.g. Docker on :3000) and any
    //    subpath install. GITWAND_GITEA_BASE overrides that guess when set;
    //    export it alongside the token (e.g. `http://localhost:3000`) to
    //    exercise a non-https or subpath server.
    //
    // Everything after auth and the base URL (path shape, response mapping)
    // is the same as the packaged app.
    if (url.pathname.startsWith("/api/gitea-") && req.method === "GET") {
      const token = process.env.GITWAND_GITEA_TOKEN;
      if (!token) {
        return jsonResponse(req, res, {
          error: "GITWAND_GITEA_TOKEN is not set. Export it before `pnpm dev:web` to exercise Gitea routes.",
        }, 400);
      }
      const cwd = url.searchParams.get("cwd") || "";
      let remote = "";
      try {
        remote = execFileSync(GIT, ["remote", "get-url", "origin"], { cwd, encoding: "utf-8" }).trim();
      } catch {
        return jsonResponse(req, res, { error: "No 'origin' remote found in this repo." }, 400);
      }
      const hostPort = giteaHostPort(remote);
      const ownerRepo = giteaOwnerRepo(remote);
      if (!hostPort || !ownerRepo) {
        // The address is not repeated: it may hold a password or a token.
        return jsonResponse(req, res, { error: "The address of 'origin' has no host, owner and repository." }, 400);
      }
      const apiBase = process.env.GITWAND_GITEA_BASE
        ? normalizeGiteaBase(process.env.GITWAND_GITEA_BASE)
        : `https://${hostPort}`;
      const repoApi = `${apiBase}/api/v1/repos/${ownerRepo.owner}/${ownerRepo.repo}`;
      const headers = { Authorization: `token ${token}`, Accept: "application/json" };
      const index = url.searchParams.get("index");

      const call = async (suffix, asText = false) => {
        const r = await fetch(`${repoApi}${suffix}`, { headers });
        if (!r.ok) throw new Error(`Gitea API error: HTTP ${r.status}`);
        return asText ? r.text() : r.json();
      };

      try {
        switch (url.pathname) {
          case "/api/gitea-current-user": {
            const r = await fetch(`${apiBase}/api/v1/user`, { headers });
            if (!r.ok) throw new Error(`Gitea API error: HTTP ${r.status}`);
            const u = await r.json();
            return jsonResponse(req, res, u.login ?? "");
          }
          case "/api/gitea-list-prs": {
            const state = giteaState(url.searchParams.get("state"));
            const perPage = Math.max(Number(url.searchParams.get("limit") ?? "10"), 1);
            const offset = Math.max(Number(url.searchParams.get("offset") ?? "0"), 0);
            const want = offset + perPage;
            // Page from the start in fixed server pages, accumulating
            // results, and window the accumulated list client-side. Gitea
            // caps the `limit` query param at MAX_RESPONSE_ITEMS (50 by
            // default, admin-lowerable), so inflating the requested limit
            // to reach the offset in one request risks silent truncation.
            const collected = await giteaPageAll(
              (page) => `${repoApi}/pulls?state=${state}&limit=${GITEA_PAGE_SIZE}&page=${page}`,
              headers,
              want,
            );
            const windowed = giteaSelectWindow(collected, offset, perPage);
            return jsonResponse(req, res, windowed.map(giteaMapPr));
          }
          case "/api/gitea-pr-count": {
            const state = giteaState(url.searchParams.get("state"));
            const want = GITEA_LIST_CEILING;
            const collected = await giteaPageAll(
              (page) => `${repoApi}/pulls?state=${state}&limit=${GITEA_PAGE_SIZE}&page=${page}`,
              headers,
              want,
            );
            return jsonResponse(req, res, Math.min(collected.length, want));
          }
          case "/api/gitea-get-pr": {
            const pr = await call(`/pulls/${index}`);
            const detail = giteaMapPrDetail(pr);
            if (detail.head_sha) {
              try {
                const s = await call(`/commits/${detail.head_sha}/status`);
                detail.checks_status = s?.state ?? "";
              } catch { /* best-effort, mirrors the Rust `if let Ok` */ }
            }
            return jsonResponse(req, res, detail);
          }
          case "/api/gitea-pr-diff": {
            // `/pulls/{index}.diff` is the documented suffix form and the
            // only one that serves a unified diff. The fallback that used to
            // sit here, `/pulls/{index}/patch`, is a 404 on a real server
            // (verified on Gitea 1.27.3); the route that does exist,
            // `/pulls/{index}.patch`, returns mbox with commit headers rather
            // than a diff. Mirrors `gitea_pr_diff` in commands/gitea.rs.
            const r = await fetch(`${repoApi}/pulls/${index}.diff`, { headers });
            if (!r.ok) throw new Error(`Gitea diff failed (HTTP ${r.status})`);
            return jsonResponse(req, res, await r.text());
          }
          case "/api/gitea-pr-status": {
            const pr = await call(`/pulls/${index}`);
            const sha = giteaRef(pr, "head", "sha");
            if (!sha) return jsonResponse(req, res, []);
            const status = await call(`/commits/${sha}/status`);
            return jsonResponse(req, res, giteaMapStatus(status));
          }
          case "/api/gitea-pr-comments": {
            const collected = await giteaPageAll(
              (page) => `${repoApi}/issues/${index}/comments?limit=${GITEA_PAGE_SIZE}&page=${page}`,
              headers,
              GITEA_LIST_CEILING,
            );
            const windowed = giteaSelectWindow(collected, 0, GITEA_LIST_CEILING);
            return jsonResponse(req, res, windowed.map(giteaMapComment));
          }
          case "/api/gitea-list-issues": {
            const want = Math.max(Number(url.searchParams.get("limit") ?? "30"), 1);
            // `type=issues` keeps PRs out: Gitea's issue endpoint returns both.
            const collected = await giteaPageAll(
              (page) => `${repoApi}/issues?state=open&type=issues&limit=${GITEA_PAGE_SIZE}&page=${page}`,
              headers,
              want,
            );
            const windowed = giteaSelectWindow(collected, 0, want);
            return jsonResponse(req, res, windowed.map(giteaMapIssue));
          }
          default:
            return jsonResponse(req, res, { error: "Unknown Gitea route" }, 404);
        }
      } catch (err) {
        return jsonResponse(req, res, { error: err.message }, 502);
      }
    }

    jsonResponse(req, res, { error: "Not found" }, 404);
  } catch (err) {
    jsonResponse(req, res, { error: err.message }, 500);
  }
}

// Bind on loopback only. The dev-server exposes filesystem + git commands,
// so it must never be reachable from other hosts on the network.
server.listen(PORT, "127.0.0.1", () => {
  console.log(`\n  GitWand Dev Server`);
  console.log(`  http://127.0.0.1:${PORT}\n`);
  console.log(`  \u26A0\uFE0F  DEVELOPMENT ONLY — do not expose publicly.`);
  console.log(`     Bound to 127.0.0.1, CORS restricted to Tauri + Vite dev origins.\n`);
  console.log(`  Endpoints:`);
  console.log(`    GET  /api/conflicted-files?cwd=<path>`);
  console.log(`    POST /api/read-file   { cwd, path }`);
  console.log(`    POST /api/write-file  { cwd, path, content }`);
  console.log(`    POST /api/read-file-at-revision  { cwd, rev, path }`);
  console.log(`    POST /api/folder-diff  { cwd, refA, refB }`);
  console.log(`    POST /api/read-gitwandrc  { cwd }`);
  console.log(`    POST /api/write-gitwandrc { cwd, content }`);
  console.log(`    GET  /api/list-dir?path=<path>`);
  console.log(`    GET  /api/git-status?cwd=<path>`);
  console.log(`    GET  /api/git-diff?cwd=<path>&path=<file>&staged=<bool>`);
  console.log(`    GET  /api/task-changes?cwd=<path>`);
  console.log(`    GET  /api/git-ahead-behind?cwd=<path>&ref=<ref>`);
  console.log(`    GET  /api/predict-merge?cwd=<path>&ours=<oid>&theirs=<oid>`);
  console.log(`    GET  /api/task-file-diff?cwd=<path>&path=<file>&mergeBase=<sha>&oldPath=<file>`);
  console.log(`    POST /api/scan-secrets { cwd, config }`);
  console.log(`    GET  /api/git-log?cwd=<path>&count=<n>&all=<bool>`);
  console.log(`    GET  /api/gh-list-prs?cwd=<path>&state=<state>`);
  console.log(`    POST /api/gh-my-prs  { repos, taskRepos }`);
  console.log(`    GET  /api/gh-pr-count?cwd=<path>&state=<state>`);
  console.log(`    GET  /api/gh-pr-freshness?cwd=<path>`);
  console.log(`    POST /api/gh-create-pr  { cwd, title, body, base?, draft?, reviewers? }`);
  console.log(`    POST /api/gh-merge-pr  { cwd, number, method, matchHeadSha?, keepBranch? }`);
  console.log(`    POST /api/gh-pr-ready  { cwd, number }`);
  console.log(`    GET  /api/gh-issue-available?cwd=<path>`);
  console.log(`    GET  /api/gh-issue-targets?cwd=<path>`);
  console.log(`    POST /api/gh-create-issue  { cwd, input }`);
  console.log(`    GET  /api/gh-gitwand-writable`);
  console.log(`    POST /api/gh-create-gitwand-issue  { input }`);
  console.log(`    GET  /api/gh-list-labels?cwd=<path>&repo=<owner/repo>`);
  console.log(`    GET  /api/gh-issue-templates?cwd=<path>&repo=<owner/repo>`);
  console.log(`    GET  /api/gh-list-milestones?cwd=<path>&repo=<owner/repo>`);
  console.log(`    GET  /api/gh-list-assignees?cwd=<path>&repo=<owner/repo>`);
  console.log(`    GET  /api/gh-reviewer-candidates?cwd=<path>`);
  console.log(`    GET  /api/gh-pr-detail?cwd=<path>&number=<n>`);
  console.log(`    GET  /api/gh-pr-diff?cwd=<path>&number=<n>`);
  console.log(`    GET  /api/gh-pr-checks?cwd=<path>&number=<n>`);
  console.log(`    GET  /api/gh-check-annotations?cwd=<path>&number=<n>`);
  console.log(`    GET  /api/gh-job-log-tail?cwd=<path>&jobId=<n>`);
  console.log(`    GET  /api/pr-files?cwd=<path>&pr=<n>`);
  console.log(`    GET  /api/git-remote-info?cwd=<path>`);
  console.log(`    GET  /api/git-merge-base?cwd=<path>&ref1=<ref>&ref2=<ref>`);
  console.log(`    POST /api/git-branch-merged  { cwd }`);
  console.log(`    POST /api/check-remote-reachable  { url, timeoutMs }`);
  console.log(`    GET  /api/detect-monorepo?cwd=<path>\n`);
});
