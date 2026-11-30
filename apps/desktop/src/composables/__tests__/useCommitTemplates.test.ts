import { describe, it, expect, vi, beforeEach } from "vitest";

const readCommitTemplate = vi.fn();
vi.mock("../../utils/backend", () => ({
  readCommitTemplate: (cwd: string) => readCommitTemplate(cwd),
}));

import { importFromGitMessage, findTemplate } from "../useCommitTemplates";

/** Import a template whose comment prefix is `commentPrefix`. */
async function imported(content: string, commentPrefix: string | null) {
  readCommitTemplate.mockResolvedValue({ content, commentPrefix });
  const id = await importFromGitMessage("/repo");
  return findTemplate(id!);
}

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

  it("keeps every line when git strips none (auto, or a cleanup mode that keeps comments)", async () => {
    const tmpl = await imported("# Subject hint\n\n; body\n", null);
    expect(tmpl?.subject).toBe("# Subject hint");
    expect(tmpl?.body).toBe("; body");
  });
});
