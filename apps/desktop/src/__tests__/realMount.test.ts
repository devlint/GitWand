// @vitest-environment jsdom
/**
 * The two interfaces as `main.ts` starts them, with nothing of the app
 * replaced: `App.vue` and the workspace, their stores and components. Only the
 * transport is: `fetch` answers for the dev-server. An error thrown while an
 * interface is set up leaves the window blank, and no other test would see it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO = "/work/shop";

/** What the routes the regions depend on answer; any other is a 404, which the app must survive. */
const answers: Record<string, unknown> = {
  "/api/repo-admission-check": [{ path: REPO, state: "admitted", sessionOnly: null, coveredBy: null }],
  "/api/repo-admit-listed": [],
  "/api/terminal-list": [],
  "/api/git-status": { branch: "main", remote: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [] },
  "/api/git-worktree-list": [
    { path: REPO, branch: "main", head: "a".repeat(40), is_main: true, is_locked: false, lock_reason: null, is_bare: false, is_prunable: false, prunable_reason: null },
  ],
  "/api/git-repo-state": { state: "clean", hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 },
  "/api/git-tracked-ignored": { paths: [], total: 0, truncated: false },
  "/api/agent-permissions-attach": {},
  "/api/agent-permissions-detach": {},
  "/api/agent-permissions-pending": [],
  "/api/tray-set-tasks": {},
  "/api/stack-status": { trunk: null, remote_trunk: null, layers: [], rebase_in_progress: false, finalized: null, git_supports_restack: true, pending_errors: [] },
};

class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}
class Stream extends EventTarget {
  onmessage = null;
  onerror = null;
  onopen = null;
  close() {}
}

const errors: string[] = [];
let asked = 0;
const said = (args: unknown[]) => args.map((a) => (a instanceof Error ? a.stack ?? a.message : String(a))).join(" ");
const onError = (e: ErrorEvent) => void errors.push(said([e.error ?? e.message]));
const onRejection = (reason: unknown) => void errors.push(said([reason]));

beforeEach(() => {
  errors.length = 0;
  asked = 0;
  document.body.innerHTML = '<div id="app"></div>';
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("gitwand-open-tabs", JSON.stringify({ paths: [REPO], activePath: REPO }));
  localStorage.setItem("gitwand-locale", "en");
  localStorage.setItem("gitwand-v4-launch", "chosen"); // the launch screen has its own test
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    asked++;
    const { pathname } = new URL(String(input instanceof Request ? input.url : input), "http://localhost");
    return pathname in answers
      ? new Response(JSON.stringify(answers[pathname]), { status: 200 })
      : new Response(JSON.stringify({ error: `not answered here: ${pathname}` }), { status: 404 });
  });
  vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(said(args)));
  vi.spyOn(console, "warn").mockImplementation((...args) => void errors.push(said(args)));
  window.addEventListener("error", onError);
  process.on("unhandledRejection", onRejection);
});

afterEach(() => {
  // What Vue mounted goes with its element; the app's own singletons with the modules.
  (document.querySelector("#app") as (Element & { __vue_app__?: { unmount(): void } }) | null)?.__vue_app__?.unmount();
  window.removeEventListener("error", onError);
  process.off("unhandledRejection", onRejection);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** The regions are there, and stay without an error until nothing more is asked of the backend. */
async function expectRegions(regions: Record<string, string>) {
  await vi.waitFor(() => {
    for (const [selector, text] of Object.entries(regions)) {
      const found = document.querySelector(`#app ${selector}`);
      expect(found, `${selector}\n${errors.join("\n")}`).not.toBeNull();
      expect(found!.textContent, selector).toContain(text);
    }
  }, { timeout: 15_000, interval: 25 });
  for (let before = -1; before !== asked; ) {
    before = asked;
    await new Promise((r) => setTimeout(r, 150));
  }
  expect(errors).toEqual([]);
}

describe("the interfaces, mounted for real", () => {
  it("classic: the tabs, the header, the view and the dock", async () => {
    await import("../main");
    await expectRegions({ ".repo-tab--active": "shop", ".app-header__row": "main", ".app-body main": "", "nav.app-dock": "" });
  }, 30_000);

  it("workspace: the sidebar with its repository, the centre and the rail", async () => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview: true }));
    await import("../main");
    await expectRegions({ ".ws-sidebar__groups": "shop", ".ws-row": "main", "main.ws-centre": "", ".ws-rail": "" });
  }, 30_000);

  it("classic: a repository whose folder went away is polled no more, and is again when it is back", async () => {
    const asked: string[] = [];
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), "http://localhost");
      asked.push(pathname);
      if (away && pathname === "/api/repo-admission-check") return Response.json([{ path: REPO, state: "missing" }]);
      if (away && pathname === "/api/git-exec") return Response.json({ error: `repo-not-opened: ${REPO}` }, { status: 400 });
      // A rebase in progress: its state is read every 3 s.
      if (pathname === "/api/git-repo-state") return Response.json({ ...(answers[pathname] as object), state: "rebase", step: 1, total: 2 });
      return real(input, init);
    });
    const count = () => asked.filter((p) => p === "/api/git-repo-state" || p === "/api/git-stash-list").length;
    let away = false;
    await import("../main");
    await vi.waitFor(() => expect(count()).toBeGreaterThan(3), { timeout: 15_000 });
    away = true;
    const { useRepoAdmission } = await import("../composables/useRepoAdmission");
    await vi.waitFor(() => expect(useRepoAdmission().blockOf(REPO)).toBe("missing"), { timeout: 15_000 });
    await new Promise((r) => setTimeout(r, 300));
    const before = count();
    await new Promise((r) => setTimeout(r, 3_500));
    expect(count()).toBe(before);
    away = false;
    await vi.waitFor(() => expect(count()).toBeGreaterThan(before + 1), { timeout: 15_000 });
  }, 60_000);

  it("classic: a repository closed to make room is named, in a region that was there before", async () => {
    const saved = Array.from({ length: 9 }, (_, i) => `/work/r${i}`);
    localStorage.setItem("gitwand-open-tabs", JSON.stringify({ paths: [...saved, REPO], activePath: REPO }));
    await import("../main");
    await expectRegions({ ".repo-tab--active": "shop" });
    const region = [...document.querySelectorAll("#app [role=status]")].find((el) => el.matches(".toasts"));
    expect(region).toBeDefined();
    const { useRepoTabs } = await import("../composables/useRepoTabs");
    useRepoTabs().openTab("/work/new");
    await vi.waitFor(() => expect(region!.textContent).toContain("r0 was closed to make room"));
    expect(useRepoTabs().tabs.value.map((t) => t.path)).not.toContain("/work/r0");
  }, 30_000);
});
