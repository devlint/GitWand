// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { buildCatalog, type CatalogEntry } from "../actionCatalog";
import ActionPicker from "../ActionPicker.vue";
import type { PersonalRunAction } from "../../composables/useSettings";
import type { RepoActionFile } from "../../utils/backend-actions";
import type { TrustState } from "../actionTrust";
import en from "../../locales/workspace/en";

const task = { id: "t1", name: "Task" } as never;
const file = (name: string, text: string | null, over: Partial<RepoActionFile> = {}): RepoActionFile => ({
  name, size: text?.length ?? 0, hash: text === null ? null : `h-${name}`, text, error: null, ...over,
});
const personal = (id: string, name: string): PersonalRunAction => ({
  id, name, instruction: "do " + name, agent: "claude", level: "write", maxTurns: null, maxBudgetUsd: null, startWithoutAsking: false,
});
const bt = (k: keyof typeof en) => en[k];
function catalog(files: RepoActionFile[], mine: PersonalRunAction[] = [], trust: Record<string, TrustState> = {}): CatalogEntry[] {
  return buildCatalog({
    listing: { repoRoot: "/r", files, truncated: false },
    personal: mine,
    trust: { state: (_r: string, n: string) => trust[n] ?? "untrusted" },
    builtinText: bt,
  });
}

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function mount(over: Record<string, unknown> = {}) {
  const ev: Record<string, unknown[][]> = {};
  const rec = (n: string) => (...a: unknown[]) => void (ev[n] ??= []).push(a);
  app = createApp(
    defineComponent({
      render: () =>
        h(ActionPicker, {
          task, catalog: catalog([]), listError: null, truncated: false, refusal: null, busy: false, ...over,
          onRun: rec("run"), onTrust: rec("trust"), onNew: rec("new"), onEdit: rec("edit"),
          onDelete: rec("delete"), onBlank: rec("blank"), onCancel: rec("cancel"),
          onEnableBot: rec("enableBot"), onDisableBot: rec("disableBot"), onCreateBot: rec("createBot"),
        }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await nextTick();
  return ev;
}
const root = () => document.body;
const rows = () => [...root().querySelectorAll<HTMLElement>(".ws-picker__row")];
const rowOf = (name: string) => rows().find((r) => r.querySelector(".ws-picker__name")!.textContent === name)!;
const runBtn = (r: HTMLElement) => r.querySelector<HTMLButtonElement>("[data-run]")!;
const btn = (label: string) => [...root().querySelectorAll("button")].find((b) => b.textContent!.includes(label))!;

describe("ActionPicker", () => {
  it("shows a status line while loading", async () => {
    await mount({ catalog: null });
    expect(root().querySelector("[role=status]")!.textContent).toContain(en["action.pickerLoading"]);
    expect(rows()).toHaveLength(0);
  });

  it("shows the three sections in order", async () => {
    await mount({ catalog: catalog([file("a.md", "do a")], [personal("p1", "Mine")], { "a.md": "trusted" }) });
    const heads = [...root().querySelectorAll("h3")].map((h) => h.textContent);
    expect(heads).toEqual([en["action.sectionRepo"], en["action.sectionMine"], en["action.sectionBuiltin"]]);
    expect(rows().map((r) => r.querySelector(".ws-picker__name")!.textContent)).toEqual([
      "A", "Mine", en["action.builtin.fixCi"], en["action.builtin.addressReview"], en["action.builtin.resolveConflicts"],
    ]);
  });

  it("shows the empty lines", async () => {
    await mount();
    expect(root().textContent).toContain(en["action.noneRepo"]);
    expect(root().textContent).toContain(en["action.noneMine"]);
  });

  it("an untrusted row cannot run and Review and trust emits trust", async () => {
    const ev = await mount({ catalog: catalog([file("a.md", "do a")]) });
    expect(runBtn(rowOf("A")).disabled).toBe(true);
    expect(root().textContent).toContain(en["action.untrusted"]);
    btn(en["action.reviewTrust"]).click();
    expect(ev.trust).toHaveLength(1);
  });

  it("a trusted row runs with its entry", async () => {
    const cat = catalog([file("a.md", "do a")], [], { "a.md": "trusted" });
    const ev = await mount({ catalog: cat });
    expect(runBtn(rowOf("A")).disabled).toBe(false);
    runBtn(rowOf("A")).click();
    expect(ev.run[0][0]).toBe(cat[0]);
  });

  it("an error row shows its sentence and has no Run", async () => {
    await mount({ catalog: catalog([file("d.md", "---\nlevl: write\n---\nx")]) });
    expect(rowOf("d").textContent).toContain("Line 2: unknown key levl.");
    expect(rowOf("d").querySelector("[data-run]")).toBeNull();
  });

  it("a personal row with an agent this version does not know says so and cannot run", async () => {
    await mount({ catalog: catalog([], [{ ...personal("p1", "Later"), agent: "gemini" }]) });
    const r = rowOf("Later");
    expect(r.textContent).toContain(en["run.notInstalled"].replace("{0}", "gemini"));
    expect(runBtn(r).disabled).toBe(true);
  });

  it("a personal row shadowed by the repository shows a note and still runs", async () => {
    await mount({ catalog: catalog([file("tests.md", "x")], [personal("p1", "Tests")], { "tests.md": "trusted" }) });
    const r = rows().find((x) => x.textContent!.includes(en["action.shadowedByRepo"]))!;
    expect(r).toBeTruthy();
    expect(runBtn(r).disabled).toBe(false);
  });

  it("a personal row shadowed by another personal Action does not claim the repository", async () => {
    // Only later-version data reaches this: a kept unknown-agent entry sharing a key with a known one.
    await mount({ catalog: catalog([], [{ ...personal("p1", "Tests"), agent: "gemini" }, personal("p2", "Tests")]) });
    const later = rows().find((x) => x.textContent!.includes(en["run.notInstalled"].replace("{0}", "gemini")))!;
    expect(later).toBeTruthy();
    expect(later.textContent).not.toContain(en["action.shadowedByRepo"]);
    expect(later.textContent).toContain(en["action.pickerSameNameMine"]);
  });

  it("a repository file shadowed by another file shows its note and cannot run", async () => {
    await mount({ catalog: catalog([file("a.md", "x"), file("A.md", "y")], [], { "a.md": "trusted", "A.md": "trusted" }) });
    const r = rows().find((x) => x.textContent!.includes(en["action.pickerShadowedRepo"]))!;
    expect(r).toBeTruthy();
    expect(r.querySelector("[data-run]")).toBeNull();
  });

  it("a built-in replaced by a repository file shows the note and no Run", async () => {
    await mount({ catalog: catalog([file("fix-ci.md", "x")], [], { "fix-ci.md": "trusted" }) });
    const r = rowOf(en["action.builtin.fixCi"]);
    expect(r.textContent).toContain(en["action.builtinReplacedRepo"]);
    expect(r.querySelector("[data-run]")).toBeNull();
  });

  it("shows the same-name note", async () => {
    await mount({ catalog: catalog([file("one.md", "---\nname: Same\n---\nx")], [personal("p1", "Same")], { "one.md": "trusted" }) });
    expect(rows().some((r) => r.textContent!.includes(en["action.pickerSameNameRepo"]))).toBe(true);
  });

  it("Edit and Delete emit the personal id", async () => {
    const ev = await mount({ catalog: catalog([], [personal("p1", "Mine")]) });
    const r = rowOf("Mine");
    r.querySelector<HTMLButtonElement>("[data-edit]")!.click();
    r.querySelector<HTMLButtonElement>("[data-delete]")!.click();
    expect(ev.edit[0]).toEqual(["p1"]);
    expect(ev.delete[0]).toEqual(["p1"]);
  });

  it("Blank, New and Cancel emit", async () => {
    const ev = await mount();
    btn(en["action.blankRun"]).click();
    btn(en["action.newAction"]).click();
    btn("Cancel").click();
    expect(ev.blank).toHaveLength(1);
    expect(ev.new).toHaveLength(1);
    expect(ev.cancel).toHaveLength(1);
  });

  it("the refusal line is an alert", async () => {
    await mount({ refusal: "Not now." });
    expect(root().querySelector("[role=alert]")!.textContent).toContain("Not now.");
  });

  it("listError and truncated show", async () => {
    await mount({ listError: "boom", truncated: true });
    expect(root().textContent).toContain("boom");
    expect(root().textContent).toContain(en["action.listTruncated"]);
  });

  it("the title is the table's, even for an unnamed task", async () => {
    await mount({ task: { id: "t1", name: null, branch: "feat/x", path: "/w/x" } });
    const title = root().querySelector(".base-modal")!.textContent!;
    expect(title).toContain(en["action.pickerTitle"]);
    expect(title).not.toMatch(/Action on\s/);
  });

  it("the repository heading carries its hint", async () => {
    await mount();
    expect(root().textContent).toContain(en["action.sectionRepoHint"]);
  });

  it("the untrusted line is singular for one and plural for several", async () => {
    await mount({ catalog: catalog([file("a.md", "x")]) });
    expect(root().textContent).toContain(en["action.untrustedOne"]);
    document.body.innerHTML = "";
    app?.unmount();
    await mount({ catalog: catalog([file("a.md", "x"), file("b.md", "y")]) });
    expect(root().textContent).toContain("2 Actions of this repository are not trusted yet.");
  });

  it("a changed row shows its chip and cannot run", async () => {
    await mount({ catalog: catalog([file("a.md", "x")], [], { "a.md": "changed" }) });
    expect(rowOf("A").textContent).toContain(en["action.changed"]);
    expect(runBtn(rowOf("A")).disabled).toBe(true);
  });

  it("a built-in replaced by a personal Action shows the note and no Run", async () => {
    await mount({ catalog: catalog([], [personal("p1", "x")].map((p) => ({ ...p, name: "Fix-CI" }))) });
    const r = rows().find((x) => x.textContent!.includes(en["action.builtinReplacedMine"]));
    expect(r).toBeTruthy();
    expect(r!.querySelector("[data-run]")).toBeNull();
  });

  it("names and descriptions render as text, never as markup", async () => {
    await mount({ catalog: catalog([], [personal("p1", "<b>x</b>")]) });
    expect(root().querySelector("b")).toBeNull();
    expect(rowOf("<b>x</b>")).toBeTruthy();
  });

  it("two error files that differ only by case get distinct row keys", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await mount({ catalog: catalog([file("A.md", null, { error: "tooLarge" }), file("a.md", null, { error: "tooLarge" })]) });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("Duplicate key"))).toHaveLength(0);
    warn.mockRestore();
    expect(rows().filter((r) => r.textContent!.includes(en["action.fileError.tooLarge"]))).toHaveLength(2);
  });

  it("each row's buttons have a distinct accessible name", async () => {
    await mount({ catalog: catalog([file("a.md", "x")], [personal("p1", "Mine")], { "a.md": "trusted" }) });
    const names = [...root().querySelectorAll<HTMLButtonElement>("[data-run],[data-edit],[data-delete]")].map((b) => b.getAttribute("aria-label"));
    expect(names.every((n) => !!n)).toBe(true);
    expect(new Set(names).size).toBe(names.length);
    expect(runBtn(rowOf("Mine")).getAttribute("aria-label")).toBe("Run Mine");
  });

  it("no pill-shaped button", async () => {
    await mount({ catalog: catalog([file("a.md", "x")], [personal("p1", "Mine")]) });
    for (const b of root().querySelectorAll("button")) {
      expect(b.className).not.toMatch(/pill/);
      expect(b.getAttribute("style") ?? "").not.toMatch(/9999px|radius-pill/);
    }
  });
  it("with bots, the Bots section shows after Built in and passes its clicks on", async () => {
    const entry = {
      file: "b.md", hash: "h", text: "t", name: "B", description: null, on: "ci-failed" as const, actionKey: "fix-ci",
      perDay: 3, action: null, actionId: "builtin:fix-ci", state: "off" as const, level: null, error: null, runsToday: 0, blockedVariable: null,
    };
    const ev = await mount({ bots: { entries: [entry], error: null, truncated: false, busy: false, enabled: [], created: null } });
    const heads = [...root().querySelectorAll("h3")].map((h) => h.textContent);
    expect(heads).toEqual([en["action.sectionRepo"], en["action.sectionMine"], en["action.sectionBuiltin"], en["bot.section"]]);
    root().querySelector<HTMLButtonElement>("[data-bot-enable]")!.click();
    expect(ev.enableBot).toEqual([["b.md"]]);
    root().querySelector<HTMLButtonElement>("[data-bot-create]")!.click();
    expect(ev.createBot).toHaveLength(1);
  });

  it("without bots, no Bots section", async () => {
    await mount();
    expect(root().textContent).not.toContain(en["bot.sectionHint"]);
  });
});
