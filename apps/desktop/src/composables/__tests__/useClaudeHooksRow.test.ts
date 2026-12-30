// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ClaudeHooksState, ClaudeHooksStatus } from "../../utils/backend-agent";

const st = (state: ClaudeHooksState): ClaudeHooksStatus => ({ state, path: "/h/settings.json", planned: { hooks: {} } });

vi.mock("../../utils/backend-agent", () => ({
  claudeHooksStatus: vi.fn(),
  claudeHooksInstall: vi.fn(),
  claudeHooksRemove: vi.fn(),
}));

import { claudeHooksInstall, claudeHooksRemove, claudeHooksStatus } from "../../utils/backend-agent";
import { useClaudeHooksRow } from "../useClaudeHooksRow";
import { NEVER_KEY, useClaudeHooksConsent } from "../../workspace/useClaudeHooksConsent";
import type { TerminalTab } from "../useTerminalSessions";
import { tw } from "../../utils/workspaceStrings";

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.mocked(claudeHooksInstall).mockReset().mockResolvedValue(st("installed"));
  vi.mocked(claudeHooksRemove).mockReset().mockResolvedValue(st("absent"));
  vi.mocked(claudeHooksStatus).mockReset();
});

describe("useClaudeHooksRow", () => {
  it("says the state in words", async () => {
    for (const state of ["installed", "outdated", "absent", "unreadable"] as const) {
      vi.mocked(claudeHooksStatus).mockResolvedValue(st(state));
      const row = useClaudeHooksRow();
      await flush();
      expect(row.stateText.value).toBe(tw(`hooks.${state}`));
    }
  });

  it("installs, then removes", async () => {
    vi.mocked(claudeHooksStatus).mockResolvedValue(st("absent"));
    const row = useClaudeHooksRow();
    await flush();
    await row.install();
    expect(claudeHooksInstall).toHaveBeenCalledTimes(1);
    expect(row.status.value?.state).toBe("installed");
    await row.remove();
    expect(claudeHooksRemove).toHaveBeenCalledTimes(1);
    expect(row.status.value?.state).toBe("absent");
    expect(row.busy.value).toBe(false);
  });

  it("says, after an install, that running sessions must be restarted", async () => {
    vi.mocked(claudeHooksStatus).mockResolvedValue(st("absent"));
    const row = useClaudeHooksRow();
    await flush();
    expect(row.note.value).toBeNull();
    await row.install();
    expect(row.note.value).toBe(tw("hooks.restart"));
    expect(row.note.value).toMatch(/restart/);
    await row.remove();
    expect(row.note.value).toBeNull();
  });

  it("never installs over an unreadable settings file", async () => {
    vi.mocked(claudeHooksStatus).mockResolvedValue(st("unreadable"));
    const row = useClaudeHooksRow();
    await flush();
    await row.install();
    expect(claudeHooksInstall).not.toHaveBeenCalled();
  });

  it("shows a failure and leaves the state alone", async () => {
    vi.mocked(claudeHooksStatus).mockResolvedValue(st("installed"));
    vi.mocked(claudeHooksRemove).mockRejectedValueOnce(new Error("changed while GitWand was writing it"));
    const row = useClaudeHooksRow();
    await flush();
    await row.remove();
    expect(row.error.value).toMatch(/while GitWand was writing/);
    expect(row.status.value?.state).toBe("installed");
    expect(row.busy.value).toBe(false);
  });

  it("keeps the workspace banner in step, Remove declines it and Install lifts that", async () => {
    const shellTab = { type: "shell", agentSeen: "claude" } as TerminalTab;
    const consent = useClaudeHooksConsent();
    localStorage.removeItem(NEVER_KEY);
    consent.setNever(false);
    consent.status.value = st("absent");
    expect(consent.offerFor(shellTab)).toBe(true);

    vi.mocked(claudeHooksStatus).mockResolvedValue(st("absent"));
    const row = useClaudeHooksRow();
    await flush();
    await row.install();
    expect(consent.status.value?.state).toBe("installed");
    expect(consent.offerFor(shellTab)).toBe(false);

    await row.remove();
    expect(consent.status.value?.state).toBe("absent");
    expect(localStorage.getItem(NEVER_KEY)).toBe("1");
    expect(consent.offerFor(shellTab)).toBe(false);

    await row.install();
    expect(localStorage.getItem(NEVER_KEY)).toBe("0");
    consent.status.value = st("absent");
    expect(consent.offerFor(shellTab)).toBe(true);
  });

  it("shares its first read with the banner, and waits while the banner installs", async () => {
    const consent = useClaudeHooksConsent();
    consent.status.value = null;
    vi.mocked(claudeHooksStatus).mockResolvedValue(st("absent"));
    const row = useClaudeHooksRow();
    await flush();
    expect((consent.status.value as ClaudeHooksStatus | null)?.state).toBe("absent");

    consent.busy.value = true;
    expect(row.blocked.value).toBe(true);
    await row.install();
    expect(claudeHooksInstall).not.toHaveBeenCalled();
    consent.busy.value = false;
    expect(row.blocked.value).toBe(false);
  });
});
