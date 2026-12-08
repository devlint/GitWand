import { beforeEach, describe, expect, it } from "vitest";
import { __resetTreePanesForTests, forgetTreePanesExcept, isTreeOpen, setTreeOpen, toggleTree } from "../useTreePane";

beforeEach(() => __resetTreePanesForTests());

describe("useTreePane", () => {
  it("closed by default", () => {
    expect(isTreeOpen("/a")).toBe(false);
  });
  it("per task", () => {
    setTreeOpen("/a", true);
    expect(isTreeOpen("/a")).toBe(true);
    expect(isTreeOpen("/b")).toBe(false);
  });
  it("toggle returns the new state", () => {
    expect(toggleTree("/a")).toBe(true);
    expect(isTreeOpen("/a")).toBe(true);
    expect(toggleTree("/a")).toBe(false);
    expect(isTreeOpen("/a")).toBe(false);
  });
  it("forget drops tasks not listed", () => {
    setTreeOpen("/a", true);
    setTreeOpen("/b", true);
    forgetTreePanesExcept(["/a"]);
    expect(isTreeOpen("/a")).toBe(true);
    expect(isTreeOpen("/b")).toBe(false);
  });
});
