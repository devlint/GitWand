import { describe, expect, it, vi } from "vitest";
import { notifyPrChanged, onPrChanged } from "../prPaneSignal";

describe("prPaneSignal", () => {
  it("tells every listener the task path", () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = onPrChanged(a);
    const offB = onPrChanged(b);
    notifyPrChanged("/t/a");
    expect(a).toHaveBeenCalledWith("/t/a");
    expect(b).toHaveBeenCalledWith("/t/a");
    offA();
    offB();
  });

  it("does not tell an unsubscribed listener", () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = onPrChanged(a);
    const offB = onPrChanged(b);
    offA();
    notifyPrChanged("/t/a");
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    offB();
  });
  it("a listener unsubscribing during dispatch does not stop the others", () => {
    const calls: string[] = [];
    let offFirst = () => {};
    offFirst = onPrChanged(() => {
      calls.push("first");
      offFirst();
    });
    const offSecond = onPrChanged(() => calls.push("second"));
    notifyPrChanged("/t/a");
    expect(calls).toEqual(["first", "second"]);
    notifyPrChanged("/t/a");
    expect(calls).toEqual(["first", "second", "second"]);
    offSecond();
  });
});
