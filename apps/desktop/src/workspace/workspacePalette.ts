/**
 * The command palette of the workspace (v3's `SearchPalette`, actions only):
 * which actions it lists, how a chosen one is routed, and its shortcut.
 * Pure: `WorkspaceBody.vue` gives the labels and the functions the rail, the
 * mode bar and the sidebar buttons already call.
 */
import type { PaletteAction } from "../components/header/SearchPalette.vue";
import type { ToolIconName } from "../components/icons/toolIcons";
import {
  RAIL_ACTIONS, RAIL_ICON, RAIL_VIEW_ICON, visibleRailActions, type RailAction, type RailState, type RailView,
} from "./toolRail";
import { HELP_TOPICS, isHelpTopicId, type HelpTopicId } from "./helpTopics";
import type { TaskMode } from "./useTaskMode";

/** The views the palette toggles: Help has one entry per topic instead of a toggle (D5). */
export type PaletteView = Exclude<RailView, "help">;
export const PALETTE_VIEWS = ["tree", "pr", "restore", "guardrails"] as const satisfies readonly PaletteView[];

export type WsPaletteId = `view:${PaletteView}` | `help:${HelpTopicId}` | `rail:${RailAction}` | "mode:session" | "mode:files" | "mode:integration"
  | "agent:interrupt" | "agent:stop"
  | "terminal:right" | "terminal:down" | "terminal:join"
  | "home" | "new-task" | "open-repo" | "settings" | "back-to-classic" | "toggle-theme";

const MODES: readonly TaskMode[] = ["session", "files", "integration"];

const OTHER: readonly { id: WsPaletteId; icon: ToolIconName }[] = [
  { id: "new-task", icon: "new-task" },
  { id: "open-repo", icon: "folder" },
  { id: "settings", icon: "settings" },
  { id: "back-to-classic", icon: "back" },
  { id: "toggle-theme", icon: "theme" },
];

/**
 * Home first (only with a repository, `hasRepo`: without one there is no
 * home to show), then the rail's views, then its actions (both only when they can run,
 * "issue" only when available),
 * then the modes (only with a task), then what acts on its agents (each only
 * when there is one to act on), then the rest. New task needs a
 * repository to create it in (`hasRepo`): a row that does nothing is not
 * shown. The new issue row shows its chord (`issueHint`), as v3's does.
 */
export function workspacePaletteActions(ctx: {
  rail: RailState;
  hasTask: boolean;
  hasRepo: boolean;
  issueHint?: string;
  /** The selected task's agents that can be interrupted, and stopped, now. */
  agents?: { interrupt: number; stop: number };
  /** The task's terminals on screen, and whether they are split; null when none show. */
  panes?: { split: boolean } | null;
  label(id: WsPaletteId): string;
}): PaletteAction[] {
  const out: PaletteAction[] = [];
  const add = (id: WsPaletteId, icon: ToolIconName) => {
    const hint = id === "rail:issue" ? ctx.issueHint : undefined;
    out.push(hint ? { id, label: ctx.label(id), hint, icon } : { id, label: ctx.label(id), icon });
  };
  if (ctx.hasRepo) add("home", "home");
  if (ctx.hasTask && ctx.rail.disabledReason === null) {
    for (const v of PALETTE_VIEWS) add(`view:${v}`, RAIL_VIEW_ICON[v]);
    for (const a of visibleRailActions(ctx.rail)) add(`rail:${a}`, RAIL_ICON[a]);
  }
  if (ctx.hasTask) for (const m of MODES) add(`mode:${m}`, m);
  if (ctx.hasTask && ctx.agents?.interrupt) add("agent:interrupt", "interrupt");
  if (ctx.hasTask && ctx.agents?.stop) add("agent:stop", "stop");
  if (ctx.hasTask && ctx.panes) {
    add("terminal:right", "split-right");
    add("terminal:down", "split-down");
    if (ctx.panes.split) add("terminal:join", "session");
  }
  for (const o of OTHER) {
    if (o.id === "new-task" && !ctx.hasRepo) continue;
    add(o.id, o.icon);
  }
  if (ctx.hasTask) for (const t of HELP_TOPICS) add(`help:${t.id}`, "help");
  return out;
}

/** Where a chosen palette row goes: the functions its buttons call. */
export interface WsPaletteTargets {
  rail(action: RailAction): void;
  /** Shows or hides the Git Tree pane beside the task. */
  toggleTree(): void;
  /** Shows or hides the task's pull request beside it. */
  togglePr(): void;
  /** Shows or hides the task's restore points beside it. */
  toggleRestore(): void;
  /** Shows or hides the task's guardrails beside it. */
  toggleGuardrails(): void;
  mode(mode: TaskMode): void;
  /** Ends the turn of the selected task's working agents. */
  interruptAgents(): void;
  /** Stops the selected task's agents. */
  stopAgents(): void;
  /** Opens a shell in a new pane beside the active terminal. */
  splitTerminal(dir: "row" | "col"): void;
  /** Puts the task's terminal tabs back in one pane. */
  joinTerminals(): void;
  home(): void;
  newTask(): void;
  openRepo(): void;
  settings(): void;
  backToClassic(): void;
  toggleTheme(): void;
  /** Opens that help topic (never toggles, D6). */
  help(topic: HelpTopicId): void;
}

/** Routes a palette id (`runAction`) to its target; an unknown id does nothing. */
export function routeWorkspacePaletteAction(id: string, t: WsPaletteTargets): void {
  if (id.startsWith("rail:")) {
    const a = id.slice(5) as RailAction;
    if (RAIL_ACTIONS.includes(a)) t.rail(a);
    return;
  }
  if (id.startsWith("help:")) {
    const topic = id.slice(5);
    if (isHelpTopicId(topic)) t.help(topic);
    return;
  }
  if (id.startsWith("mode:")) {
    const m = id.slice(5) as TaskMode;
    if (MODES.includes(m)) t.mode(m);
    return;
  }
  switch (id) {
    case "view:tree": t.toggleTree(); break;
    case "view:pr": t.togglePr(); break;
    case "view:restore": t.toggleRestore(); break;
    case "view:guardrails": t.toggleGuardrails(); break;
    case "agent:interrupt": t.interruptAgents(); break;
    case "agent:stop": t.stopAgents(); break;
    case "terminal:right": t.splitTerminal("row"); break;
    case "terminal:down": t.splitTerminal("col"); break;
    case "terminal:join": t.joinTerminals(); break;
    case "home": t.home(); break;
    case "new-task": t.newTask(); break;
    case "open-repo": t.openRepo(); break;
    case "settings": t.settings(); break;
    case "back-to-classic": t.backToClassic(); break;
    case "toggle-theme": t.toggleTheme(); break;
  }
}

/** The palette shortcut as shown to the user (as v3's SearchTrigger shows it). */
export function paletteShortcutLabel(mac: boolean): string {
  return mac ? "⌘K" : "Ctrl+K";
}

/** The same chord for `aria-keyshortcuts`. */
export function paletteAriaShortcut(mac: boolean): string {
  return mac ? "Meta+K" : "Control+K";
}

type PaletteKeyLike = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/**
 * The palette chord: Cmd+K on macOS, always (the terminal binds nothing to
 * it); Ctrl+K elsewhere, only outside a terminal (there it is the shell's
 * kill-line, and agent CLIs use it).
 */
export function resolvePaletteShortcut(e: PaletteKeyLike, isMac: boolean, terminalFocused: boolean): boolean {
  if (e.key !== "k" && e.key !== "K") return false;
  if (e.altKey || e.shiftKey) return false;
  if (isMac) return e.metaKey && !e.ctrlKey;
  return e.ctrlKey && !e.metaKey && !terminalFocused;
}
