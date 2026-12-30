import { describe, it, expect } from "vitest";
import { balancedParens, splitSelectorList } from "./cssRules";

describe("splitSelectorList", () => {
  it("splits at top-level commas only", () => {
    expect(splitSelectorList("a, b ,c")).toEqual(["a", "b", "c"]);
    expect(splitSelectorList(":is(a, b):focus-visible, .x")).toEqual([":is(a, b):focus-visible", ".x"]);
    expect(splitSelectorList(":is(a, :not(b, c)), d")).toEqual([":is(a, :not(b, c))", "d"]);
  });
  it("keeps commas inside attribute brackets and quoted strings", () => {
    expect(splitSelectorList('[title="a,b"], .y')).toEqual(['[title="a,b"]', ".y"]);
    expect(splitSelectorList("[title='a,b'], .y")).toEqual(["[title='a,b']", ".y"]);
  });
  it("a closing parenthesis inside quotes does not close the group", () => {
    expect(splitSelectorList('[data-x=")"], .a, .b')).toEqual(['[data-x=")"]', ".a", ".b"]);
    expect(splitSelectorList(':is([data-x=")"], .c), .d')).toEqual([':is([data-x=")"], .c)', ".d"]);
  });
  it("never lets the depth go below zero", () => {
    expect(splitSelectorList("a), b, c")).toEqual(["a)", "b", "c"]);
  });
});

describe("balancedParens", () => {
  it("reads to the matching close", () => {
    const s = ":is(a, :not(b, c)):hover";
    expect(balancedParens(s, 3)).toBe("a, :not(b, c)");
  });
});
