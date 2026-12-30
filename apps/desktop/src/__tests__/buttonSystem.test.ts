/**
 * One button system: `.btn` and its levels (`main.css`, `workspaceTheme.css`),
 * and `.bm-btn` for a dialog's footer (`BaseModal.vue`).
 *
 * `buttonSystem.allow.json` holds what does not follow it yet. It only shrinks:
 * something new is refused, and so is an entry whose rule is gone. Button classes
 * are recognised by their name, so a button drawn by `.foo__action` is for the
 * review to catch.
 *
 * `node scripts/button-inventory.mjs` prints the counts, `--json` this list.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain JS script, no types
import { buttonFacts, buttonsOf, inventory, localButtonClass, readSources } from "../../scripts/button-inventory.mjs";
import allowed from "./buttonSystem.allow.json";

type Lists = Record<string, string[]>;
const SRC = resolve(__dirname, "..");
const sources: { file: string; text: string; css: string }[] = readSources(SRC);
const found: Record<keyof typeof allowed, Lists> = inventory(sources);

const lines = (lists: Lists) => Object.entries(lists).flatMap(([file, names]) => names.map((n) => `${file}: ${n}`));

const WHY: Record<keyof typeof allowed, string> = {
  classes: "a button class of its own: use `.btn` with a level (`.bm-btn` in a dialog's footer)",
  restyles: "a rule on `.btn` or `.bm-btn` outside the file that defines it: change the level, or the layout around it",
  prefixed: "`.bm-btn` after another selector: it then outranks its own modifiers (AGENTS.md, Modal CSS)",
  pills: "a fully rounded button: use --radius-sm, --radius-md or --radius-lg",
};

describe("button system", () => {
  it.each(Object.keys(WHY) as (keyof typeof allowed)[])("%s: nothing new, and no entry left behind", (key) => {
    const now = lines(found[key]);
    const listed = lines(allowed[key]);
    expect(now.filter((l) => !listed.includes(l)), `new: ${WHY[key]}`).toEqual([]);
    expect(listed.filter((l) => !now.includes(l)), "gone: remove it from buttonSystem.allow.json").toEqual([]);
  });

  it("keeps the workspace's levels in the workspace", () => {
    const outside = sources.filter(({ file, text }) => !file.startsWith("workspace/") && text.includes("ws-btn--"));
    expect(outside.map((s) => s.file)).toEqual([]);
  });

  it("uses only the levels main.css defines", () => {
    const main = readFileSync(resolve(SRC, "assets/main.css"), "utf8");
    for (const gone of ["btn--pill", "btn--lg", "btn--ai-solid"]) {
      expect(main).not.toContain(gone);
      expect(sources.filter((s) => s.text.includes(gone)).map((s) => s.file)).toEqual([]);
    }
  });
});

describe("what the inventory sees", () => {
  const facts = (css: string, file = "components/X.vue") => buttonFacts(file, css);

  it("a button class of a file's own, once with its modifiers", () => {
    expect(facts(".x-btn { color: red } .x-btn--on:hover, .y .x-btn { color: blue }").classes).toEqual(["x-btn"]);
    expect(facts("@media (width > 1px) { .x__button { color: red } }").classes).toEqual(["x__button"]);
    expect(facts(".a { .x-btn-sm { color: red } }").classes).toEqual(["x-btn-sm"]);
    expect(facts("/* .x-btn { } */ .x { color: red }").classes).toEqual([]);
  });

  it("not its look-alikes", () => {
    for (const name of ["submit-button-row", "btn-spinner", "x-btn__label", "x-buttons", "btn", "btn--sm", "bm-btn--danger", "ws-btn--sm"]) {
      expect(localButtonClass(name), name).toBeNull();
    }
  });

  it("a rule on a shared class, except where it is defined", () => {
    expect(facts(".x .btn { color: red }").restyles).toEqual([".x .btn"]);
    expect(facts(".btn { color: red }", "assets/main.css").restyles).toEqual([]);
  });

  it("anything before .bm-btn, even in BaseModal", () => {
    for (const s of [".x .bm-btn", ".x > .bm-btn", ".x :deep(.bm-btn--sm)", "button.bm-btn"]) {
      expect(facts(`${s} { color: red }`, "components/BaseModal.vue").prefixed, s).toEqual([s]);
    }
    for (const s of [".bm-btn--sm", ".bm-btn:disabled", ".bm-btn:not(.bm-btn--ghost)", ".x .bm-btn-row"]) {
      expect(facts(`${s} { color: red }`, "components/BaseModal.vue").prefixed, s).toEqual([]);
    }
  });

  it("a pill, on a button only", () => {
    expect(facts(".x-btn { border-radius: 999px }").pills).toEqual([".x-btn"]);
    expect(facts(".btn--x { border-radius: var(--radius-pill) }", "assets/main.css").pills).toEqual([".btn--x"]);
    expect(facts(".x-btn { border-radius: 8px } .chip { border-radius: 999px }").pills).toEqual([]);
  });

  it("the classes of a button, bound ones included", () => {
    const attr = { name: "class", value: { content: "btn x" } };
    const bound = { name: "bind", arg: { content: "class" }, exp: { content: "{ 'btn--sm': small }" } };
    const [tokens] = buttonsOf({ children: [{ tag: "div", children: [{ tag: "button", props: [attr, bound], children: [] }] }] });
    expect(tokens).toEqual(expect.arrayContaining(["btn", "x", "btn--sm"]));
  });
});
