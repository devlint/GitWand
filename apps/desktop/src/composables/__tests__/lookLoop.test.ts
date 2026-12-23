// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRepoAdmission } from "../useRepoAdmission";

/** The real backend module over a fake IPC: the looks' refusals take the way every command's do. */
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  delete (window as never as Record<string, unknown>).__TAURI_INTERNALS__;
});

it("two submodule tabs whose repositories are closed: looked at once, not for ever", async () => {
  localStorage.setItem(
    "gitwand-submodule-tabs",
    JSON.stringify([["/p1/s", { repo: "/p1", path: "s" }], ["/p2/s", { repo: "/p2", path: "s" }]]),
  );
  const calls: string[] = [];
  const invoke = async (cmd: string, args: { paths?: string[]; cwd?: string }) => {
    calls.push(cmd);
    if (cmd === "git_check_embedded_repo") throw `repo-not-opened: ${args.cwd}`;
    return args.paths!.map((path) => ({ path, state: "admitted", isRoot: false, folder: path }));
  };
  (window as never as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
  const a = useRepoAdmission();
  await a.refresh(["/p1/s", "/p2/s", "/plain"]);
  expect([a.blockOf("/p1/s"), a.blockOf("/p2/s"), a.blockOf("/plain")]).toEqual(["unchecked", "unchecked", null]);
  await vi.advanceTimersByTimeAsync(60_000);
  const count = (cmd: string) => calls.filter((c) => c === cmd).length;
  expect([count("repo_admission_check"), count("git_check_embedded_repo")]).toEqual([3, 2]);
});
