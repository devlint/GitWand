import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTION_TRUST_KEY, createActionTrust } from "../actionTrust";

function memStore(initial?: string) {
  const m = new Map<string, string>();
  if (initial !== undefined) m.set(ACTION_TRUST_KEY, initial);
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}
const make = (
  store: { getItem(k: string): string | null; setItem(k: string, v: string): void },
  start = 0,
) => {
  let clock = start;
  return createActionTrust({ store, now: () => ++clock });
};

describe("actionTrust", () => {
  it("an unknown repository is untrusted", () => {
    expect(make(memStore()).state("/r", "a.md", "h1")).toBe("untrusted");
  });

  it("trusts the same hash and flags another hash of the name as changed", () => {
    const t = make(memStore());
    t.trust("/r", [{ name: "a.md", hash: "h1" }]);
    expect(t.state("/r", "a.md", "h1")).toBe("trusted");
    expect(t.state("/r", "a.md", "h2")).toBe("changed");
    expect(t.state("/r", "b.md", "h1")).toBe("untrusted");
  });

  it("shares nothing between repository roots", () => {
    const t = make(memStore());
    t.trust("/r", [{ name: "a.md", hash: "h1" }]);
    expect(t.state("/other", "a.md", "h1")).toBe("untrusted");
  });

  it("persists across instances", () => {
    const s = memStore();
    make(s).trust("/r", [{ name: "a.md", hash: "h1" }]);
    expect(make(s).state("/r", "a.md", "h1")).toBe("trusted");
  });

  it("keeps the newest 5 hashes of a name", () => {
    const t = make(memStore());
    for (let i = 1; i <= 6; i++) t.trust("/r", [{ name: "a.md", hash: `h${i}` }]);
    expect(t.state("/r", "a.md", "h1")).toBe("changed");
    for (let i = 2; i <= 6; i++) expect(t.state("/r", "a.md", `h${i}`)).toBe("trusted");
  });

  it("keeps 200 repositories and drops the oldest", () => {
    const t = make(memStore());
    for (let i = 0; i < 201; i++) t.trust(`/r${i}`, [{ name: "a.md", hash: "h" }]);
    expect(t.state("/r0", "a.md", "h")).toBe("untrusted");
    expect(t.state("/r1", "a.md", "h")).toBe("trusted");
    expect(t.state("/r200", "a.md", "h")).toBe("trusted");
  });

  it.each(["not json", "{\"v\":2,\"repos\":{}}", "null", "[1]", "{\"v\":1,\"repos\":5}"])(
    "reads %s as empty and recovers on the next trust",
    (raw) => {
      const s = memStore(raw);
      const t = make(s);
      expect(t.state("/r", "a.md", "h")).toBe("untrusted");
      expect(s.m.get(ACTION_TRUST_KEY)).toBe(raw);
      t.trust("/r", [{ name: "a.md", hash: "h" }]);
      expect(make(s).state("/r", "a.md", "h")).toBe("trusted");
    },
  );

  it("ignores malformed entries inside a valid document", () => {
    const s = memStore(JSON.stringify({ v: 1, repos: { "/r": { at: 1, files: { "a.md": [1, "h"] } }, "/bad": 3 } }));
    const t = make(s);
    expect(t.state("/r", "a.md", "h")).toBe("trusted");
    expect(t.state("/bad", "a.md", "h")).toBe("untrusted");
  });

  it("holds trust in memory when the store throws", () => {
    const boom = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("full"); },
    };
    const t = make(boom);
    expect(t.state("/r", "a.md", "h")).toBe("untrusted");
    expect(() => t.trust("/r", [{ name: "a.md", hash: "h" }])).not.toThrow();
    expect(t.state("/r", "a.md", "h")).toBe("trusted");
  });

  it("holds trust in memory when only the write fails", () => {
    const s = memStore();
    const t = make({ getItem: s.getItem, setItem: () => { throw new Error("quota"); } });
    t.trust("/r", [{ name: "a.md", hash: "h" }]);
    expect(t.state("/r", "a.md", "h")).toBe("trusted");
  });

  it("re-trusting a hash moves it to newest rather than duplicating it", () => {
    const t = make(memStore());
    for (const h of ["h1", "h2", "h3", "h4", "h5", "h1"]) t.trust("/r", [{ name: "a.md", hash: h }]);
    t.trust("/r", [{ name: "a.md", hash: "h6" }]);
    expect(t.state("/r", "a.md", "h1")).toBe("trusted");
    expect(t.state("/r", "a.md", "h2")).toBe("changed");
  });

  it("never evicts the repository being written, even against future stored times", () => {
    const repos: Record<string, unknown> = {};
    for (let i = 0; i < 205; i++) repos[`/f${i}`] = { at: 1e12 + i, files: { "a.md": ["h"] } };
    const s = memStore(JSON.stringify({ v: 1, repos }));
    const t = make(s);
    t.trust("/new", [{ name: "a.md", hash: "h" }]);
    expect(t.state("/new", "a.md", "h")).toBe("trusted");
    expect(Object.keys(JSON.parse(s.m.get(ACTION_TRUST_KEY)!).repos)).toHaveLength(200);
    expect(t.state("/f0", "a.md", "h")).toBe("untrusted");
    expect(t.state("/f204", "a.md", "h")).toBe("trusted");
  });

  it("sees another window's write, and parses an unchanged value once", () => {
    const s = memStore();
    const t = make(s);
    expect(t.state("/r", "a.md", "h")).toBe("untrusted");
    make(s).trust("/r", [{ name: "a.md", hash: "h" }]);
    expect(t.state("/r", "a.md", "h")).toBe("trusted");
    const spy = vi.spyOn(JSON, "parse");
    t.state("/r", "a.md", "h");
    t.state("/r", "b.md", "h");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    s.m.set(ACTION_TRUST_KEY, "garbage");
    expect(t.state("/r", "a.md", "h")).toBe("untrusted");
  });
});

describe("sharedActionTrust without localStorage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("trusts for the page when reading localStorage throws", async () => {
    vi.resetModules();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new Error("denied"); },
    });
    try {
      const mod = await import("../actionTrust");
      const t = mod.sharedActionTrust();
      expect(t.state("/r", "a.md", "h")).toBe("untrusted");
      expect(() => t.trust("/r", [{ name: "a.md", hash: "h" }])).not.toThrow();
      expect(t.state("/r", "a.md", "h")).toBe("trusted");
    } finally {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});
