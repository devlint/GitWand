// integrationRefusal.ts — why "Update from target" cannot run now (v4 Integration mode).
// Pure: the caller reads the facts (tabs, operation state, status) and passes them in.

import type { TerminalTab } from "../composables/useTerminalSessions";
import type { RepoOperationState, GitStatus } from "../utils/backend";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";

export type AgentState = "working" | "unknown" | null;

/** "working": a live tab whose status is working (the rule FilesMode's agentWorking uses);
 *  "unknown": else a live tab with an agent seen (agentSeen !== null) whose status is unknown; null otherwise.
 *  blocked / yourTurn / idle / exited, and plain shells, allow the update. */
export function agentStateOf(tabs: readonly Pick<TerminalTab, "alive" | "status" | "agentSeen">[]): AgentState {
  if (tabs.some((t) => t.alive && t.status === "working")) return "working";
  if (tabs.some((t) => t.alive && t.agentSeen !== null && t.status === "unknown")) return "unknown";
  return null;
}

export type OtherOperation = "rebase" | "cherry_pick" | "revert" | "bisect";

export function otherOperation(state: RepoOperationState["state"]): OtherOperation | null {
  switch (state) {
    case "rebase":
    case "rebase_interactive":
      return "rebase";
    case "cherry_pick":
    case "revert":
    case "bisect":
      return state;
    default:
      return null;
  }
}

/** Untracked files do not count: a merge leaves them alone. */
export function isDirty(s: Pick<GitStatus, "staged" | "unstaged" | "conflicted">): boolean {
  return s.staged.length > 0 || s.unstaged.length > 0 || s.conflicted.length > 0;
}

/**
 * HEAD is not on a branch: `git merge` would commit onto the detached HEAD. Both forms
 * a GitStatus carries: "HEAD" (libgit2's shorthand, the Rust fast path) and
 * "(detached)" (porcelain v2's `branch.head`, the CLI fallback and the dev-server).
 * git accepts a real branch named `(detached)`, and porcelain v2 prints it exactly like a
 * detached HEAD: such a branch is refused too. That fails closed (no merge), on purpose.
 */
export function isDetached(branch: string): boolean {
  return branch === "HEAD" || branch === "(detached)";
}

export type Refusal =
  | { kind: "operation"; op: OtherOperation }
  | { kind: "detached" }
  | { kind: "agent-working" }
  | { kind: "agent-unknown" }
  | { kind: "dirty" };

/** In this order: another operation, a detached HEAD, an agent working, an agent unknown (unless `anyway`), uncommitted changes. */
export function updateRefusal(i: {
  state: RepoOperationState["state"];
  detached: boolean;
  agent: AgentState;
  dirty: boolean;
  anyway: boolean;
}): Refusal | null {
  const op = otherOperation(i.state);
  if (op) return { kind: "operation", op };
  if (i.detached) return { kind: "detached" };
  if (i.agent === "working") return { kind: "agent-working" };
  if (i.agent === "unknown" && !i.anyway) return { kind: "agent-unknown" };
  if (i.dirty) return { kind: "dirty" };
  return null;
}

type PublishRefusalInput = {
  state: RepoOperationState["state"];
  detached: boolean;
  agent: AgentState;
  anyway: boolean;
};

/** Same order as `updateRefusal`, without uncommitted changes: a push sends commits only. */
export function pushRefusal(i: PublishRefusalInput): Refusal | null {
  return updateRefusal({ ...i, dirty: false });
}

/** Merging the PR changes the remote, not the working tree: the same rule as a push. */
export function mergeRefusal(i: PublishRefusalInput): Refusal | null {
  return updateRefusal({ ...i, dirty: false });
}

/**
 * The sentence a refusal shows. An agent working names the action through `agentKey`
 * (update, push, merge); an agent whose state is unknown is not said to be working (its
 * "… anyway" button names the action); the others say the same whatever was refused. Null: "".
 */
export function refusalSentence(r: Refusal | null, agentKey: WorkspaceKey): string {
  if (!r) return "";
  switch (r.kind) {
    case "agent-working":
      return tw(agentKey);
    case "agent-unknown":
      return tw("integration.agentUnknown");
    case "dirty":
      return tw("integration.dirty");
    case "detached":
      return tw("integration.detached");
    case "operation":
      return tw("integration.otherOp", tw(`integration.op.${r.op}`));
  }
}
