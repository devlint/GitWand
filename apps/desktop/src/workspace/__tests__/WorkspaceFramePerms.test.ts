// @vitest-environment jsdom
/**
 * The permission cards' place: in Session mode inside the terminal frame (a
 * direct child of `.ws-surfaces`, outside the TerminalSurface DOM), every card
 * of the selected task whatever tab is active; in Files and Integration above
 * the content (`.ws-perms`). Never both.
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
vi.mock("../../utils/backend-agent", async (importOriginal) => ({
  ...(await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
  agentPermissionAnswer: vi.fn(async () => "answered"),
}));
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { perm } from "./workspaceShellMocks";
import { X, choose, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { terminalWrite } from "../../utils/backend";
import { tw } from "../../utils/workspaceStrings";
import { strip } from "./cssRules";
import { agentPermissionAnswer, agentPermissionsPending } from "../../utils/backend-agent";
import { ALLOW_ARM_MS } from "../permissionAnswers";

useShellHarness();

const surfaces = () => container.querySelector<HTMLElement>(".ws-surfaces")!;
const cards = () => container.querySelectorAll(".ws-perm");
const buttonIn = (root: ParentNode, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

/** X selected, a claude tab then a shell tab (the shell one active); the claude tab asks. */
async function claudeAsks(opts: { activeAsks?: boolean; also?: Array<{ id: string; text: string }>; text?: string } = {}) {
  await mountShell();
  useTasks().select(X);
  await settle();
  const sessions = useTerminalSessions();
  await sessions.openTab(X, X, () => {}, { type: "claude" });
  await sessions.openTab(X, X, () => {}, { type: "shell" });
  await settle();
  const [asker, other] = sessions.tabsFor(X);
  if (opts.activeAsks) sessions.setActive(X, asker.id);
  await vi.waitFor(() => expect(perm.emit).not.toBeNull(), { timeout: 5000 });
  perm.emit!({
    kind: "added",
    request: {
      requestId: "c".repeat(32),
      sessionId: asker.sessionId,
      toolName: "Bash",
      summary: { text: opts.text ?? "rm -rf build", detail: null, lineCount: null, truncated: false },
      receivedAt: 1,
    },
  });
  for (const [i, more] of (opts.also ?? []).entries()) {
    perm.emit!({
      kind: "added",
      request: {
        requestId: more.id,
        sessionId: asker.sessionId,
        toolName: "Bash",
        summary: { text: more.text, detail: null, lineCount: null, truncated: false },
        receivedAt: 2 + i,
      },
    });
  }
  await settle();
  return { sessions, asker, other };
}

describe("WorkspaceBody — permission cards in the terminal frame", () => {
  it("in Session, the card sits in the terminal frame", async () => {
    await claudeAsks();
    const frame = container.querySelector(".ws-frame-perms");
    expect(frame).not.toBeNull();
    // A direct child of .ws-surfaces (CSS order), outside every TerminalSurface.
    expect(frame!.parentElement).toBe(surfaces());
    expect(frame!.closest(".ws-surface")).toBeNull();
    expect(container.querySelectorAll(".ws-surfaces .ws-frame-perms .ws-perm")).toHaveLength(1);
    expect(container.querySelector(".ws-perms")).toBeNull();
    expect(surfaces().classList.contains("ws-surfaces--perms")).toBe(true);
    // The card carries the asking tab's agent tile.
    expect(frame!.querySelector(".ws-perm__agent")).not.toBeNull();
  });

  it("the frame's cards come before the shown terminal in document order (focus and reading order)", async () => {
    await claudeAsks();
    const frame = container.querySelector<HTMLElement>(".ws-frame-perms")!;
    // The first child of .ws-surfaces, before every surface.
    expect(surfaces().firstElementChild).toBe(frame);
    const shown = [...container.querySelectorAll<HTMLElement>(".ws-surface")].find((el) => el.style.display !== "none")!;
    const body = shown.querySelector<HTMLElement>(".tp__body")!;
    expect(body).not.toBeNull();
    const card = frame.querySelector(".ws-perm")!;
    expect(card.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Every button of the card comes before the terminal body.
    for (const b of card.querySelectorAll("button")) {
      expect(b.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("the visual order is unchanged: tabs 0, cards 1, terminal 2, status bar 3", () => {
    const css = strip(readFileSync(resolve(__dirname, "../workspaceTerminal.css"), "utf-8"));
    const orderOf = (selector: string) => {
      const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return css.match(new RegExp(`(?:^|\\n)${esc} \\{([^}]*)\\}`))?.[1].match(/order:\s*(\d+);/)?.[1];
    };
    expect(orderOf(".ws-root .ws-surface .tp__tabs")).toBe("0");
    expect(orderOf(".ws-root .ws-surfaces .ws-frame-perms")).toBe("1");
    expect(orderOf(".ws-root .ws-surface .tp__body")).toBe("2");
    expect(orderOf(".ws-root .ws-surfaces .ws-statusbar")).toBe("3");
    expect(orderOf(".ws-root .ws-surfaces .ws-surface")).toBeUndefined();
    expect(css).toMatch(/\.ws-root \.ws-surfaces \.ws-surface \{\s*display:\s*contents;/);
  });

  it("in Files and Integration, the card stays above the content", async () => {
    await claudeAsks();
    for (const mode of ["files", "integration"] as const) {
      await choose(mode);
      expect(container.querySelectorAll(".ws-perms .ws-perm"), mode).toHaveLength(1);
      expect(container.querySelector(".ws-frame-perms"), mode).toBeNull();
      expect(surfaces().classList.contains("ws-surfaces--perms"), mode).toBe(false);
    }
  });

  it("a card from another tab of the task shows in the frame with Go to tab", async () => {
    const { sessions, asker, other } = await claudeAsks();
    expect(sessions.activeTabId(X)).toBe(other.id);
    const card = container.querySelector(".ws-frame-perms .ws-perm")!;
    expect(card).not.toBeNull();
    expect(card.querySelector(".ws-perm__tab")?.textContent).toBe(tw("perm.inTab", asker.title));
    const go = buttonIn(card, tw("perm.goToTab"))!;
    expect(go).toBeDefined();
    expect([...go.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--secondary", "ws-btn--sm"]));
    go.click();
    await settle();
    expect(sessions.activeTabId(X)).toBe(asker.id);
    // Now on the asking tab: no tab line, no Go to tab, the same single card.
    expect(cards()).toHaveLength(1);
    expect(container.querySelector(".ws-frame-perms .ws-perm__tab")).toBeNull();
    expect(buttonIn(container, tw("perm.goToTab"))).toBeUndefined();
  });

  it("a card from the active tab has no tab line and no Go to tab", async () => {
    const { sessions, asker } = await claudeAsks({ activeAsks: true });
    expect(sessions.activeTabId(X)).toBe(asker.id);
    expect(container.querySelectorAll(".ws-frame-perms .ws-perm")).toHaveLength(1);
    expect(container.querySelector(".ws-perm__tab")).toBeNull();
    expect(buttonIn(container, tw("perm.goToTab"))).toBeUndefined();
  });

  it("typing a deny reason in the frame sends nothing to the terminal", async () => {
    const { sessions, other } = await claudeAsks();
    const card = container.querySelector(".ws-frame-perms .ws-perm")!;
    buttonIn(card, tw("perm.deny"))!.click();
    await settle();
    const input = card.querySelector<HTMLInputElement>(".ws-perm__reason")!;
    expect(input).not.toBeNull();
    vi.mocked(terminalWrite).mockClear();
    input.focus();
    for (const key of ["y", "Enter"]) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      if (key === "y") {
        input.value = "y";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      input.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
    }
    await settle();
    // Synthetic events reach only the input they are sent to: what proves the
    // isolation is the structure (the frame is outside every .ws-surface, asserted
    // in the first case), which keeps the terminal's key handlers off the card.
    expect(card.closest(".ws-surface")).toBeNull();
    expect(terminalWrite).not.toHaveBeenCalled();
    expect(sessions.activeTabId(X)).toBe(other.id);
  });

  it("the cards never show twice", async () => {
    await claudeAsks();
    expect(cards()).toHaveLength(1);
    await choose("files");
    expect(cards()).toHaveLength(1);
    await choose("session");
    expect(cards()).toHaveLength(1);
    expect(container.querySelectorAll(".ws-frame-perms .ws-perm")).toHaveLength(1);
  });

  it("switching the active tab re-arms Allow on every card in the frame", async () => {
    const second = "d".repeat(32);
    const { sessions, asker } = await claudeAsks({ also: [{ id: second, text: "ls" }] });
    await sleep(ALLOW_ARM_MS + 20);
    const allows = () =>
      [...container.querySelectorAll(".ws-frame-perms .ws-perm")].map((c) => buttonIn(c, tw("perm.allow"))!);
    expect(allows()).toHaveLength(2);
    sessions.setActive(X, asker.id);
    await settle();
    for (const b of allows()) b.click();
    await settle();
    expect(agentPermissionAnswer).not.toHaveBeenCalled();
    await sleep(ALLOW_ARM_MS + 20);
    allows()[1].click();
    await settle();
    expect(agentPermissionAnswer).toHaveBeenCalledWith(second, "allow", undefined);
  });

  it("expanding the top card re-arms Allow on the card below", async () => {
    const second = "e".repeat(32);
    await claudeAsks({ text: lines(9), also: [{ id: second, text: "ls" }] });
    await sleep(ALLOW_ARM_MS + 20);
    const [top, below] = [...container.querySelectorAll(".ws-frame-perms .ws-perm")];
    buttonIn(top, tw("perm.moreLinesOther", 3))!.click();
    await settle();
    buttonIn(below, tw("perm.allow"))!.click();
    await settle();
    expect(agentPermissionAnswer).not.toHaveBeenCalled();
    await sleep(ALLOW_ARM_MS + 20);
    buttonIn(below, tw("perm.allow"))!.click();
    await settle();
    expect(agentPermissionAnswer).toHaveBeenCalledWith(second, "allow", undefined);
  });

  it("the top card turning stale re-arms Allow on the card below", async () => {
    const second = "a".repeat(32);
    const { asker } = await claudeAsks({ also: [{ id: second, text: "ls" }] });
    await sleep(ALLOW_ARM_MS + 20);
    const frameCards = () => [...container.querySelectorAll(".ws-frame-perms .ws-perm")];
    // Answered elsewhere first: the top card's action row becomes the one-line note,
    // and the resync lists only the card below.
    vi.mocked(agentPermissionAnswer).mockResolvedValueOnce("notPending");
    vi.mocked(agentPermissionsPending).mockResolvedValueOnce([
      {
        requestId: second,
        sessionId: asker.sessionId,
        toolName: "Bash",
        summary: { text: "ls", detail: null, lineCount: null, truncated: false },
        receivedAt: 2,
      },
    ]);
    buttonIn(frameCards()[0], tw("perm.allow"))!.click();
    await settle();
    expect(frameCards()).toHaveLength(2);
    expect(frameCards()[0].querySelector(".ws-perm__note")?.textContent).toBe(tw("perm.notPending"));
    vi.mocked(agentPermissionAnswer).mockClear();
    // The card below moved up: Allow is guarded again.
    buttonIn(frameCards()[1], tw("perm.allow"))!.click();
    await settle();
    expect(agentPermissionAnswer).not.toHaveBeenCalled();
    await sleep(ALLOW_ARM_MS + 20);
    buttonIn(frameCards()[1], tw("perm.allow"))!.click();
    await settle();
    expect(agentPermissionAnswer).toHaveBeenCalledWith(second, "allow", undefined);
  });

  it("a card moved to Files and back reports its shape afresh: expanding again re-arms the card below", async () => {
    const second = "f".repeat(32);
    await claudeAsks({ text: lines(9), also: [{ id: second, text: "ls" }] });
    const frameCards = () => [...container.querySelectorAll(".ws-frame-perms .ws-perm")];
    buttonIn(frameCards()[0], tw("perm.moreLinesOther", 3))!.click();
    await settle();
    await choose("files");
    await choose("session");
    // Mounted again in the frame: collapsed. Past the guard, then expand the top card again.
    await sleep(ALLOW_ARM_MS + 20);
    buttonIn(frameCards()[0], tw("perm.moreLinesOther", 3))!.click();
    await settle();
    buttonIn(frameCards()[1], tw("perm.allow"))!.click();
    await settle();
    expect(agentPermissionAnswer).not.toHaveBeenCalled();
    await sleep(ALLOW_ARM_MS + 20);
    buttonIn(frameCards()[1], tw("perm.allow"))!.click();
    await settle();
    expect(agentPermissionAnswer).toHaveBeenCalledWith(second, "allow", undefined);
  });

  describe("source rules", () => {
    const sfc = readFileSync(resolve(__dirname, "../PermissionCard.vue"), "utf-8");
    const style = strip(sfc.slice(sfc.indexOf("<style")));
    const permRule = style.match(/\n\.ws-perm \{([^}]*)\}/)?.[1] ?? "";

    it(".ws-perm is the warm card: its background, border and frame radius", () => {
      expect(permRule).toMatch(/background:\s*var\(--ws-perm-bg\);/);
      expect(permRule).toMatch(/border:\s*1px solid var\(--ws-perm-border\);/);
      expect(permRule).toMatch(/border-radius:\s*var\(--ws-radius-frame\);/);
    });

    it("the style block does not reference --color-warning", () => {
      expect(style).not.toMatch(/--color-warning/);
    });
  });
});
