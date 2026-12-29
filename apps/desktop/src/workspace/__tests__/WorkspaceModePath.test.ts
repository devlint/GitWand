// @vitest-environment jsdom
/** The mode path: a track, chevrons between the segments, a filled current one, the Files count. */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const changes = vi.hoisted(() => ({ mode: "three" as "three" | "two" | "reject" | "empty" | "truncated" }));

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
vi.mock("../../utils/backend-task-changes", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendTaskChangesMock(
    await importOriginal<typeof import("../../utils/backend-task-changes")>(),
    (cwd: string) => {
      if (cwd !== "/r1.worktrees/fix") return { target: null, mergeBase: "m", diffBase: "m", files: [], truncated: false, uncommittedOnly: false, reason: null };
      if (changes.mode === "reject") throw new Error("read failed");
      const f = (path: string) => ({ path, oldPath: null, status: "M", additions: 1, deletions: 0, binary: false, uncommitted: false, conflicted: false });
      return {
        target: { ref: "main", source: "default-branch" },
        mergeBase: "m",
        diffBase: "m",
        files: changes.mode === "empty" ? [] : changes.mode === "two" ? [f("a.ts"), f("b.ts")] : [f("a.ts"), f("b.ts"), f("c.ts")],
        truncated: changes.mode === "truncated",
        uncommittedOnly: false,
        reason: null,
      };
    },
  ),
);
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { X, container, key, mountShell, radio, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { tw, twCount } from "../../utils/workspaceStrings";

useShellHarness();

const body = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf-8");
const style = body.slice(body.indexOf("<style"));
function ruleOf(selector: string): string {
  const rule = style.match(new RegExp(`\\n${selector.replace(/\./g, "\\.")} \\{([^}]*)\\}`));
  expect(rule, `${selector} rule`).not.toBeNull();
  return rule![1];
}

const count = () => container.querySelector(".ws-mode[data-mode=files] .ws-mode__count");

async function selectX(mode: typeof changes.mode) {
  changes.mode = mode;
  await mountShell();
  useTasks().select(X);
  await settle();
}

describe("WorkspaceBody — mode path", () => {
  it("chevrons sit between the segments, hidden from speech", async () => {
    await selectX("three");
    const group = container.querySelector(".ws-modes")!;
    expect(group.getAttribute("role")).toBe("radiogroup");
    const kids = [...group.children].map((c) => (c.getAttribute("role") === "radio" ? "radio" : c.classList.contains("ws-modes__chev") ? "chev" : "?"));
    expect(kids).toEqual(["radio", "chev", "radio", "chev", "radio"]);
    for (const c of group.querySelectorAll(".ws-modes__chev")) expect(c.getAttribute("aria-hidden")).toBe("true");
  });

  it("Files shows the changed-file count once read", async () => {
    await selectX("three");
    await vi.waitFor(() => expect(count()?.textContent).toBe("3"));
    expect(count()!.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".ws-mode[data-mode=files] .ws-mode__sr")!.textContent).toBe(
      tw("status.sep") + twCount(3, "mode.filesCountOne", "mode.filesCountOther"),
    );
    // The radio's name (the hidden counter dropped) reads "Files, 3 changed files".
    const name = [...radio("files").querySelectorAll(".ws-mode__label, .ws-mode__sr")].map((e) => e.textContent).join("");
    expect(name).toBe(`${tw("modeFiles")}${tw("status.sep")}3 changed files`);
  });

  it.each(["reject", "empty", "truncated"] as const)("no counter while unknown, at 0 or truncated (%s)", async (mode) => {
    await selectX(mode);
    await settle();
    expect(count()).toBeNull();
    expect(radio("files").textContent).toBe(tw("modeFiles"));
  });

  it("the counter follows the selected task", async () => {
    await selectX("three");
    await vi.waitFor(() => expect(count()?.textContent).toBe("3"));
    useTasks().select("/r1");
    await settle();
    expect(count()).toBeNull();
  });

  it("the count follows the stats while the same task stays selected", async () => {
    // Only Date is faked, and before the mount: the stats throttle reads the clock it finds there.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await selectX("three");
      await vi.waitFor(() => expect(count()?.textContent).toBe("3"));
      const refocus = async () => {
        vi.setSystemTime(Date.now() + 60_000);
        window.dispatchEvent(new Event("focus"));
        await settle();
      };
      changes.mode = "two";
      await refocus();
      await vi.waitFor(() => expect(count()?.textContent).toBe("2"));
      changes.mode = "truncated";
      await refocus();
      await vi.waitFor(() => expect(count()).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("arrow keys still move between the radios, chevrons skipped", async () => {
    await selectX("three");
    radio("session").focus();
    key({ key: "ArrowRight" }, radio("session"));
    await settle();
    expect(document.activeElement).toBe(radio("files"));
  });

  it("the track and the segments follow the path's look, with no pill", () => {
    const modes = ruleOf(".ws-modes");
    expect(modes).toContain("background: var(--ws-track)");
    expect(modes).toContain("border-radius: 11px");
    const current = style.match(/\n\.ws-mode--current,\n\.ws-mode--current:hover \{([^}]*)\}/);
    expect(current).not.toBeNull();
    for (const v of ["background: var(--ws-accent-soft)", "color: var(--ws-text)", "font-weight: var(--font-weight-semibold)"]) expect(current![1]).toContain(v);
    expect(ruleOf(".ws-mode")).toContain("border-radius: var(--ws-radius-btn)");
    expect(style).not.toContain("--radius-pill");
    expect(style).not.toContain("9999px");
  });
});
