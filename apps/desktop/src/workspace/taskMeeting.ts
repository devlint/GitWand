/**
 * What a task will run into when its target is merged into it: which files conflict, and
 * which of them need a person. Computed on two commits, so work not committed is not seen.
 */
import type { InjectionKey } from "vue";
import { classifyPreviewFile, previewOptions } from "../utils/previewFiles";
import { engine, type CoreEngineFacade } from "../utils/coreEngine";
import { predictMerge, type MergePrediction } from "../utils/backend-merge-prediction";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";

export interface MeetingFile {
  path: string;
  /**
   * `text`: conflicting passages, counted. `whole`: a choice between two versions.
   * `unread`: in conflict, but the engine could not say more (too large, no passage found).
   */
  kind: "text" | "whole" | "unread";
  passages: number;
  /** Passages left to a person; 0: the engine settles the file. */
  toDecide: number;
}

export type Meeting =
  | { kind: "clean" }
  | {
      kind: "conflicts";
      files: MeetingFile[];
      /** Files left to a person. */
      toDecide: number;
      /** The confidence of each passage the engine settles. */
      autoScores: number[];
    }
  | { kind: "unavailable"; why: "git-too-old" | "merge-driver" }
  | { kind: "failed"; message: string };

/** A meeting, and the ref the task would meet. */
export interface TaskMeeting {
  ref: string;
  meeting: Meeting;
}

/** Asks for the meeting of a pair of commits, ahead of the background reads. */
export type AskMeeting = (path: string, pair: { ref: string; ours: string; theirs: string }) => Promise<Meeting>;
export const ASK_MEETING_KEY = Symbol.for("gitwand.askMeeting") as InjectionKey<AskMeeting>;

export interface MeetingDeps {
  predict(cwd: string, ours: string, theirs: string): Promise<MergePrediction>;
  engine(): Promise<Pick<CoreEngineFacade, "resolveAsync">>;
}
const DEFAULT_DEPS: MeetingDeps = { predict: predictMerge, engine };

/** Simulates merging `theirs` into `ours`, under the rules of `rc` (the `.gitwandrc` text). Never rejects. */
export async function readMeeting(
  cwd: string,
  ours: string,
  theirs: string,
  rc: string,
  deps: MeetingDeps = DEFAULT_DEPS,
): Promise<Meeting> {
  try {
    const { state, files: found } = await deps.predict(cwd, ours, theirs);
    if (state !== "ok") return { kind: "unavailable", why: state };
    if (found.length === 0) return { kind: "clean" };
    const core = await deps.engine();
    const options = await previewOptions(rc, "merge");
    const files: MeetingFile[] = [];
    const autoScores: number[] = [];
    const unread = (path: string): MeetingFile => ({ path, kind: "unread", passages: 0, toDecide: 1 });
    for (const { path, kind, content } of found) {
      if (kind !== "text") {
        files.push(kind === "whole" ? { path, kind, passages: 0, toDecide: 1 } : unread(path));
        continue;
      }
      try {
        const raw = { file_path: path, conflict_content: content, has_conflicts: true, is_add_delete: false };
        const r = await classifyPreviewFile(core, raw, options);
        // Git reports the file: without a passage it is not settled, it was not understood.
        if (r.totalConflicts === 0) files.push(unread(path));
        else files.push({ path, kind: "text", passages: r.totalConflicts, toDecide: r.totalConflicts - r.autoResolved });
        for (const h of r.hunks) if (h.autoResolved) autoScores.push(h.confidenceScore);
      } catch {
        files.push(unread(path));
      }
    }
    return { kind: "conflicts", files, toDecide: files.filter((f) => f.toDecide > 0).length, autoScores };
  } catch (err) {
    return { kind: "failed", message: err instanceof Error ? err.message : String(err) };
  }
}

/** Files a person will have to decide; 0 when there is none, or when it is not known. */
export function filesToDecide(m: TaskMeeting | null | undefined): number {
  return m?.meeting.kind === "conflicts" ? m.meeting.toDecide : 0;
}

/** Files named in a row's tooltip. */
const NAMED = 3;

/** A row's sentence about its meeting; empty when no file needs a person. */
export function meetingText(m: TaskMeeting | null | undefined): string {
  if (m?.meeting.kind !== "conflicts" || m.meeting.toDecide === 0) return "";
  return twJoin([tw("meeting.with", m.ref), ...filesText(m.meeting.files)]);
}

/** Tasks named in a row's tooltip. */
const TASKS_NAMED = 2;

/** A row's sentences about the tasks it will conflict with; none when no file needs a person. */
export function encountersText(e: { tasks: readonly { title: string; files: MeetingFile[]; toDecide: number }[] } | null | undefined): string[] {
  const met = (e?.tasks ?? []).filter((t) => t.toDecide > 0);
  const more = met.length - TASKS_NAMED;
  return [
    ...met.slice(0, TASKS_NAMED).map((t) => twJoin([tw("meeting.withTask", t.title), ...filesText(t.files)])),
    ...(more > 0 ? [twCount(more, "meeting.moreTasksOne", "meeting.moreTasksOther")] : []),
  ];
}

/** How many files need a person, how many do not, and the names of the first. */
function filesText(files: readonly MeetingFile[]): string[] {
  const toDecide = files.filter((f) => f.toDecide > 0).length;
  const settled = files.length - toDecide;
  const names = files.filter((f) => f.toDecide > 0).map((f) => f.path.slice(f.path.lastIndexOf("/") + 1));
  const more = names.length - NAMED;
  return [
    twCount(toDecide, "meeting.decideOne", "meeting.decideOther"),
    settled > 0 ? twCount(settled, "integration.predictAutoOne", "integration.predictAutoOther") : "",
    ...names.slice(0, NAMED),
    more > 0 ? tw("meeting.more", more) : "",
  ];
}

/** What one file of a meeting needs. */
export function meetingFileText(f: MeetingFile): string {
  if (f.kind === "whole") return tw("meeting.file.whole");
  if (f.kind === "unread") return tw("meeting.file.unread");
  if (f.toDecide === 0) return tw("meeting.file.settled");
  return twCount(f.toDecide, "meeting.file.decideOne", "meeting.file.decideOther");
}
