// @vitest-environment jsdom
/** A task chosen in the sidebar with the keyboard: with nothing running, "Start a shell" gets the focus. */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {}),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../../utils/backend-task-changes", async (importOriginal) => {
  const m = await import("./workspaceShellMocks");
  return m.backendTaskChangesMock(await importOriginal<typeof import("../../utils/backend-task-changes")>(), () => m.emptyTaskChanges());
});
import { X, container, mountShell, row, settle, useShellHarness } from "./workspaceShellHarness";

useShellHarness();
const shell = () => container.querySelector<HTMLElement>('.ws-launcher [data-launch="shell"]');
const click = (el: HTMLElement, detail: number) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));

describe("the launcher after a row of the sidebar", () => {
  it("with the keyboard, the shell's button has the focus", async () => {
    await mountShell();
    const r = row(X)!;
    r.focus();
    click(r, 0);
    await vi.waitFor(() => expect(document.activeElement).toBe(shell()));
    expect(shell()).not.toBeNull();
  });

  it("with the mouse, the focus stays on the row", async () => {
    await mountShell();
    const r = row(X)!;
    r.focus();
    click(r, 1);
    await settle();
    expect(shell()).not.toBeNull();
    expect(document.activeElement).toBe(row(X));
  });
});
