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
});
