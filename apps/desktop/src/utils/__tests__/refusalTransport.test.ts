// @vitest-environment jsdom
/**
 * The backend's `repo-not-opened: <path>` becomes one worded error where every
 * command passes, so that no interface can show the raw text, and the folders
 * known to the page are checked again. In dev:web, whose server keeps its list
 * in memory, a restart is repaired first.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { devFetch, devPtyStream, devWatchRepoOpen, tauriInvoke, _cb } from "../backend-core";
import {
  gitRemoteInfo, pathExists, readGitwandrc, repoAdmissionCheck, workspaceFetchAll, workspaceIssuesAll, workspacePrsAll, workspacePullAll, workspaceStatusAll, workspaceWipAll,
} from "../backend";
import { ghMyPrs } from "../backend-my-prs";
import { onRepoRefused, repoNotOpenedPath, RepoNotOpenedError } from "../repoRefusal";
import { t } from "../../composables/useI18n";
import { useRepoTabs } from "../../composables/useRepoTabs";

const win = window as unknown as { __TAURI_INTERNALS__?: { invoke: unknown } };
const refused = vi.fn();
const WORDED = (path: string) => `${t("repoAccess.notOpened")} ${path}`;

beforeEach(() => {
  refused.mockReset();
  onRepoRefused(refused);
  _cb.openUntil = _cb.failures = 0;
});
afterEach(() => {
  delete win.__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

describe("in the app", () => {
  it.each([undefined, 0])("a refusal is worded, whatever the caller shows, and reported (timeout %s)", async (timeout) => {
    win.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("repo-not-opened: /a/my repo") };
    const err = await caught(tauriInvoke("git_status", {}, timeout));
    expect(err).toBeInstanceOf(RepoNotOpenedError);
    expect((err as Error).message).toBe(WORDED("/a/my repo"));
    expect(String(err)).toBe(WORDED("/a/my repo"));
    expect(repoNotOpenedPath(err)).toBe("/a/my repo");
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("another error is passed on as it came", async () => {
    win.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("cwd does not resolve") };
    expect(await caught(tauriInvoke("git_status"))).toBe("cwd does not resolve");
    expect(refused).not.toHaveBeenCalled();
  });
});

describe("a view over several repositories", () => {
  const repos = [{ path: "/r", name: "r" }, { path: "/s", name: "s" }];
  const row = { prs: [], issues: [], authored: [], reviewRequested: [], assigned: [], changed_files: [] };
  const rows = [{ ...row, error: "repo-not-opened: /r" }, { ...row, error: null }];
  const views: [string, () => Promise<{ error?: string | null }[]>][] = [
    ["status", () => workspaceStatusAll(repos)],
    ["fetch", () => workspaceFetchAll(repos)],
    ["pull", () => workspacePullAll(repos)],
    ["wip", () => workspaceWipAll(repos)],
    ["prs", () => workspacePrsAll(repos)],
    ["issues", () => workspaceIssuesAll(repos, "")],
    ["my prs", () => ghMyPrs(["/r", "/s"], [])],
  ];
  it.each(views)("words and reports the refused row, and keeps the others (%s)", async (_name, view) => {
    win.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(rows) };
    expect((await view()).map((r) => r.error)).toEqual([WORDED("/r"), null]);
    expect(refused).toHaveBeenCalledTimes(1);
    delete win.__TAURI_INTERNALS__;
    vi.stubGlobal("fetch", async () => Response.json(rows));
    expect((await view()).map((r) => r.error)).toEqual([WORDED("/r"), null]);
    expect(refused).toHaveBeenCalledTimes(2);
  });
});

describe("in dev:web", () => {
  /** A dev-server that admits nothing until it is given the folders. */
  function server(accepts: boolean) {
    let open = false;
    const calls: [string, unknown][] = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      calls.push([path, init?.body ? JSON.parse(String(init.body)) : null]);
      if (path === "/api/repo-admit-listed") {
        open = accepts;
        return Response.json(accepts ? {} : { error: "already asked" }, { status: accepts ? 200 : 400 });
      }
      if (path === "/api/repo-admission-check") return Response.json([{ path: "/r", state: open ? "admitted" : "not-opened" }]);
      return open ? Response.json({ ok: 1 }) : Response.json({ error: "repo-not-opened: /r" }, { status: 400 });
    });
    return calls;
  }
  const tabs = useRepoTabs();
  beforeEach(() => tabs.openTab("/r"));

  it("a server that restarted gets the page's folders again, once for a burst, and the commands go through", async () => {
    const calls = server(true);
    const answers = await Promise.all([1, 2, 3].map(() => devFetch("http://localhost:3001/api/x")));
    expect(await Promise.all(answers.map((r) => r.json()))).toEqual([{ ok: 1 }, { ok: 1 }, { ok: 1 }]);
    const asked = calls.filter(([p]) => p === "/api/repo-admit-listed");
    expect(asked).toHaveLength(1);
    expect(asked[0][1]).toMatchObject({ reason: "migration", paths: expect.arrayContaining(["/r"]) });
    expect(refused).not.toHaveBeenCalled();
  });

  it("a folder the server does refuse is worded, after one more try", async () => {
    const calls = server(false);
    const err = await caught(devFetch("http://localhost:3001/api/x"));
    expect((err as Error).message).toBe(WORDED("/r"));
    expect(calls.filter(([p]) => p === "/api/x")).toHaveLength(2);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("the remote and the .gitwandrc let a refusal through; a .gitwandrc that could not be read is not an absent one", async () => {
    server(false);
    for (const read of [gitRemoteInfo, readGitwandrc]) {
      expect(await caught(read("/r")), read.name).toBeInstanceOf(RepoNotOpenedError);
    }
    const none = { name: "origin", url: "", provider: "unknown", owner: "", repo: "" };
    const failures = [
      async () => Response.json({ error: "cwd does not resolve: /r" }, { status: 400 }),
      async () => Promise.reject(new Error("away")),
    ];
    for (const failure of failures) {
      vi.stubGlobal("fetch", failure);
      expect(await gitRemoteInfo("/r")).toEqual(none);
      expect(await caught(readGitwandrc("/r"))).toBeInstanceOf(Error);
    }
    vi.stubGlobal("fetch", async () => new Response(""));
    expect(await readGitwandrc("/r")).toBe("");
  });

  it("whether a path exists: a failed answer is not a no", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "cwd does not resolve: /r" }, { status: 400 }));
    expect(String(await caught(pathExists("/r", "src")))).toContain("cwd does not resolve: /r");
    vi.stubGlobal("fetch", async () => Response.json(false));
    expect(await pathExists("/r", "src")).toBe(false);
  });

  it("another failed answer reaches the caller unread", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "no such branch" }, { status: 400 }));
    const res = await devFetch("http://localhost:3001/api/x");
    expect(await res.json()).toEqual({ error: "no such branch" });
  });

  it("the check repairs a restart too", async () => {
    server(true);
    expect(await repoAdmissionCheck(["/r"])).toEqual([{ path: "/r", state: "admitted" }]);
  });

  it("a terminal and a watcher go the same way", async () => {
    server(true);
    const opened: string[] = [];
    vi.stubGlobal("EventSource", class {
      onmessage: ((e: { data: string }) => void) | null = null;
      constructor(url: string) {
        opened.push(new URL(url).pathname);
        const first = opened.filter((o) => o === new URL(url).pathname).length === 1;
        setTimeout(() => this.onmessage?.({ data: JSON.stringify(first ? { error: "repo-not-opened: /r" } : { id: 4 }) }));
      }
      close() {}
    });
    expect(await devPtyStream("/api/terminal-open", new URLSearchParams(), undefined, () => {})).toBe(4);
    expect(await devWatchRepoOpen("/r", () => {})).toBe(4);
    expect(opened).toEqual(["/api/terminal-open", "/api/terminal-open", "/api/watch-repo", "/api/watch-repo"]);
  });
});
