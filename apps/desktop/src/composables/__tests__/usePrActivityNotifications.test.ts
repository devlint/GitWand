// @vitest-environment jsdom
/**
 * Background PR-activity notifications, shared by the classic interface and
 * the workspace. The forge layer (useLaunchpadPrs), the snapshot diff and the
 * OS notification are mocked; the poll clock is the real one under fake timers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, defineComponent, h as el, ref, type App } from "vue";

const h = vi.hoisted(() => ({
  refresh: vi.fn(async (_repos: unknown) => {}),
  events: [] as unknown[],
  fetched: [] as { repoPath: string; error: string | null }[],
}));

vi.mock("../useLaunchpadPrs", async () => {
  const { ref } = await import("vue");
  return {
    useLaunchpadPrs: () => {
      const repos = ref<typeof h.fetched>([]);
      return {
        allPrs: ref([]),
        repos,
        refresh: vi.fn(async (r: unknown) => {
          await h.refresh(r);
          repos.value = h.fetched;
        }),
      };
    },
  };
});
vi.mock("../useLaunchpadNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../useLaunchpadNotifications")>()),
  diffLaunchpad: vi.fn(() => h.events),
}));
vi.mock("../useOsNotification", () => ({ osNotify: vi.fn(async () => {}) }));

import { usePrActivityNotifications, notifyEventAllowed } from "../usePrActivityNotifications";
import type { LaunchpadEvent } from "../useLaunchpadNotifications";
import { osNotify } from "../useOsNotification";
import { useSettings } from "../useSettings";
import { useLogs } from "../useLogs";
import { t } from "../useI18n";

const ev = (kind: LaunchpadEvent["kind"], over: Partial<LaunchpadEvent> = {}): LaunchpadEvent => ({
  kind,
  prUrl: "https://x/pr/1",
  prNumber: 1,
  prTitle: "Fix it",
  repoName: "r",
  author: "alice",
  ...over,
});
const REPOS = [{ path: "/r", name: "r" }];

describe("notifyEventAllowed", () => {
  const s = (notificationLevel: string, notificationsByPeople = false) =>
    ({ notificationLevel, notificationsByPeople }) as Parameters<typeof notifyEventAllowed>[1];
  it("all: every kind; none: nothing", () => {
    for (const k of ["new-pr", "closed", "ci-flip", "review-requested", "review-decided", "new-comment"] as const) {
      expect(notifyEventAllowed(ev(k), s("all"))).toBe(true);
      expect(notifyEventAllowed(ev(k), s("none"))).toBe(false);
    }
  });
  it("reviews: review requests, decisions and comments only", () => {
    expect(notifyEventAllowed(ev("review-requested"), s("reviews"))).toBe(true);
    expect(notifyEventAllowed(ev("review-decided"), s("reviews"))).toBe(true);
    expect(notifyEventAllowed(ev("new-comment"), s("reviews"))).toBe(true);
    expect(notifyEventAllowed(ev("new-pr"), s("reviews"))).toBe(false);
    expect(notifyEventAllowed(ev("ci-flip", { detail: "FAILURE" }), s("reviews"))).toBe(false);
  });
  it("ci: only a CI flip to failure", () => {
    expect(notifyEventAllowed(ev("ci-flip", { detail: "FAILURE" }), s("ci"))).toBe(true);
    expect(notifyEventAllowed(ev("ci-flip", { detail: "SUCCESS" }), s("ci"))).toBe(false);
    expect(notifyEventAllowed(ev("new-comment"), s("ci"))).toBe(false);
  });
  it("by people: a bot's event is left out", () => {
    expect(notifyEventAllowed(ev("new-pr", { author: "dependabot[bot]" }), s("all", true))).toBe(false);
    expect(notifyEventAllowed(ev("new-pr", { author: "dependabot[bot]" }), s("all", false))).toBe(true);
    expect(notifyEventAllowed(ev("new-pr"), s("all", true))).toBe(true);
  });
});

describe("usePrActivityNotifications", () => {
  let app: App | null = null;
  const offline = ref(false);
  const repos = ref(REPOS);
  const { settings } = useSettings();
  let hidden = false;

  function mount(extra: Partial<Parameters<typeof usePrActivityNotifications>[0]> = {}) {
    app = createApp(
      defineComponent({
        setup() {
          usePrActivityNotifications({ repos: () => repos.value, isOffline: () => offline.value, ...extra });
          return () => el("div");
        },
      }),
    );
    app.mount(document.createElement("div"));
  }
  const tick = () => vi.advanceTimersByTimeAsync(60_000);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    useLogs().clear();
    h.events = [ev("new-pr")];
    h.fetched = [];
    offline.value = false;
    repos.value = REPOS;
    hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    Object.assign(settings.value, {
      dockHideLaunchpad: false,
      notifications: true,
      notificationLevel: "all",
      notificationsByPeople: false,
    });
  });
  afterEach(() => {
    app?.unmount();
    app = null;
    vi.useRealTimers();
  });

  it("polls every 60 s, logs each allowed event, and notifies only when the window is hidden", async () => {
    mount();
    await tick();
    expect(h.refresh).toHaveBeenCalledWith(REPOS);
    const body = t("notify.newPr", 1, "Fix it");
    expect(useLogs().entries.value.map((e) => [e.level, e.message, e.context])).toEqual([["info", `r: ${body}`, "notifications"]]);
    expect(osNotify).not.toHaveBeenCalled();
    hidden = true;
    await tick();
    expect(osNotify).toHaveBeenCalledWith("r", body);
  });

  it("an event the level leaves out is neither logged nor notified", async () => {
    settings.value.notificationLevel = "ci";
    hidden = true;
    mount();
    await tick();
    expect(h.refresh).toHaveBeenCalled();
    expect(useLogs().entries.value).toHaveLength(0);
    expect(osNotify).not.toHaveBeenCalled();
  });

  it.each([
    ["the Launchpad is hidden from the dock", () => (settings.value.dockHideLaunchpad = true)],
    ["notifications are off", () => (settings.value.notifications = false)],
    ["the level is none", () => (settings.value.notificationLevel = "none")],
    ["the app is offline", () => (offline.value = true)],
    ["no repository is open", () => (repos.value = [])],
  ])("does no work when %s", async (_label, gate) => {
    gate();
    mount();
    await tick();
    expect(h.refresh).not.toHaveBeenCalled();
    expect(useLogs().entries.value).toHaveLength(0);
  });

  it("stops on unmount", async () => {
    mount();
    app!.unmount();
    app = null;
    await tick();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it("with onEvents: only the allowed events reach it, the log line is written, no osNotify", async () => {
    settings.value.notificationLevel = "ci";
    hidden = true;
    const fail = ev("ci-flip", { detail: "FAILURE" });
    h.events = [fail, ev("new-comment")];
    const onEvents = vi.fn();
    mount({ onEvents });
    await tick();
    expect(onEvents).toHaveBeenCalledTimes(1);
    expect(onEvents.mock.calls[0][0]).toEqual([fail]);
    expect(osNotify).not.toHaveBeenCalled();
    expect(useLogs().entries.value).toHaveLength(1);
  });

  it("isEnabled overrides the default gate", async () => {
    settings.value.notifications = false;
    mount({ isEnabled: () => true });
    await tick();
    expect(h.refresh).toHaveBeenCalled();
  });

  it("onEvents learns which repositories were fetched and which failed", async () => {
    h.fetched = [
      { repoPath: "/r", error: null },
      { repoPath: "/s", error: "gh: HTTP 502" },
    ];
    const onEvents = vi.fn();
    mount({ onEvents });
    await tick();
    expect(onEvents.mock.calls[0][2]).toEqual([
      { repoPath: "/r", ok: true },
      { repoPath: "/s", ok: false },
    ]);
    h.events = [];
    await tick();
    expect(onEvents.mock.calls[1][2]).toEqual([
      { repoPath: "/r", ok: true },
      { repoPath: "/s", ok: false },
    ]);
  });
});
