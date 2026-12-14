// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import UnclaimedSessions from "../UnclaimedSessions.vue";
import type { UnclaimedRow } from "../useUnclaimedSessions";
import type { TerminalSessionInfo } from "../../utils/backend";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip, styleOf } from "./cssRules";
import { tw } from "../../utils/workspaceStrings";

function info(id: number, cwd: string, kind: string, alive = true, exitCode: number | null = null): TerminalSessionInfo {
  return { id, cwd, kind, alive, exitCode, cols: 80, rows: 24 };
}

function render(rows: UnclaimedRow[]) {
  const host = document.createElement("div");
  const calls = { closeOne: vi.fn(), closeAll: vi.fn(), open: vi.fn() };
  const app = createApp({
    render: () =>
      h(UnclaimedSessions, {
        rows,
        onClose: calls.closeOne,
        onCloseAll: calls.closeAll,
        onOpen: calls.open,
      }),
  });
  app.mount(host);
  return { host, calls, unmount: () => app.unmount() };
}

const ROWS: UnclaimedRow[] = [
  { info: info(1, "/repo/src", "claude"), agent: true, openIn: "/repo" },
  { info: info(2, "/elsewhere", "codex", false, 3), agent: false, openIn: null },
];

describe("UnclaimedSessions", () => {
  it("is hidden with no rows", () => {
    const { host, unmount } = render([]);
    expect(host.querySelector(".ws-unclaimed")).toBeNull();
    unmount();
  });

  it("shows the count, the toggle expands the list", async () => {
    const { host, unmount } = render(ROWS);
    expect(host.textContent).toContain(tw("unclaimed.notice", 2));
    const toggle = host.querySelector<HTMLButtonElement>(".ws-unclaimed__toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The list exists while collapsed, so aria-controls always names an element.
    const list = host.querySelector<HTMLElement>("#" + toggle.getAttribute("aria-controls"))!;
    expect(list).not.toBeNull();
    expect(list.style.display).toBe("none");
    toggle.click();
    await nextTick();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(list.style.display).toBe("");
    const rows = host.querySelectorAll(".ws-unclaimed__row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("/repo/src");
    expect(rows[0].textContent).toContain("Claude Code");
    expect(rows[0].textContent).toContain(tw("unclaimed.alive"));
    expect(rows[1].textContent).toContain(tw("unclaimed.exited", 3));
    unmount();
  });

  it("singular count", () => {
    const { host, unmount } = render([ROWS[0]]);
    expect(host.textContent).toContain(tw("unclaimed.noticeOne", 1));
    unmount();
  });

  it("an ended session with no code says exited", async () => {
    const { host, unmount } = render([{ info: info(4, "/x", "shell", false, null), agent: false, openIn: null }]);
    host.querySelector<HTMLButtonElement>(".ws-unclaimed__toggle")!.click();
    await nextTick();
    const status = host.querySelector(".ws-unclaimed__status")!.textContent!.trim();
    expect(status).toBe(tw("unclaimed.exitedUnknown"));
    unmount();
  });

  it("emits Close, Close all and Open in task (only where a task holds the cwd)", async () => {
    const { host, calls, unmount } = render(ROWS);
    host.querySelector<HTMLButtonElement>(".ws-unclaimed__toggle")!.click();
    await nextTick();
    const rows = host.querySelectorAll(".ws-unclaimed__row");
    expect(rows[0].querySelector(".ws-unclaimed__open")).not.toBeNull();
    expect(rows[1].querySelector(".ws-unclaimed__open")).toBeNull();
    rows[0].querySelector<HTMLButtonElement>(".ws-unclaimed__open")!.click();
    rows[1].querySelector<HTMLButtonElement>(".ws-unclaimed__close")!.click();
    host.querySelector<HTMLButtonElement>(".ws-unclaimed__close-all")!.click();
    expect(calls.open).toHaveBeenCalledWith(1);
    expect(calls.closeOne).toHaveBeenCalledWith(2);
    expect(calls.closeAll).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("names each row's buttons apart through its cwd, and translates a shell's kind", async () => {
    const { host, unmount } = render([...ROWS, { info: info(5, "/repo/b", "shell"), agent: false, openIn: "/repo" }]);
    host.querySelector<HTMLButtonElement>(".ws-unclaimed__toggle")!.click();
    await nextTick();
    const rows = host.querySelectorAll(".ws-unclaimed__row");
    expect(rows[2].textContent).toContain(tw("unclaimed.kindShell"));
    for (const row of rows) {
      const cwd = row.querySelector(".ws-unclaimed__cwd")!;
      for (const b of row.querySelectorAll("button")) {
        const ref = b.getAttribute("aria-describedby");
        expect(ref).toBeTruthy();
        expect(host.querySelector("#" + ref)).toBe(cwd);
      }
    }
    const ids = [...host.querySelectorAll(".ws-unclaimed__cwd")].map((e) => e.id);
    expect(new Set(ids).size).toBe(3);
    unmount();
  });

  it("button levels", () => {
    const { host, unmount } = render(ROWS);
    const cls = (sel: string) => [...host.querySelector(sel)!.classList];
    for (const sel of [".ws-unclaimed__open", ".ws-unclaimed__close"]) {
      expect(cls(sel)).toEqual(expect.arrayContaining(["ws-btn--secondary", "ws-btn--sm"]));
      expect(cls(sel)).not.toContain("btn--ghost");
    }
    expect(cls(".ws-unclaimed__close-all")).toEqual(expect.arrayContaining(["ws-btn--danger", "ws-btn--sm"]));
    expect(cls(".ws-unclaimed__toggle")).toEqual(expect.arrayContaining(["btn--ghost", "btn--sm"]));
    unmount();
  });

  it("leaves the radius to the button level", () => {
    const src = readFileSync(resolve(__dirname, "../UnclaimedSessions.vue"), "utf-8");
    expect(ruleBodies(strip(styleOf(src)), ".ws-unclaimed__btn")).not.toContain("border-radius");
  });
});
