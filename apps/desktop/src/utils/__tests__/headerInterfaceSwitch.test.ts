import { describe, it, expect, vi, beforeEach } from "vitest";

let live = 0;
let unsaved = 0;
vi.mock("../../composables/useTerminalSessions", () => ({ useTerminalSessions: () => ({ liveCount: () => live }) }));
vi.mock("../../composables/useFileExplorer", () => ({ useFileExplorer: () => ({ unsavedCount: () => unsaved }) }));
const switchInterface = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../interfaceSwitchAction", () => ({ switchInterface: (...a: unknown[]) => switchInterface(...a) }));

import { confirmHeaderSwitch, startHeaderSwitch } from "../headerInterfaceSwitch";
import { leaveLabel, leaveWarning, tw } from "../workspaceStrings";

describe("header V4 beta switch", () => {
  beforeEach(() => {
    live = 0;
    unsaved = 0;
    switchInterface.mockClear();
  });

  it("with nothing to lose, switches to the workspace at once, from the header", async () => {
    expect(await startHeaderSwitch("en")).toBeNull();
    expect(switchInterface).toHaveBeenCalledWith(true, "header");
  });

  it("with live sessions or unsaved tabs, asks first and does not switch", async () => {
    live = 2;
    unsaved = 1;
    expect(await startHeaderSwitch("en")).toEqual({
      title: tw("openWorkspaceConfirm"),
      message: leaveWarning(2, 1),
      confirmLabel: leaveLabel(2),
    });
    expect(switchInterface).not.toHaveBeenCalled();
    await confirmHeaderSwitch();
    expect(switchInterface).toHaveBeenCalledWith(true, "header");
  });
});
