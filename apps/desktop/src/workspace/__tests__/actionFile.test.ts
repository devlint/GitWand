import { describe, expect, it } from "vitest";
import {
  FRONT_MATTER_MAX_LINES,
  INSTRUCTION_FILE_MAX,
  actionStem,
  defaultActionName,
  markInvisible,
  parseActionFile,
} from "../actionFile";

function ok(fileName: string, text: string) {
  const r = parseActionFile(fileName, text);
  if (!r.ok) throw new Error("expected ok, got " + JSON.stringify(r.error));
  return r.action;
}
function bad(text: string, fileName = "x.md") {
  const r = parseActionFile(fileName, text);
  if (r.ok) throw new Error("expected an error");
  return r.error;
}
const fm = (...lines: string[]) => ["---", ...lines, "---", "Do it."].join("\n");

describe("file names", () => {
  it("actionStem drops .md", () => {
    expect(actionStem("fix-ci.md")).toBe("fix-ci");
    expect(actionStem("plain")).toBe("plain");
  });
  it("defaultActionName", () => {
    expect(defaultActionName("write_tests-now.md")).toBe("Write tests now");
    expect(defaultActionName("fix-ci.md")).toBe("Fix ci");
  });
});

describe("parseActionFile", () => {
  it("no front matter: the whole text is the instruction", () => {
    expect(ok("fix-ci.md", "Just fix it.\n")).toEqual({
      name: "Fix ci", description: null, agent: null, level: null,
      maxTurns: null, maxBudgetUsd: null, instruction: "Just fix it.",
    });
  });

  it("parses the plan's example exactly", () => {
    const text = `---
# comments and blank lines are allowed
name: Write tests for what changed

description: Adds unit tests for the files this task changed.
agent: claude
level: write
maxTurns: 40
maxBudgetUsd: 3
---
Write tests for what changed on {branch} against {target}:

{diff}
`;
    expect(ok("write-tests.md", text)).toEqual({
      name: "Write tests for what changed",
      description: "Adds unit tests for the files this task changed.",
      agent: "claude", level: "write", maxTurns: 40, maxBudgetUsd: 3,
      instruction: "Write tests for what changed on {branch} against {target}:\n\n{diff}",
    });
  });

  it("accepts a BOM and CRLF", () => {
    const a = ok("a.md", "\uFEFF---\r\nagent: codex\r\n---\r\nHello\r\nthere\r\n");
    expect(a.agent).toBe("codex");
    expect(a.instruction).toBe("Hello\nthere");
  });

  it("unwraps matching quotes, keeping colons and hashes", () => {
    const a = ok("a.md", fm('name: "quoted: value"', "description: 'x # y'"));
    expect(a.name).toBe("quoted: value");
    expect(a.description).toBe("x # y");
  });

  it("text after a value belongs to the value", () => {
    expect(bad(fm("agent: claude", "level: write # x"))).toEqual({ code: "badLevel", line: 3, key: "level" });
  });

  it("an unknown key is an error", () => {
    expect(bad(fm("levl: read"))).toEqual({ code: "unknownKey", line: 2, key: "levl" });
  });

  it("startWithoutAsking has its own error", () => {
    expect(bad(fm("startWithoutAsking: true"))).toEqual({ code: "startWithoutAsking", line: 2, key: "startWithoutAsking" });
  });

  it("a duplicate key", () => {
    expect(bad(fm("agent: claude", "agent: codex"))).toEqual({ code: "duplicateKey", line: 3, key: "agent" });
  });

  it("bad lines", () => {
    expect(bad(fm("no colon here")).code).toBe("badLine");
    expect(bad(fm("agent:claude")).code).toBe("badLine");
    expect(bad(fm("1bad: x")).code).toBe("badLine");
  });

  it("unsupported YAML values", () => {
    expect(bad(fm("agent: !!js/function x")).code).toBe("unsupportedValue");
    expect(bad(fm("name: &a x")).code).toBe("unsupportedValue");
    for (const v of ["*a", "[a]", "{a: b}", "|", ">"]) expect(bad(fm("name: " + v)).code).toBe("unsupportedValue");
    // quoted, the same characters are plain text
    expect(ok("a.md", fm('name: "&a"')).name).toBe("&a");
  });

  it("agent and level", () => {
    expect(bad(fm("agent: gpt")).code).toBe("badAgent");
    expect(bad(fm("level: admin")).code).toBe("badLevel");
    expect(ok("a.md", fm("level: read")).level).toBe("read");
  });

  it("maxTurns bounds", () => {
    for (const v of ["0", "201", "1.5", "abc", "-3"]) expect(bad(fm("maxTurns: " + v)).code).toBe("badTurns");
    expect(ok("a.md", fm("maxTurns: 1")).maxTurns).toBe(1);
    expect(ok("a.md", fm("maxTurns: 200")).maxTurns).toBe(200);
  });

  it("maxBudgetUsd bounds", () => {
    for (const v of ["0", "abc", "100.01", "-1"]) expect(bad(fm("maxBudgetUsd: " + v)).code).toBe("badBudget");
    expect(ok("a.md", fm("maxBudgetUsd: 0.5")).maxBudgetUsd).toBe(0.5);
  });

  it("name length uses badDisplayName, not badName", () => {
    expect(bad(fm("name: " + "a".repeat(61)))).toEqual({ code: "badDisplayName", line: 2, key: "name" });
    expect(ok("a.md", fm("name: " + "a".repeat(60))).name).toHaveLength(60);
    expect(bad(fm("name:")).code).toBe("badDisplayName");
  });

  it("description length", () => {
    expect(bad(fm("description: " + "d".repeat(201))).code).toBe("badDescription");
    expect(ok("a.md", fm("description: " + "d".repeat(200))).description).toHaveLength(200);
  });

  it("front matter closing", () => {
    expect(bad("---\nagent: claude\nbody").code).toBe("unclosedFrontMatter");
    const filler = Array.from({ length: 50 }, () => "# c");
    // closing --- on line 52
    expect(bad(["---", ...filler, "---", "body"].join("\n")).code).toBe("unclosedFrontMatter");
    // closing on line 50 is fine
    const f49 = Array.from({ length: FRONT_MATTER_MAX_LINES - 2 }, () => "# c");
    expect(ok("a.md", ["---", ...f49, "---", "body"].join("\n")).instruction).toBe("body");
  });

  it("'--- ' with a trailing space is not an opener", () => {
    const a = ok("a.md", "--- \nagent: claude\n---\nbody");
    expect(a.agent).toBeNull();
    expect(a.instruction).toContain("agent: claude");
  });

  it("body size", () => {
    expect(bad("---\nagent: claude\n---\n   \n").code).toBe("emptyInstruction");
    expect(bad("").code).toBe("emptyInstruction");
    expect(bad("a".repeat(INSTRUCTION_FILE_MAX + 1)).code).toBe("instructionTooLong");
    expect(ok("a.md", "a".repeat(INSTRUCTION_FILE_MAX)).instruction).toHaveLength(INSTRUCTION_FILE_MAX);
  });

  describe("invisible characters", () => {
    const refused = [
      "\u202E", "\u202A", "\u2066", "\u2069", "\u061C", "\u{E0041}", "\u{E0000}", "\u{E007F}",
      "\u001B", "\u0000", "\u0007", "\u0085", "\u0080", "\u009F", "\u007F",
    ];
    for (const ch of refused) {
      it(`refuses U+${ch.codePointAt(0)!.toString(16).toUpperCase()} anywhere`, () => {
        expect(bad("Do this" + ch + " now").code).toBe("invisibleChars");
        expect(bad(fm("name: x" + ch)).code).toBe("invisibleChars");
      });
    }
    it("allows tab, newline and carriage return", () => {
      expect(ok("a.md", "a\tb\r\nc").instruction).toBe("a\tb\nc");
    });
    it("only marks, does not refuse, the zero-width family", () => {
      for (const ch of ["\u200B", "\u200F", "\u00AD", "\u2060", "\u2064", "\u180E", "\uFE0F", "\uFEFF"]) {
        expect(parseActionFile("a.md", "a" + ch + "b").ok).toBe(true);
      }
    });
    it("reports the line of the refused character", () => {
      expect(bad("one\ntwo\u202E").line).toBe(2);
    });
  });

  it("never throws on random input", () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pieces = ["---", "\n", "\r\n", ": ", "name", "agent", "level", "maxTurns", "#", "\"", "'", "!", "&", "x", " ", "\u202E", "\u200B", "\u{E0041}", "\uFEFF", "0", "1.5", "claude"];
    for (let i = 0; i < 500; i++) {
      let s = "";
      const n = Math.floor(rnd() * 40);
      for (let j = 0; j < n; j++) s += pieces[Math.floor(rnd() * pieces.length)];
      expect(() => parseActionFile("f.md", s)).not.toThrow();
    }
    // random code points, astral ones, controls and the invisible ranges included
    const ranges: Array<[number, number]> = [
      [0, 0x9f], [0x200b, 0x206f], [0x2028, 0x2029], [0xd800, 0xdfff], [0xfe00, 0xfe0f],
      [0x3164, 0x3164], [0x10000, 0x10ffff], [0xe0000, 0xe0fff], [0x20, 0x7e],
    ];
    for (let i = 0; i < 500; i++) {
      let s = rnd() < 0.5 ? "---\n" : "";
      const n = Math.floor(rnd() * 30);
      for (let j = 0; j < n; j++) {
        const [lo, hi] = ranges[Math.floor(rnd() * ranges.length)];
        const cp = lo + Math.floor(rnd() * (hi - lo + 1));
        s += (rnd() < 0.2 ? "name: " : "") + String.fromCodePoint(cp) + (rnd() < 0.2 ? "\n" : "");
      }
      expect(() => parseActionFile("f.md", s)).not.toThrow();
      expect(() => markInvisible(s)).not.toThrow();
    }
  });
});

describe("fix round 1", () => {
  it("refuses DEL and marks it", () => {
    expect(bad("a\u007Fb").code).toBe("invisibleChars");
    expect(markInvisible("a\u007Fb")).toBe("a⟨U+007F⟩b");
  });
  it("marks every default-ignorable code point", () => {
    expect(markInvisible("a\u{E0100}b")).toBe("a⟨U+E0100⟩b");
    expect(markInvisible("a\u3164b\u115Fc\u034Fd\u2065e")).toBe("a⟨U+3164⟩b⟨U+115F⟩c⟨U+034F⟩d⟨U+2065⟩e");
    expect(parseActionFile("a.md", "a\u{E0100}b").ok).toBe(true);
  });
  it("a lone CR is refused, CRLF is not", () => {
    expect(bad("a\rb").code).toBe("invisibleChars");
    expect(bad("one\r\ntwo\rthree")).toEqual({ code: "invisibleChars", line: 2 });
    expect(bad("x\r").code).toBe("invisibleChars");
    expect(bad(fm("name: a\rb")).code).toBe("invisibleChars");
    expect(ok("a.md", "a\r\nb\r\n").instruction).toBe("a\nb");
  });
  it("markInvisible marks a lone CR only", () => {
    expect(markInvisible("a\rb\r\nc\r")).toBe("a⟨U+000D⟩b\r\nc⟨U+000D⟩");
  });
  it("name and description refuse marked characters", () => {
    expect(bad(fm("name: Fix CI\u200B"))).toEqual({ code: "invisibleChars", line: 2, key: "name" });
    expect(bad(fm("name: \u3164")).code).toBe("invisibleChars");
    expect(bad(fm("description: x\u2060y")).code).toBe("invisibleChars");
    expect(parseActionFile("a.md", "a\u200Bb").ok).toBe(true); // the body keeps allowing them
  });
  it("a default name is cut to 60 code points", () => {
    const name = ok("a".repeat(64) + ".md", "x").name;
    expect([...name]).toHaveLength(60);
    const astral = ok("\u{1F600}".repeat(63) + ".md", "x").name;
    expect(astral).toBe("\u{1F600}".repeat(60));
    expect(astral.length).toBe(120); // no lone surrogate left by the cut
  });
  it("counts limits in code points", () => {
    expect(ok("a.md", fm("name: " + "\u{1F600}".repeat(31))).name).toBe("\u{1F600}".repeat(31));
    expect(bad(fm("name: " + "\u{1F600}".repeat(61))).code).toBe("badDisplayName");
    expect(ok("a.md", fm("description: " + "\u{1F600}".repeat(150))).description).toHaveLength(300);
    expect(ok("a.md", "\u{1F600}".repeat(8001)).instruction).toHaveLength(16002);
    expect(bad("\u{1F600}".repeat(16001)).code).toBe("instructionTooLong");
  });
});

describe("markInvisible", () => {
  it("marks the zero-width family", () => {
    expect(markInvisible("a\u200Bb")).toBe("a⟨U+200B⟩b");
    expect(markInvisible("a\u00ADb")).toBe("a⟨U+00AD⟩b");
    expect(markInvisible("a\u2060b\u180Ec\uFE0F")).toBe("a⟨U+2060⟩b⟨U+180E⟩c⟨U+FE0F⟩");
  });
  it("marks what the parser refuses, tag characters with five digits", () => {
    expect(markInvisible("a\u202Eb\u001Bc\u{E0041}")).toBe("a⟨U+202E⟩b⟨U+001B⟩c⟨U+E0041⟩");
  });
  it("leaves a leading BOM, tab and newlines alone, marks a later BOM", () => {
    expect(markInvisible("\uFEFFa\tb\r\nc\uFEFF")).toBe("\uFEFFa\tb\r\nc⟨U+FEFF⟩");
  });
  it("leaves plain text alone", () => {
    expect(markInvisible("héllo wörld 日本")).toBe("héllo wörld 日本");
  });
});

import { markInvisible as markInvisibleBom } from "../actionFile";
describe("markInvisible, BOM option", () => {
  it("spares a leading BOM by default and marks it with keepBom: false", () => {
    expect(markInvisibleBom("\uFEFFa\uFEFF")).toBe("\uFEFFa⟨U+FEFF⟩");
    expect(markInvisibleBom("\uFEFFa", { keepBom: false })).toBe("⟨U+FEFF⟩a");
  });
});
