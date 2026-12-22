/**
 * 3.15.3: content one side added must not vanish from a file declared merged.
 */
import { describe, expect, it } from "vitest";
import { resolve } from "../resolver/index.js";
import { findMiscountedLine } from "../resolver/lost-lines.js";

const conflict = (ours: string, base: string | null, theirs: string) =>
  `<<<<<<< ours\n${ours}${base === null ? "" : `||||||| base\n${base}`}=======\n${theirs}>>>>>>> theirs\n`;

describe("Markdown sections with the same heading", () => {
  const head = "# Changelog\n\n## [Unreleased]\n\n";
  const tail = "## [1.0.0]\n\n### Fixed\n\n- Old\n";

  it("keeps both `### Fixed` when theirs has one per version, each under its version", () => {
    const r = resolve(
      head +
        conflict("### Added\n\n- A\n\n", "", "### Fixed\n\n- X\n\n## [1.1.0]\n\n### Fixed\n\n- B\n\n") +
        tail,
      "CHANGELOG.md",
    );
    expect(r.mergedContent).toBe(
      `${head}### Added\n\n- A\n\n### Fixed\n\n- X\n\n## [1.1.0]\n\n### Fixed\n\n- B\n\n${tail}`,
    );
  });

  it("merges an entry into the section of its own version", () => {
    const doc = (a: string, b: string) => `## [2.0.0]\n\n### Fixed\n\n${a}\n## [1.0.0]\n\n### Fixed\n\n${b}\n`;
    const r = resolve(
      conflict(doc("- a\n- ours\n", "- b\n"), doc("- a\n", "- b\n"), doc("- a\n", "- b\n- theirs\n")),
      "CHANGELOG.md",
    );
    expect(r.mergedContent).toBe(doc("- a\n- ours\n", "- b\n- theirs\n"));
  });

  it("leaves the conflict when a heading is repeated under one parent", () => {
    const r = resolve(
      conflict("## FAQ\n\n### Example\n\none\n\n### Example\n\ntwo\n", "", "## Usage\n\nrun it\n"),
      "README.md",
    );
    // Settled or not, no text goes missing.
    const out = r.mergedContent ?? "";
    if (r.mergedContent !== null) for (const l of ["one", "two", "run it"]) expect(out).toContain(l);
    expect(r.resolutions[0].resolutionReason).not.toContain("Markdown merge succeeded");
  });

  it("does not file a sub-section under another parent", () => {
    const r = resolve(
      conflict("## A\n\na\n\n## New\n\nn\n\n", "## A\n\na\n\n", "## A\n\na\n\n### Sub\n\ns\n\n"),
      "README.md",
    );
    expect(r.mergedContent).toBe("## A\n\na\n\n### Sub\n\ns\n\n## New\n\nn\n\n");
  });
});

describe("a Markdown merge does not undo a deletion", () => {
  const merged = (ours: string, base: string, theirs: string) => {
    const r = resolve(`## [Unreleased]\n${conflict(ours, base, theirs)}## [1.0]\n`, "CHANGELOG.md");
    return r.mergedContent;
  };

  it("when ours released the version theirs removed an entry from", () => {
    const entry = "### Fixed\n- wrong entry\n";
    expect(merged(`## [1.1]\n${entry}`, entry, "") ?? "").not.toContain("wrong entry");
  });

  it("when ours extends, under a new version, a section theirs removed", () => {
    const section = "### Changed\n- a\n- b\n";
    expect(merged(`## [2.0]\n${section}- c\n`, section, "")).toBeNull();
  });

  it("when both sides renamed the parent: no entry twice", () => {
    const doc = (v: string, extra: string) => `## [${v}]\n### Fixed\n- x\n${extra}`;
    const r = resolve(conflict(doc("1.1", "- a\n"), doc("Next", ""), doc("1.2", "- b\n")), "CHANGELOG.md");
    expect((r.mergedContent ?? "").split("- x").length).toBeLessThanOrEqual(2);
  });

  it("when ours replaced a bullet theirs kept", () => {
    const doc = (bullets: string) => `## A\n${bullets}`;
    const r = resolve(conflict(doc("- three\n"), doc("- two\n"), doc("- two\n- four\n")), "README.md");
    expect(r.mergedContent ?? "").not.toContain("- two");
  });
});

describe("a Markdown merge keeps what follows the hunk under its heading", () => {
  it("ends on the heading whose text lies after the hunk", () => {
    const src = `## [Unreleased]\n${conflict(
      "### Added\n- e\n## [1.9.o]\n",
      "### Added\n- e\n## [1.8]\n",
      "## [1.9.t]\n### Fixed\n- t\n## [1.8]\n",
    )}### Fixed\n- o\n## [1.7]\n`;
    expect(resolve(src, "CHANGELOG.md").mergedContent).toBe(
      "## [Unreleased]\n## [1.9.t]\n### Fixed\n- t\n## [1.9.o]\n### Fixed\n- o\n## [1.7]\n",
    );
  });

  it("leaves it to the user when both sides end on another heading", () => {
    const src = `## [Unreleased]\n${conflict("## [1.1]\n", "", "## [1.2]\n")}### Fixed\n- x\n`;
    expect(resolve(src, "CHANGELOG.md").mergedContent).toBeNull();
  });

  it("still merges both entries when the next version follows", () => {
    const src = `## [Unreleased]\n${conflict("### Added\n- o\n", "", "### Fixed\n- t\n")}## [1.0]\n`;
    expect(resolve(src, "CHANGELOG.md").mergedContent).toContain("### Added\n- o\n### Fixed\n- t\n## [1.0]");
  });

  it("does not hand a refused merge to the text engine, which ignores versions", () => {
    const src = `## [Unreleased]\n### Added\n${conflict(
      "- e\n- o\n",
      "- e\n",
      "- t\n## [1.9.t]\n### Fixed\n- t2\n",
    )}## [1.8]\n`;
    expect(resolve(src, "CHANGELOG.md").mergedContent).toBeNull();
  });
});

describe("Markdown sections: code blocks and blank lines", () => {
  it("does not take a comment in a code block for a heading", () => {
    const part = (h: string) => `## ${h}\n\n\`\`\`sh\n# install\nnpm i\n\`\`\`\n`;
    const r = resolve(`# T\n\n${conflict(part("A"), "", part("B"))}`, "README.md");
    if (r.mergedContent !== null) expect(r.mergedContent).toBe(`# T\n\n${part("A")}${part("B")}`);
  });

  it("merges an edited paragraph with a section added after it", () => {
    const r = resolve(`# T\n\n${conflict("new text\n", "old\n", "old\n\n## U\n\nu\n")}`, "README.md");
    expect(r.mergedContent).toBe("# T\n\nnew text\n\n## U\n\nu\n");
  });

  it("keeps CRLF and the blank line after a merged list", () => {
    const doc = (items: string) => `### Fixed\r\n\r\n${items}\r\n`;
    const r = resolve(`## [2]\r\n${conflict(doc("- o\r\n"), "", doc("- t\r\n"))}## [1]\r\n`, "CHANGELOG.md");
    expect(r.mergedContent).toBe(`## [2]\r\n${doc("- o\r\n- t\r\n")}## [1]\r\n`);
  });
});

describe("Markdown: a release cut, nested and reworded items", () => {
  it("merges an entry added while the other side cuts a release", () => {
    const src = `## [Unreleased]\n${conflict("## [1.1]\n", "", "### Added\n- new\n")}### Fixed\n- x\n`;
    expect(resolve(src, "CHANGELOG.md").mergedContent).toBe(
      "## [Unreleased]\n### Added\n- new\n## [1.1]\n### Fixed\n- x\n",
    );
  });

  it("does not drop a nested item both sides wrote, nor move one to another parent", () => {
    const list = (ours: string, base: string, theirs: string) =>
      resolve(`## A\n${conflict(ours, base, theirs)}`, "README.md").mergedContent;
    const twins = list("- linux\n  - see docs\n", "", "- mac\n  - see docs\n");
    expect(twins).toBe("## A\n- linux\n  - see docs\n- mac\n  - see docs\n");
    expect(list("- a\n- b\n", "- a\n", "- a\n- c\n  - detail\n")).toBe("## A\n- a\n- b\n- c\n  - detail\n");
    const child = list("- a\n- b\n", "- a\n", "- a\n  - child\n");
    if (child !== null) expect(child).toContain("- a\n  - child\n");
  });

  it("leaves an item both sides reworded to the user", () => {
    const src = `## A\n${conflict("- fast parser\n", "- parser\n", "- new parser\n")}`;
    expect(resolve(src, "README.md").mergedContent).toBeNull();
  });
});

describe("findMiscountedLine", () => {
  it("accepts a line the other side removed, and one added identically by both", () => {
    expect(findMiscountedLine(["a", "b"], ["a", "b", "o"], ["a"], ["a", "o"])).toBeNull();
    expect(findMiscountedLine([], ["x"], ["x"], ["x"])).toBeNull();
    expect(findMiscountedLine([], ["x"], ["x"], ["x"], "count-twice")).toBe("x");
  });
  it("names an addition or a common line that is missing, even one of two copies", () => {
    expect(findMiscountedLine(["a"], ["a", "o"], ["a", "t"], ["a", "t"])).toBe("o");
    expect(findMiscountedLine(["a"], ["a"], ["a", "t"], ["t"])).toBe("a");
    expect(findMiscountedLine([], ["d", "d"], [], ["d"])).toBe("d");
  });
  it("names a line that came back, or is there twice", () => {
    expect(findMiscountedLine(["a"], ["a"], [], ["a"])).toBe("a");
    expect(findMiscountedLine(["a"], ["a"], ["a"], ["a", "a"])).toBe("a");
  });
});
