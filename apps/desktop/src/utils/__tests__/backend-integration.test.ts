/**
 * v4 Integration mode — gitAheadBehind wrapper: Tauri arguments and the
 * dev-server GET query, with the server's error text surfaced.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const devFetch = vi.fn();
const tauriInvoke = vi.fn();
let tauri = false;

vi.mock("../backend-core", () => ({
  isTauri: () => tauri,
  devFetch: (...args: unknown[]) => devFetch(...args),
  tauriInvoke: (...args: unknown[]) => tauriInvoke(...args),
  DEV_SERVER: "http://localhost:3001",
}));

const okRes = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
const errRes = (status: number, json: unknown) => ({ ok: false, status, json: async () => json });

describe("gitAheadBehind", () => {
  beforeEach(() => {
    vi.resetModules();
    devFetch.mockReset();
    tauriInvoke.mockReset();
    tauri = false;
  });

  it("invokes git_ahead_behind under Tauri", async () => {
    tauri = true;
    const standing = { oid: "a", headOid: "b", ahead: 1, behind: 2, localBranch: true, upstream: null, remote: null };
    tauriInvoke.mockResolvedValue(standing);
    const { gitAheadBehind } = await import("../backend-integration");
    await expect(gitAheadBehind("/r", "main")).resolves.toEqual(standing);
    expect(tauriInvoke).toHaveBeenCalledWith("git_ahead_behind", { cwd: "/r", ref: "main" });
  });

  it("dev request carries cwd and ref", async () => {
    devFetch.mockResolvedValue(okRes({ ahead: 0, behind: 0 }));
    const { gitAheadBehind } = await import("../backend-integration");
    await gitAheadBehind("/r", "origin/main");
    expect(devFetch).toHaveBeenCalledWith(
      "http://localhost:3001/api/git-ahead-behind?cwd=%2Fr&ref=origin%2Fmain",
      { method: "GET" },
    );
  });

  it("dev error surfaces the server message", async () => {
    devFetch.mockResolvedValue(errRes(400, { error: "unknown ref: x" }));
    const { gitAheadBehind } = await import("../backend-integration");
    await expect(gitAheadBehind("/r", "x")).rejects.toThrow("unknown ref: x");
  });
});
