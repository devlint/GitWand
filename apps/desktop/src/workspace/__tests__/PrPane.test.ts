// @vitest-environment jsdom
/**
 * PrPane (v4, slice 14): the task's pull request beside it. `PrDetailView` is
 * a stub that shows what it was given (its `pane` prop, the panel injected
 * under PR_PANEL_KEY) and hands its events to the test.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { createApp, h, nextTick, ref, shallowRef, type App } from "vue";
import { ACTION_RUN_KEY } from "../actionRun";

const stubs = vi.hoisted(() => ({
  props: null as null | Record<string, unknown>,
  injected: null as unknown,
  emit: null as null | ((event: string, ...args: unknown[]) => void),
  mounts: 0,
}));

vi.mock("../../components/PrDetailView.vue", async () => {
  const { defineComponent, h, inject } = await import("vue");
  const { PR_PANEL_KEY } = await import("../../composables/usePrPanel");
  return {
    __esModule: true,
    default: defineComponent({
      props: { pane: Boolean },
      emits: ["refresh", "navigate-commit", "open-help"],
      setup(p, { emit }) {
        stubs.mounts++;
        stubs.props = p as Record<string, unknown>;
        stubs.injected = inject(PR_PANEL_KEY);
        stubs.emit = emit as never;
        return () => h("div", { class: "stub-detail" });
      },
    }),
  };
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, selectors, strip, styleOf } from "./cssRules";
import PrPane from "../PrPane.vue";
import { tw } from "../../utils/workspaceStrings";
import type { PrStanding } from "../usePrStanding";

const PR_STANDING: PrStanding = {
  kind: "pr", number: 7, url: "u", base: "main", headOid: "h", state: "open", ci: null, merge: null,
};

function fakePanel(comments: unknown[] = [], loading = false, refreshing = false, checks: unknown[] = [], checksLoaded = true) {
  return {
    prChecks: ref(checks),
    checksLoaded: ref(checksLoaded),
    loadChecks: vi.fn(),
    detailTab: ref("info"),
    detailLoading: ref(loading),
    detailRefreshing: ref(refreshing),
    prDetail: shallowRef<{ number: number; headSha?: string } | null>({ number: 7, headSha: "h" }),
    prComments: ref(comments),
    selectedPr: ref({ number: 7 }),
  };
}

let app: App | null = null;
let host: HTMLElement;
const onClose = vi.fn();
const onOpenIntegration = vi.fn();
const onRetry = vi.fn();

async function settle() {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
}

let actionRun: null | { reason: string | null; runByKey: Mock<(p: string, k: string, known?: unknown) => Promise<string | null>> } = null;

async function mount(state: { standing: PrStanding; panel: unknown; error: string | null; sendError?: string | null }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () =>
      h(PrPane, {
        standing: state.standing,
        panel: state.panel as never,
        error: state.error,
        sendError: state.sendError ?? null,
        taskPath: "/task",
        onClose, "onOpen-integration": onOpenIntegration, onRetry,
      }),
  });
  if (actionRun) {
    const f = actionRun;
    app.provide(ACTION_RUN_KEY, { disabledReason: () => f.reason, runByKey: (p: string, k: string, known?: unknown) => f.runByKey(p, k, known) } as never);
  }
  app.mount(host);
  await settle();
}

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = null;
  actionRun = null;
  stubs.props = null;
  stubs.injected = null;
  stubs.mounts = 0;
  vi.clearAllMocks();
});

describe("PrPane", () => {
  it("the head shows the view's icon, the title and the close button", async () => {
    await mount({ standing: { kind: "loading" }, panel: null, error: null });
    const icon = host.querySelector(".ws-pane-head__icon")!;
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(icon.querySelector("svg.tool-icon")).not.toBeNull();
    expect(host.querySelector(".ws-pane-head__title")!.textContent).toBe(tw("pr.title"));
    expect(host.querySelector(".ws-pane-head__close")).toBe(host.querySelector(".ws-pr__close"));
  });

  it("loading standing: only the loading line", async () => {
    await mount({ standing: { kind: "loading" }, panel: null, error: null });
    expect(host.textContent).toContain(tw("pr.loading"));
    expect(host.querySelector(".stub-detail")).toBeNull();
    expect(host.querySelector(".ws-pr__retry")).toBeNull();
  });

  it("pr standing without a panel yet: the loading line too", async () => {
    await mount({ standing: PR_STANDING, panel: null, error: null });
    expect(host.textContent).toContain(tw("pr.loading"));
    expect(host.querySelector(".stub-detail")).toBeNull();
  });

  it("none: an empty state with Open Integration as its one primary", async () => {
    await mount({ standing: { kind: "none", previous: null }, panel: null, error: null });
    const empty = host.querySelector(".ws-empty.ws-pr__state")!;
    expect(empty).not.toBeNull();
    expect(empty.textContent).toContain(tw("pr.none"));
    expect(empty.querySelector("svg.tool-icon")).not.toBeNull();
    expect(host.textContent).not.toContain(tw("pr.loading"));
    const go = host.querySelector(".ws-pr__integration") as HTMLButtonElement;
    expect(go.className).toBe("btn ws-btn--primary ws-btn--sm ws-pr__integration");
    go.click();
    expect(onOpenIntegration).toHaveBeenCalledTimes(1);
  });

  it("unavailable: the GitHub-only line", async () => {
    await mount({ standing: { kind: "unavailable" }, panel: null, error: null });
    expect(host.textContent).toContain(tw("pr.githubOnly"));
    expect(host.querySelector("button.ws-pr__integration")).toBeNull();
    const empty = host.querySelector(".ws-empty.ws-pr__state")!;
    expect(empty.textContent).toContain(tw("pr.githubOnly"));
    expect(empty.querySelector("button")).toBeNull();
    expect(host.querySelectorAll("button")).toHaveLength(1); // the head's close
  });

  it("loading is a status line, not an empty state", async () => {
    await mount({ standing: { kind: "loading" }, panel: null, error: null });
    expect(host.querySelector(".ws-empty")).toBeNull();
    const line = host.querySelector(".ws-pr__state p.ws-pr__line")!;
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).toBe(tw("pr.loading"));
  });

  it("error: the line and a small secondary Retry", async () => {
    await mount({ standing: PR_STANDING, panel: null, error: "boom" });
    expect(host.querySelector(".ws-empty")).toBeNull();
    expect(host.querySelector("p.ws-pr__line--error")!.getAttribute("role")).toBe("alert");
    expect(host.querySelector(".ws-pr__retry")!.className).toBe("btn ws-btn--secondary ws-btn--sm ws-pr__retry");
    expect(host.textContent).toContain(tw("pr.loadError", "boom"));
    expect(host.textContent).not.toContain(tw("pr.loading"));
    (host.querySelector(".ws-pr__retry") as HTMLButtonElement).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("the close button emits close", async () => {
    await mount({ standing: { kind: "loading" }, panel: null, error: null });
    (host.querySelector(".ws-pr__close") as HTMLButtonElement).click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("pr with a panel: the detail gets pane and the panel under PR_PANEL_KEY", async () => {
    const panel = fakePanel();
    await mount({ standing: PR_STANDING, panel, error: null });
    expect(host.querySelector(".stub-detail")).not.toBeNull();
    expect(stubs.props?.pane).toBe(true);
    expect(stubs.injected).toBe(panel);
    expect(host.textContent).not.toContain(tw("pr.loading"));
  });

  it("a send failure: an alert line above the PR body, none without one", async () => {
    await mount({ standing: PR_STANDING, panel: fakePanel(), error: null, sendError: "Could not paste" });
    const line = host.querySelector<HTMLElement>(".ws-pr__body > [role=alert]");
    expect(line?.textContent).toBe("Could not paste");
    expect(line?.nextElementSibling?.classList.contains("stub-detail")).toBe(true);
    app?.unmount();
    host.remove();
    await mount({ standing: PR_STANDING, panel: fakePanel(), error: null });
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("maps refresh to retry", async () => {
    await mount({ standing: PR_STANDING, panel: fakePanel(), error: null });
    stubs.emit!("refresh");
    expect(onRetry).toHaveBeenCalledTimes(1);
    stubs.emit!("open-help");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("opens on Diff when a review thread is unresolved, else Info", async () => {
    const open = fakePanel([{ id: 1, in_reply_to_id: null, resolved: false }]);
    await mount({ standing: PR_STANDING, panel: open, error: null });
    expect(open.detailTab.value).toBe("diff");
    app?.unmount();
    host.remove();
    const done = fakePanel([{ id: 1, in_reply_to_id: null, resolved: true }]);
    await mount({ standing: PR_STANDING, panel: done, error: null });
    expect(done.detailTab.value).toBe("info");
  });

  it("an error does not hide the none / unavailable lines", async () => {
    await mount({ standing: { kind: "none", previous: null }, panel: null, error: "boom" });
    expect(host.textContent).toContain(tw("pr.none"));
    expect(host.textContent).not.toContain(tw("pr.loadError", "boom"));
    app?.unmount();
    host.remove();
    await mount({ standing: { kind: "unavailable" }, panel: null, error: "boom" });
    expect(host.textContent).toContain(tw("pr.githubOnly"));
    expect(host.textContent).not.toContain(tw("pr.loadError", "boom"));
  });

  it("Diff-first waits while the detail is loading", async () => {
    const p = fakePanel([{ id: 1, in_reply_to_id: null, resolved: false }], true);
    await mount({ standing: PR_STANDING, panel: p, error: null });
    expect(p.detailTab.value).toBe("info");
    p.detailLoading.value = false;
    await settle();
    expect(p.detailTab.value).toBe("diff");
  });

  it("on a cache hit, chooses against the revalidated comments", async () => {
    const p = fakePanel([{ id: 1, in_reply_to_id: null, resolved: true }], false, true);
    await mount({ standing: PR_STANDING, panel: p, error: null });
    expect(p.detailTab.value).toBe("info");
    p.prComments.value = [{ id: 1, in_reply_to_id: null, resolved: false }];
    p.detailRefreshing.value = false;
    await settle();
    expect(p.detailTab.value).toBe("diff");
  });

  it("a new panel (another task) gets a fresh detail view injecting it", async () => {
    const a = fakePanel();
    const b = fakePanel();
    const cur = shallowRef<unknown>(a);
    host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({
      render: () => h(PrPane, { standing: PR_STANDING, panel: cur.value as never, error: null, taskPath: "/task" }),
    });
    app.mount(host);
    await settle();
    expect(stubs.injected).toBe(a);
    cur.value = b;
    await settle();
    expect(stubs.injected).toBe(b);
    expect(stubs.mounts).toBe(2);
  });
});

describe("PrPane empty-state layout", () => {
  it(".ws-pr__state declares no gap, padding or align-items, alone or in a selector list: WorkspaceEmpty owns them", () => {
    const css = strip(styleOf(readFileSync(resolve(__dirname, "../PrPane.vue"), "utf8")));
    // The scan reads the stylesheet at all (a regex on a missing rule would pass vacuously).
    expect(selectors(css).length).toBeGreaterThan(5);
    const body = ruleBodies(css, ".ws-pr__state");
    for (const d of ["gap", "padding", "align-items"]) expect(body).not.toContain(d + ":");
  });
});

describe("PrPane — contextual Actions", () => {
  it("the strip's rule beats `.ws-pr__body > *` (flex: none at the same shape as the send error)", () => {
    const css = strip(styleOf(readFileSync(resolve(__dirname, "../PrPane.vue"), "utf8")));
    expect(ruleBodies(css, ".ws-pr__body > .ws-pr__actions")).toContain("flex: none");
    expect(ruleBodies(css, ".ws-pr__actions")).toBe("");
  });

  // The pane's standing reads no checks (usePrPaneStanding): the failing CI is the panel's, for this PR.
  const FAILING: PrStanding = { ...PR_STANDING, url: "https://github.com/o/r/pull/7" } as PrStanding;
  const FAILED_CHECKS = [
    { name: "lint", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/1", commitSha: "h" },
    { name: "unit", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/2", commitSha: "h" },
  ];
  const failingPanel = (comments: unknown[] = []) => fakePanel(comments, false, false, FAILED_CHECKS);
  const THREADS = [
    { id: 1, body: "a", resolved: false, path: "a.ts", line: 1, user: "x", created_at: "", in_reply_to_id: null },
    { id: 2, body: "b", resolved: false, path: "b.ts", line: 2, user: "x", created_at: "", in_reply_to_id: null },
  ];
  const btn = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
  const provide = (result: string | null = null) => {
    const f = { reason: null as string | null, runByKey: vi.fn(async (_p: string, _k: string, _known?: unknown): Promise<string | null> => result) };
    actionRun = f;
    return f;
  };

  it("without the provider: no strip", async () => {
    await mount({ standing: FAILING, panel: failingPanel(THREADS), error: null });
    expect(host.querySelector(".ws-pr__actions")).toBeNull();
  });

  it("unresolved threads: Address calls runByKey with the comments and the PR number", async () => {
    const a = provide();
    const panel = fakePanel(THREADS);
    await mount({ standing: PR_STANDING, panel, error: null });
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
    btn(tw("action.addressReviewButton"))!.click();
    await settle();
    expect(a.runByKey).toHaveBeenCalledWith("/task", "address-review-comments", {
      prNumber: 7,
      prUrl: "u",
      headSha: "h",
      comments: panel.prComments.value,
    });
  });

  it("only resolved threads: no Address button", async () => {
    provide();
    await mount({ standing: PR_STANDING, panel: fakePanel([{ ...THREADS[0], resolved: true }]), error: null });
    expect(btn(tw("action.addressReviewButton"))).toBeUndefined();
  });

  it("failing CI: Fix calls runByKey with the PR number and URL", async () => {
    const a = provide();
    await mount({ standing: FAILING, panel: failingPanel(), error: null });
    btn(tw("action.fixCiButton"))!.click();
    await settle();
    expect(a.runByKey).toHaveBeenCalledWith("/task", "fix-ci", {
      prNumber: 7,
      prUrl: "https://github.com/o/r/pull/7",
      headSha: "h",
    });
  });

  it("a refusal shows as an alert; a double click makes one call", async () => {
    const a = provide("Refused.");
    let finish!: (v: string | null) => void;
    a.runByKey.mockImplementation(() => new Promise((r) => (finish = r)));
    await mount({ standing: FAILING, panel: failingPanel(), error: null });
    btn(tw("action.fixCiButton"))!.click();
    btn(tw("action.fixCiButton"))!.click();
    await settle();
    expect(a.runByKey).toHaveBeenCalledTimes(1);
    expect(btn(tw("action.fixCiButton"))!.disabled).toBe(true);
    finish("Refused.");
    await settle();
    expect(host.querySelector(".ws-pr__actions [role='alert']")!.textContent).toContain("Refused.");
    expect(btn(tw("action.fixCiButton"))!.disabled).toBe(false);
  });

  it("the main task: disabled with the reason, no call", async () => {
    const a = provide();
    a.reason = "Main task";
    await mount({ standing: FAILING, panel: failingPanel(THREADS), error: null });
    const b = btn(tw("action.fixCiButton"))!;
    expect(b.disabled).toBe(true);
    expect(b.title).toBe("Main task");
    b.click();
    await settle();
    expect(a.runByKey).not.toHaveBeenCalled();
  });

  it("a null result shows nothing", async () => {
    const a = provide(null);
    await mount({ standing: FAILING, panel: failingPanel(), error: null });
    btn(tw("action.fixCiButton"))!.click();
    await settle();
    expect(a.runByKey).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".ws-pr__actions [role='alert']")).toBeNull();
  });

  it("Address is absent while the panel's comments are still empty, or hold another PR's", async () => {
    provide();
    await mount({ standing: PR_STANDING, panel: fakePanel([]), error: null });
    expect(btn(tw("action.addressReviewButton"))).toBeUndefined();
    app!.unmount();
    host.remove();
    const other = fakePanel(THREADS);
    other.selectedPr.value = { number: 6 };
    await mount({ standing: PR_STANDING, panel: other, error: null });
    expect(btn(tw("action.addressReviewButton"))).toBeUndefined();
  });

  it("a refusal is dropped when the PR changed meanwhile, and cleared when the CI stops failing", async () => {
    const a = provide("Refused.");
    const cur = shallowRef<PrStanding>(FAILING);
    let finish!: (v: string | null) => void;
    a.runByKey.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    host = document.createElement("div");
    document.body.appendChild(host);
    const panel = failingPanel(THREADS);
    app = createApp({ render: () => h(PrPane, { standing: cur.value, panel: panel as never, error: null, taskPath: "/task" }) });
    app.provide(ACTION_RUN_KEY, { disabledReason: () => null, runByKey: (p: string, k: string, known?: unknown) => a.runByKey(p, k, known) } as never);
    app.mount(host);
    await settle();
    btn(tw("action.fixCiButton"))!.click();
    panel.prChecks.value = []; // the CI stopped failing meanwhile
    await settle();
    finish("Refused.");
    await settle();
    expect(host.querySelector(".ws-pr__actions [role='alert']")).toBeNull();
    // A refusal that shows is cleared once the CI stops failing.
    panel.prChecks.value = FAILED_CHECKS;
    await settle();
    btn(tw("action.fixCiButton"))!.click();
    await settle();
    expect(host.querySelector(".ws-pr__actions [role='alert']")!.textContent).toContain("Refused.");
    panel.prChecks.value = [];
    await settle();
    expect(host.querySelector(".ws-pr__actions [role='alert']")).toBeNull();
    // ...and dropped when the PR changes.
    panel.prChecks.value = FAILED_CHECKS;
    await settle();
    btn(tw("action.fixCiButton"))!.click();
    await settle();
    expect(host.querySelector(".ws-pr__actions [role='alert']")).not.toBeNull();
    cur.value = { ...FAILING, number: 8 } as PrStanding;
    await settle();
    expect(host.querySelector(".ws-pr__actions [role='alert']")).toBeNull();
  });

  it("a failing check on the panel shows Fix, even though the pane's standing carries no CI", async () => {
    const a = provide();
    await mount({ standing: { ...FAILING, ci: null } as PrStanding, panel: failingPanel(), error: null });
    btn(tw("action.fixCiButton"))!.click();
    await settle();
    expect(a.runByKey).toHaveBeenCalledWith("/task", "fix-ci", {
      prNumber: 7,
      prUrl: "https://github.com/o/r/pull/7",
      headSha: "h",
    });
  });

  it("no Fix when the panel shows another PR's failing checks, none when no check fails", async () => {
    provide();
    const other = failingPanel();
    other.selectedPr.value = { number: 6 };
    await mount({ standing: FAILING, panel: other, error: null });
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
    app!.unmount();
    host.remove();
    await mount({ standing: FAILING, panel: fakePanel([], false, false, [FAILED_CHECKS[1]]), error: null });
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
    app!.unmount();
    host.remove();
    await mount({ standing: FAILING, panel: null, error: null });
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
  });

  it("Fix sends no failed checks: the resolver re-reads them at launch", async () => {
    const a = provide();
    await mount({ standing: FAILING, panel: failingPanel(), error: null });
    btn(tw("action.fixCiButton"))!.click();
    await settle();
    const known = a.runByKey.mock.calls[0][2] as Record<string, unknown>;
    expect(known).toEqual({ prNumber: 7, prUrl: "https://github.com/o/r/pull/7", headSha: "h" });
    expect("failed" in known).toBe(false);
  });

  it("a failing check of another commit alone shows no Fix; one on the head does", async () => {
    provide();
    const stale = { ...FAILED_CHECKS[0], commitSha: "old" };
    await mount({ standing: FAILING, panel: fakePanel([], false, false, [stale, FAILED_CHECKS[1]]), error: null });
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
    app!.unmount();
    host.remove();
    await mount({ standing: FAILING, panel: fakePanel([], false, false, [stale, FAILED_CHECKS[0]]), error: null });
    expect(btn(tw("action.fixCiButton"))).toBeDefined();
  });

  it("no Fix while the PR's head is unknown (cached checks, detail not loaded); it shows once the head is known", async () => {
    provide();
    const panel = failingPanel();
    panel.prDetail.value = null;
    await mount({ standing: FAILING, panel, error: null });
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
    panel.prDetail.value = { number: 7, headSha: "" };
    await settle();
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
    panel.prDetail.value = { number: 7, headSha: "h" };
    await settle();
    expect(btn(tw("action.fixCiButton"))).toBeDefined();
  });

  it("on Info with checks not loaded, the pane loads them once; failing ones then show Fix", async () => {
    provide();
    const panel = fakePanel([], false, false, [], false);
    await mount({ standing: FAILING, panel, error: null });
    expect(panel.detailTab.value).toBe("info");
    expect(panel.loadChecks).toHaveBeenCalledTimes(1);
    expect(btn(tw("action.fixCiButton"))).toBeUndefined();
    // Other renders (comments arriving, the detail loading) do not ask again.
    panel.detailLoading.value = true;
    panel.prComments.value = [...THREADS];
    await settle();
    expect(panel.loadChecks).toHaveBeenCalledTimes(1);
    panel.prChecks.value = FAILED_CHECKS;
    panel.checksLoaded.value = true;
    await settle();
    expect(btn(tw("action.fixCiButton"))).toBeDefined();
    expect(panel.loadChecks).toHaveBeenCalledTimes(1);
  });

  it("loads no checks for a panel showing another PR, nor when they are loaded", async () => {
    provide();
    const other = fakePanel([], false, false, [], false);
    other.selectedPr.value = { number: 6 };
    await mount({ standing: FAILING, panel: other, error: null });
    expect(other.loadChecks).not.toHaveBeenCalled();
    app!.unmount();
    host.remove();
    const loaded = fakePanel([], false, false, [], true);
    await mount({ standing: FAILING, panel: loaded, error: null });
    expect(loaded.loadChecks).not.toHaveBeenCalled();
  });

  it("loading the diff (detailLoading on this PR) neither hides Address nor clears a showing refusal", async () => {
    const a = provide("Refused.");
    const panel = fakePanel(THREADS);
    await mount({ standing: PR_STANDING, panel, error: null });
    btn(tw("action.addressReviewButton"))!.click();
    await settle();
    expect(host.querySelector(".ws-pr__actions [role='alert']")!.textContent).toContain("Refused.");
    panel.detailLoading.value = true;
    await settle();
    expect(btn(tw("action.addressReviewButton"))).toBeDefined();
    expect(host.querySelector(".ws-pr__actions [role='alert']")!.textContent).toContain("Refused.");
    expect(a.runByKey).toHaveBeenCalledTimes(1);
  });
});
