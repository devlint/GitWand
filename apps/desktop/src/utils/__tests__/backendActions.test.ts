/** v4 Actions: the argument name Tauri receives and the dev-server request. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const devFetch = vi.fn();
const tauriInvoke = vi.fn();
let tauri = false;

vi.mock("../backend-core", () => ({
  isTauri: () => tauri,
  devFetch: (...args: unknown[]) => devFetch(...args),
  tauriInvoke: (...args: unknown[]) => tauriInvoke(...args),
  DEV_SERVER: "http://localhost:3001",
  IPC_TIMEOUT: { DEFAULT: 30_000, NETWORK: 300_000, NONE: 0 },
}));

const okRes = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
const errRes = (status: number, json: unknown) => ({ ok: false, status, json: async () => json });
const listing = { repoRoot: "/r", files: [], truncated: false };

describe("runActionsList", () => {
  beforeEach(() => {
    vi.resetModules();
    devFetch.mockReset();
    tauriInvoke.mockReset();
    tauri = false;
  });

  it("dev: GETs /api/run-actions-list with the task path encoded", async () => {
    devFetch.mockResolvedValue(okRes(listing));
    const { runActionsList } = await import("../backend-actions");
    await expect(runActionsList("/a b/wt&x")).resolves.toEqual(listing);
    expect(devFetch).toHaveBeenCalledWith("http://localhost:3001/api/run-actions-list?taskPath=%2Fa+b%2Fwt%26x");
  });

  it("dev: a 400 {error} becomes a thrown Error with that sentence", async () => {
    devFetch.mockResolvedValue(errRes(400, { error: "The .gitwand/actions folder is a link: GitWand does not follow it." }));
    const { runActionsList } = await import("../backend-actions");
    await expect(runActionsList("/wt")).rejects.toThrow("The .gitwand/actions folder is a link: GitWand does not follow it.");
  });

  it("dev: an error without a body falls back to the status", async () => {
    devFetch.mockResolvedValue(errRes(500, null));
    const { runActionsList } = await import("../backend-actions");
    await expect(runActionsList("/wt")).rejects.toThrow("run actions list failed: 500");
  });

  it("tauri: invokes run_actions_list with taskPath", async () => {
    tauri = true;
    tauriInvoke.mockResolvedValue(listing);
    const { runActionsList } = await import("../backend-actions");
    await expect(runActionsList("/wt")).resolves.toEqual(listing);
    expect(tauriInvoke).toHaveBeenCalledWith("run_actions_list", { taskPath: "/wt" });
    expect(devFetch).not.toHaveBeenCalled();
  });
});

describe("runBotsList", () => {
  beforeEach(() => {
    vi.resetModules();
    devFetch.mockReset();
    tauriInvoke.mockReset();
    tauri = false;
  });

  it("dev: GETs /api/run-bots-list with the task path encoded", async () => {
    devFetch.mockResolvedValue(okRes(listing));
    const { runBotsList } = await import("../backend-actions");
    await expect(runBotsList("/a b/wt&x")).resolves.toEqual(listing);
    expect(devFetch).toHaveBeenCalledWith("http://localhost:3001/api/run-bots-list?taskPath=%2Fa+b%2Fwt%26x");
  });

  it("dev: a 400 {error} becomes a thrown Error with that sentence", async () => {
    devFetch.mockResolvedValue(errRes(400, { error: "The .gitwand/bots folder is a link: GitWand does not follow it." }));
    const { runBotsList } = await import("../backend-actions");
    await expect(runBotsList("/wt")).rejects.toThrow("The .gitwand/bots folder is a link: GitWand does not follow it.");
  });

  it("tauri: invokes run_bots_list with taskPath", async () => {
    tauri = true;
    tauriInvoke.mockResolvedValue(listing);
    const { runBotsList } = await import("../backend-actions");
    await expect(runBotsList("/wt")).resolves.toEqual(listing);
    expect(tauriInvoke).toHaveBeenCalledWith("run_bots_list", { taskPath: "/wt" });
    expect(devFetch).not.toHaveBeenCalled();
  });
});

describe("runBotCreate", () => {
  beforeEach(() => {
    vi.resetModules();
    devFetch.mockReset();
    tauriInvoke.mockReset();
    tauri = false;
  });
  const args = { taskPath: "/wt", name: "a.md", text: "t" };

  it("dev: POSTs the file and answers whether it was made", async () => {
    const { runBotCreate } = await import("../backend-actions");
    for (const made of [true, false]) {
      devFetch.mockResolvedValueOnce(okRes(made));
      await expect(runBotCreate("/wt", "a.md", "t")).resolves.toBe(made);
    }
    const [url, init] = devFetch.mock.calls[0];
    expect(url).toBe("http://localhost:3001/api/run-bot-create");
    expect(JSON.parse(init.body)).toEqual(args);
    devFetch.mockResolvedValueOnce(errRes(400, { error: "The .gitwand/bots path is not a folder." }));
    await expect(runBotCreate("/wt", "a.md", "t")).rejects.toThrow("The .gitwand/bots path is not a folder.");
  });

  it("tauri: invokes run_bot_create", async () => {
    tauri = true;
    tauriInvoke.mockResolvedValue(true);
    const { runBotCreate } = await import("../backend-actions");
    await expect(runBotCreate("/wt", "a.md", "t")).resolves.toBe(true);
    expect(tauriInvoke).toHaveBeenCalledWith("run_bot_create", args);
  });
});

describe("ghJobLogTail", () => {
  beforeEach(() => {
    vi.resetModules();
    devFetch.mockReset();
    tauriInvoke.mockReset();
    tauri = false;
  });
  const tail = { text: "boom\n", truncated: true };

  it("dev: GETs /api/gh-job-log-tail with cwd and jobId", async () => {
    devFetch.mockResolvedValue(okRes(tail));
    const { ghJobLogTail } = await import("../backend-actions");
    await expect(ghJobLogTail("/a b/r", 42)).resolves.toEqual(tail);
    expect(devFetch).toHaveBeenCalledWith("http://localhost:3001/api/gh-job-log-tail?cwd=%2Fa+b%2Fr&jobId=42");
  });

  it("dev: an {error} becomes a thrown Error", async () => {
    devFetch.mockResolvedValue(errRes(500, { error: "GitHub API 404" }));
    const { ghJobLogTail } = await import("../backend-actions");
    await expect(ghJobLogTail("/r", 1)).rejects.toThrow("GitHub API 404");
  });

  it("dev: an error without a body falls back to the status", async () => {
    devFetch.mockResolvedValue(errRes(502, null));
    const { ghJobLogTail } = await import("../backend-actions");
    await expect(ghJobLogTail("/r", 1)).rejects.toThrow("job log tail failed: 502");
  });

  it("tauri: invokes gh_job_log_tail with cwd and jobId on the network timeout", async () => {
    tauri = true;
    tauriInvoke.mockResolvedValue(tail);
    const { ghJobLogTail } = await import("../backend-actions");
    await expect(ghJobLogTail("/r", 42)).resolves.toEqual(tail);
    expect(tauriInvoke).toHaveBeenCalledWith("gh_job_log_tail", { cwd: "/r", jobId: 42 }, 300_000);
  });
});
