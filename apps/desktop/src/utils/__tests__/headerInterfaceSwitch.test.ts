import { describe, it, expect, vi, beforeEach } from "vitest";

let live = 0;
vi.mock("../../composables/useTerminalSessions", () => ({ useTerminalSessions: () => ({ liveCount: () => live }) }));
const switchInterface = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../interfaceSwitchAction", () => ({ switchInterface: (...a: unknown[]) => switchInterface(...a) }));

import { confirmHeaderSwitch, startHeaderSwitch } from "../headerInterfaceSwitch";
import { offerUnsavedWork, type UnsavedIn } from "../unsavedWork";
import { leaveLabel, tw } from "../workspaceStrings";

let lost: UnsavedIn;
const NOTHING: UnsavedIn = { files: [], merge: false, prText: false };

describe("header V4 beta switch", () => {
  beforeEach(() => {
    live = 0;
    lost = NOTHING;
    offerUnsavedWork({ folders: () => [], what: () => lost, mayForget: async () => null });
    switchInterface.mockClear();
  });

  it("with nothing to lose, switches to the workspace at once, from the header", async () => {
    expect(await startHeaderSwitch("en")).toBeNull();
    expect(switchInterface).toHaveBeenCalledWith(true, "header");
  });

  it("with live sessions or unsaved files, asks first and does not switch", async () => {
    live = 2;
    lost = { ...NOTHING, files: ["a"] };
    expect(await startHeaderSwitch("en")).toEqual({
      title: tw("openWorkspaceConfirm"),
      message: `${tw("preview.sessionsWarningOther", 2)} ${tw("unsaved.one")}`,
      confirmLabel: leaveLabel(2),
    });
    expect(switchInterface).not.toHaveBeenCalled();
    await confirmHeaderSwitch();
    expect(switchInterface).toHaveBeenCalledWith(true, "header");
  });

  it("a merge being resolved is reason enough to ask", async () => {
    lost = { ...NOTHING, merge: true };
    expect(await startHeaderSwitch("en")).toMatchObject({ message: tw("unsaved.merge"), confirmLabel: tw("leave.discardReload") });
    expect(switchInterface).not.toHaveBeenCalled();
  });
});
