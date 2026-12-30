// @vitest-environment jsdom
/**
 * Settings › General › Preview: the row that switches interface. Live
 * sessions are real tabs of the session store (backend mocked); the switch
 * itself (save + reload) is mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { nextTick, reactive, ref } from "vue";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 7),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  readFile: vi.fn(async () => "x"),
  writeFile: vi.fn(async () => {}),
}));
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}) }));

import { useWorkspacePreviewRow } from "../useWorkspacePreviewRow";
import { useTerminalSessions, __resetForTests } from "../useTerminalSessions";
import { offerUnsavedWork, type UnsavedIn } from "../../utils/unsavedWork";
import { switchInterface } from "../../utils/interfaceSwitchAction";
import { tw } from "../../utils/workspaceStrings";

const lost = reactive<UnsavedIn>({ files: [], merge: false, prText: false });

function setup(stored: unknown = false) {
  const settings = ref({ workspacePreview: stored as boolean });
  const row = useWorkspacePreviewRow(settings);
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = row.checked.value;
  /** The user ticks or unticks the box. */
  const toggle = (to: boolean) => {
    input.checked = to;
    row.onChange({ target: input } as unknown as Event);
  };
  return { settings, row, input, toggle };
}

const openSession = () => useTerminalSessions().openTab("/r", "/r", () => {});

describe("useWorkspacePreviewRow", () => {
  beforeEach(() => {
    __resetForTests();
    Object.assign(lost, { files: [], merge: false, prText: false });
    offerUnsavedWork({ folders: () => [], what: () => lost, mayForget: async () => null });
    vi.clearAllMocks();
  });

  it.each([
    [true, true],
    [false, false],
    ["true", false],
    [1, false],
    [undefined, false],
  ])("stored %s → box ticked: %s (only the boolean true, as main.ts reads it)", (stored, ticked) => {
    expect(setup(stored).row.checked.value).toBe(ticked);
  });

  it("with no live session, a change switches at once", () => {
    const { settings, row, toggle } = setup(false);
    toggle(true);
    expect(switchInterface).toHaveBeenCalledWith(true, "settings");
    expect(settings.value.workspacePreview).toBe(true);
    expect(row.requested.value).toBeNull();
  });

  it("with live sessions, the box keeps the stored value and the warning shows the live count", async () => {
    await openSession();
    const { settings, row, input, toggle } = setup(false);
    toggle(true);
    expect(switchInterface).not.toHaveBeenCalled();
    expect(input.checked).toBe(false);
    expect(settings.value.workspacePreview).toBe(false);
    expect(row.requested.value).toBe(true);
    expect(row.sessionsText.value).toBe(tw("preview.sessionsWarningOne"));
    await openSession();
    await nextTick();
    expect(row.sessionsText.value).toBe(tw("preview.sessionsWarningOther", 2));
  });

  it("a stored non-boolean value springs back to unticked, not to the raw value", async () => {
    await openSession();
    const { input, toggle } = setup("true");
    toggle(true);
    expect(input.checked).toBe(false);
  });

  it("Cancel hides the warning and saves nothing", async () => {
    await openSession();
    const { settings, row, toggle } = setup(true);
    toggle(false);
    row.cancel();
    expect(row.requested.value).toBeNull();
    expect(switchInterface).not.toHaveBeenCalled();
    expect(settings.value.workspacePreview).toBe(true);
    expect(useTerminalSessions().liveCount()).toBe(1);
  });

  it("confirming switches to the interface asked for", async () => {
    await openSession();
    const { settings, row, toggle } = setup(true);
    toggle(false);
    row.confirm();
    expect(switchInterface).toHaveBeenCalledWith(false, "settings");
    expect(settings.value.workspacePreview).toBe(false);
  });

  it.each([
    ["an unsaved file", { files: ["a.ts"] }, "unsaved.one"],
    ["a merge being resolved", { merge: true }, "unsaved.merge"],
    ["a pull request being written", { prText: true }, "unsaved.prText"],
  ] as const)("%s asks first too (the reload drops it), with its own button label", (_n, work, line) => {
    Object.assign(lost, work);
    const { row, toggle } = setup(true);
    toggle(false);
    expect(switchInterface).not.toHaveBeenCalled();
    expect(row.requested.value).toBe(false);
    expect(row.sessionsText.value).toBe(tw(line));
    expect(row.confirmLabel.value).toBe(tw("leave.discardReload"));
    row.confirm();
    expect(switchInterface).toHaveBeenCalledWith(false, "settings");
  });

  it("when the sessions close while the warning is open, text and button stay in step (no '0 sessions')", async () => {
    await openSession();
    const { row, toggle } = setup(true);
    toggle(false);
    expect(row.sessionsText.value).toBe(tw("preview.sessionsWarningOne"));
    expect(row.confirmLabel.value).toBe(tw("preview.reload"));
    await useTerminalSessions().closeTab("/r", useTerminalSessions().tabsFor("/r")[0]!.id);
    await nextTick();
    expect(useTerminalSessions().liveCount()).toBe(0);
    // Still the sessions question, with the sessions button: both describe the same thing.
    expect(row.sessionsText.value).toBe(tw("preview.sessionsWarningOne"));
    expect(row.confirmLabel.value).toBe(tw("preview.reload"));
  });
});
