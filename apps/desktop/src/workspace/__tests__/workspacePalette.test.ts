import { describe, it, expect, vi } from "vitest";
import { paletteAriaShortcut, paletteShortcutLabel, resolvePaletteShortcut, routeWorkspacePaletteAction, workspacePaletteActions, type WsPaletteId } from "../workspacePalette";
import { RAIL_ICON, type RailState } from "../toolRail";
import { TOOL_ICONS } from "../../components/icons/toolIcons";

const label = (id: WsPaletteId) => `L:${id}`;
const ready: RailState = { disabledReason: null, issueAvailable: true, releaseNotesAvailable: true };

describe("workspacePaletteActions", () => {
  it("home is first when a repository is open", () => {
    const list = workspacePaletteActions({ rail: { ...ready, disabledReason: "no task" }, hasTask: false, hasRepo: true, label });
    expect(list[0]).toEqual({ id: "home", label: "L:home", icon: "home" });
    expect(workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, label })[0].id).toBe("home");
  });

  it("home is absent with no repository", () => {
    const list = workspacePaletteActions({ rail: { ...ready, disabledReason: "no task" }, hasTask: false, hasRepo: false, label });
    expect(list.some((a) => a.id === "home")).toBe(false);
  });

  it("view:tree listed after home with icon tree when a task is selected", () => {
    const list = workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, label });
    expect(list[1]).toEqual({ id: "view:tree", label: "L:view:tree", icon: "tree" });
  });

  it("view:pr listed third with icon pr when a task is selected", () => {
    const list = workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, label });
    expect(list[2]).toEqual({ id: "view:pr", label: "L:view:pr", icon: "pr" });
  });

  it("view:restore listed fourth with icon restore when a task is selected", () => {
    const list = workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, label });
    expect(list[3]).toEqual({ id: "view:restore", label: "L:view:restore", icon: "restore" });
  });

  it("routeWorkspacePaletteAction(\"view:restore\") calls toggleRestore", () => {
    const t = { rail: vi.fn(), toggleTree: vi.fn(), togglePr: vi.fn(), toggleRestore: vi.fn(), toggleGuardrails: vi.fn(), mode: vi.fn(), interruptAgents: vi.fn(), stopAgents: vi.fn(), splitTerminal: vi.fn(), joinTerminals: vi.fn(), newTask: vi.fn(), openRepo: vi.fn(), settings: vi.fn(), backToClassic: vi.fn(), toggleTheme: vi.fn(), help: vi.fn(), home: vi.fn() };
    routeWorkspacePaletteAction("view:restore", t);
    expect(t.toggleRestore).toHaveBeenCalledTimes(1);
    expect(t.togglePr).not.toHaveBeenCalled();
  });

  it("the agents' rows show only when there is one to act on, and are routed", () => {
    const ids = (agents?: { interrupt: number; stop: number }, hasTask = true) =>
      workspacePaletteActions({ rail: ready, hasTask, hasRepo: true, agents, label }).map((a) => a.id).filter((id) => id.startsWith("agent:"));
    expect(ids()).toEqual([]);
    expect(ids({ interrupt: 0, stop: 1 })).toEqual(["agent:stop"]);
    expect(ids({ interrupt: 1, stop: 1 })).toEqual(["agent:interrupt", "agent:stop"]);
    expect(ids({ interrupt: 1, stop: 1 }, false)).toEqual([]);
    const t = { rail: vi.fn(), toggleTree: vi.fn(), togglePr: vi.fn(), toggleRestore: vi.fn(), toggleGuardrails: vi.fn(), mode: vi.fn(), interruptAgents: vi.fn(), stopAgents: vi.fn(), splitTerminal: vi.fn(), joinTerminals: vi.fn(), newTask: vi.fn(), openRepo: vi.fn(), settings: vi.fn(), backToClassic: vi.fn(), toggleTheme: vi.fn(), help: vi.fn(), home: vi.fn() };
    routeWorkspacePaletteAction("agent:interrupt", t);
    routeWorkspacePaletteAction("agent:stop", t);
    expect(t.interruptAgents).toHaveBeenCalledTimes(1);
    expect(t.stopAgents).toHaveBeenCalledTimes(1);
  });

  it("the terminals' rows show only while they are on screen, joining only once split", () => {
    const ids = (panes: { split: boolean } | null) =>
      workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, panes, label }).map((a) => a.id).filter((id) => id.startsWith("terminal:"));
    expect(ids(null)).toEqual([]);
    expect(ids({ split: false })).toEqual(["terminal:right", "terminal:down"]);
    expect(ids({ split: true })).toEqual(["terminal:right", "terminal:down", "terminal:join"]);
  });

  it("view:tree absent without a task, or when the rail is disabled", () => {
    const none = workspacePaletteActions({ rail: { disabledReason: "no task", issueAvailable: false, releaseNotesAvailable: false }, hasTask: false, hasRepo: true, label });
    expect(none.some((a) => a.id === "view:tree")).toBe(false);
    const broken = workspacePaletteActions({ rail: { ...ready, disabledReason: "unreadable" }, hasTask: true, hasRepo: true, label });
    expect(broken.some((a) => a.id === "view:tree")).toBe(false);
  });

  it("rail actions next, with their icons", () => {
    const list = workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, label }).slice(5);
    expect(list.slice(0, 6).map((a) => a.id)).toEqual([
      "rail:stash", "rail:tags", "rail:worktrees", "rail:submodules", "rail:issue", "rail:release-notes",
    ]);
    expect(list[0]).toEqual({ id: "rail:stash", label: "L:rail:stash", icon: RAIL_ICON.stash });
    expect(list.find((a) => a.id === "rail:tags")?.icon).toBe("tag");
    expect(list.slice(6).map((a) => a.id)).toEqual([
      "mode:session", "mode:files", "mode:integration",
      "new-task", "open-repo", "settings", "back-to-classic", "toggle-theme",
      "help:welcome", "help:background-runs", "help:actions", "help:bots", "help:guardrails",
    ]);
  });

  it("help entries last, one per topic, with the help icon", () => {
    const list = workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, label });
    expect(list.slice(-5).map((a) => a.id)).toEqual(["help:welcome", "help:background-runs", "help:actions", "help:bots", "help:guardrails"]);
    for (const a of list.slice(-3)) expect(a).toEqual({ id: a.id, label: `L:${a.id}`, icon: "help" });
  });

  it("help entries listed on an unreadable task, absent without a task", () => {
    const broken = workspacePaletteActions({ rail: { ...ready, disabledReason: "unreadable" }, hasTask: true, hasRepo: true, label });
    expect(broken.filter((a) => a.id.startsWith("help:"))).toHaveLength(5);
    const none = workspacePaletteActions({ rail: { ...ready, disabledReason: "no task" }, hasTask: false, hasRepo: true, label });
    expect(none.some((a) => a.id.startsWith("help:"))).toBe(false);
  });

  it("no view:help entry, ever", () => {
    for (const ctx of [
      { rail: ready, hasTask: true },
      { rail: { ...ready, disabledReason: "unreadable" }, hasTask: true },
      { rail: { ...ready, disabledReason: "no task" }, hasTask: false },
    ]) {
      const list = workspacePaletteActions({ ...ctx, hasRepo: true, label });
      expect(list.some((a) => a.id === "view:help")).toBe(false);
    }
  });

  it("no rail or mode entries without a task", () => {
    const list = workspacePaletteActions({ rail: { disabledReason: "no task", issueAvailable: false, releaseNotesAvailable: false }, hasTask: false, hasRepo: true, label });
    expect(list.map((a) => a.id)).toEqual(["home", "new-task", "open-repo", "settings", "back-to-classic", "toggle-theme"]);
  });

  it("keeps the modes but not the rail when the task's worktree cannot be read", () => {
    const list = workspacePaletteActions({ rail: { disabledReason: "unreadable", issueAvailable: true, releaseNotesAvailable: true }, hasTask: true, hasRepo: true, label });
    expect(list.some((a) => a.id.startsWith("rail:"))).toBe(false);
    expect(list.filter((a) => a.id.startsWith("mode:"))).toHaveLength(3);
  });

  it("issue left out when unavailable", () => {
    const list = workspacePaletteActions({ rail: { ...ready, issueAvailable: false }, hasTask: true, hasRepo: true, label });
    expect(list.some((a) => a.id === "rail:issue")).toBe(false);
    expect(list.filter((a) => a.id.startsWith("rail:"))).toHaveLength(5);
  });

  it("the new issue row shows its chord, the others no hint", () => {
    const list = workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, issueHint: "⌘⇧I", label });
    expect(list.find((a) => a.id === "rail:issue")?.hint).toBe("⌘⇧I");
    expect(list.filter((a) => a.hint !== undefined).map((a) => a.id)).toEqual(["rail:issue"]);
  });

  it("release notes left out without an AI provider", () => {
    const list = workspacePaletteActions({ rail: { ...ready, releaseNotesAvailable: false }, hasTask: true, hasRepo: true, label });
    expect(list.some((a) => a.id === "rail:release-notes")).toBe(false);
    expect(list.filter((a) => a.id.startsWith("rail:"))).toHaveLength(5);
  });

  it("new task left out with no repository to create it in", () => {
    const list = workspacePaletteActions({ rail: { disabledReason: "no task", issueAvailable: false, releaseNotesAvailable: false }, hasTask: false, hasRepo: false, label });
    expect(list.some((a) => a.id === "new-task")).toBe(false);
    expect(list.some((a) => a.id === "open-repo")).toBe(true);
  });

  it("every entry has an icon", () => {
    const list = workspacePaletteActions({ rail: ready, hasTask: true, hasRepo: true, label });
    expect(list).toHaveLength(24);
    for (const a of list) {
      expect(a.icon, a.id).toBeDefined();
      expect(TOOL_ICONS[a.icon!], a.id).toBeDefined();
      expect(a.label).toBe(`L:${a.id}`);
    }
  });
});

describe("routeWorkspacePaletteAction", () => {
  it("view:guardrails shows or hides the guardrails", () => {
    const t = targets();
    routeWorkspacePaletteAction("view:guardrails", t);
    expect(t.toggleGuardrails).toHaveBeenCalledTimes(1);
  });

  const targets = () => ({
    rail: vi.fn(), toggleTree: vi.fn(), togglePr: vi.fn(), toggleRestore: vi.fn(), toggleGuardrails: vi.fn(), mode: vi.fn(), interruptAgents: vi.fn(), stopAgents: vi.fn(), splitTerminal: vi.fn(), joinTerminals: vi.fn(), newTask: vi.fn(), openRepo: vi.fn(),
    settings: vi.fn(), backToClassic: vi.fn(), toggleTheme: vi.fn(), help: vi.fn(), home: vi.fn(),
  });

  it("routes each id to the same function as its button", () => {
    const t = targets();
    routeWorkspacePaletteAction("rail:release-notes", t);
    expect(t.rail).toHaveBeenCalledWith("release-notes");
    routeWorkspacePaletteAction("mode:files", t);
    expect(t.mode).toHaveBeenCalledWith("files");
    for (const [id, fn] of [
      ["new-task", t.newTask], ["open-repo", t.openRepo], ["settings", t.settings],
      ["back-to-classic", t.backToClassic], ["toggle-theme", t.toggleTheme],
    ] as const) {
      routeWorkspacePaletteAction(id, t);
      expect(fn, id).toHaveBeenCalledTimes(1);
    }
  });

  it("routeWorkspacePaletteAction(\"view:tree\") calls the toggle", () => {
    const t = targets();
    routeWorkspacePaletteAction("view:tree", t);
    expect(t.toggleTree).toHaveBeenCalledTimes(1);
    for (const [k, fn] of Object.entries(t)) if (k !== "toggleTree") expect(fn, k).not.toHaveBeenCalled();
  });

  it("routeWorkspacePaletteAction(\"view:pr\") calls togglePr and nothing else", () => {
    const t = targets();
    routeWorkspacePaletteAction("view:pr", t);
    expect(t.togglePr).toHaveBeenCalledTimes(1);
    for (const [k, fn] of Object.entries(t)) if (k !== "togglePr") expect(fn, k).not.toHaveBeenCalled();
  });

  it("help:<topic> calls help with the topic and nothing else; an unknown topic does nothing", () => {
    const t = targets();
    routeWorkspacePaletteAction("help:actions", t);
    expect(t.help).toHaveBeenCalledWith("actions");
    for (const [k, fn] of Object.entries(t)) if (k !== "help") expect(fn, k).not.toHaveBeenCalled();
    const u = targets();
    routeWorkspacePaletteAction("help:nope", u);
    for (const fn of Object.values(u)) expect(fn).not.toHaveBeenCalled();
  });

  it("routes home", () => {
    const t = targets();
    routeWorkspacePaletteAction("home", t);
    expect(t.home).toHaveBeenCalledTimes(1);
    for (const [k, fn] of Object.entries(t)) if (k !== "home") expect(fn, k).not.toHaveBeenCalled();
  });

  it("ignores an unknown id, a rail action or mode that does not exist", () => {
    const t = targets();
    routeWorkspacePaletteAction("push", t);
    routeWorkspacePaletteAction("rail:fetch", t);
    routeWorkspacePaletteAction("mode:history", t);
    routeWorkspacePaletteAction("view:files", t);
    for (const fn of Object.values(t)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("resolvePaletteShortcut", () => {
  const k = (o: Partial<Parameters<typeof resolvePaletteShortcut>[0]>) => ({
    key: "k", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o,
  });

  it("cmd+k on mac opens even in a terminal", () => {
    expect(resolvePaletteShortcut(k({ metaKey: true }), true, false)).toBe(true);
    expect(resolvePaletteShortcut(k({ metaKey: true }), true, true)).toBe(true);
    expect(resolvePaletteShortcut(k({ metaKey: true, key: "K" }), true, true)).toBe(true);
  });

  it("ctrl+k stays in a focused terminal", () => {
    expect(resolvePaletteShortcut(k({ ctrlKey: true }), false, true)).toBe(false);
  });

  it("ctrl+k outside a terminal opens", () => {
    expect(resolvePaletteShortcut(k({ ctrlKey: true }), false, false)).toBe(true);
  });

  it("shift or alt variants do not", () => {
    expect(resolvePaletteShortcut(k({ metaKey: true, shiftKey: true }), true, false)).toBe(false);
    expect(resolvePaletteShortcut(k({ metaKey: true, altKey: true }), true, false)).toBe(false);
    expect(resolvePaletteShortcut(k({ ctrlKey: true, shiftKey: true }), false, false)).toBe(false);
    expect(resolvePaletteShortcut(k({ ctrlKey: true, altKey: true }), false, false)).toBe(false);
  });

  it("the other platform's modifier, both modifiers or another key do not", () => {
    expect(resolvePaletteShortcut(k({ ctrlKey: true }), true, false)).toBe(false);
    expect(resolvePaletteShortcut(k({ metaKey: true }), false, false)).toBe(false);
    expect(resolvePaletteShortcut(k({ metaKey: true, ctrlKey: true }), true, false)).toBe(false);
    expect(resolvePaletteShortcut(k({ metaKey: true, key: "j" }), true, false)).toBe(false);
  });
});

describe("paletteShortcutLabel", () => {
  it("is ⌘K on macOS and Ctrl+K elsewhere", () => {
    expect(paletteShortcutLabel(true)).toBe("⌘K");
    expect(paletteShortcutLabel(false)).toBe("Ctrl+K");
    expect(paletteAriaShortcut(true)).toBe("Meta+K");
    expect(paletteAriaShortcut(false)).toBe("Control+K");
  });
});
