// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { NEVER_KEY, REFRESHED_KEY, createClaudeHooksConsent, shouldOffer } from "../useClaudeHooksConsent";
import type { ClaudeHooksState, ClaudeHooksStatus } from "../../utils/backend-agent";
import type { TerminalTab } from "../../composables/useTerminalSessions";

const base = { tabType: "shell" as const, agentSeen: "claude" as const, state: "absent" as const, never: false, dismissed: false };

const st = (state: ClaudeHooksState, planned: Record<string, unknown> = { hooks: {} }): ClaudeHooksStatus => ({ state, path: "/h/settings.json", planned });
const tab = (over: Partial<TerminalTab> = {}) => ({ type: "shell", agentSeen: "claude", ...over }) as TerminalTab;

function memory(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (k: string) => data[k] ?? null,
    setItem: (k: string, v: string) => {
      data[k] = v;
    },
  };
}

function make(state: ClaudeHooksState, storage = memory(), planned: Record<string, unknown> = { hooks: {} }) {
  const status = vi.fn(async () => st(state, planned));
  const install = vi.fn(async () => st("installed"));
  return { status, install, storage, consent: createClaudeHooksConsent({ status, install, storage }) };
}

describe("shouldOffer", () => {
  it("offers only in a shell tab running Claude, hooks absent, not declined", () => {
    expect(shouldOffer(base)).toBe(true);
    expect(shouldOffer({ ...base, tabType: "claude" })).toBe(false);
    expect(shouldOffer({ ...base, agentSeen: null })).toBe(false);
    for (const state of ["installed", "outdated", "unreadable", null] as const) {
      expect(shouldOffer({ ...base, state })).toBe(false);
    }
    expect(shouldOffer({ ...base, never: true })).toBe(false);
    expect(shouldOffer({ ...base, dismissed: true })).toBe(false);
  });
});

describe("createClaudeHooksConsent", () => {
  it("Not now lasts the run, Never is stored", async () => {
    const storage = memory();
    const a = make("absent", storage).consent;
    await a.refreshOnStart();
    expect(a.offerFor(tab())).toBe(true);
    a.notNow();
    expect(a.offerFor(tab())).toBe(false);

    const b = make("absent", storage).consent;
    await b.refreshOnStart();
    expect(b.offerFor(tab())).toBe(true);
    b.never();
    expect(storage.data[NEVER_KEY]).toBe("1");
    expect(b.offerFor(tab())).toBe(false);

    const c = make("absent", storage).consent;
    await c.refreshOnStart();
    expect(c.offerFor(tab())).toBe(false);
  });

  it("reinstalls silently only outdated hooks", async () => {
    for (const state of ["absent", "unreadable", "installed"] as const) {
      const { install, consent } = make(state);
      await consent.refreshOnStart();
      expect(install).not.toHaveBeenCalled();
    }
    const { install, consent } = make("outdated");
    await consent.refreshOnStart();
    expect(install).toHaveBeenCalledTimes(1);
    expect(consent.status.value?.state).toBe("installed");
  });

  it("installs on consent, and shows a refusal without changing the state", async () => {
    const ok = make("absent");
    await ok.consent.refreshOnStart();
    await ok.consent.install();
    expect(ok.consent.status.value?.state).toBe("installed");
    expect(ok.consent.offerFor(tab())).toBe(false);

    const failing = make("absent");
    failing.install.mockRejectedValueOnce(new Error("settings.json changed while GitWand was writing it; try again"));
    await failing.consent.refreshOnStart();
    await failing.consent.install();
    expect(failing.consent.error.value).toMatch(/try again/);
    expect(failing.consent.status.value?.state).toBe("absent");
    expect(failing.consent.offerFor(tab())).toBe(true);
  });

  it("a status that cannot be read offers nothing", async () => {
    const status = vi.fn(async (): Promise<ClaudeHooksStatus> => {
      throw new Error("boom");
    });
    const consent = createClaudeHooksConsent({ status, install: vi.fn(), storage: memory() });
    await consent.refreshOnStart();
    expect(consent.offerFor(tab())).toBe(false);
  });

  it("a double Install call installs once", async () => {
    const { install, consent } = make("absent");
    await consent.refreshOnStart();
    await Promise.all([consent.install(), consent.install()]);
    expect(install).toHaveBeenCalledTimes(1);
    expect(consent.busy.value).toBe(false);
  });

  it("refreshes silently at most once per distinct planned command", async () => {
    const storage = memory();
    const a = { hooks: { Stop: "curl A" } };
    const b = { hooks: { Stop: "curl B" } };
    const first = make("outdated", storage, a);
    await first.consent.refreshOnStart();
    expect(first.install).toHaveBeenCalledTimes(1);
    expect(storage.data[REFRESHED_KEY]).toBeTruthy();

    // Another build plans other hooks: it refreshes once too.
    const other = make("outdated", storage, b);
    await other.consent.refreshOnStart();
    expect(other.install).toHaveBeenCalledTimes(1);

    // The two builds alternate: neither rewrites settings.json again.
    for (const planned of [a, b, a]) {
      const again = make("outdated", storage, planned);
      await again.consent.refreshOnStart();
      expect(again.install).not.toHaveBeenCalled();
      expect(again.consent.status.value?.state).toBe("outdated");
    }
  });

  it("a failed silent refresh is tried again next start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const storage = memory();
    const failing = make("outdated", storage);
    failing.install.mockRejectedValueOnce(new Error("locked"));
    await failing.consent.refreshOnStart();
    const next = make("outdated", storage);
    await next.consent.refreshOnStart();
    expect(next.install).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("a successful install from the banner keeps a restart note, in that tab only, until closed", async () => {
    const at = { scope: "/r/a", tabId: 3 };
    const ok = make("absent");
    await ok.consent.refreshOnStart();
    expect(ok.consent.installedNoteFor("/r/a", 3)).toBe(false);
    await ok.consent.install(at);
    expect(ok.consent.installedNoteFor("/r/a", 3)).toBe(true);
    // Another task, or another tab of the same task, does not show it.
    expect(ok.consent.installedNoteFor("/r/b", 3)).toBe(false);
    expect(ok.consent.installedNoteFor("/r/a", 4)).toBe(false);
    ok.consent.closeInstalled();
    expect(ok.consent.installedNoteFor("/r/a", 3)).toBe(false);

    const failing = make("absent");
    failing.install.mockRejectedValueOnce(new Error("locked"));
    await failing.consent.refreshOnStart();
    await failing.consent.install(at);
    expect(failing.consent.installedNoteFor("/r/a", 3)).toBe(false);

    const silent = make("outdated");
    await silent.consent.refreshOnStart();
    expect(silent.consent.installedAt.value).toBeNull();
  });

  it("warns when the silent update fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { install, consent } = make("outdated");
    install.mockRejectedValueOnce(new Error("locked"));
    await consent.refreshOnStart();
    expect(warn).toHaveBeenCalled();
    expect(consent.status.value?.state).toBe("outdated");
    warn.mockRestore();
  });
});
