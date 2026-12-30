// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DomTerminal } from "../DomTerminal";

// jsdom has no layout: give every element a fixed box so fit() sees a 10×3
// grid of 8×16 cells, and run animation frames on demand.
let frames: FrameRequestCallback[] = [];
function flush() {
  const run = frames;
  frames = [];
  for (const f of run) f(0);
}

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(80);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(48);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 8 * 64, height: 16, left: 0, top: 0, right: 8 * 64, bottom: 16, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function setup(opts: ConstructorParameters<typeof DomTerminal>[0] = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const term = new DomTerminal(opts);
  const sent: string[] = [];
  term.onData((d) => sent.push(d));
  term.open(host);
  const rows = () => [...host.querySelectorAll<HTMLElement>(".gw-vt-row")];
  const input = host.querySelector("textarea")!;
  return { term, host, sent, rows, input };
}

function key(input: HTMLElement, k: string, mods: KeyboardEventInit = {}) {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...mods });
  input.dispatchEvent(e);
  return e;
}

describe("DomTerminal", () => {
  it("fits the grid to the host", () => {
    const { term, rows } = setup();
    expect([term.cols, term.rows]).toEqual([10, 3]);
    expect(rows()).toHaveLength(3);
  });

  it("renders escaped text and colours, one frame per batch of writes", () => {
    const { term, rows } = setup();
    term.write("<b>&");
    term.write("\x1b[31mR");
    expect(frames).toHaveLength(1);
    flush();
    const html = rows()[0].innerHTML;
    expect(html).toContain("&lt;b&gt;&amp;");
    expect(html).toContain("color:#cc0000");
    expect(rows()[0].textContent).toBe("<b>&R" + " ".repeat(5));
  });

  it("only touches rows that changed", () => {
    const { term, rows } = setup();
    term.write("a\r\nb");
    flush();
    const before = rows()[0].innerHTML;
    const spy = vi.spyOn(rows()[0], "innerHTML", "set");
    term.write("c");
    flush();
    expect(spy).not.toHaveBeenCalled();
    expect(rows()[0].innerHTML).toBe(before);
  });

  it("pins non-Latin glyphs to their cell width", () => {
    const { term, rows } = setup();
    term.write("─中");
    flush();
    const glyphs = rows()[0].querySelectorAll<HTMLElement>(".gw-vt-g");
    expect(glyphs).toHaveLength(2);
    expect(glyphs[0].style.width).toBe("8px");
    expect(glyphs[1].style.width).toBe("16px");
  });

  it("answers device queries through onData", () => {
    const { term, sent } = setup();
    term.write("\x1b[6n");
    expect(sent).toEqual(["\x1b[1;1R"]);
  });

  it("a replayed write answers no query; titles still come, flagged as replayed", () => {
    const { term, sent } = setup();
    const titles: Array<[string, boolean]> = [];
    term.onTitleChange((t) => titles.push([t, term.replaying]));
    term.write("\x1b[c\x1b]0;old\x07", { replay: true });
    expect(sent).toEqual([]);
    expect(titles).toEqual([["old", true]]);
    expect(term.replaying).toBe(false);
    term.write("\x1b[c");
    expect(sent).toEqual(["\x1b[?62;22c"]);
  });

  it("sends typed keys, honouring application cursor mode", () => {
    const { term, sent, input } = setup();
    key(input, "a");
    key(input, "ArrowUp");
    term.write("\x1b[?1h");
    key(input, "ArrowUp");
    key(input, "c", { ctrlKey: true });
    expect(sent).toEqual(["a", "\x1b[A", "\x1bOA", "\x03"]);
  });

  it("lets the custom key handler veto a key", () => {
    const { sent, input } = setup({ customKeyHandler: (e) => e.key !== "t" });
    const e = key(input, "t", { ctrlKey: true });
    expect(sent).toEqual([]);
    expect(e.defaultPrevented).toBe(false);
  });

  it("Shift+Enter is a newline only when enabled", () => {
    const shell = setup();
    key(shell.input, "Enter", { shiftKey: true });
    expect(shell.sent).toEqual(["\r"]);
    const agent = setup({ shiftEnterNewline: true });
    key(agent.input, "Enter", { shiftKey: true });
    expect(agent.sent).toEqual(["\x1b\r"]);
  });

  it("brackets pastes when the app asked for it and strips smuggled end markers", () => {
    const { term, sent } = setup();
    term.paste("a\nb");
    term.write("\x1b[?2004h");
    term.paste("x\x1b[201~y");
    expect(sent).toEqual(["a\rb", "\x1b[200~xy\x1b[201~"]);
  });

  it("reports bracketed paste mode as the app sets and resets it", () => {
    const { term } = setup();
    expect(term.bracketedPaste).toBe(false);
    term.write("\x1b[?2004h");
    expect(term.bracketedPaste).toBe(true);
    term.write("\x1b[?2004l");
    expect(term.bracketedPaste).toBe(false);
  });

  it("copies the selection with Ctrl+Shift+C instead of sending it", () => {
    const copied: string[] = [];
    const { term, sent, input } = setup({ writeClipboard: (t) => copied.push(t) });
    term.write("hello   \r\nworld");
    term.selectAll();
    key(input, "C", { ctrlKey: true, shiftKey: true });
    expect(copied).toEqual(["hello\nworld\n"]);
    expect(sent).toEqual([]);
  });

  it("joins soft-wrapped lines when copying", () => {
    const { term } = setup();
    term.write("0123456789ab");
    term.selectAll();
    expect(term.getSelection().startsWith("0123456789ab")).toBe(true);
  });

  it("finds text forward and backward, including in scrollback", () => {
    const { term } = setup();
    term.write("foo\r\nbar\r\nfoo\r\nbaz\r\nqux");
    expect(term.findNext("foo")).toBe(true);
    expect(term.findNext("foo")).toBe(true);
    expect(term.findPrevious("foo")).toBe(true);
    expect(term.findNext("nope")).toBe(false);
  });

  it("dispose removes the DOM and stops listening", () => {
    const { term, host, sent, input } = setup();
    term.dispose();
    expect(host.querySelector(".gw-vt")).toBeNull();
    key(input, "a");
    expect(sent).toEqual([]);
  });
});

describe("DomTerminal — program status", () => {
  it("forwards OSC 7501 records to onProgramStatus", () => {
    const { term } = setup();
    const got: unknown[] = [];
    term.onProgramStatus((r) => got.push(r));
    term.write("\x1b]7501;state=blocked:app=codex:kind=permission\x07");
    expect(got).toEqual([{ state: "blocked", id: "", app: "codex", kind: "permission" }]);
  });
});

describe("DomTerminal — host ANSI palette (--gw-vt-ansi)", () => {
  const LIGHT =
    "#1d1b2e #b91c1c #166534 #92400e #1d4ed8 #7e22ce #0e7490 #4a4766 #6b6790 #c81e1e #15803d #a16207 #2563eb #9333ea #0369a1 #1d1b2e";

  const opened: DomTerminal[] = [];
  const sheets: HTMLStyleElement[] = [];
  let hostSeq = 0;

  /**
   * Gives the terminal under `host` the palette, or takes it away. In a browser the
   * workspace sets it on the host and the terminal root inherits it (custom
   * properties inherit); jsdom computes no inheritance for them, so a rule under
   * the host's class lands it on the root, which is where DomTerminal reads it.
   */
  function setAnsi(host: HTMLElement, ansi: string | undefined) {
    let sheet = sheets.find((x) => x.dataset.host === host.className);
    if (!sheet) {
      sheet = document.createElement("style");
      sheet.dataset.host = host.className;
      document.head.appendChild(sheet);
      sheets.push(sheet);
    }
    sheet.textContent = ansi === undefined ? "" : `.${host.className} .gw-vt { --gw-vt-ansi: ${ansi}; }`;
  }

  function open(ansi?: string) {
    const host = document.createElement("div");
    host.className = `vt-host-${++hostSeq}`;
    setAnsi(host, ansi);
    document.body.appendChild(host);
    const term = new DomTerminal({});
    opened.push(term);
    term.open(host);
    const rows = () => [...host.querySelectorAll<HTMLElement>(".gw-vt-row")];
    return { term, host, rows };
  }

  afterEach(() => {
    for (const t of opened.splice(0)) t.dispose();
    document.documentElement.removeAttribute("data-theme");
    for (const x of sheets.splice(0)) x.remove();
  });

  it("a host's --gw-vt-ansi replaces the 16 ANSI colours", () => {
    const { term, rows } = open(LIGHT);
    term.write("\x1b[31mR\x1b[0m\x1b[1;31mB\x1b[0m\x1b[38;5;196mC\x1b[38;2;1;2;3mD");
    flush();
    const html = rows()[0].innerHTML;
    expect(html).toContain("color:#b91c1c");
    expect(html).toContain("color:#c81e1e");
    expect(html).toContain("color:#ff0000");
    expect(html).toContain("color:#010203");
    expect(html).not.toContain("#cc0000");
  });

  it("without it, or with a malformed value, the Tango palette stays", () => {
    const fifteen = LIGHT.split(" ").slice(0, 15).join(" ");
    const nearHex = LIGHT.replace("#b91c1c", "#12345g");
    const seventeen = LIGHT + " #000000";
    for (const ansi of [undefined, fifteen, "red", nearHex, seventeen]) {
      const { term, rows } = open(ansi);
      term.write("\x1b[31mR");
      flush();
      expect(rows()[0].innerHTML).toContain("color:#cc0000");
      document.body.innerHTML = "";
    }
  });

  it("a theme switch reads the palette again", async () => {
    const { term, host, rows } = open();
    term.write("\x1b[31mR");
    flush();
    expect(rows()[0].innerHTML).toContain("color:#cc0000");
    setAnsi(host, LIGHT);
    document.documentElement.setAttribute("data-theme", "light");
    await Promise.resolve();
    flush();
    expect(rows()[0].innerHTML).toContain("color:#b91c1c");
    setAnsi(host, undefined);
    document.documentElement.setAttribute("data-theme", "dark");
    await Promise.resolve();
    flush();
    expect(rows()[0].innerHTML).toContain("color:#cc0000");
    expect(rows()[0].innerHTML).not.toContain("#b91c1c");
  });

  it("reads the palette on the terminal root, not on its parent", () => {
    // Set on the parent only, inline: jsdom does not inherit it to the root, so
    // a read on the parent would find it and a read on the root does not.
    const host = document.createElement("div");
    host.style.setProperty("--gw-vt-ansi", LIGHT);
    document.body.appendChild(host);
    const term = new DomTerminal({});
    opened.push(term);
    term.open(host);
    term.write("\x1b[31mR");
    flush();
    expect(host.querySelector(".gw-vt-row")!.innerHTML).toContain("color:#cc0000");
  });

  it("inverse video with the host palette", () => {
    const { term, rows } = open(LIGHT);
    term.write("\x1b[7;32mI");
    flush();
    expect(rows()[0].innerHTML).toContain("background-color:#166534");
  });
});
