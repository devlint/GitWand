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
  holdRepoTicks,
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

  it("a remote the backend refuses (no longer one of the repository's) could not be checked", async () => {
    const fetch = vi.fn(async () => Promise.reject(new Error("not a remote of this repository: gone")));
    await repoFetch("/a", fetch, { readRemotes, online }, ["gone"]);
    expect(repoFetchMeta("/a").value).toMatchObject({ lastOk: null, lastError: "failed" });
  });

  it("classifies by the error text: network causes are offline, a 403 is failed", async () => {
    const msg = (m: string, thrown: boolean) => async (): Promise<GitPushPullResult> => {
      if (thrown) throw new Error(m);
      return { success: false, message: m };
    };
    const deps = { readRemotes, online };
    const kind = async (repo: string, fn: () => Promise<GitPushPullResult>) => {
      await repoFetch(repo, fn, deps);
      return repoFetchMeta(repo).value.lastError;
    };
    const dns = "fatal: unable to access 'https://x/': Could not resolve host: x";
    expect(await kind("/r1", msg(dns, false))).toBe("offline");
    expect(await kind("/r2", msg(dns, true))).toBe("offline");
    expect(await kind("/r4", msg("fatal: unable to access 'https://x/': Failed to connect to x port 443 after 10 ms: Couldn't connect to server", false))).toBe("offline");
    expect(await kind("/r3", msg("fatal: unable to access 'https://x/': The requested URL returned error: 403", false))).toBe("failed");
  });

  it("does not probe the network on success", async () => {
    const f = fakeFetch();
    const probe = vi.fn(async () => true);
    await repoFetch("/a", f.fn, { readRemotes, online: probe });
    expect(probe).not.toHaveBeenCalled();
  });

  it("a re-show while the remote read is pending re-reads the remotes", async () => {
    const f = fakeFetch();
    const repo = ref<string | null>("/a");
    let release!: (v: string) => void;
    const reads: string[] = [];
    const p = mount({
      repo,
      fetch: f.fn,
      readRemotes: (r) => {
        reads.push(r);
        return reads.length === 1 ? new Promise<string>((res) => (release = res)) : Promise.resolve("origin");
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    repo.value = null;
    await nextTick();
    repo.value = "/a";
    await nextTick();
    release("");
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveLength(2);
    expect(p.meta.value.hasRemote).toBe(true);
    p.stop();
  });

  it("fetchNow pushes the next tick 30 s past itself", async () => {
    const f = fakeFetch();
    const p = mount({ repo: ref("/a"), fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(20_000);
    await p.fetchNow();
    expect(f.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(f.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.calls).toHaveLength(3);
    p.stop();
  });

  it("disposing the scope stops the timer", async () => {
    const f = fakeFetch();
    const p = mount({ repo: ref("/a"), fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    p.stop();
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 3);
    expect(f.calls).toHaveLength(1);
  });

  it("a direct A to B switch while A's timer is pending fetches only B afterwards", async () => {
    const f = fakeFetch();
    const repo = ref<string | null>("/a");
    const p = mount({ repo, fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    repo.value = "/b";
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 2);
    expect(f.calls).toEqual(["/a", "/b", "/b", "/b"]);
    p.stop();
  });

  it("a repo change while a fetch is in flight: the late result writes only the first repo's meta", async () => {
    const f = fakeFetch();
    const release = f.holdOn();
    const repo = ref<string | null>("/a");
    let t = 5000;
    const p = mount({ repo, fetch: f.fn, now: () => t });
    await vi.advanceTimersByTimeAsync(0);
    repo.value = "/b";
    await nextTick();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(repoFetchMeta("/a").value.lastOk).toBe(5000);
    expect(repoFetchMeta("/b").value.lastOk).toBe(5000); // B's own fetch, started after the release
    expect(f.calls).toEqual(["/a", "/b"]);
    p.stop();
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

  it("a fetch brings the remote commit so HEAD..@{u} counts 1", async () => {
    vi.useRealTimers();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gw-fetch-")));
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

  describe("the remotes to fetch (the task's upstream, the target's)", () => {
    function remoteFetch(fail: string | null = null) {
      const calls: Array<[string, string | undefined]> = [];
      const fn = async (repo: string, remote?: string): Promise<GitPushPullResult> => {
        calls.push([repo, remote]);
        return remote === fail ? { success: false, message: "boom" } : OK;
      };
      return { fn, calls };
    }

    it("each remote is fetched by name, in one run; an empty list is git's default", async () => {
      const f = remoteFetch();
      const remotes = ref<string[] | null>(["upstream", "origin"]);
      const p = mount({ repo: ref("/a"), fetch: f.fn, remotes: () => remotes.value });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toEqual([["/a", "upstream"], ["/a", "origin"]]);
      expect(p.meta.value.lastOk).not.toBeNull();
      remotes.value = [];
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls[f.calls.length - 1]).toEqual(["/a", undefined]);
      p.stop();
    });

    it("unknown remotes (null): the fetch waits, then runs once they are known", async () => {
      const f = remoteFetch();
      const remotes = ref<string[] | null>(null);
      const p = mount({ repo: ref("/a"), fetch: f.fn, remotes: () => remotes.value });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toEqual([]);
      remotes.value = ["upstream"];
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toEqual([["/a", "upstream"]]);
      p.stop();
    });

    it("a change of the set fetches at once; the same set does not", async () => {
      const f = remoteFetch();
      const remotes = ref<string[] | null>(["origin"]);
      const p = mount({ repo: ref("/a"), fetch: f.fn, remotes: () => remotes.value });
      await vi.advanceTimersByTimeAsync(0);
      remotes.value = ["origin"];
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls).toHaveLength(1);
      remotes.value = ["origin", "upstream"];
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls.slice(1)).toEqual([["/a", "origin"], ["/a", "upstream"]]);
      p.stop();
    });

    it("one remote failing fails the run: lastOk stays, the error is classified", async () => {
      const f = remoteFetch("upstream");
      const p = mount({ repo: ref("/a"), fetch: f.fn, remotes: () => ["origin", "upstream"] });
      await vi.advanceTimersByTimeAsync(0);
      expect(p.meta.value).toMatchObject({ lastOk: null, lastError: "failed" });
      p.stop();
    });

    it("a call for remotes the running fetch does not cover runs after it, never beside it", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const log: string[] = [];
      const fn = async (_repo: string, remote?: string): Promise<GitPushPullResult> => {
        log.push(`start ${remote}`);
        if (remote === "origin") await gate;
        log.push(`end ${remote}`);
        return OK;
      };
      const first = repoFetch("/a", fn, { readRemotes, online }, ["origin"]);
      const joined = repoFetch("/a", fn, { readRemotes, online }, ["origin"]);
      const after = repoFetch("/a", fn, { readRemotes, online }, ["upstream"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toEqual(["start origin"]);
      release();
      await Promise.all([first, joined, after]);
      expect(log).toEqual(["start origin", "end origin", "start upstream", "end upstream"]);
    });
  });

  it("a pull or push holding the repository: ticks skip their fetch until released, a click still fetches", async () => {
    const f = fakeFetch();
    const p = mount({ repo: ref("/a"), fetch: f.fn });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toHaveLength(1);
    const release = holdRepoTicks("/a");
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 2);
    expect(f.calls).toHaveLength(1);
    await p.fetchNow();
    expect(f.calls).toHaveLength(2);
    release();
    release(); // twice: still one hold released
    await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS);
    expect(f.calls).toHaveLength(3);
    p.stop();
  });

  it("a queued call: whenRepoIdle waits for it too; held when its turn comes, it is skipped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let releaseUp!: () => void;
    const gateUp = new Promise<void>((r) => (releaseUp = r));
    const log: string[] = [];
    const fn = async (_repo: string, remote?: string): Promise<GitPushPullResult> => {
      log.push(`fetch ${remote}`);
      await (remote === "origin" ? gate : gateUp);
      return OK;
    };
    void repoFetch("/a", fn, { readRemotes, online }, ["origin"]);
    const queued = repoFetch("/a", fn, { readRemotes, online }, ["upstream"]);
    let idle = false;
    void whenRepoIdle("/a").then(() => (idle = true));
    release();
    await vi.advanceTimersByTimeAsync(0);
    // The first fetch is over, the queued one runs: not idle yet.
    expect(log).toEqual(["fetch origin", "fetch upstream"]);
    expect(idle).toBe(false);
    releaseUp();
    await queued;
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["fetch origin", "fetch upstream"]);
    expect(idle).toBe(true);

    // Same again, but a pull holds the repository before the queued call's turn: skipped.
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    log.length = 0;
    void repoFetch("/a", async (_r, remote) => {
      log.push(`fetch ${remote}`);
      await gate2;
      return OK;
    }, { readRemotes, online }, ["origin"]);
    const skipped = repoFetch("/a", async (_r, remote) => {
      log.push(`fetch ${remote}`);
      return OK;
    }, { readRemotes, online }, ["upstream"]);
    const hold = holdRepoTicks("/a");
    release2();
    await skipped;
    expect(log).toEqual(["fetch origin"]);
    hold();
  });
});
