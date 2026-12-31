// @vitest-environment jsdom
/**
 * ChangesList — rows and header for a given `TaskChanges`. jsdom has no
 * layout, so `@tanstack/vue-virtual` is replaced by a virtualizer that
 * renders a fixed window of 30 rows (a UI-library stand-in, like
 * FileTreePane.test.ts's): what is tested is that the component renders only
 * what the virtualizer hands it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";
import { createApp, h, nextTick, type App, reactive } from "vue";
import type { TaskChangedFile, TaskChanges } from "../../utils/backend-task-changes";

/** The options the list handed the last virtualizer it built. */
const virtual = vi.hoisted(() => ({ options: null as null | { count: number; estimateSize?: (i: number) => number } }));

vi.mock("@tanstack/vue-virtual", async () => {
  const { shallowRef, triggerRef } = await import("vue");
  return {
    useVirtualizer: (options: { count: number }) => {
      virtual.options = options;
      const inst = {
        options,
        setOptions(next: { count: number }) {
          Object.assign(inst.options, next);
          triggerRef(r);
        },
        getVirtualItems: () =>
          Array.from({ length: Math.min(30, inst.options.count) }, (_, i) => ({ index: i, key: i, start: i * 30, size: 30 })),
        getTotalSize: () => inst.options.count * 30,
        measureElement: () => {},
        scrollToIndex: () => {},
      };
      const r = shallowRef(inst);
      return r;
    },
  };
});

import ChangesList from "../ChangesList.vue";
import { tw } from "../../utils/workspaceStrings";

const file = (path: string, over: Partial<TaskChangedFile> = {}): TaskChangedFile => ({
  path,
  oldPath: null,
  status: "M",
  additions: 3,
  deletions: 1,
  binary: false,
  uncommitted: false,
  conflicted: false,
  ...over,
});

function changes(files: TaskChangedFile[], over: Partial<TaskChanges> = {}): TaskChanges {
  return {
    target: { ref: "main", source: "default-branch" },
    mergeBase: "abc",
    diffBase: "abc",
    files,
    truncated: false,
    uncommittedOnly: false,
    reason: null,
    ...over,
  };
}

let app: App | null = null;
let current: { changes: TaskChanges | null; selected?: string | null } | null = null;
let host: HTMLElement;

function render(props: { changes: TaskChanges | null; selected?: string | null; error?: string | null; allowedPaths?: string[] }) {
  // Reactive: a test can hand the list a refreshed set of rows.
  props = reactive(props) as typeof props;
  current = props;
  host = document.createElement("div");
  document.body.appendChild(host);
  const events: Array<[string, ...unknown[]]> = [];
  app = createApp({
    render: () =>
      h(ChangesList, {
        changes: props.changes,
        selected: props.selected ?? null,
        error: props.error ?? null,
        allowedPaths: props.allowedPaths,
        onActivate: (p: string, pinned: boolean) => events.push(["activate", p, pinned]),
        onRetry: () => events.push(["retry"]),
      }),
  });
  app.mount(host);
  return events;
}

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

const rows = () => [...host.querySelectorAll<HTMLElement>("[role=option]")];
const text = () => host.textContent ?? "";

describe("ChangesList", () => {
  it("shows_target_and_counts", async () => {
    render({ changes: changes([file("src/a.ts"), file("b.ts", { status: "A", additions: 5, deletions: 0, uncommitted: true })]) });
    await nextTick();
    expect(host.querySelector(".cl__target")!.textContent).toBe(tw("filesModeComparedWith", "main"));
    expect(host.querySelector(".cl__target")!.getAttribute("title")).toBe(tw("filesModeSourceDefaultBranch"));
    expect(host.querySelector(".cl__counts")!.textContent).toContain(tw("filesModeCountOther", 2));
    expect(host.querySelector(".cl__counts")!.textContent).toContain("+8");
    expect(host.querySelector(".cl__counts")!.textContent).toContain("−1");
    expect(rows()).toHaveLength(2);
    // Name, folder, status letter, the uncommitted dot.
    const a = rows()[0]!;
    expect(a.querySelector(".cl__name")!.textContent).toBe("a.ts");
    expect(a.querySelector(".cl__dir")!.textContent).toBe("src");
    expect(a.querySelector(".cl__dot")).toBeNull();
    expect(rows()[1]!.querySelector(".cl__dot")).not.toBeNull();
    expect(rows()[1]!.querySelector(".cl__status")!.textContent).toBe("A");
  });

  it("marks what is outside the files the task may change, once it has such a rule", async () => {
    const list = changes([file("src/a.ts"), file("docs/b.md")]);
    render({ changes: list });
    await nextTick();
    expect(host.querySelector(".cl__outside, .cl__outside-note")).toBeNull();
    app!.unmount();
    host.remove();
    render({ changes: list, allowedPaths: ["docs/"] });
    await nextTick();
    expect(rows().map((r) => r.querySelector(".cl__outside") !== null)).toEqual([true, false]);
    expect(rows()[0]!.textContent).toContain(tw("filesModeOutsideMark"));
    expect(host.querySelector(".cl__outside-note")!.textContent).toBe(tw("filesModeOutsideOne", 1));
  });

  it("uncommitted_only_shows_reason_never_no_changes", async () => {
    render({ changes: changes([], { target: null, mergeBase: null, uncommittedOnly: true, reason: "no-merge-base" }) });
    await nextTick();
    expect(text()).toContain(tw("filesModeUncommittedOnly", tw("filesModeReasonNoMergeBase")));
    expect(text()).not.toContain(tw("filesModeNoChanges", "main"));
    expect(host.querySelector(".cl__note")).toBeNull();
  });

  it("no_changes_with_a_resolved_target_says_so", async () => {
    render({ changes: changes([]) });
    await nextTick();
    expect(text()).toContain(tw("filesModeNoChanges", "main"));
  });

  it("renamed_row_shows_old_path", async () => {
    render({ changes: changes([file("new/name.ts", { status: "R", oldPath: "old/name.ts" })]) });
    await nextTick();
    expect(rows()[0]!.querySelector(".cl__old")!.textContent).toBe(tw("filesModeRenamedFrom", "old/name.ts"));
    expect(rows()[0]!.querySelector(".cl__status")!.getAttribute("title")).toBe(tw("filesModeStatusR"));
  });

  it("5000_rows_render_virtualized_with_truncated_notice", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => file(`node_modules/p${String(i).padStart(4, "0")}/index.js`));
    render({ changes: changes(many, { truncated: true }) });
    await nextTick();
    expect(rows().length).toBeLessThan(100);
    expect(rows().length).toBeGreaterThan(0);
    expect(host.querySelector<HTMLElement>(".cl__sizer")!.style.height).toBe(`${5000 * 30}px`);
    expect(text()).toContain(tw("filesModeTruncated"));
  });

  it("click_previews_double_click_pins", async () => {
    const events = render({ changes: changes([file("a.ts"), file("b.ts")]) });
    await nextTick();
    rows()[1]!.click();
    expect(events).toEqual([["activate", "b.ts", false]]);
    rows()[0]!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(events[events.length - 1]).toEqual(["activate", "a.ts", true]);
  });

  it("error_line_offers_retry_and_keeps_the_rows", async () => {
    const events = render({ changes: changes([file("a.ts")]), error: "git failed" });
    await nextTick();
    expect(host.querySelector("[role=alert]")!.textContent).toContain(tw("filesModeError", "git failed"));
    expect(rows()).toHaveLength(1);
    host.querySelector<HTMLButtonElement>("[role=alert] button")!.click();
    expect(events).toEqual([["retry"]]);
  });

  it("keyboard_cursor_stays_on_its_file_when_rows_change", async () => {
    const events = render({ changes: changes([file("a.ts"), file("c.ts"), file("d.ts")]) });
    await nextTick();
    const list = host.querySelector<HTMLElement>("[role=listbox]")!;
    const key = (k: string) => list.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    key("ArrowDown");
    key("ArrowDown");
    await nextTick();
    expect(host.querySelector(".cl__row--cursor")!.getAttribute("data-path")).toBe("c.ts");
    // The agent adds a file above it: the cursor stays on c.ts.
    current!.changes = changes([file("a.ts"), file("b.ts"), file("c.ts"), file("d.ts")]);
    await nextTick();
    expect(host.querySelector(".cl__row--cursor")!.getAttribute("data-path")).toBe("c.ts");
    expect(list.getAttribute("aria-activedescendant")).toBe(host.querySelector(".cl__row--cursor")!.id);
    key("Enter");
    expect(events[events.length - 1]).toEqual(["activate", "c.ts", false]);
    // c.ts goes away: the cursor falls back to the selected row, never to a missing id.
    current!.selected = "d.ts";
    current!.changes = changes([file("a.ts"), file("d.ts")]);
    await nextTick();
    expect(host.querySelector(".cl__row--cursor")!.getAttribute("data-path")).toBe("d.ts");
    current!.selected = null;
    current!.changes = changes([file("a.ts")]);
    await nextTick();
    expect(host.querySelector(".cl__row--cursor")).toBeNull();
    expect(list.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("arrow_keys_start_from_the_selected_row", async () => {
    render({ changes: changes([file("a.ts"), file("b.ts"), file("c.ts")]), selected: "b.ts" });
    await nextTick();
    const list = host.querySelector<HTMLElement>("[role=listbox]")!;
    list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await nextTick();
    expect(host.querySelector(".cl__row--cursor")!.getAttribute("data-path")).toBe("c.ts");
  });

  it("marks_the_selected_path_and_binary_and_conflicted_rows", async () => {
    render({
      changes: changes([file("a.png", { binary: true }), file("c.ts", { conflicted: true })]),
      selected: "c.ts",
    });
    await nextTick();
    expect(rows()[0]!.querySelector(".cl__bin")).not.toBeNull();
    expect(rows()[1]!.getAttribute("aria-selected")).toBe("true");
    expect(rows()[1]!.querySelector(".cl__conflict")).not.toBeNull();
  });

  it("the_ref_is_in_mono_inside_one_sentence", async () => {
    render({ changes: changes([file("a.ts")]) });
    await nextTick();
    expect(host.querySelector(".cl__target .cl__ref")!.textContent).toBe("main");
    expect(host.querySelector(".cl__target")!.textContent).toBe(tw("filesModeComparedWith", "main"));
  });

  it("no_totals_on_an_empty_list", async () => {
    render({ changes: changes([]) });
    await nextTick();
    expect(host.querySelector(".cl__counts")).toBeNull();
    expect(text()).toContain(tw("filesModeNoChanges", "main"));
  });

  it("uncommitted_only_the_reason_no_ref", async () => {
    render({ changes: changes([file("a.ts", { uncommitted: true })], { target: null, mergeBase: null, uncommittedOnly: true, reason: "detached" }) });
    await nextTick();
    expect(host.querySelector(".cl__ref")).toBeNull();
    expect(host.querySelector(".cl__target")!.textContent).toBe(tw("filesModeUncommittedOnly", tw("filesModeReasonDetached")));
  });

  it("each_status_gets_its_badge_kind", async () => {
    const statuses = ["M", "A", "D", "R", "T"] as const;
    render({ changes: changes(statuses.map((s) => file(`${s}.ts`, { status: s, oldPath: s === "R" ? "old.ts" : null }))) });
    await nextTick();
    const badges = rows().map((r) => r.querySelector<HTMLElement>(".cl__status")!);
    expect(badges.map((b) => b.textContent)).toEqual(["M", "A", "D", "R", "T"]);
    const kinds = ["m", "a", "d", "r", "m"];
    badges.forEach((b, i) => expect(b.classList.contains(`cl__status--${kinds[i]}`)).toBe(true));
  });

  it("rows_are_30_px_and_the_virtualiser_knows_it", async () => {
    render({ changes: changes([file("a.ts")]) });
    await nextTick();
    expect(virtual.options!.estimateSize!(0)).toBe(30);
  });

  it("retry_is_a_small_secondary_button", async () => {
    render({ changes: changes([file("a.ts")]), error: "git failed" });
    await nextTick();
    const b = host.querySelector<HTMLButtonElement>(".cl__error button")!;
    expect([...b.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--secondary", "ws-btn--sm"]));
  });
});

describe("ChangesList look", () => {
  const sfc = readFileSync(resolve(__dirname, "../ChangesList.vue"), "utf8");
  const css = strip(/<style scoped>([\s\S]*?)<\/style>/.exec(sfc)?.[1] ?? "");
  const has = (sel: string, decl: string) => ruleBodies(css, sel).replace(/\s+/g, " ").includes(decl);

  it("the_selected_row_is_styled_as_in_the_sidebar", () => {
    expect(has(".cl__row--active", "background: var(--ws-sel-bg)")).toBe(true);
    expect(has(".cl__row--active", "var(--ws-sel-ring)")).toBe(true);
    // Hovering the selected row keeps its look (`.cl__row:hover` would win otherwise).
    expect(has(".cl__row--active:hover", "background: var(--ws-sel-bg)")).toBe(true);
    expect(has(".cl__row--active:hover", "var(--ws-sel-ring)")).toBe(true);
    expect(has(".cl__counts::before", 'content: "·" / ""')).toBe(true);
    expect(has(".cl__row", "height: 30px")).toBe(true);
    expect(has(".cl__row", "border-radius: 8px")).toBe(true);
  });

  it("the_cursor_ring_stays_distinct_from_the_selected_ring", () => {
    expect(has(".cl__scroll:focus-visible .cl__row--cursor", "box-shadow: inset 0 0 0 2px var(--ws-accent)")).toBe(true);
    expect(has(".cl__scroll:focus-visible", "var(--ws-accent)")).toBe(true);
  });

  it("the_status_is_an_18_px_badge", () => {
    expect(has(".cl__status", "width: 18px")).toBe(true);
    expect(has(".cl__status", "height: 18px")).toBe(true);
    expect(has(".cl__status", "border-radius: 5px")).toBe(true);
    for (const k of ["m", "a", "d", "r"]) {
      expect(has(`.cl__status--${k}`, `background: var(--ws-badge-${k}-bg)`)).toBe(true);
      expect(has(`.cl__status--${k}`, `color: var(--ws-badge-${k}-text)`)).toBe(true);
    }
  });

  it("no_classic_token_no_pill", () => {
    expect(css).not.toMatch(/--color-/);
    expect(css).not.toMatch(/--radius-pill|9999px|transition|animation/);
  });
});
