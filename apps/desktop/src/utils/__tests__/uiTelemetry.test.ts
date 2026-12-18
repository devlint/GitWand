import { describe, it, expect, vi, beforeEach } from "vitest";

const telemetryTrackUi = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../backend-ai", () => ({ telemetryTrackUi: (...a: unknown[]) => telemetryTrackUi(...a) }));

import { trackUiOpened, trackUiSwitched } from "../uiTelemetry";

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe("uiTelemetry", () => {
  beforeEach(() => telemetryTrackUi.mockClear());

  it("reports the interface a window opens in once: a plain reload is not a new opening", async () => {
    const s = memoryStorage();
    await trackUiOpened("classic", s);
    await trackUiOpened("classic", s);
    expect(telemetryTrackUi).toHaveBeenCalledTimes(1);
    expect(telemetryTrackUi).toHaveBeenCalledWith("ui_opened", "classic");
  });

  it("reports again after a switch reloaded into the other interface", async () => {
    const s = memoryStorage();
    await trackUiOpened("classic", s);
    await trackUiOpened("workspace", s);
    expect(telemetryTrackUi.mock.calls).toEqual([["ui_opened", "classic"], ["ui_opened", "workspace"]]);
  });

  it("reports every load when there is no storage", async () => {
    await trackUiOpened("workspace", null);
    await trackUiOpened("workspace", null);
    expect(telemetryTrackUi).toHaveBeenCalledTimes(2);
  });

  it("a switch carries its target and the control it came from", async () => {
    await trackUiSwitched("workspace", "header");
    expect(telemetryTrackUi).toHaveBeenCalledWith("ui_switched", "workspace", "header");
  });

  it("never throws when the backend refuses", async () => {
    telemetryTrackUi.mockRejectedValueOnce(new Error("no"));
    await expect(trackUiSwitched("classic", "workspace")).resolves.toBeUndefined();
  });
});
