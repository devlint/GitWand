import { describe, expect, it } from "vitest";
import { COLLAPSED_REPOS_KEY, createCollapsedRepos, parseCollapsed } from "../useCollapsedRepos";

function memory(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return { data, getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v) };
}

describe("useCollapsedRepos", () => {
  it("reads only strings back, and nothing from a corrupt value", () => {
    expect(parseCollapsed(null)).toEqual([]);
    expect(parseCollapsed("{")).toEqual([]);
    expect(parseCollapsed('{"a":1}')).toEqual([]);
    expect(parseCollapsed('["/a", 3, "/b"]')).toEqual(["/a", "/b"]);
  });

  it("folds and unfolds a repository, and keeps the choice", () => {
    const store = memory({ [COLLAPSED_REPOS_KEY]: '["/a"]' });
    const c = createCollapsedRepos(store);
    expect(c.collapsed.value.has("/a")).toBe(true);
    c.toggle("/b");
    c.toggle("/a");
    expect([...c.collapsed.value]).toEqual(["/b"]);
    expect(JSON.parse(store.data[COLLAPSED_REPOS_KEY])).toEqual(["/b"]);
  });

  it("works with storage that throws", () => {
    const c = createCollapsedRepos({
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    c.toggle("/a");
    expect(c.collapsed.value.has("/a")).toBe(true);
  });
});
