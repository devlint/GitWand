/**
 * The in-app update: download, the native question, install, relaunch. The
 * updater plugin is a stand-in; no update server is contacted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const check = vi.fn();
const relaunch = vi.fn();
const tauriInvoke = vi.fn();
let tauri = true;

vi.mock("../backend-core", () => ({
  isTauri: () => tauri,
  devFetch: vi.fn(),
  tauriInvoke: (...args: unknown[]) => tauriInvoke(...args),
  devPtyStream: vi.fn(),
  DEV_SERVER: "http://localhost:3001",
  IPC_TIMEOUT: { DEFAULT: 30_000, NETWORK: 300_000, NONE: 0 },
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: () => check() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: () => relaunch() }));

function update(version = "9.9.9") {
  return {
    available: true,
    version,
    body: "",
    download: vi.fn(async (_onEvent: (e: unknown) => void) => void calls.push("download")),
    install: vi.fn(async () => void calls.push("install")),
    downloadAndInstall: vi.fn(async () => void calls.push("downloadAndInstall")),
    close: vi.fn(async () => {}),
  };
}

/** The backend with `u` found by a check. */
async function found(u: ReturnType<typeof update>) {
  const backend = await import("../backend");
  check.mockResolvedValueOnce(u);
  expect(await backend.checkForUpdates()).toEqual({ version: u.version, body: "", installMethod: "auto" });
  return backend;
}

describe("installUpdate", () => {
  beforeEach(() => {
    vi.resetModules();
    calls.length = 0;
    tauri = true;
    check.mockReset();
    relaunch.mockReset().mockImplementation(async () => void calls.push("relaunch"));
    tauriInvoke.mockReset().mockImplementation(async (cmd: string) => {
      calls.push(cmd);
      return true;
    });
  });

  it("downloads, asks, installs and relaunches, in that order, and asks once", async () => {
    const { installUpdate } = await found(update());
    expect(await installUpdate()).toBe(true);
    expect(calls).toEqual(["download", "quit_confirm_update", "install", "relaunch"]);
  });

  it("reports the progress of the download, and its end without a length", async () => {
    const u = update();
    u.download.mockImplementationOnce(async (onEvent) => {
      onEvent({ event: "Started", data: { contentLength: 200 } });
      onEvent({ event: "Progress", data: { chunkLength: 50 } });
      onEvent({ event: "Progress", data: { chunkLength: 50 } });
      onEvent({ event: "Finished" });
    });
    const { installUpdate } = await found(u);
    const seen: number[] = [];
    await installUpdate((f) => seen.push(f));
    expect(seen).toEqual([0.25, 0.5, 1]);
  });

  it("“Later” installs nothing, and the same download is offered again", async () => {
    const u = update();
    const { installUpdate } = await found(u);
    tauriInvoke.mockResolvedValueOnce(false);
    expect(await installUpdate()).toBe(false);
    expect(calls).toEqual(["download"]);
    const seen: number[] = [];
    expect(await installUpdate((f) => seen.push(f))).toBe(true);
    expect(calls).toEqual(["download", "quit_confirm_update", "install", "relaunch"]);
    expect(u.download).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([1]);
  });

  it("a new check of the same version keeps the download; another version replaces it", async () => {
    const u = update();
    const { installUpdate, checkForUpdates } = await found(u);
    tauriInvoke.mockResolvedValueOnce(false);
    await installUpdate();
    const same = update();
    check.mockResolvedValueOnce(same);
    expect((await checkForUpdates())?.version).toBe("9.9.9");
    expect(same.close).toHaveBeenCalledTimes(1);
    tauriInvoke.mockResolvedValueOnce(false);
    await installUpdate();
    expect(same.download).not.toHaveBeenCalled();

    const newer = update("9.9.10");
    check.mockResolvedValueOnce(newer);
    expect((await checkForUpdates())?.version).toBe("9.9.10");
    expect(u.close).toHaveBeenCalledTimes(1);
    await installUpdate();
    expect(newer.download).toHaveBeenCalledTimes(1);
    expect(u.install).not.toHaveBeenCalled();
  });

  it("a failure to ask installs", async () => {
    const { installUpdate } = await found(update());
    tauriInvoke.mockRejectedValueOnce(new Error("no window"));
    expect(await installUpdate()).toBe(true);
    expect(calls).toEqual(["download", "install", "relaunch"]);
  });

  it("waits for the answer as long as it takes: a time limit would read as a yes", async () => {
    const { installUpdate } = await found(update());
    await installUpdate();
    expect(tauriInvoke).toHaveBeenCalledExactlyOnceWith("quit_confirm_update", {}, 0);
  });

  it("a check that ends during an install does not replace the update", async () => {
    const u = update();
    let end = () => {};
    u.download.mockImplementationOnce(() => new Promise((done) => (end = () => done(undefined))));
    const { installUpdate, checkForUpdates } = await found(u);
    const newer = update("9.9.10");
    let answer = (_: unknown) => {};
    check.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const late = checkForUpdates();
    const installing = installUpdate();
    await vi.waitFor(() => expect(u.download).toHaveBeenCalled());
    answer(newer);
    expect((await late)?.version).toBe("9.9.9");
    expect(u.close).not.toHaveBeenCalled();
    expect(newer.close).toHaveBeenCalledTimes(1);
    end();
    expect(await installing).toBe(true);
  });

  it("a failed download asks nothing, installs nothing, and can be tried again", async () => {
    const u = update();
    u.download.mockRejectedValueOnce(new Error("offline"));
    const { installUpdate } = await found(u);
    await expect(installUpdate()).rejects.toMatchObject({ step: "download" });
    expect(calls).toEqual([]);
    expect(await installUpdate()).toBe(true);
    expect(calls).toEqual(["download", "quit_confirm_update", "install", "relaunch"]);
  });

  it("a failed install does not relaunch, and the next try downloads again", async () => {
    const u = update();
    u.install.mockRejectedValueOnce(new Error("refused by the user"));
    const { installUpdate } = await found(u);
    await expect(installUpdate()).rejects.toMatchObject({ step: "install" });
    expect(calls).toEqual(["download", "quit_confirm_update"]);
    await installUpdate();
    expect(u.download).toHaveBeenCalledTimes(2);
  });

  it("a failed relaunch is told apart, and the next try only asks and relaunches", async () => {
    const { installUpdate } = await found(update());
    relaunch.mockRejectedValueOnce(new Error("gatekeeper"));
    await expect(installUpdate()).rejects.toMatchObject({ step: "relaunch" });
    calls.length = 0;
    await installUpdate();
    expect(calls).toEqual(["quit_confirm_update", "relaunch"]);
  });

  it("a second click joins the first; a check meanwhile changes nothing", async () => {
    const u = update();
    let end = () => {};
    u.download.mockImplementationOnce(() => new Promise((done) => (end = () => done(undefined))));
    const { installUpdate, checkForUpdates } = await found(u);
    const both = [installUpdate(), installUpdate()];
    await vi.waitFor(() => expect(u.download).toHaveBeenCalled());
    expect((await checkForUpdates())?.version).toBe("9.9.9");
    expect(check).toHaveBeenCalledTimes(1);
    end();
    expect(await Promise.all(both)).toEqual([true, true]);
    expect(u.download).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["quit_confirm_update", "install", "relaunch"]);
  });

  it("does nothing in the browser, nor without an update", async () => {
    const { installUpdate } = await import("../backend");
    expect(await installUpdate()).toBe(true);
    tauri = false;
    expect(await installUpdate()).toBe(true);
    expect(calls).toEqual([]);
  });
});
