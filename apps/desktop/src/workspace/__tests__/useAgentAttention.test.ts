import { describe, it, expect, vi, beforeEach } from "vitest";

let listener: ((c: any) => void) | null = null;
vi.mock("../../composables/useAgentStatus", () => ({
  onStatusChange: (cb: (c: any) => void) => {
    listener = cb;
    return () => {
      listener = null;
    };
  },
}));

import { startAgentNotifications } from "../useAgentAttention";
import { tw } from "../../utils/workspaceStrings";

function setup(over: { focused?: boolean; shown?: string | null; enabled?: boolean } = {}) {
  const notify = vi.fn();
  const stop = startAgentNotifications({
    label: (s) => (s === "/wt" ? "fix-login" : null),
    shownScope: () => over.shown ?? null,
    enabled: () => over.enabled ?? true,
    focused: () => over.focused ?? true,
    notify,
  });
  return { notify, stop };
}
const tab = (status: string, alive = true) => ({ status, alive }) as any;
const change = (t: any, status: string, prev: string, event: any = { event: "Stop" }) => {
  t.status = status;
  listener!({ scope: "/wt", tab: t, prev, event });
};

describe("startAgentNotifications", () => {
  beforeEach(() => {
    listener = null;
  });

  it("blocked: the hook message is the body, else the default one", () => {
    const { notify } = setup();
    change(tab("working"), "blocked", "working", { event: "Notification", message: "Allow Bash?" });
    expect(notify).toHaveBeenCalledWith("fix-login — Claude Code needs an answer", "Allow Bash?");
    change(tab("working"), "blocked", "working", { event: "Notification" });
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code needs an answer", tw("notify.blockedBody"));
  });

  it("once per waiting episode, again after the tab leaves waiting", () => {
    const { notify } = setup({ focused: false });
    const t = tab("working");
    change(t, "blocked", "working", { event: "Notification" });
    change(t, "yourTurn", "blocked");
    expect(notify).toHaveBeenCalledTimes(1);
    change(t, "working", "yourTurn", { event: "UserPromptSubmit" });
    change(t, "yourTurn", "working");
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith("fix-login — Claude Code finished", tw("notify.yourTurnBody"));
  });

  it("stays quiet when focused on yourTurn, off, from a title, for an exited or unknown task", () => {
    const a = setup({ focused: true });
    change(tab("working"), "yourTurn", "working");
    expect(a.notify).not.toHaveBeenCalled();
    a.stop();
    const b = setup({ focused: false, enabled: false });
    change(tab("working"), "yourTurn", "working");
    expect(b.notify).not.toHaveBeenCalled();
    b.stop();
    const c = setup({ focused: false });
    change(tab("working"), "blocked", "working", null);
    change(tab("working", false), "blocked", "working", { event: "Notification" });
    listener!({ scope: "/other", tab: tab("blocked"), prev: "working", event: { event: "Notification" } });
    expect(c.notify).not.toHaveBeenCalled();
  });

  it("blocked on the shown task in a focused window stays quiet", () => {
    const { notify } = setup({ shown: "/wt", focused: true });
    change(tab("working"), "blocked", "working", { event: "Notification", message: "Allow Bash?" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("stop unsubscribes", () => {
    const { stop } = setup();
    stop();
    expect(listener).toBeNull();
  });
});
