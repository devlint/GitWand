import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  checkForUpdates: vi.fn(async () => null),
  fetchBetaUpdate: vi.fn(async () => null),
  installUpdate: vi.fn(async () => true),
  openExternalUrl: vi.fn(async () => {}),
}));

import { useUpdateCheck } from "../useUpdateCheck";
import { checkForUpdates, fetchBetaUpdate, installUpdate, openExternalUrl, type UpdateInfo } from "../../utils/backend";

const STABLE: UpdateInfo = { version: "9.9.9", body: "", installMethod: "auto" };
const BETA: UpdateInfo = { version: "9.9.9-beta.1", body: "", installMethod: "manual", downloadUrl: "https://example.test/rel" };

function modal() {
  return { setProgress: vi.fn(), setError: vi.fn(), setIdle: vi.fn() };
}

describe("useUpdateCheck", () => {
  beforeEach(() => vi.clearAllMocks());

  it("the stable channel asks the updater plugin", async () => {
    vi.mocked(checkForUpdates).mockResolvedValueOnce(STABLE);
    const u = useUpdateCheck(() => "stable");
    await u.runUpdateCheck();
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    expect(fetchBetaUpdate).not.toHaveBeenCalled();
    expect(u.pendingUpdate.value).toEqual(STABLE);
  });

  it("no channel set is the stable channel", async () => {
    const u = useUpdateCheck(() => undefined);
    await u.runUpdateCheck();
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("the beta channel fetches the beta manifest with the running version", async () => {
    vi.mocked(fetchBetaUpdate).mockResolvedValueOnce(BETA);
    const u = useUpdateCheck(() => "beta");
    await u.runUpdateCheck();
    expect(fetchBetaUpdate).toHaveBeenCalledWith(__APP_VERSION__);
    expect(checkForUpdates).not.toHaveBeenCalled();
    expect(u.pendingUpdate.value).toEqual(BETA);
  });

  it("no update leaves nothing pending", async () => {
    const u = useUpdateCheck(() => "stable");
    await u.runUpdateCheck();
    expect(u.pendingUpdate.value).toBeNull();
  });

  it("a manual install opens the download page and clears the pending update", async () => {
    const u = useUpdateCheck(() => "beta");
    u.pendingUpdate.value = BETA;
    await u.onInstallUpdate();
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.test/rel");
    expect(installUpdate).not.toHaveBeenCalled();
    expect(u.pendingUpdate.value).toBeNull();
  });

  it("an automatic install reports its progress to the modal and clears the pending update", async () => {
    vi.mocked(installUpdate).mockImplementationOnce(async (onProgress) => {
      onProgress?.(0.5);
      onProgress?.(1);
      return true;
    });
    const u = useUpdateCheck(() => "stable");
    const m = modal();
    u.updateModalRef.value = m;
    u.pendingUpdate.value = STABLE;
    await u.onInstallUpdate();
    expect(m.setProgress.mock.calls).toEqual([[0.5], [1]]);
    expect(m.setError).not.toHaveBeenCalled();
    expect(u.pendingUpdate.value).toBeNull();
  });

  it("“Later” leaves the update pending, and the modal ready", async () => {
    vi.mocked(installUpdate).mockResolvedValueOnce(false);
    const u = useUpdateCheck(() => "stable");
    const m = modal();
    u.updateModalRef.value = m;
    u.pendingUpdate.value = STABLE;
    await u.onInstallUpdate();
    expect(m.setIdle).toHaveBeenCalledTimes(1);
    expect(m.setError).not.toHaveBeenCalled();
    expect(u.pendingUpdate.value).toEqual(STABLE);
  });

  it("a failure is said by the modal, which stays to say it", async () => {
    // The last one: the code of the install itself could not be loaded.
    for (const [err, step] of [
      [Object.assign(new Error("offline"), { step: "download" }), "download"],
      [Object.assign(new Error("refused"), { step: "install" }), "install"],
      [Object.assign(new Error("gatekeeper"), { step: "relaunch" }), "relaunch"],
      [new Error("chunk"), "download"],
    ] as const) {
      vi.mocked(installUpdate).mockRejectedValueOnce(err);
      const u = useUpdateCheck(() => "stable");
      const m = modal();
      u.updateModalRef.value = m;
      u.pendingUpdate.value = STABLE;
      await u.onInstallUpdate();
      expect(m.setError).toHaveBeenCalledExactlyOnceWith(step);
      expect(u.pendingUpdate.value).toEqual(STABLE);
    }
  });
});
