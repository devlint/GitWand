// @vitest-environment jsdom
/**
 * workspaceTerminal.css: the agent tabs attached to an inset terminal frame.
 * Source rules are read from the stylesheet (jsdom resolves no cascade); the
 * mount cases check what WorkspaceBody binds on each surface.
 */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
  }),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { X, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { ruleBodies, strip } from "./cssRules";

useShellHarness();

const css = strip(readFileSync(resolve(__dirname, "../workspaceTerminal.css"), "utf8"));

function rule(selector: string): string {
  const body = ruleBodies(css, selector);
  expect(body, `${selector} rule`).not.toBe("");
  return body;
}

const S = ".ws-root .ws-surface";
const LIGHT = '[data-theme="light"] .ws-root .ws-surface';

describe("workspaceTerminal.css", () => {
  it("the active tab shares the terminal's inset, with the agent line", () => {
    const r = rule(`${S} .tp__tab.tp__tab--active`);
    expect(r).toMatch(/background:\s*var\(--ws-inset\);/);
    expect(r).toMatch(/color:\s*var\(--ws-text\);/);
    expect(r).toMatch(/box-shadow:\s*inset 0 2px 0 var\(--ws-tab-agent, var\(--ws-accent\)\);/);
  });

  it("the active tab covers the terminal's top border where it sits: no hairline", () => {
    const r = rule(`${S} .tp__tab.tp__tab--active`);
    expect(r).toMatch(/margin-bottom:\s*-1px;/);
    expect(r).toMatch(/position:\s*relative;/);
    expect(r).toMatch(/z-index:\s*1;/);
    // The 1px it reaches down is the host's border, so it is the host's border width.
    expect(rule(`${S} .tp__host`)).toMatch(/border:\s*1px solid/);
  });

  it("inactive tabs are muted text on the panel, at full opacity", () => {
    const r = rule(`${S} .tp__tab`);
    expect(r).toMatch(/background:\s*transparent;/);
    expect(r).toMatch(/color:\s*var\(--ws-text-muted\);/);
    expect(r).toMatch(/opacity:\s*1;/);
    expect(r).toMatch(/border-radius:\s*10px 10px 0 0;/);
    expect(r).toMatch(/padding:\s*8px 14px;/);
    const hover = rule(`${S} .tp__tab:hover`);
    expect(hover).toMatch(/background:\s*var\(--ws-hover\);/);
    expect(hover).toMatch(/color:\s*var\(--ws-text\);/);
  });

  it("close shows on hover or focus only", () => {
    expect(rule(`${S} .tp__close`)).toMatch(/opacity:\s*0;/);
    expect(rule(`${S} .tp__tab:hover .tp__close`)).toMatch(/opacity:\s*\.7;/);
    expect(rule(`${S} .tp__tab:focus-visible .tp__close`)).toMatch(/opacity:\s*\.7;/);
    // (0,5,0), over the tab hover's (0,5,0) by source order and the scoped (0,3,0).
    const hover = rule(`${S} .tp__tab .tp__close:hover`);
    expect(hover).toMatch(/opacity:\s*1;/);
    expect(hover).toMatch(/background:\s*var\(--ws-hover\);/);
    expect(css.indexOf(`${S} .tp__tab .tp__close:hover`)).toBeGreaterThan(css.indexOf(`${S} .tp__tab:hover .tp__close`));
  });

  it("the frame is inset, rounded except where the tab joins", () => {
    for (const sel of [`${S} .tp__host`, `${S} .tp__empty`]) {
      const r = rule(sel);
      expect(r, sel).toMatch(/background-color:\s*var\(--ws-inset\);/);
      expect(r, sel).toMatch(/border:\s*1px solid var\(--ws-inset-border\);/);
      expect(r, sel).toMatch(/border-radius:\s*0 var\(--ws-radius-frame\) var\(--ws-radius-frame\) var\(--ws-radius-frame\);/);
      expect(r, sel).toMatch(/inset:\s*0;/);
      expect(r, sel).toMatch(/--color-text:\s*var\(--ws-term-fg\);/);
    }
    for (const sel of [".ws-root .ws-surfaces--bar .ws-surface .tp__host", ".ws-root .ws-surfaces--bar .ws-surface .tp__empty"]) {
      const r = rule(sel);
      expect(r, sel).toMatch(/border-radius:\s*0 var\(--ws-radius-frame\) 0 0;/);
      expect(r, sel).toMatch(/border-bottom:\s*none;/);
    }
    for (const sel of [".ws-root .ws-surfaces--perms .ws-surface .tp__host", ".ws-root .ws-surfaces--perms .ws-surface .tp__empty"]) {
      const r = rule(sel);
      expect(r, sel).toMatch(/border-top:\s*none;/);
      expect(r, sel).toMatch(/border-top-right-radius:\s*0;/);
    }
  });

  it("the light palette has 16 colours, dark has none", () => {
    const light = /--gw-vt-ansi\s*:\s*([^;]+);/.exec(rule(`${LIGHT} .tp__host`));
    expect(light).not.toBeNull();
    expect(light![1].trim().split(/\s+/).filter((c) => /^#[0-9a-f]{6}$/i.test(c))).toHaveLength(16);
    expect(light![1].trim().split(/\s+/)).toHaveLength(16);
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/--gw-vt-ansi\s*:/.test(m[2])) expect(m[1].trim()).toMatch(/^\[data-theme="light"\]/);
    }
    expect(rule(`${LIGHT} .gw-vt-thumb`)).toMatch(/background:\s*var\(--ws-term-thumb\);/);
    expect(rule(`${LIGHT} .gw-vt-thumb:hover`)).toMatch(/background:\s*var\(--ws-term-thumb-hover\);/);
  });

  it("no animation or transition", () => {
    expect(css).not.toMatch(/(^|[;{\s])(animation|transition)(-[\w-]+)?\s*:/);
  });

  it("the frame stacks tabs, cards, terminal, bar", () => {
    expect(rule(".ws-root .ws-surfaces .ws-surface")).toMatch(/display:\s*contents;/);
    expect(rule(`${S} .tp__tabs`)).toMatch(/order:\s*0;/);
    expect(rule(".ws-root .ws-surfaces .ws-frame-perms")).toMatch(/order:\s*1;/);
    const body = rule(`${S} .tp__body`);
    expect(body).toMatch(/order:\s*2;/);
    expect(body).toMatch(/flex:\s*1;/);
    expect(body).toMatch(/min-height:\s*0;/);
    expect(rule(".ws-root .ws-surfaces .ws-statusbar")).toMatch(/order:\s*3;/);
  });

  it("the surfaces column is padded, and WorkspaceBody imports the sheet", () => {
    const vue = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf8");
    expect(vue).toContain('import "./workspaceTerminal.css";');
    const surfaces = vue.match(/\n\.ws-surfaces \{([^}]*)\}/);
    expect(surfaces).not.toBeNull();
    expect(surfaces![1]).toMatch(/padding:\s*4px 20px 20px;/);
  });
});

describe("WorkspaceBody — terminal surfaces", () => {
  const surface = (path: string) => container.querySelector<HTMLElement>(`.ws-surface[data-scope="${path}"]`);

  it("hidden surfaces stay hidden", async () => {
    await mountShell();
    const sessions = useTerminalSessions();
    await sessions.openTab("/r1", "/r1", () => {}, { type: "shell" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    useTasks().select(X);
    await settle();
    expect(surface("/r1")).not.toBeNull();
    expect(surface(X)).not.toBeNull();
    expect(surface("/r1")!.style.display).toBe("none");
    expect(surface(X)!.style.display).toBe("");
    // A new active tab re-patches the hidden surface's style binding: v-show's none must survive it.
    await sessions.openTab("/r1", "/r1", () => {}, { type: "claude" });
    await settle();
    expect(surface("/r1")!.style.getPropertyValue("--ws-tab-agent")).toBe("var(--ws-agent-claude)");
    expect(surface("/r1")!.style.display).toBe("none");
    useTasks().select("/r1");
    await settle();
    expect(surface("/r1")!.style.display).toBe("");
    expect(surface(X)!.style.display).toBe("none");
  });

  it("binds the active tab's agent line on the surface", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await settle();
    expect(surface(X)!.style.getPropertyValue("--ws-tab-agent")).toBe("var(--ws-agent-claude)");
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    expect(surface(X)!.style.getPropertyValue("--ws-tab-agent")).toBe("var(--ws-agent-shell)");
  });
});
