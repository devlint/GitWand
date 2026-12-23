// @vitest-environment jsdom
/**
 * The views that read a repository's forge by themselves, in a folder every
 * command refuses: they show what they can and leave no rejection behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, provide, ref, type App, type Component } from "vue";

const refusal = vi.hoisted(() => ({ all: null as unknown as () => Promise<never>, listPRs: vi.fn(), listBranches: vi.fn() }));
vi.mock("../../utils/backend", async (orig) => {
  const { RepoNotOpenedError } = await import("../../utils/repoRefusal");
  refusal.all = vi.fn(async () => { throw new RepoNotOpenedError("/r"); });
  const refused = refusal.all;
  return {
    ...(await orig<Record<string, unknown>>()),
    getGitLog: refused,
    getGitShortlog: vi.fn(async () => [{ name: "Ann", email: "a@x", count: 2 }]),
    getGitAuthorLineStats: refused,
    readFile: refused,
    gitRemoteInfo: refused,
  };
});
vi.mock("../../composables/forge/GitHubProvider", () => ({
  githubProvider: { name: "github", listPRs: refusal.listPRs, listBranches: refusal.listBranches, detectFromRemote: () => true },
}));

import { PR_PANEL_KEY } from "../../composables/usePrPanel";
import DashboardView from "../DashboardView.vue";
import PrCreateView from "../PrCreateView.vue";

let app: App | null = null;
const rejections: unknown[] = [];
const onRejection = (reason: unknown) => void rejections.push(reason);

beforeEach(() => {
  rejections.length = 0;
  localStorage.clear();
  process.on("unhandledRejection", onRejection);
});
afterEach(() => {
  app?.unmount();
  process.off("unhandledRejection", onRejection);
  document.body.innerHTML = "";
});

async function mount(view: Component, props: Record<string, unknown>) {
  const el = document.body.appendChild(document.createElement("div"));
  const panel = {
    cwd: ref("/r"), newPrTitle: ref(""), newPrBody: ref(""), newPrPrefill: ref({ title: "", body: "" }), newPrBase: ref("main"), newPrDraft: ref(false),
    newPrReviewers: ref([]), newPrBaseRepo: ref(""), forkInfo: ref(null), isCreating: ref(false), error: ref(null), prs: ref([]),
    forgeLabel: ref("GitHub"), forge: ref({ name: "github" }),
  };
  app = createApp({
    setup() {
      provide(PR_PANEL_KEY, panel);
      return () => h(view, props);
    },
  });
  app.mount(el);
  for (let i = 0; i < 20; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r));
  }
  return el;
}

describe("a refused repository", () => {
  it.each([
    ["DashboardView", DashboardView, { cwd: "/r", branch: "main", status: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, ahead: 0, behind: 0 }],
    ["PrCreateView", PrCreateView, { cwd: "/r", currentBranch: "task", branches: [] }],
  ] as [string, Component, Record<string, unknown>][])("%s shows, asks GitHub nothing and leaves no rejection", async (_name, view, props) => {
    const el = await mount(view, props);
    expect(refusal.all).toHaveBeenCalled();
    expect(el.textContent).not.toBe("");
    expect(refusal.listPRs).not.toHaveBeenCalled();
    expect(refusal.listBranches).not.toHaveBeenCalled();
    expect(rejections).toEqual([]);
  });
});
