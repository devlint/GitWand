/**
 * `ghMergePr` options (pin to a head, keep the branch), `ghPrReady` dev
 * fallback and the `mergeStateStatus` mapping of `ghPrDetail`.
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

const ok = { ok: true, status: 200, json: async () => ({ ok: true }) };
const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("ghMergePr / ghPrReady / ghPrDetail", () => {
  beforeEach(() => {
    devFetch.mockReset().mockResolvedValue(ok);
    tauriInvoke.mockReset().mockResolvedValue(undefined);
    tauri = false;
  });

  it("the classic Tauri call keeps its exact payload", async () => {
    tauri = true;
    const { ghMergePr } = await import("../backend-pr");
    await ghMergePr("/r", 7, "squash");
    expect(tauriInvoke).toHaveBeenCalledWith("gh_merge_pr", { cwd: "/r", number: 7, method: "squash" });
  });

  it("sends the pin and keepBranch over Tauri and to the dev route", async () => {
    const { ghMergePr } = await import("../backend-pr");
    tauri = true;
    await ghMergePr("/r", 7, "merge", { matchHeadSha: SHA, keepBranch: true });
    expect(tauriInvoke).toHaveBeenCalledWith("gh_merge_pr", {
      cwd: "/r", number: 7, method: "merge", matchHeadSha: SHA, keepBranch: true,
    });
    tauri = false;
    await ghMergePr("/r", 7, "merge", { matchHeadSha: SHA, keepBranch: true });
    const body = JSON.parse(devFetch.mock.calls[0][1].body);
    expect(body).toEqual({ cwd: "/r", number: 7, method: "merge", matchHeadSha: SHA, keepBranch: true });
  });

  it("ghPrReady posts to the dev route instead of throwing", async () => {
    const { ghPrReady } = await import("../backend-pr");
    await ghPrReady("/r", 9);
    expect(devFetch.mock.calls[0][0]).toBe("http://localhost:3001/api/gh-pr-ready");
    expect(JSON.parse(devFetch.mock.calls[0][1].body)).toEqual({ cwd: "/r", number: 9 });
  });

  it("ghPrDetail maps merge_state_status", async () => {
    tauri = true;
    tauriInvoke.mockResolvedValue({
      number: 1, title: "", body: "", state: "open", author: "", branch: "", base: "",
      draft: false, created_at: "", updated_at: "", merged_at: "", url: "", additions: 0,
      deletions: 0, changed_files: 0, comments: 0, review_comments: 0, labels: [],
      reviewers: [], mergeable: "MERGEABLE", merge_state_status: "BLOCKED",
      checks_status: "", can_merge: null,
    });
    const { ghPrDetail } = await import("../backend-pr");
    expect((await ghPrDetail("/r", 1)).mergeStateStatus).toBe("BLOCKED");
  });

  it("ghPrDetail maps merge_state_status in dev mode, empty when the route gives none", async () => {
    const raw = { number: 1, state: "OPEN", mergeable: "MERGEABLE", can_merge: null };
    devFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...raw, merge_state_status: "BEHIND" }) });
    devFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => raw });
    const { ghPrDetail } = await import("../backend-pr");
    expect((await ghPrDetail("/r", 1)).mergeStateStatus).toBe("BEHIND");
    expect((await ghPrDetail("/r", 1)).mergeStateStatus).toBe("");
  });

  it("a refused pin (not 40 hex) surfaces the backend's refusal, dev route and Tauri", async () => {
    const { ghMergePr } = await import("../backend-pr");
    devFetch.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: "invalid head sha" }) });
    await expect(ghMergePr("/r", 7, "merge", { matchHeadSha: "HEAD~1" })).rejects.toThrow("invalid head sha");
    expect(JSON.parse(devFetch.mock.calls[0][1].body).matchHeadSha).toBe("HEAD~1");
    tauri = true;
    tauriInvoke.mockRejectedValue(new Error("invalid head sha"));
    await expect(ghMergePr("/r", 7, "merge", { matchHeadSha: "HEAD~1" })).rejects.toThrow("invalid head sha");
  });
});
