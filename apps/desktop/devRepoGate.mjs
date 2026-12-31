/**
 * The dev-server's check of a route's folder, before the route runs: the twin
 * of `RepoDir` as a command's argument (`src-tauri/src/repo_registry.rs`),
 * with the same refusal. Every route is refused by default, so a new one needs
 * no check of its own unless it reads a file.
 *
 * It sees `cwd`, in the query and in the JSON body, not one inside another
 * value (`rows[].cwd`). `src/utils/__tests__/repoGate.test.ts` asks for a
 * folder under any other name to be in `EXEMPT_FOLDERS`, with what checks it.
 */

const ROWS = "each row is checked by itself and refused in its own answer";
const REGISTRY = "the registry itself, where the page is the trust root";
const PICKED_PARENT = "a new folder in a parent picked before: cloneDestination";
const TASK = "requireOpened, in the route: taskPath is a worktree";
const WORKSPACE = "openedFileOf, in the route: an opened repository";

const HISTORICAL = "a name in a commit, looked up by git there (historicalPath), never on disk";
const OLD_PATH = "guardedRel, for the diff: safeRepoPath keeps it in cwd, and git alone reads it";
const UNTRACK_PATHS = "validateUntrackPathspec: relative, without `..`; git rm --cached reads them on stdin and touches the index only";
const PATHSPECS = "files, after `--`: git refuses one outside the repository of cwd";
const CONFIRMED = "compared with the folder the worktree gets, never used as one";
const ISSUE_TARGET = "an owner/repo on the forge, one of those devIssueTargets finds for cwd";
const LISTED = "compared with the tasks and records of cwd, and noted in its task file: nothing is read or run in them";
const LISTED_ELSEWHERE = "the task routes share one handler, where /api/tasks-sync alone reads it";
const RULE_PATHS = "arePaths: relative, without `..`; stored, then compared with a file resolved by safeRepoPath, never opened";
const FILES = "files of the repository, only compared or given to git log after --";

/**
 * Folders the gate does not see, as `route name`, and what checks each one
 * instead. `path` beside a `cwd` needs no entry: it is a file of that folder
 * (`openedFileOf`) or, for the routes on worktrees, another worktree or the
 * place of a new one, which the route checks itself.
 */
export const EXEMPT_FOLDERS = new Map([
  ["/api/gh-my-prs repos", ROWS],
  ["/api/gh-my-prs taskRepos", ROWS],
  ["/api/workspace-wip-all repos", ROWS],
  ["/api/workspace-prs-all repos", ROWS],
  ["/api/repo-open path", REGISTRY],
  ["/api/repo-pick-parent path", REGISTRY],
  ["/api/repo-admit-listed paths", REGISTRY],
  ["/api/repo-admission-check paths", REGISTRY],
  ["/api/repo-registry-forget path", REGISTRY],
  ["/api/git-clone dest", PICKED_PARENT],
  ["/api/git-clone-stream dest", PICKED_PARENT],
  ["/api/gh-fork parentDir", PICKED_PARENT],
  ["/api/run-start taskPath", TASK],
  ["/api/run-actions-list taskPath", TASK],
  ["/api/run-bots-list taskPath", TASK],
  ["/api/run-bot-create taskPath", TASK],
  ["/api/workspace-read path", WORKSPACE],
  ["/api/list-dir path", "folder names only, for the picker that stands in for the native one"],
  // Beside a `cwd`.
  ["/api/guardrails-set rules.paths", RULE_PATHS],
  ["/api/guardrails-set-defaults rules.paths", RULE_PATHS],
  ["/api/git-stage paths", PATHSPECS],
  ["/api/git-unstage paths", PATHSPECS],
  ["/api/git-discard paths", PATHSPECS],
  ["/api/leftover-conflict-markers paths", "safeRepoEntry, then openedFile for the one read"],
  ["/api/git-untrack-paths paths", UNTRACK_PATHS],
  ["/api/git-combined-diff paths", "combinedValidatePaths: safeRepoPath keeps each in the repository"],
  ["/api/git-file-diff fromPath", HISTORICAL],
  ["/api/git-file-diff toPath", HISTORICAL],
  ["/api/task-changes oldPath", OLD_PATH],
  ["/api/task-file-diff oldPath", OLD_PATH],
  ["/api/git-create-branch checkout", "a yes or no, not a folder"],
  ["/api/list-repo-dir dir", "relative: devListRepoDir keeps it in cwd"],
  ["/api/tasks-sync listed", LISTED],
  ["/api/task-rename listed", LISTED_ELSEWHERE],
  ["/api/task-archive listed", LISTED_ELSEWHERE],
  ["/api/task-restore listed", LISTED_ELSEWHERE],
  ["/api/task-forget listed", LISTED_ELSEWHERE],
  ["/api/task-dismiss-pr listed", LISTED_ELSEWHERE],
  ["/api/worktree-agent-lock listed", LISTED_ELSEWHERE],
  ["/api/worktree-create confirmedDir", CONFIRMED],
  ["/api/worktree-create pathFromSettings", "a yes or no, not a folder"],
  ["/api/snapshot-restore-as-worktree confirmedDir", CONFIRMED],
  ["/api/snapshot-prune maxTurnsPerWorktree", "a number of turns, not a folder"],
  ["/api/snapshot-capture-turn worktree", "only a label in the snapshot's metadata; the capture runs in cwd"],
  ["/api/git-worktree-prune paths", "entriesAt: compared with the places registered in the worktrees/ of cwd, whose entry alone is deleted"],
  ["/api/git-worktree-repair paths", "isWorktreeOf, in the route: the .git file of each leads into this repository's worktrees/"],
  ["/api/gh-create-issue input.repo", ISSUE_TARGET],
  ["/api/gh-list-labels repo", ISSUE_TARGET],
  ["/api/gh-list-milestones repo", ISSUE_TARGET],
  ["/api/gh-list-assignees repo", ISSUE_TARGET],
  ["/api/gh-issue-templates repo", ISSUE_TARGET],
  ["/api/gh-reviewer-candidates repo", "an owner/repo on the forge: the route takes only origin or its parent"],
  ["/api/gh-pr-file-history paths", FILES],
  ["/api/gh-pr-hotspots paths", FILES],
]);

/** The routes an `EventSource` reads: it sees no status, so they answer in events. */
export const STREAM_ROUTES = new Set([
  "/api/agent-hook-events",
  "/api/git-clone-stream",
  "/api/git-fetch-stream",
  "/api/terminal-attach",
  "/api/terminal-open",
  "/api/watch-repo",
  "/api/worktree-run-hook",
]);

/**
 * The gate, `async (req, res, url) => boolean`: true when it answered, and
 * the route must not run. Otherwise `cwd` is now the canonical folder, in
 * `url` and in what `readBody(req)` gives, and `req.givenCwd` the page's own
 * spelling, for a route that gives it back.
 *
 * `readBody` must give the same object each time. `json` and `sseHeaders`
 * are the dev-server's `jsonResponse` and `devSseHeaders`. `beginOwnWrite` and
 * `writesCommits` (`dev-guard-moves.mjs`) tell GitWand's commits from an
 * agent's, as `RepoDir` does in Rust.
 */
export function createRepoGate({ registry, readBody, json, sseHeaders, beginOwnWrite, writesCommits }) {
  const hasBody = (req) => "transfer-encoding" in req.headers || Number(req.headers["content-length"]) > 0;

  return async function repoGate(req, res, url) {
    const refuse = (error) => {
      if (STREAM_ROUTES.has(url.pathname)) {
        res.writeHead(200, sseHeaders(req));
        res.end(`data: ${JSON.stringify({ error })}\n\n`);
      } else {
        json(req, res, { error }, 400);
      }
      return true;
    };

    let body = null;
    if (hasBody(req)) {
      try { body = await readBody(req); } catch { return refuse("Invalid JSON body"); }
    }
    try {
      const inQuery = url.searchParams.get("cwd");
      if (inQuery !== null) {
        url.searchParams.set("cwd", registry.requireOpened(inQuery).path);
        req.givenCwd = inQuery;
      }
      // Absent, the route says so itself.
      const inBody = body?.cwd ?? null;
      if (inBody !== null) {
        body.cwd = registry.requireOpened(inBody).path;
        req.givenCwd = inBody;
        if (writesCommits?.(url.pathname, body)) res.once("close", beginOwnWrite());
      }
    } catch (e) {
      return refuse(e.message);
    }
    return false;
  };
}
