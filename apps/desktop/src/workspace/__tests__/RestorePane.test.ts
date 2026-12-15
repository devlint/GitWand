// @vitest-environment jsdom
/**
 * RestorePane (v4 restore points): the restore points of the task beside it.
 * The backend's snapshot calls are fakes; the confirmation is the one the
 * workspace provides ("askConfirm"), here a spy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, selectors, strip, styleOf } from "./cssRules";
import { createApp, h, nextTick, reactive, type App } from "vue";
import type { SnapshotCompare, SnapshotMeta } from "../../utils/backend";

const fakes = vi.hoisted(() => ({
  list: vi.fn(),
  compare: vi.fn(),
  compareMany: vi.fn(),
  restore: vi.fn(),
}));

vi.mock("../../utils/backend", async (orig) => ({
  ...(await orig<typeof import("../../utils/backend")>()),
  snapshotList: fakes.list,
  snapshotCompare: fakes.compare,
  snapshotCompareMany: fakes.compareMany,
  snapshotRestore: fakes.restore,
}));

import { tw } from "../../utils/workspaceStrings";
import RestorePane from "../RestorePane.vue";
import { __resetRestoreMemoryForTests } from "../useRestorePoints";

const WT = "/repo/wt";

function turn(id: string, ts: number, n: number, key = "k", agent = "claude"): SnapshotMeta {
  return {
    id, commit: "c" + id, kind: "agent-turn", label: `turn ${n}`, timestampMs: ts, headSha: "h", headRef: "main", mergeHead: null,
    worktree: { path: WT, branch: "main", name: "wt" },
    session: { key, ptySession: 1, agent, startedAtMs: 100, turn: n },
  };
}

const PRE: SnapshotMeta = { ...turn("pre", 900, 0), kind: "pre-restore", session: undefined, worktree: undefined };

function cmp(files: number, commits: number, more: Partial<SnapshotCompare> = {}): SnapshotCompare {
  return {
    files: Array.from({ length: files }, (_, i) => `file${i}.ts`),
    fileCount: files,
    commits: Array.from({ length: Math.min(commits, 20) }, (_, i) => ({ sha: "s" + i, subject: "commit subject " + i })),
    commitCount: commits,
    branchChange: null,
    ...more,
  };
}

let app: App | null = null;
let host: HTMLElement;
const askConfirm = vi.fn(async (_o: { title: string; message: string }) => true);
const onOpenSettings = vi.fn();
let captured: ((path: string) => void) | null = null;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}

const live = reactive({ busyReason: null as string | null });

let closed = 0;
async function mount(p: { enabled?: boolean; busyReason?: string | null } = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  live.busyReason = p.busyReason ?? null;
  app = createApp({
    render: () =>
      h(RestorePane, {
        cwd: WT,
        enabled: p.enabled ?? true,
        busyReason: live.busyReason,
        agentName: (a: string) => (a === "claude" ? "Claude Code" : a),
        onCaptured: (cb: (path: string) => void) => {
          captured = cb;
          return () => (captured = null);
        },
        "onOpen-settings": onOpenSettings,
        onClose: () => closed++,
      }),
  });
  app.provide("askConfirm", askConfirm);
  app.mount(host);
  await settle();
}

const rows = () => [...host.querySelectorAll(".ws-restore__point")];
const goBack = (i: number) => rows()[i].querySelector<HTMLButtonElement>(".ws-restore__go")!;

beforeEach(() => {
  // PRE listed too (not a row): a remembered undo is kept only while its pre-restore is listed.
  fakes.list.mockResolvedValue([PRE, turn("t2", 300, 2), turn("t1", 200, 1), turn("t0", 100, 0)]);
  const cmpOf = (id: string) => (id === "t2" ? cmp(2, 1) : id === "t1" ? cmp(7, 1) : cmp(9, 2));
  fakes.compare.mockImplementation(async (_cwd: string, id: string) => cmpOf(id));
  fakes.compareMany.mockImplementation(async (_cwd: string, ids: string[]) => ids.map((id) => ({ id, compare: cmpOf(id), error: null })));
  fakes.restore.mockResolvedValue(PRE);
});

afterEach(() => {
  __resetRestoreMemoryForTests();
  app?.unmount();
  host?.remove();
  app = null;
  captured = null;
  vi.clearAllMocks();
});

describe("RestorePane", () => {
  it("the head shows the view's icon, the title and the close button", async () => {
    closed = 0;
    await mount();
    const icon = host.querySelector(".ws-pane-head__icon")!;
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(icon.querySelector("svg.tool-icon")).not.toBeNull();
    expect(host.querySelector(".ws-pane-head__title")!.textContent).toBe(tw("restore.title"));
    host.querySelector<HTMLButtonElement>(".ws-pane-head__close")!.click();
    expect(closed).toBe(1);
  });

  it("rows 'Before turn N' and 'Before the session', under the agent's session", async () => {
    await mount();
    expect(host.textContent).toContain("Claude Code");
    expect(rows().map((r) => r.querySelector(".ws-restore__name")!.textContent!.trim())).toEqual([
      expect.stringContaining("Before turn 2"),
      expect.stringContaining("Before turn 1"),
      expect.stringContaining("Before the session"),
    ]);
  });

  it("each row's summary: what going back would undo", async () => {
    await mount();
    expect(rows()[0].textContent).toContain("undoes 2 files, 1 commit");
    expect(rows()[1].textContent).toContain("undoes 7 files, 1 commit");
    expect(rows()[2].textContent).toContain("undoes 9 files, 2 commits");
  });

  it("one compare call per listing for all rows, none per row", async () => {
    await mount();
    expect(fakes.compareMany).toHaveBeenCalledTimes(1);
    expect(fakes.compareMany).toHaveBeenCalledWith(WT, ["t2", "t1", "t0"]);
    expect(fakes.compare).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(fakes.compareMany).toHaveBeenCalledTimes(2);
    expect(fakes.compare).not.toHaveBeenCalled();
  });

  it("closed and shown again after a restore: the done line and the undo are still there", async () => {
    await mount();
    goBack(1).click();
    await settle();
    expect(host.querySelector(".ws-restore__done")).not.toBeNull();
    app!.unmount();
    host.remove();
    await mount();
    expect(host.querySelector(".ws-restore__done")!.textContent).toContain("Restored to before turn 1");
    host.querySelector<HTMLButtonElement>(".ws-restore__undo-last")!.click();
    await settle();
    expect(fakes.restore).toHaveBeenLastCalledWith(WT, "pre");
  });

  it("a restore refused for another worktree's branch: the error line, no undo", async () => {
    fakes.restore.mockRejectedValueOnce(new Error("branch main is checked out in another worktree (/repo/main)"));
    await mount();
    goBack(0).click();
    await settle();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("checked out in another worktree");
    expect(host.querySelector(".ws-restore__undo-last")).toBeNull();
    expect(host.querySelector(".ws-restore__done")).toBeNull();
  });

  it("Go back disabled with the busy reason as its tooltip", async () => {
    await mount({ busyReason: "An agent of this task is working" });
    const b = goBack(0);
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(b.title).toBe("An agent of this task is working");
    b.click();
    await settle();
    expect(askConfirm).not.toHaveBeenCalled();
    expect(fakes.restore).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("An agent of this task is working");
  });

  it("Time Machine off: an empty state, Open the setting is the one primary", async () => {
    await mount({ enabled: false });
    const empty = host.querySelector(".ws-empty.ws-restore__state")!;
    expect(empty).not.toBeNull();
    expect(empty.querySelector("svg.tool-icon")).not.toBeNull();
    expect(empty.querySelectorAll("button")).toHaveLength(1);
    expect(host.textContent).toMatch(/Time Machine is off/);
    expect(rows()).toHaveLength(0);
    expect(fakes.list).not.toHaveBeenCalled();
    host.querySelector<HTMLButtonElement>(".ws-restore__settings")!.click();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("no point yet: an empty state with no action", async () => {
    fakes.list.mockResolvedValue([]);
    await mount();
    const empty = host.querySelector(".ws-restore__body .ws-empty.ws-restore__empty")!;
    expect(empty).not.toBeNull();
    expect(empty.textContent).toContain(tw("restore.empty"));
    expect(empty.querySelector("button")).toBeNull();
  });

  it("no empty state while loading or with an error", async () => {
    fakes.list.mockRejectedValue(new Error("boom"));
    await mount();
    expect(host.querySelector(".ws-restore__error")).not.toBeNull();
    expect(host.querySelector(".ws-empty")).toBeNull();
    app!.unmount();
    host.remove();
    fakes.list.mockReturnValue(new Promise(() => {}));
    await mount();
    expect(host.querySelector(".ws-empty")).toBeNull();
    expect(host.textContent).toContain(tw("restore.loading"));
    expect(host.querySelector(".ws-restore__line")!.getAttribute("role")).toBe("status");
  });

  it("the confirmation lists files, commit subjects (at most 20, 'and N more') and the branch", async () => {
    fakes.compare.mockResolvedValue(cmp(3, 23, { branchChange: { from: "feat", to: "main" } }));
    askConfirm.mockResolvedValueOnce(false);
    await mount();
    goBack(1).click();
    await settle();
    const { message } = askConfirm.mock.calls[0][0];
    expect(message).toContain("file0.ts");
    expect(message).toContain("commit subject 0");
    expect(message).toContain("commit subject 19");
    expect(message).not.toContain("commit subject 20");
    expect(message).toContain("and 3 more");
    expect(message).toContain("main");
    expect(fakes.restore).not.toHaveBeenCalled();
  });

  it("after a restore: the done line with Undo, and the undo at the bottom", async () => {
    await mount();
    goBack(1).click();
    await settle();
    expect(fakes.restore).toHaveBeenCalledWith(WT, "t1");
    expect(host.querySelector(".ws-restore__done")!.textContent).toContain("Restored to before turn 1");
    expect(host.querySelector(".ws-restore__undo-last")).not.toBeNull();
    host.querySelector<HTMLButtonElement>(".ws-restore__done .ws-restore__undo")!.click();
    await settle();
    expect(fakes.restore).toHaveBeenLastCalledWith(WT, "pre");
    expect(host.querySelector(".ws-restore__undo-last")).toBeNull();
  });

  it("a capture in its worktree reads the list again; another worktree's does not", async () => {
    await mount();
    expect(fakes.list).toHaveBeenCalledTimes(1);
    captured!("/repo/other");
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(1);
    captured!(WT + "/");
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
  });

  it("the agents no longer busy: the list is read again and the refusal leaves", async () => {
    await mount({ busyReason: "An agent of this task is working" });
    goBack(0).click();
    await settle();
    expect(host.querySelector("[role=alert]")).not.toBeNull();
    live.busyReason = null;
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("a failed listing: the error with Retry, which reads again", async () => {
    fakes.list.mockRejectedValueOnce(new Error("boom"));
    await mount();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("boom");
    host.querySelector<HTMLButtonElement>(".ws-restore__retry")!.click();
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  it("the done line can be dismissed; the bottom undo stays", async () => {
    await mount();
    goBack(0).click();
    await settle();
    host.querySelector<HTMLButtonElement>(".ws-restore__dismiss")!.click();
    await settle();
    expect(host.querySelector(".ws-restore__done")).toBeNull();
    expect(host.querySelector(".ws-restore__undo-last")).not.toBeNull();
  });

  it("an action's error line can be dismissed", async () => {
    fakes.restore.mockRejectedValueOnce(new Error("locked"));
    await mount();
    goBack(0).click();
    await settle();
    expect(host.querySelector("[role=alert]")!.textContent).toContain("locked");
    expect(host.querySelector(".ws-restore__retry")).toBeNull();
    host.querySelector<HTMLButtonElement>(".ws-restore__error-dismiss")!.click();
    await settle();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("window focus reads the list again", async () => {
    await mount();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(fakes.list).toHaveBeenCalledTimes(2);
  });

  it("Now only above points, once", async () => {
    fakes.list.mockResolvedValue([PRE, turn("u1", 500, 1, "k2"), turn("u0", 400, 0, "k2"), turn("t2", 300, 2), turn("t1", 200, 1), turn("t0", 100, 0)]);
    await mount();
    const sessions = [...host.querySelectorAll(".ws-restore__session")];
    expect(sessions).toHaveLength(2);
    const nows = host.querySelectorAll(".ws-restore__now");
    expect(nows).toHaveLength(1);
    const now = nows[0];
    expect(sessions[0].contains(now)).toBe(true);
    const first = sessions[0].querySelector(".ws-restore__point")!;
    expect(now.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(now.textContent).toContain("Now");
    expect(now.textContent).toContain("current state");
    expect(now.querySelector(".ws-restore__node--now")!.getAttribute("aria-hidden")).toBe("true");
    expect(now.querySelector("button")).toBeNull();
    expect(rows()).toHaveLength(5);
  });

  it("no Now without a point", async () => {
    fakes.list.mockResolvedValue([]);
    await mount();
    expect(host.querySelector(".ws-restore__now")).toBeNull();
    expect(host.textContent).toContain("taken when an agent starts working");
    app!.unmount();
    host.remove();
    fakes.list.mockResolvedValue([PRE, turn("t2", 300, 2)]);
    await mount({ enabled: false });
    expect(host.querySelector(".ws-restore__now")).toBeNull();
  });

  it("no nothing-to-undo line", async () => {
    fakes.compareMany.mockImplementation(async (_cwd: string, ids: string[]) => ids.map((id) => ({ id, compare: id === "t1" ? cmp(0, 0) : cmp(1, 0), error: null })));
    await mount();
    expect(rows()[1].querySelector(".ws-restore__summary")).toBeNull();
    expect(rows()[0].querySelector(".ws-restore__summary")!.textContent).toContain("undoes 1 file");
    expect(rows()[1].querySelector(".ws-restore__go")).not.toBeNull();
  });

  it("nodes: the session start is idle, turns are accent", async () => {
    await mount();
    expect(rows().map((r) => r.querySelector(".ws-restore__node")!.getAttribute("data-kind"))).toEqual(["turn", "turn", "session"]);
    for (const r of rows()) expect(r.querySelector(".ws-restore__node")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("Go back is faded, not removed", async () => {
    await mount({ busyReason: "An agent of this task is working" });
    for (let i = 0; i < rows().length; i++) {
      const b = goBack(i);
      expect(b.className.split(/\s+/).sort()).toEqual(["btn", "ws-btn--secondary", "ws-btn--sm", "ws-restore__go"].sort());
      expect(b.hasAttribute("disabled")).toBe(false);
      expect(b.tabIndex).toBe(0);
    }
    const go = rule(".ws-restore__go");
    expect(go).toContain("opacity: 0");
    const at = (re: RegExp) => css.search(re);
    const reveal = at(/\.ws-restore__point:hover\s+\.ws-restore__go\s*,\s*\.ws-restore__point:focus-within\s+\.ws-restore__go\s*\{/);
    expect(reveal).toBeGreaterThan(-1);
    expect(css.slice(reveal).match(/\{[^}]*\}/)![0]).toMatch(/opacity:\s*1/);
    expect(css).toMatch(/@media \(hover: none\)\s*\{\s*\.ws-restore__go\s*\{\s*opacity:\s*1;?\s*\}/);
    const refused = at(/\.ws-restore__point:hover\s+\.ws-restore__go\[aria-disabled="true"\]\s*,\s*\.ws-restore__point:focus-within\s+\.ws-restore__go\[aria-disabled="true"\]\s*\{/);
    expect(refused).toBeGreaterThan(reveal);
    const body = css.slice(refused).match(/\{[^}]*\}/)![0];
    // Muted by colour, not opacity (0.5 took the label under 4.5:1); no hover tint.
    expect(body).not.toMatch(/opacity/);
    expect(body).toMatch(/color:\s*var\(--ws-text-muted\)/);
    expect(body).toMatch(/cursor:\s*not-allowed/);
    expect(body).toMatch(/background:\s*var\(--ws-btn-secondary-bg\)/);
    // No hover device: a refused Go back is muted the same way.
    const media = css.slice(css.search(/@media \(hover: none\)/));
    const touch = media.match(/\.ws-restore__points\s+\.ws-restore__point\s+\.ws-restore__go\[aria-disabled="true"\]\s*\{[^}]*\}/)?.[0] ?? "";
    expect(touch).toMatch(/color:\s*var\(--ws-text-muted\)/);
    expect(touch).toMatch(/cursor:\s*not-allowed/);
    expect(touch).toMatch(/background:\s*var\(--ws-btn-secondary-bg\)/);
    expect(css).not.toMatch(/opacity:\s*0\.5/);
  });

  it("levels: Undo secondary, Undo the last restore a link", async () => {
    await mount();
    goBack(1).click();
    await settle();
    const undo = host.querySelector(".ws-restore__done .ws-restore__undo")!;
    expect(undo.className).toBe("btn ws-btn--secondary ws-btn--sm ws-restore__undo");
    expect(host.querySelector(".ws-restore__undo-last")!.className).toBe("btn ws-btn--link ws-btn--sm ws-restore__undo-last");
    expect(host.querySelector(".btn--ghost")).toBeNull();
    app!.unmount();
    host.remove();
    await mount({ enabled: false });
    expect(host.querySelector(".ws-restore__settings")!.className).toBe("btn ws-btn--primary ws-btn--sm ws-restore__settings");
    app!.unmount();
    host.remove();
    fakes.list.mockRejectedValueOnce(new Error("boom"));
    await mount();
    expect(host.querySelector(".ws-restore__retry")!.className).toBe("btn ws-btn--secondary ws-btn--sm ws-restore__retry");
  });
});

const sfc = readFileSync(resolve(__dirname, "../RestorePane.vue"), "utf8");
const css = sfc.slice(sfc.indexOf("<style")).replace(/\/\*[\s\S]*?\*\//g, "");
const rule = (sel: string) => css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.\-\[\]="]/g, (c) => `\\${c}`)} \\{[^}]*\\}`))?.[0] ?? "";

describe("RestorePane styles", () => {
  it("the rail: trunk, rows, nodes", () => {
    expect(rule(".ws-restore")).toContain("background: var(--ws-panel)");
    const trunk = rule(".ws-restore__points");
    for (const d of ["list-style: none", "margin: 0 0 0 8px", "padding: 0 0 0 18px", "border-left: 2px solid var(--ws-trunk)", "gap: 2px"]) expect(trunk).toContain(d);
    expect(rule(".ws-restore__point:hover")).toContain("background: var(--ws-hover)");
    expect(css).not.toMatch(/\.ws-restore__now:hover/);
    const node = rule(".ws-restore__node");
    for (const d of ["left: -25px", "width: 12px", "height: 12px", "margin-top: -6px", "border-radius: 50%", "border: 2px solid var(--ws-accent)", "background: var(--ws-panel)"]) expect(node).toContain(d);
    expect(rule('.ws-restore__node[data-kind="session"]')).toContain("border-color: var(--ws-idle)");
    const now = rule(".ws-restore__node--now");
    expect(now).toContain("background: var(--ws-you)");
    expect(now).toContain("border-color: var(--ws-you)");
  });

  it("uses no classic --color- token, no pill, no transition or animation", () => {
    expect(css).not.toContain("--color-");
    for (const [, v] of css.matchAll(/border-radius:\s*([^;}]+)/g)) {
      if (v.trim() === "50%") continue; // the 12 px nodes: non-interactive circles
      expect(v).not.toMatch(/%|pill/);
      for (const [, px] of v.matchAll(/(\d+(?:\.\d+)?)px/g)) expect(Number(px)).toBeLessThan(20);
    }
    expect(css).not.toMatch(/transition|animation/);
  });
});

describe("RestorePane dismiss button", () => {
  it("wears the pane-close look and beats the global .btn--icon hover", () => {
    const css = strip(styleOf(readFileSync(resolve(__dirname, "../RestorePane.vue"), "utf8")));
    const base = ruleBodies(css, ".ws-restore__dismiss");
    expect(base).toContain("border-radius: var(--ws-radius-sm)");
    expect(base).toContain("color: var(--ws-text-muted)");
    expect(base).not.toMatch(/var\(--radius-sm\)/);
    const hover = ruleBodies(css, ".ws-restore__dismiss:hover:not(:disabled)");
    expect(hover).toContain("background: var(--ws-hover)");
    expect(hover).toContain("color: var(--ws-text)");
  });
});

describe("RestorePane empty-state layout", () => {
  it(".ws-restore__state declares no gap, padding or align-items, alone or in a selector list: WorkspaceEmpty owns them", () => {
    const css = strip(styleOf(readFileSync(resolve(__dirname, "../RestorePane.vue"), "utf8")));
    // The scan reads the stylesheet at all (a regex on a missing rule would pass vacuously).
    expect(selectors(css).length).toBeGreaterThan(5);
    const body = ruleBodies(css, ".ws-restore__state");
    for (const d of ["gap", "padding", "align-items"]) expect(body).not.toContain(d + ":");
  });
});
