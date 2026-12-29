/**
 * The commit of one task, from Files mode: its draft message, staging,
 * discard and commit. It mirrors what the classic interface does
 * (`useGitRepo.commit`, App.vue `discardEntries`) for a task's own worktree
 * path, with the same gates run by `useCommitPipeline` upstream of `commit`.
 *
 * The draft lives at module level, keyed by the task's path: the panel is
 * mounted per task and re-mounted when the user comes back, and a half-written
 * message must survive both.
 */
import { computed, ref, type Ref } from "vue";
import { gitCommit, gitDiscard, gitStage, gitUnstage } from "../utils/backend";
import { commitIdentityFor } from "../composables/useIdentity";
import { useSettings } from "../composables/useSettings";
import type { RepoFileEntry } from "../composables/useGitRepo";
import { planDiscard, selectDiscardEntries, summarizeDiscard } from "../utils/discardPlan";
import { COMMIT_SIGNATURE, isTypedMessage } from "../utils/commitSignature";
import { countDrafts } from "../utils/unsavedWork";
import { tw, twCount } from "../utils/workspaceStrings";
import { samePath } from "./paths";
import type { TaskGroup } from "./useTasks";

export type CommitBlocker = "nothingStaged" | "noSummary" | "committing" | "conflicts" | null;

/** Summary, then description, then the trailer block, one blank line between each. */
export function buildCommitMessage(summary: string, description: string, trailers: string): string {
  const desc = description.trim();
  let message = desc ? `${summary.trim()}\n\n${desc}` : summary.trim();
  const trailerBlock = trailers.trim();
  if (trailerBlock) message += `\n\n${trailerBlock}`;
  return message;
}

/** Why the commit button is off, the most blocking reason first; null when ready. */
export function commitBlocker(s: {
  staged: number;
  conflicted: number;
  summary: string;
  committing: boolean;
}): CommitBlocker {
  if (s.conflicted > 0) return "conflicts";
  if (s.committing) return "committing";
  if (s.staged === 0) return "nothingStaged";
  if (!s.summary.trim()) return "noSummary";
  return null;
}

export interface TaskCommit {
  summary: Ref<string>;
  description: Ref<string>;
  committing: Ref<boolean>;
  stage(paths: string[]): Promise<void>;
  unstage(paths: string[]): Promise<void>;
  /** Confirms (askConfirm) then discards; false when cancelled or failed. */
  discard(entries: readonly RepoFileEntry[], sectionKey: "staged" | "changes", paths: string[]): Promise<boolean>;
  /** gitCommit with the draft + trailers; true on success (draft cleared, signature default restored). */
  commit(trailers: string): Promise<boolean>;
}

interface Draft {
  summary: Ref<string>;
  description: Ref<string>;
  // Shared with every instance on the path, so two panels cannot commit at once.
  committing: Ref<boolean>;
  /** The message as the AI wrote it. */
  generated: Ref<{ subject: string; body: string }>;
  /** Its worktree is no longer listed: not counted, and kept for when it comes back. */
  away: Ref<boolean>;
  /** Quitting no longer asks about it. */
  uncount: () => void;
}

const drafts = new Map<string, Draft>();

/** The worktree was removed through GitWand: there is nothing left to commit there. */
export function forgetTaskDraft(path: string): void {
  drafts.get(path)?.uncount();
  drafts.delete(path);
}

/** The repository that last listed each path. */
const listedBy = new Map<string, string>();

/**
 * Stops counting the drafts whose worktree left the list: its repository is open
 * and its list is good, without it. It may be on a disk that is unplugged, so
 * the text stays, and counts again once the worktree is listed. A closed or
 * refused repository, a list that failed or came back empty, a task only
 * archived tell nothing: the draft stays as it was.
 */
export function followListedTaskDrafts(groups: readonly TaskGroup[]): void {
  for (const g of groups) for (const t of g.tasks) listedBy.set(t.path, g.repoPath);
  for (const [path, draft] of drafts) {
    if (groups.some((g) => g.tasks.some((t) => samePath(t.path, path)))) {
      draft.away.value = false;
      continue;
    }
    const group = groups.find((g) => g.repoPath === listedBy.get(path));
    if (!group || group.blocked || !group.tasks.length || group.tasks.some((t) => t.error !== null)) continue;
    if (group.archived.some((a) => samePath(a.path, path) && !a.removed && !a.gone)) continue;
    draft.away.value = true;
  }
}

/** Test hook: forget every draft. */
export function resetTaskCommitDrafts(): void {
  for (const path of [...drafts.keys()]) forgetTaskDraft(path);
}

const { settings } = useSettings();

function descriptionDefault(): string {
  return settings.value.commitSignature === false ? "" : COMMIT_SIGNATURE;
}

function draftFor(path: string): Draft {
  let d = drafts.get(path);
  if (!d) {
    const summary = ref("");
    const description = ref(descriptionDefault());
    const generated = ref({ subject: "", body: "" });
    const away = ref(false);
    // For as long as the draft itself, whatever shows it.
    const uncount = countDrafts(() =>
      !away.value && isTypedMessage(summary.value, description.value, [...(settings.value.commitTemplates ?? []), generated.value]) ? 1 : 0,
    );
    d = { summary, description, committing: ref(false), generated, away, uncount };
    drafts.set(path, d);
  }
  return d;
}

/**
 * Fills the draft of `path` with a generated message. Keyed by path, not by
 * the panel's current task: an AI answer lands on the task it was asked for.
 */
export function setTaskDraftMessage(path: string, summary: string, description: string): void {
  const d = draftFor(path);
  d.generated.value = { subject: summary, body: description };
  d.summary.value = summary;
  d.description.value = description;
}

/** How many paths a discard confirmation lists before "and N more". */
const DISCARD_NAMES_SHOWN = 5;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function useTaskCommit(
  taskPath: Ref<string>,
  deps: {
    refresh: () => void | Promise<void>;
    confirm: (o: { title: string; message: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;
    onError: (msg: string) => void;
  },
): TaskCommit {
  // Follows the task: the draft and the git calls (which read taskPath live)
  // always target the same task.
  const summary = computed({
    get: () => draftFor(taskPath.value).summary.value,
    set: (v: string) => void (draftFor(taskPath.value).summary.value = v),
  });
  const description = computed({
    get: () => draftFor(taskPath.value).description.value,
    set: (v: string) => void (draftFor(taskPath.value).description.value = v),
  });
  const committing = computed({
    get: () => draftFor(taskPath.value).committing.value,
    set: (v: boolean) => void (draftFor(taskPath.value).committing.value = v),
  });

  async function refreshQuietly(): Promise<void> {
    try {
      await deps.refresh();
    } catch (err) {
      deps.onError(message(err));
    }
  }

  async function stageOrUnstage(op: typeof gitStage, paths: string[]): Promise<void> {
    if (!paths.length) return;
    try {
      await op(taskPath.value, paths);
    } catch (err) {
      deps.onError(message(err));
    } finally {
      await refreshQuietly();
    }
  }

  async function discard(
    entries: readonly RepoFileEntry[],
    sectionKey: "staged" | "changes",
    paths: string[],
  ): Promise<boolean> {
    const targets = selectDiscardEntries(entries, sectionKey, paths);
    const summary = summarizeDiscard(entries, sectionKey, paths);
    if (!summary || !targets.length) return false;
    const plan = planDiscard(targets);
    let text = twCount(summary.fileCount, "filesCommitDiscardMsgOne", "filesCommitDiscardMsgOther");
    // Name what goes (the first few), and say which files leave the disk for good.
    const names = [...new Set(targets.map((e) => e.path))];
    const shown = names.slice(0, DISCARD_NAMES_SHOWN).join(", ");
    text +=
      names.length > DISCARD_NAMES_SHOWN
        ? ` ${tw("filesCommitDiscardListMore", shown, names.length - DISCARD_NAMES_SHOWN)}`
        : ` ${tw("filesCommitDiscardList", shown)}`;
    if (plan.clean.length > 0) {
      text += ` ${twCount(plan.clean.length, "filesCommitDiscardDeletesOne", "filesCommitDiscardDeletesOther")}`;
    }
    // Discarding a staged entry restores the file from HEAD: its unstaged edits go too.
    if (summary.alsoUnstagedCount > 0) {
      text += ` ${tw("filesCommitDiscardAlsoUnstaged", summary.alsoUnstagedCount)}`;
    }
    const ok = await deps.confirm({
      title: tw("filesCommitDiscardTitle"),
      message: text,
      confirmLabel: tw("filesCommitDiscardConfirm"),
      danger: true,
    });
    if (!ok) return false;

    const cwd = taskPath.value;
    // No undo toast here: the one the classic interface shows lives in App.vue's
    // tree, which the workspace shell does not mount, so the offer would never show.
    const snapshots = settings.value.snapshotsEnabled;
    let done = false;
    try {
      if (plan.unstage.length) await gitUnstage(cwd, plan.unstage);
      if (plan.checkout.length) await gitDiscard(cwd, plan.checkout, false, snapshots);
      if (plan.clean.length) await gitDiscard(cwd, plan.clean, true, snapshots);
      done = true;
    } catch (err) {
      deps.onError(message(err));
    } finally {
      // A discard can partly succeed: refresh whatever happened.
      await refreshQuietly();
    }
    return done;
  }

  async function commit(trailers: string): Promise<boolean> {
    // The draft of the task the commit was asked for, even if the path changes meanwhile.
    const cwd = taskPath.value;
    const draft = draftFor(cwd);
    if (draft.committing.value) return false;
    draft.committing.value = true;
    const sentSummary = draft.summary.value;
    const sentDescription = draft.description.value;
    try {
      const full = buildCommitMessage(sentSummary, sentDescription, trailers);
      await gitCommit(cwd, full, await commitIdentityFor(cwd));
    } catch (err) {
      // The draft stays: the user retries without retyping.
      deps.onError(message(err));
      draft.committing.value = false;
      return false;
    }
    // Text typed while the commit ran belongs to the next one: keep it.
    if (draft.summary.value === sentSummary) draft.summary.value = "";
    if (draft.description.value === sentDescription) draft.description.value = descriptionDefault();
    draft.committing.value = false;
    await refreshQuietly();
    return true;
  }

  return {
    summary,
    description,
    committing,
    stage: (paths) => stageOrUnstage(gitStage, paths),
    unstage: (paths) => stageOrUnstage(gitUnstage, paths),
    discard,
    commit,
  };
}
