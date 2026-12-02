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
  "preview.title": "Preview",
  "preview.workspace": "Start in the workspace",
  "preview.workspaceHint": "The task sidebar and Session mode of GitWand 4. Changing this reloads the window.",
  "preview.sessionsWarningOne": "1 terminal session will be closed.",
  "preview.sessionsWarningOther": "{0} terminal sessions will be closed.",
  "preview.reload": "Close sessions and reload",
  "task.listEmpty": "No worktree listed",
  tasks: "Tasks",
  modes: "Modes",
  modeSession: "Session",
  closeRepo: "Close repository",
  closeRepoConfirm: "Close {0}?",
  openRepo: "Open repository",
  settings: "Settings",
  backToClassic: "Back to the classic interface",
  backToClassicConfirm: "Go back to the classic interface?",
  launcherTitle: "Nothing is running in this task",
  launcherHint: "Sessions start in {0}",
  launchShell: "Start a shell",
  liveOne: "1 live session",
  liveOther: "{0} live sessions",
  unread: "New output",
  resizeSidebar: "Resize the sidebar",
  crashed: "The workspace preview could not start.",
  closeRepoNamed: "Close {0}",
  newTaskIn: "New task in {0}",
  loadingTasks: "Listing worktrees…",
  newTaskName: "Task name",
  newTaskCreate: "Create task",
  newTaskCreating: "Creating…",
  newTaskUnlisted: "Task created at {0}, but it is not listed yet.",
  tooManyRepos: "{0} repositories are open. Close one before opening another.",
  "status.working": "Working",
  "status.blocked": "Needs an answer",
  "status.yourTurn": "Your turn",
  "status.exited": "Exited",
  "status.sep": ", ",
  "status.since": "since {0}",
  "status.fromHooks": "from Claude Code hooks",
  "status.fromTitle": "from the terminal title",
  "status.fromProcess": "the process ended",
  "row.needsAnswer": "needs an answer",
  "row.yourTurn": "your turn",
  "row.waitedMinutes": "{0} min",
  waitingFirst: "Waiting first",
  "notify.blocked": "{0} — Claude Code needs an answer",
  "notify.yourTurn": "{0} — Claude Code finished",
  "notify.blockedBody": "It is waiting for you in its terminal.",
  "notify.yourTurnBody": "It finished its turn and is waiting for you.",
  "hooks.banner": "Track the Claude Code sessions you start by hand here: GitWand adds its hooks to your Claude Code settings. They do nothing outside GitWand's terminals.",
  "hooks.install": "Install",
  "hooks.notNow": "Not now",
  "hooks.never": "Never",
  "hooks.disclosure": "What will be added",
  "hooks.setting": "Track Claude Code sessions started by hand",
  "hooks.installed": "Installed",
  "hooks.outdated": "Installed, to update",
  "hooks.absent": "Not installed",
  "hooks.unreadable": "Your Claude Code settings file could not be read; GitWand left it unchanged.",
  "hooks.remove": "Remove",
} as const;

export type WorkspaceKey = keyof typeof en;

export default en;
