/**
 * Strings of the workspace preview (GitWand 4), English. Flat keys.
 *
 * Not in `../en.ts`: that file is in the main chunk, and these strings are
 * only shown by code that is itself lazy. Read them through `tw()` from
 * `utils/workspaceStrings.ts`, which loads the other languages on demand.
 * Each other language is typed `Record<WorkspaceKey, string>`: a key added
 * here does not compile until every dictionary has it.
 */
const en = {
  title: "Workspace",
  "preview.title": "Preview",
  "preview.workspace": "Start in the workspace",
  "preview.workspaceHint": "The task sidebar and Session mode of GitWand 4. Changing this reloads the window.",
  "preview.sessionsWarningOne": "1 terminal session will be closed.",
  "preview.sessionsWarningOther": "{0} terminal sessions will be closed.",
  "preview.reload": "Close them and reload",
  "task.listEmpty": "No worktree listed",
} as const;

export type WorkspaceKey = keyof typeof en;

export default en;
