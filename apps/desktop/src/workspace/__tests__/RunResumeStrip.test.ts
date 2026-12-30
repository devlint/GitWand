// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import RunResumeStrip from "../RunResumeStrip.vue";
import type { RunRecord } from "../runRecords";
import { tw } from "../../utils/workspaceStrings";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});
const rec = (i: number, over: Partial<RunRecord> = {}): RunRecord => ({
  id: `r${i}`, taskPath: "/t", agent: "claude", title: `Task number ${i}`, level: "write", maxTurns: 30, maxBudgetUsd: null,
  startedAt: Date.now() - 12 * 60_000, agentSessionId: "abc-12345678", endedAt: Date.now() - 12 * 60_000, outcome: "done", turns: 2, costUsd: null, dismissed: false, origin: null, ...over,
});
async function mount(runs: RunRecord[]) {
  const continued: RunRecord[] = [];
  const dismissed: string[] = [];
  app = createApp(defineComponent({ render: () => h(RunResumeStrip, { runs, onContinue: (r: RunRecord) => continued.push(r), onDismiss: (id: string) => dismissed.push(id) }) }));
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await nextTick();
  return { continued, dismissed };
}
const rows = () => [...document.querySelectorAll<HTMLElement>(".ws-resume__row")];

describe("RunResumeStrip", () => {
  it("one row per run: the quoted title, how it ended, its age", async () => {
    await mount([rec(1), rec(2, { outcome: "gitwand-closed", endedAt: Date.now() - 60_000 })]);
    expect(rows()).toHaveLength(2);
    expect(rows()[0].textContent).toContain("“Task number 1”");
    expect(rows()[0].textContent).toContain(tw("run.endDone"));
    expect(rows()[0].textContent).toContain("12");
    expect(rows()[1].textContent).toContain("GitWand closed");
  });

  it("each outcome reads in words", async () => {
    await mount([
      rec(1, { outcome: "stopped" }), rec(2, { outcome: "crashed" }), rec(3, { outcome: "limit-turns", maxTurns: 30 }),
      rec(4, { outcome: "limit-budget", maxBudgetUsd: 2 }), rec(5, { outcome: "error" }), rec(6, { outcome: null }),
    ]);
    const text = rows().map((r) => r.querySelector(".ws-resume__meta")!.textContent!);
    expect(text[0]).toContain("Stopped");
    expect(text[1]).toContain("Ended unexpectedly");
    expect(text[2]).toContain("Stopped at the 30-turn limit");
    expect(text[3]).toContain("Stopped at the $2.00 limit");
    expect(text[4]).toContain("Ended with an error");
    expect(text[5]).toContain("GitWand closed");
  });

  it("a Codex run shows its step limit and an agent icon per row", async () => {
    await mount([rec(1, { agent: "codex", outcome: "limit-steps", maxTurns: 12 }), rec(2)]);
    expect(rows()[0].textContent).toContain("Stopped at the 12-step limit");
    expect(rows().every((r) => r.querySelector("svg, img") !== null)).toBe(true);
  });

  it("Continue emits the record, Dismiss its id", async () => {
    const r = rec(1);
    const ev = await mount([r, rec(2)]);
    document.querySelector<HTMLElement>('[data-run="r1"] [data-resume="continue"]')!.click();
    document.querySelector<HTMLElement>('[data-run="r2"] [data-resume="dismiss"]')!.click();
    expect(ev.continued).toEqual([r]);
    expect(ev.dismissed).toEqual(["r2"]);
  });

  it("Continue is secondary and no button is a pill", async () => {
    await mount([rec(1)]);
    const b = document.querySelector<HTMLElement>('[data-resume="continue"]')!;
    expect(b.classList.contains("ws-btn--secondary")).toBe(true);
    for (const x of document.querySelectorAll("button")) expect(x.className).not.toMatch(/pill/);
  });

  it("an OpenCode record shows the OpenCode icon and Continue emits it", async () => {
    const r = rec(1, { agent: "opencode" });
    const ev = await mount([r]);
    expect(document.querySelector('[data-run="r1"] path[d^="M16 6H8"]')).not.toBeNull();
    document.querySelector<HTMLElement>('[data-run="r1"] [data-resume="continue"]')!.click();
    expect(ev.continued).toEqual([r]);
  });

  it("sessions: the title when the conversation is exact, else that it is the folder's latest", async () => {
    const session = (over: object) => ({ id: "s", taskPath: "/t", agent: "claude", conversationId: "aaaaaaaa", title: "Fix it", startedAt: 1, endedAt: Date.now() - 60_000, how: "stopped", dismissed: false, restore: null, ...over });
    const got: unknown[] = [];
    app = createApp(defineComponent({ render: () => h(RunResumeStrip, {
      runs: [], sessions: [session({}), session({ id: "c", agent: "codex", conversationId: null, how: "closed" })] as never,
      agentName: () => "Codex", onContinueSession: (r: { id: string }) => got.push(r.id), onDismissSession: (id: string) => got.push(id),
    }) }));
    const host = document.createElement("div");
    document.body.appendChild(host);
    app.mount(host);
    await nextTick();
    expect(rows()[0].textContent).toContain("“Fix it”");
    expect(rows()[0].textContent).toContain("Stopped");
    expect(rows()[1].textContent).toContain("Most recent Codex conversation in this folder");
    expect(rows()[1].textContent).toContain("Tab closed");
    rows()[0].querySelector<HTMLElement>('[data-resume="continue"]')!.click();
    rows()[1].querySelector<HTMLElement>('[data-resume="dismiss"]')!.click();
    expect(got).toEqual(["s", "c"]);
  });
});
