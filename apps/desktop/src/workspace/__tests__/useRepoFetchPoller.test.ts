import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPushPullResult } from "../../utils/backend";
import {
  FETCH_INTERVAL_MS,
  _resetRepoFetch,
  repoFetch,
  repoFetchMeta,
  useRepoFetchPoller,
  whenRepoIdle,
} from "../useRepoFetchPoller";

const OK: GitPushPullResult = { success: true, message: "" };
const readRemotes = async () => "origin\n";
const online = async () => true;

function fakeFetch() {
  const calls: string[] = [];
  let hold: Promise<void> | null = null;
  let fail = false;
  const fn = async (repo: string): Promise<GitPushPullResult> => {
    calls.push(repo);
    if (hold) await hold;
    if (fail) throw new Error("boom");
    return OK;
  };
  return {
    fn,
    calls,
    holdOn() {
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      return () => {
        hold = null;
        release();
      };
    },
    failOn(v: boolean) {
      fail = v;
    },
  };
}

function mount(o: Parameters<typeof useRepoFetchPoller>[0]) {
  const scope = effectScope();
  const r = scope.run(() => useRepoFetchPoller({ readRemotes, online, ...o }))!;
  return { ...r, stop: () => scope.stop() };
}

beforeEach(() => {
  vi.useFakeTimers();
  _resetRepoFetch();
});
afterEach(() => vi.useRealTimers());

describe("useRepoFetchPoller", () => {
  it("fetches on show, then every 30 s", async () => {
    const f = fakeFetch();
    const p = mount({ repo: ref("/a"), fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS);
    expect(f.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS);
    expect(f.calls).toHaveLength(3);
    p.stop();
  });

  it("stops when the repo becomes null, restarts for a new repo", async () => {
    const f = fakeFetch();
    const repo = ref<string | null>("/a");
    const p = mount({ repo, fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    repo.value = null;
    await nextTick();
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 2);
    expect(f.calls).toEqual(["/a"]);
    repo.value = "/b";
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toEqual(["/a", "/b"]);
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS);
    expect(f.calls).toEqual(["/a", "/b", "/b"]);
    p.stop();
  });

  it("no fetch while hidden; a return after 30 s fetches at once, before 30 s waits for the tick", async () => {
    const f = fakeFetch();
    const visible = ref(true);
    const p = mount({ repo: ref("/a"), visible, fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    visible.value = false;
    await nextTick();
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 3);
    expect(f.calls).toHaveLength(1);
    visible.value = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toHaveLength(2);
    // hide again, return after 10 s: waits for the remaining 20 s
    visible.value = false;
    await nextTick();
    await vi.advanceTimersByTimeAsync(10_000);
    visible.value = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS - 10_000);
    expect(f.calls).toHaveLength(3);
    p.stop();
  });

  it("two pollers on one repo share one fetch", async () => {
    const f = fakeFetch();
    const release = f.holdOn();
    const a = mount({ repo: ref("/a"), fetch: f.fn });
    const b = mount({ repo: ref("/a"), fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    const pa = a.fetchNow();
    const pb = b.fetchNow();
    expect(f.calls).toHaveLength(1);
    release();
    await Promise.all([pa, pb]);
    a.stop();
    b.stop();
  });

  it("whenRepoIdle resolves after the in-flight fetch", async () => {
    const f = fakeFetch();
    const release = f.holdOn();
    const p = repoFetch("/a", f.fn, { readRemotes, online });
    let idle = false;
    void whenRepoIdle("/a").then(() => (idle = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).toBe(false);
    release();
    await p;
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).toBe(true);
  });

  it("a failure keeps lastOk and sets lastError failed; offline is reported as offline", async () => {
    const f = fakeFetch();
    let t = 1000;
    const deps = { readRemotes, online, now: () => t };
    await repoFetch("/a", f.fn, deps);
    expect(repoFetchMeta("/a").value).toMatchObject({ lastOk: 1000, lastError: null });
    t = 2000;
    f.failOn(true);
    await repoFetch("/a", f.fn, deps);
    expect(repoFetchMeta("/a").value).toMatchObject({ lastOk: 1000, lastError: "failed" });
    await repoFetch("/a", f.fn, { ...deps, online: async () => false });
    expect(repoFetchMeta("/a").value).toMatchObject({ lastOk: 1000, lastError: "offline" });
  });

  it("a repository without a remote is checked once and never fetched", async () => {
    const f = fakeFetch();
    const p = mount({ repo: ref("/a"), fetch: f.fn, readRemotes: async () => "" });
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 2);
    expect(f.calls).toHaveLength(0);
    expect(p.meta.value.hasRemote).toBe(false);
    p.stop();
  });
});

describe("repoFetch with real repositories", () => {
  const ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "GitWand Test", GIT_AUTHOR_EMAIL: "test@gitwand.test",
    GIT_COMMITTER_NAME: "GitWand Test", GIT_COMMITTER_EMAIL: "test@gitwand.test",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gw-fetch-")));
  afterEach(() => undefined);

  it("a fetch brings the remote commit so HEAD..@{u} counts 1", async () => {
    vi.useRealTimers();
    try {
      const bare = join(root, "bare.git");
      git(root, "init", "-q", "--bare", "-b", "main", bare);
      const one = join(root, "one");
      git(root, "clone", "-q", bare, one);
      writeFileSync(join(one, "a.txt"), "0\n");
      git(one, "add", "a.txt");
      git(one, "commit", "-q", "-m", "init");
      git(one, "push", "-q", "-u", "origin", "HEAD:main");
      const two = join(root, "two");
      git(root, "clone", "-q", bare, two);
      writeFileSync(join(two, "b.txt"), "1\n");
      git(two, "add", "b.txt");
      git(two, "commit", "-q", "-m", "second");
      git(two, "push", "-q", "origin", "HEAD:main");
      expect(git(one, "rev-list", "--count", "HEAD..@{u}")).toBe("0");

      await repoFetch(
        one,
        async (r) => {
          git(r, "fetch", "-q");
          return OK;
        },
        { readRemotes: async (r) => git(r, "remote"), online },
      );
      expect(git(one, "rev-list", "--count", "HEAD..@{u}")).toBe("1");
      expect(repoFetchMeta(one).value.lastError).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
