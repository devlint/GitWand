import { describe, it, expect, vi, beforeEach } from "vitest";

const readCommitTemplate = vi.fn();
vi.mock("../../utils/backend", () => ({
  readCommitTemplate: (cwd: string) => readCommitTemplate(cwd),
}));

import { importFromGitMessage, findTemplate } from "../useCommitTemplates";

/** Import a template with this comment prefix and cleanup mode. */
async function imported(content: string, commentPrefix: string | null, cleanup = "strip", verbose = false) {
  readCommitTemplate.mockResolvedValue({ content, commentPrefix, cleanup, verbose });
  const id = await importFromGitMessage("/repo");
  return findTemplate(id!);
}

const SCISSORS = "------------------------ >8 ------------------------";

describe("importFromGitMessage", () => {
  beforeEach(() => {
    localStorage.clear();
    readCommitTemplate.mockReset();
  });

  it("reads a template saved with Windows line endings", async () => {
    const tmpl = await imported("# comment\r\nSubject line\r\n\r\nBody one\r\nBody two\r\n", "#");
    expect(tmpl?.subject).toBe("Subject line");
    expect(tmpl?.body).toBe("Body one\nBody two");
    expect(tmpl?.body).not.toContain("\r");
  });

  it("imports nothing when there is no template", async () => {
    readCommitTemplate.mockResolvedValue(null);
    expect(await importFromGitMessage("/repo")).toBeNull();
  });

  it("drops the lines of the repo's core.commentChar, keeps # lines then", async () => {
    const tmpl = await imported("; why\nSubject\n\n# Refs: #12\n; drop me\nBody\n", ";");
    expect(tmpl?.subject).toBe("Subject");
    expect(tmpl?.body).toBe("# Refs: #12\nBody");
  });

  it("drops the lines of a core.commentString of several characters", async () => {
    const tmpl = await imported("// help\nSubject\n\n/ kept\n// dropped\nBody\n", "//");
    expect(tmpl?.subject).toBe("Subject");
    expect(tmpl?.body).toBe("/ kept\nBody");
  });

  it("keeps every line with core.commentChar=auto", async () => {
    const tmpl = await imported("# Subject hint\n\n; body\n", null);
    expect(tmpl?.subject).toBe("# Subject hint");
    expect(tmpl?.body).toBe("; body");
  });

  it.each(["whitespace", "verbatim"])("keeps comment lines with commit.cleanup=%s", async (cleanup) => {
    const tmpl = await imported("# hint\nSubject\n\nBody\n", "#", cleanup);
    expect(tmpl?.subject).toBe("# hint");
    expect(tmpl?.body).toBe("Subject\n\nBody");
  });

  it("with commit.cleanup=scissors, keeps comments and cuts at the scissors line", async () => {
    const tmpl = await imported(`Subject\n\n# hint\nBody\n# ${SCISSORS}\nDo not include\n`, "#", "scissors");
    expect(tmpl?.subject).toBe("Subject");
    expect(tmpl?.body).toBe("# hint\nBody");
  });

  it("cuts at a scissors line written with the repo's comment prefix only", async () => {
    const tmpl = await imported(`Subject\n# ${SCISSORS}\nKept\n; ${SCISSORS}\nCut\n`, ";", "scissors");
    expect(tmpl?.body).toBe(`# ${SCISSORS}\nKept`);
  });

  it("does not cut at a scissors line git does not see as one (CRLF, no line end, auto)", async () => {
    expect((await imported(`Subject\r\n# ${SCISSORS}\r\nKept\r\n`, "#", "scissors"))?.body).toBe(`# ${SCISSORS}\nKept`);
    expect((await imported(`Subject\n# ${SCISSORS}`, "#", "scissors"))?.body).toBe(`# ${SCISSORS}`);
    expect((await imported(`Subject\n# ${SCISSORS}\nKept\n`, null, "scissors"))?.body).toBe(`# ${SCISSORS}\nKept`);
  });

  it("with commit.verbose, cuts at the scissors line in strip mode too, then strips", async () => {
    const tmpl = await imported(`Subject\n\n# hint\nBody\n# ${SCISSORS}\nNotes\n`, "#", "strip", true);
    expect(tmpl?.subject).toBe("Subject");
    expect(tmpl?.body).toBe("Body");
  });

  it("without commit.verbose, strip mode keeps what follows the scissors line", async () => {
    const tmpl = await imported(`Subject\n\n# ${SCISSORS}\nNotes\n`, "#", "strip", false);
    expect(tmpl?.body).toBe("Notes");
  });

  it("keeps the body's indentation and squeezes blank lines, as git's strip does", async () => {
    const tmpl = await imported("Subject\n\n  - item  \n\n\n\nFooter\n", "#");
    expect(tmpl?.body).toBe("  - item\n\nFooter");
  });

  it("with commit.cleanup=verbatim, keeps blank lines and trailing spaces inside the body", async () => {
    const tmpl = await imported("Subject\n\n  - item  \n\n\n\nFooter\n\n", "#", "verbatim");
    expect(tmpl?.body).toBe("  - item  \n\n\n\nFooter");
  });

  it("with commit.cleanup=verbatim, keeps the subject's trailing spaces", async () => {
    expect((await imported("Subject  \n\nBody\n", "#", "verbatim"))?.subject).toBe("Subject  ");
    expect((await imported("Subject  \n\nBody\n", "#"))?.subject).toBe("Subject");
  });

  it("trims only the whitespace git trims (no-break space and vertical tab are text)", async () => {
    const tmpl = await imported("Subject\n\nItem \nTab\t\n　\nVT\u000b\n", "#");
    expect(tmpl?.body).toBe("Item \nTab\n　\nVT\u000b");
  });

  it("cuts everything when the template starts with the scissors line", async () => {
    const tmpl = await imported(`# ${SCISSORS}\nSubject\n`, "#", "scissors");
    expect(tmpl?.subject).toBe("");
    expect(tmpl?.body).toBe("");
  });
});
