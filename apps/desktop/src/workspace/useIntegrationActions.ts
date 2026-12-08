// useIntegrationActions.ts — what the Integration mode's buttons do (v4, second slice):
// push, open the PR, mark it ready, merge it.
//
// Each action re-reads what it depends on right before acting (the remote's tip after a
// fetch, the open PR, the PR's state and head), so an agent that pushed or opened a PR
// meanwhile is never overwritten or duplicated, and a merge never lands commits the user
// did not see (pinned to the head the mode showed). Refusals (agent working, operation in
// progress, detached HEAD) and merge blocks are the caller's, decided before calling.

import { ref, type Ref } from "vue";
import { getGitStatus, gitFetch, gitPush, type GitStatus } from "../utils/backend";
import { gitAheadBehind } from "../utils/backend-integration";
import { ghBranchPr, ghCreatePr, ghForkInfo, ghMergePr, ghPrDetail, ghPrReady } from "../utils/backend-pr";
import { needsUpstream, pushStanding } from "./pushStanding";

export type MergeMethod = "merge" | "squash" | "rebase";

export interface IntegrationActionDeps {
  readStatus(cwd: string): Promise<GitStatus>;
  /** The remote of the branch's upstream (`branch.<b>.remote`), null for none or ".". */
  upstreamRemote(cwd: string, branch: string): Promise<string | null>;
  fetch(cwd: string, remote: string): Promise<{ success: boolean; message: string }>;
  push(cwd: string, setUpstream: boolean): Promise<{ success: boolean; message: string }>;
  branchPr: typeof ghBranchPr;
  detail: typeof ghPrDetail;
  /** The fork's parent (`owner/repo`) when `repoPath`'s origin is a fork, else "". */
  forkParent(repoPath: string): Promise<string>;
  /** `baseRepo`: the repository the PR opens in ("" for origin). */
  createPr(
    cwd: string,
    title: string,
    body: string,
    base: string,
    draft: boolean,
    baseRepo: string,
  ): Promise<{ number: number; url: string }>;
  ready(cwd: string, number: number): Promise<void>;
  /** Pinned to `matchHeadSha`, keeping the head branch (the task's worktree has it). */
  merge(cwd: string, number: number, method: MergeMethod, matchHeadSha: string): Promise<void>;
}

export type ActionOutcome =
  | { kind: "done" }
  | { kind: "stopped"; reason: "diverged" | "up-to-date" | "pr-exists" | "head-moved" | "state-changed" }
  | { kind: "failed"; message: string };

export type ActionKind = "push" | "create" | "ready" | "merge";

export interface CreatePrInput {
  title: string;
  body: string;
  base: string;
  draft: boolean;
  /** The task's branch, whose open PR is looked up again before creating. */
  branch: string;
}

export interface MergeInput {
  number: number;
  /** The PR head the mode showed: the merge is refused unless it is still the head. */
  shownHead: string;
  method: MergeMethod;
}

const CLOSED = "closed";
const CLOSED_OUTCOME: ActionOutcome = { kind: "failed", message: CLOSED };

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * One action at a time: a call while one runs returns `failed / busy` and does nothing.
 * `taskPath` is the task's worktree (git, and `gh pr create`, which needs the branch);
 * `repoPath` is the repository for the forge reads and the merge.
 *
 * After `dispose()` no further step of an action in flight runs (no push, create or
 * merge), and every call settles to `failed / closed`, which callers ignore.
 */
export function createIntegrationActions(
  taskPath: () => string,
  repoPath: () => string,
  deps: IntegrationActionDeps,
): {
  busy: Ref<ActionKind | null>;
  push(): Promise<ActionOutcome>;
  createPr(i: CreatePrInput): Promise<ActionOutcome>;
  ready(number: number): Promise<ActionOutcome>;
  merge(i: MergeInput): Promise<ActionOutcome>;
  dispose(): void;
} {
  const busy = ref<ActionKind | null>(null);
  let closed = false;

  /** Every dep goes through here: once disposed, no further step reaches git or the forge. */
  function live(): void {
    if (closed) throw new Error(CLOSED);
  }
  const d: IntegrationActionDeps = {
    readStatus: (cwd) => (live(), deps.readStatus(cwd)),
    upstreamRemote: (cwd, b) => (live(), deps.upstreamRemote(cwd, b)),
    fetch: (cwd, r) => (live(), deps.fetch(cwd, r)),
    push: (cwd, up) => (live(), deps.push(cwd, up)),
    branchPr: (cwd, b, s) => (live(), deps.branchPr(cwd, b, s)),
    detail: (cwd, n) => (live(), deps.detail(cwd, n)),
    forkParent: (cwd) => (live(), deps.forkParent(cwd)),
    createPr: (cwd, t, b, base, draft, repo) => (live(), deps.createPr(cwd, t, b, base, draft, repo)),
    ready: (cwd, n) => (live(), deps.ready(cwd, n)),
    merge: (cwd, n, m, sha) => (live(), deps.merge(cwd, n, m, sha)),
  };

  async function run(kind: ActionKind, body: () => Promise<ActionOutcome>): Promise<ActionOutcome> {
    if (closed) return CLOSED_OUTCOME;
    if (busy.value !== null) return { kind: "failed", message: "busy" };
    busy.value = kind;
    try {
      const out = await body();
      return closed ? CLOSED_OUTCOME : out;
    } catch (e) {
      return closed ? CLOSED_OUTCOME : { kind: "failed", message: message(e) };
    } finally {
      busy.value = null;
    }
  }

  /**
   * Fetch the remote the push is measured against, re-read, stop on behind / diverged
   * (or nothing to push), else push. That remote is the push remote's on a triangular
   * setup (only `aheadPush` counts there), else the upstream's; with no upstream but a
   * same-named remote branch, origin (where a publish pushes). An unpublished branch
   * fetches nothing.
   */
  function push(): Promise<ActionOutcome> {
    return run("push", async () => {
      const cwd = taskPath();
      let status = await d.readStatus(cwd);
      const remote = await fetchRemoteFor(cwd, status);
      if (remote) {
        const fetched = await d.fetch(cwd, remote);
        if (!fetched.success) {
          return { kind: "failed", message: fetched.message.trim() || `git fetch ${remote} failed` };
        }
        // What the fetch brought, not what was read before it.
        status = await d.readStatus(cwd);
      }
      const standing = pushStanding(status);
      if (standing.kind === "diverged" || standing.kind === "behind") return { kind: "stopped", reason: "diverged" };
      if (standing.kind === "up-to-date") return { kind: "stopped", reason: "up-to-date" };
      // A same-named remote branch with commits this task lacks: a push would be refused.
      if (standing.kind === "untracked" && status.behind > 0) return { kind: "stopped", reason: "diverged" };
      const pushed = await d.push(cwd, needsUpstream(standing));
      if (!pushed.success) return { kind: "failed", message: pushed.message.trim() || "git push failed" };
      return { kind: "done" };
    });
  }

  async function fetchRemoteFor(cwd: string, status: GitStatus): Promise<string | null> {
    // `@{push}` as a short name, `<remote>/<branch>` (a remote name with a `/` is not supported).
    if (status.pushRemote) return status.pushRemote.split("/")[0] || null;
    const upstream = await d.upstreamRemote(cwd, status.branch);
    if (upstream) return upstream;
    return status.remote === null && status.remoteBranchExists ? "origin" : null;
  }

  /**
   * Look for an open PR again (an agent may have opened one), then open it from the task's
   * worktree. On a fork it opens in the parent, as the classic panel's default (#313): the
   * standing and this re-check list the base repo (`gh_base_repo`, the parent), so a PR
   * opened in the fork would never be seen. A fork relationship that cannot be read opens
   * nothing (it could put the PR in the fork).
   */
  function createPr(i: CreatePrInput): Promise<ActionOutcome> {
    return run("create", async () => {
      const open = await d.branchPr(repoPath(), i.branch, "open");
      if (open) return { kind: "stopped", reason: "pr-exists" };
      const baseRepo = await d.forkParent(repoPath());
      await d.createPr(taskPath(), i.title, i.body, i.base, i.draft, baseRepo);
      return { kind: "done" };
    });
  }

  function ready(number: number): Promise<ActionOutcome> {
    return run("ready", async () => {
      await d.ready(repoPath(), number);
      return { kind: "done" };
    });
  }

  /** Re-read the PR: no longer open (or back to draft) or a new head stops; else merge pinned to the shown head. */
  function merge(i: MergeInput): Promise<ActionOutcome> {
    return run("merge", async () => {
      const cwd = repoPath();
      const pr = await d.detail(cwd, i.number);
      // `gh` says OPEN, the REST path open.
      if (pr.state.toLowerCase() !== "open" || pr.draft) return { kind: "stopped", reason: "state-changed" };
      if (pr.headSha !== i.shownHead) return { kind: "stopped", reason: "head-moved" };
      await d.merge(cwd, i.number, i.method, i.shownHead);
      return { kind: "done" };
    });
  }

  function dispose(): void {
    closed = true;
  }

  return { busy, push, createPr, ready, merge, dispose };
}

/** The backend wrappers: the PR targets as the classic panel's default (a fork's parent). */
export function backendIntegrationActionDeps(): IntegrationActionDeps {
  return {
    readStatus: (cwd) => getGitStatus(cwd),
    upstreamRemote: async (cwd, branch) => (await gitAheadBehind(cwd, branch)).remote,
    fetch: (cwd, remote) => gitFetch(cwd, undefined, remote),
    push: (cwd, setUpstream) => gitPush(cwd, setUpstream),
    branchPr: ghBranchPr,
    detail: ghPrDetail,
    forkParent: async (cwd) => {
      const info = await ghForkInfo(cwd);
      return info.isFork && info.parent ? info.parent : "";
    },
    createPr: (cwd, title, body, base, draft, baseRepo) => ghCreatePr(cwd, title, body, base, draft, [], baseRepo),
    ready: ghPrReady,
    merge: (cwd, number, method, matchHeadSha) => ghMergePr(cwd, number, method, { matchHeadSha, keepBranch: true }),
  };
}

export type IntegrationActions = ReturnType<typeof createIntegrationActions>;

export type MethodStorage = Pick<Storage, "getItem" | "setItem">;

const METHOD_KEY = "gitwand.integration.mergeMethod:";
const METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

function defaultStorage(): MethodStorage | null {
  return typeof localStorage === "undefined" ? null : localStorage;
}

/** The merge method last used in this repository; merge commit by default. */
export function rememberedMethod(repoPath: string, storage: MethodStorage | null = defaultStorage()): MergeMethod {
  let stored: string | null = null;
  try {
    stored = storage?.getItem(METHOD_KEY + repoPath) ?? null;
  } catch {
    /* storage unavailable: the default */
  }
  return (METHODS as readonly string[]).includes(stored ?? "") ? (stored as MergeMethod) : "merge";
}

export function rememberMethod(repoPath: string, m: MergeMethod, storage: MethodStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(METHOD_KEY + repoPath, m);
  } catch {
    /* storage full or unavailable: not remembered */
  }
}
