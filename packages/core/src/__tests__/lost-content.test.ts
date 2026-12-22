/**
 * 3.15.3: content one side added must not vanish from a file declared merged.
 */
import { describe, expect, it } from "vitest";
import { resolve } from "../resolver/index.js";
import { findLostLine } from "../resolver/lost-lines.js";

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

describe("findLostLine", () => {
  it("accepts a line the other side removed, and one added identically by both", () => {
    expect(findLostLine(["a", "b"], ["a", "b", "o"], ["a"], ["a", "o"])).toBeNull();
    expect(findLostLine([], ["x"], ["x"], ["x"])).toBeNull();
  });
  it("names an addition or a common line that is missing, even one of two copies", () => {
    expect(findLostLine(["a"], ["a", "o"], ["a", "t"], ["a", "t"])).toBe("o");
    expect(findLostLine(["a"], ["a"], ["a", "t"], ["t"])).toBe("a");
    expect(findLostLine([], ["d", "d"], [], ["d"])).toBe("d");
  });
});
