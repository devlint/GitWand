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

/**
 * The routes of the commands that still take any folder: `PENDING` in
 * `src-tauri/src/ipc_guard_tests.rs`. Only ever shortened.
 */
export const PENDING_ROUTES = new Set([
  // Local writes
  "/api/resolve-tree-conflict",
  "/api/git-stage",
  "/api/git-unstage",
  "/api/git-untrack-paths",
  "/api/git-stage-patch",
  "/api/git-unstage-patch",
  "/api/git-commit",
  "/api/git-amend-commit",
  "/api/git-split-commit",
  "/api/git-merge",
  "/api/git-operation-action",
  "/api/git-bisect-start",
  "/api/git-bisect-mark",
  "/api/git-bisect-reset",
  "/api/git-rebase-onto",
  "/api/stack-set-parent",
  "/api/stack-unset",
  "/api/stack-delete-merged-parent",
  "/api/git-restack",
  "/api/git-discard",
  "/api/git-create-branch",
  "/api/git-switch-branch",
  "/api/git-delete-branch",
  "/api/git-rename-branch",
  "/api/git-stash",
  "/api/git-stash-pop",
  "/api/git-cherry-pick",
  "/api/git-stash-apply",
  "/api/git-stash-drop",
  "/api/git-stash-clear",
  "/api/git-commit-submodule-changes",
  "/api/git-checkout-commit",
  "/api/git-reset-to-commit",
  "/api/git-revert-commit",
  "/api/git-create-tag",
  "/api/git-delete-tag",
  // Push, pull, fetch, submodules
  "/api/git-push",
  "/api/git-pull",
  "/api/git-fast-forward-to-upstream",
  "/api/git-fetch",
  "/api/git-push-branch",
  "/api/git-submodule-check-updates",
  "/api/git-submodule-init",
  "/api/git-submodule-update",
  "/api/git-submodule-update-one",
  "/api/git-submodule-add",
  // Forge writes and checkouts
  "/api/gh-create-pr",
  "/api/gh-create-issue",
  "/api/gh-merge-pr",
  "/api/gh-enable-auto-merge",
  "/api/gh-disable-auto-merge",
  "/api/gh-issue-comment",
  "/api/gh-issue-state",
  "/api/gh-pr-ready",
  "/api/gh-pr-set-base",
  "/api/gh-dismiss-review",
  "/api/gh-pr-comment",
  "/api/gh-request-reviewers",
  "/api/gl-enable-auto-merge",
  "/api/gl-disable-auto-merge",
  // Reads of a repository's contents
  "/api/conflicted-files",
  "/api/tree-conflicts",
  "/api/reconstruct-conflict",
  "/api/list-repo-tree",
  "/api/scan-secrets",
  "/api/git-status",
  "/api/git-tracked-ignored",
  "/api/git-repo-state",
  "/api/git-bisect-status",
  "/api/stack-status",
  "/api/stack-restack-plan",
  "/api/preview-restack",
  "/api/git-show",
  "/api/git-combined-diff",
  "/api/git-file-lineage",
  "/api/git-branches",
  "/api/read-gitwandrc",
  "/api/task-changes",
  "/api/task-file-diff",
  "/api/git-ahead-behind",
  "/api/worktree-hooks-trust",
  "/api/preview-merge",
  "/api/preview-rebase",
  "/api/preview-cherry-pick",
  "/api/git-stash-list",
  "/api/git-stash-show",
  "/api/detect-monorepo",
  "/api/git-remote-info",
  "/api/git-get-user",
  "/api/path-exists",
  "/api/agent-session-list",
  "/api/git-submodule-list",
  "/api/git-submodule-branches",
  "/api/git-file-log",
  "/api/git-file-log-pickaxe",
  "/api/git-file-log-range",
  "/api/git-file-diff",
  "/api/git-blame",
  "/api/git-list-tags",
  "/api/git-merge-base",
  "/api/git-shortlog",
  "/api/git-author-line-stats",
  "/api/git-branch-top-authors",
  "/api/pr-files",
  "/api/git-branch-merged",
  "/api/git-config-identity",
  "/api/read-commit-template",
  "/api/git-rev-count",
  "/api/git-refs-fingerprint",
  // Forge reads
  "/api/gh-list-prs",
  "/api/gh-pr-count",
  "/api/gh-pr-freshness",
  "/api/gh-reviewer-candidates",
  "/api/gh-issue-targets",
  "/api/gh-issue-available",
  "/api/gh-list-labels",
  "/api/gh-issue-templates",
  "/api/gh-list-milestones",
  "/api/gh-list-assignees",
  "/api/gh-pr-detail",
  "/api/gh-pr-diff",
  "/api/gh-pr-checks",
  "/api/gh-pr-comments",
  "/api/gh-pr-issue-comments",
  "/api/gh-issue-detail",
  "/api/gh-issue-comments",
  "/api/gh-pr-attachment-urls",
  "/api/gh-list-issues",
  "/api/gh-pr-reviews",
  "/api/gh-check-annotations",
  "/api/gh-job-log-tail",
  "/api/gh-branch-pr",
  "/api/gh-pr-review-threads",
  "/api/gl-list-issues",
  "/api/bb-list-issues",
  "/api/gitea-current-user",
  "/api/gitea-list-prs",
  "/api/gitea-pr-count",
  "/api/gitea-get-pr",
  "/api/gitea-pr-diff",
  "/api/gitea-pr-status",
  "/api/gitea-pr-comments",
  "/api/gitea-list-issues",
]);

const ROWS = "each row is checked by itself and refused in its own answer";
const REGISTRY = "the registry itself, where the page is the trust root";
const PICKED_PARENT = "a new folder in a parent picked before: cloneDestination";
const TASK = "requireOpened, in the route: taskPath is a worktree";
const WORKSPACE = "workspaceFileOf: an opened repository or workspace folder";

const CONFIRMED = "compared with the folder the worktree gets, never used as one";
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
  ["/api/workspace-status-all repos", ROWS],
  ["/api/workspace-fetch-all repos", ROWS],
  ["/api/workspace-pull-all repos", ROWS],
  ["/api/workspace-wip-all repos", ROWS],
  ["/api/workspace-prs-all repos", ROWS],
  ["/api/workspace-issues-all repos", ROWS],
  ["/api/repo-open path", REGISTRY],
  ["/api/repo-pick-parent path", REGISTRY],
  ["/api/repo-admit-listed paths", REGISTRY],
  ["/api/repo-admit-listed dir", REGISTRY],
  ["/api/repo-admission-check paths", REGISTRY],
  ["/api/repo-registry-forget path", REGISTRY],
  ["/api/git-clone dest", PICKED_PARENT],
  ["/api/git-clone-stream dest", PICKED_PARENT],
  ["/api/gh-fork parentDir", PICKED_PARENT],
  ["/api/run-start taskPath", TASK],
  ["/api/run-actions-list taskPath", TASK],
  ["/api/run-bots-list taskPath", TASK],
  ["/api/workspace-read path", WORKSPACE],
  ["/api/workspace-write path", WORKSPACE],
  ["/api/workspace-write workspace", "only written in the workspace file; its folders are not opened by it"],
  ["/api/list-dir path", "folder names only, for the picker that stands in for the native one"],
  // Beside a `cwd`.
  ["/api/list-repo-dir dir", "relative: devListRepoDir keeps it in cwd"],
  ["/api/worktree-create confirmedDir", CONFIRMED],
  ["/api/worktree-create pathFromSettings", "a yes or no, not a folder"],
  ["/api/snapshot-restore-as-worktree confirmedDir", CONFIRMED],
  ["/api/snapshot-prune maxTurnsPerWorktree", "a number of turns, not a folder"],
  ["/api/snapshot-capture-turn worktree", "only a label in the snapshot's metadata; the capture runs in cwd"],
  ["/api/git-worktree-repair paths", "isWorktreeOf, in the route: the .git file of each leads into this repository's worktrees/"],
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
 * are the dev-server's `jsonResponse` and `devSseHeaders`.
 */
export function createRepoGate({ registry, readBody, json, sseHeaders }) {
  const hasBody = (req) => "transfer-encoding" in req.headers || Number(req.headers["content-length"]) > 0;

  return async function repoGate(req, res, url) {
    if (PENDING_ROUTES.has(url.pathname)) return false;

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
      }
    } catch (e) {
      return refuse(e.message);
    }
    return false;
  };
}
