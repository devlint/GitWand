/**
 * v4 Files mode — task-changes IPC wrappers: the argument names each backend
 * receives (Tauri camelCase -> Rust snake_case) and the dev-server GET query.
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

describe("task changes wrappers", () => {
  beforeEach(() => {
    vi.resetModules();
    devFetch.mockReset();
    tauriInvoke.mockReset();
    tauri = false;
  });

  it("invokes task_changes under Tauri", async () => {
    tauri = true;
    tauriInvoke.mockResolvedValue({ files: [] });
    const { taskChanges } = await import("../backend-task-changes");
    await expect(taskChanges("/wt")).resolves.toEqual({ files: [] });
    expect(tauriInvoke).toHaveBeenCalledWith("task_changes", { cwd: "/wt" });
  });

  it("invokes task_file_diff with camelCase arguments under Tauri", async () => {
    tauri = true;
    tauriInvoke.mockResolvedValue({ path: "b.ts", hunks: [] });
    const { taskFileDiff } = await import("../backend-task-changes");
    await taskFileDiff("/wt", "b.ts", "abc", "a.ts");
    expect(tauriInvoke).toHaveBeenCalledWith("task_file_diff", {
      cwd: "/wt",
      path: "b.ts",
      mergeBase: "abc",
      oldPath: "a.ts",
    });
    for (const none of [undefined, ""]) {
      await taskFileDiff("/wt", "b.ts", "abc", none);
      expect(tauriInvoke).toHaveBeenLastCalledWith("task_file_diff", {
        cwd: "/wt",
        path: "b.ts",
        mergeBase: "abc",
        oldPath: null,
      });
    }
  });

  it("GETs /api/task-changes in the dev server", async () => {
    devFetch.mockResolvedValue(okRes({ files: [] }));
    const { taskChanges } = await import("../backend-task-changes");
    await taskChanges("/wt dir");
    const [url, init] = devFetch.mock.calls[0];
    expect(url).toBe("http://localhost:3001/api/task-changes?cwd=%2Fwt+dir");
    expect(init).toEqual({ method: "GET" });
  });

  it("GETs /api/task-file-diff, oldPath only when given", async () => {
    devFetch.mockResolvedValue(okRes({ path: "b.ts", hunks: [] }));
    const { taskFileDiff } = await import("../backend-task-changes");
    await taskFileDiff("/wt", "b.ts", "abc", "a.ts");
    const q = new URL(devFetch.mock.calls[0][0] as string).searchParams;
    expect(Object.fromEntries(q)).toEqual({ cwd: "/wt", path: "b.ts", mergeBase: "abc", oldPath: "a.ts" });
    await taskFileDiff("/wt", "b.ts", "abc");
    const q2 = new URL(devFetch.mock.calls[1][0] as string).searchParams;
    expect(q2.has("oldPath")).toBe(false);
    await taskFileDiff("/wt", "b.ts", "abc", "");
    expect(new URL(devFetch.mock.calls[2][0] as string).searchParams.has("oldPath")).toBe(false);
  });

  it("surfaces the dev server's own error message", async () => {
    devFetch.mockResolvedValue(errRes(400, { error: "invalid cwd" }));
    const { taskChanges } = await import("../backend-task-changes");
    await expect(taskChanges("/x")).rejects.toThrow("invalid cwd");
  });
});
