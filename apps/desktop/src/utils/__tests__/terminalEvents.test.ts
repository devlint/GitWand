import { describe, it, expect, vi } from "vitest";
import { dispatchTerminalEvent } from "../terminalEvents";

describe("dispatchTerminalEvent", () => {
  it("routes chunks to onOutput and the exit to onExit", () => {
    const onOutput = vi.fn();
    const onExit = vi.fn();
    dispatchTerminalEvent({ type: "chunk", data: "hi" }, onOutput, onExit);
    dispatchTerminalEvent({ type: "exit", code: 3 }, onOutput, onExit);
    dispatchTerminalEvent({ type: "exit", code: null }, onOutput, undefined);
    expect(onOutput).toHaveBeenCalledWith("hi");
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(3);
  });
});

describe("dispatchTerminalEvent — replay", () => {
  it("routes a replay to onReplay, not onOutput", () => {
    const onOutput = vi.fn();
    const onExit = vi.fn();
    const onReplay = vi.fn();
    dispatchTerminalEvent({ type: "replay", data: "x" }, onOutput, onExit, onReplay);
    expect(onReplay).toHaveBeenCalledWith("x");
    expect(onOutput).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it("routes a replay to onOutput when there is no onReplay", () => {
    const onOutput = vi.fn();
    dispatchTerminalEvent({ type: "replay", data: "x" }, onOutput, undefined);
    expect(onOutput).toHaveBeenCalledWith("x");
  });

  it("leaves chunks and the exit unchanged when onReplay is given", () => {
    const onOutput = vi.fn();
    const onExit = vi.fn();
    const onReplay = vi.fn();
    dispatchTerminalEvent({ type: "chunk", data: "hi" }, onOutput, onExit, onReplay);
    dispatchTerminalEvent({ type: "exit", code: 0 }, onOutput, onExit, onReplay);
    expect(onOutput).toHaveBeenCalledWith("hi");
    expect(onExit).toHaveBeenCalledWith(0);
    expect(onReplay).not.toHaveBeenCalled();
  });

  it("passes on the limit a session was stopped for passing", () => {
    const onExit = vi.fn();
    dispatchTerminalEvent({ type: "exit", code: null, timedOutAfter: 60 }, vi.fn(), onExit);
    expect(onExit).toHaveBeenCalledWith(null, 60);
  });
});
