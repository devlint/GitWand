/**
 * The dev-server's mirror of the Rust replay buffer and ended-list caps
 * (`ReplayBuffer::push`, `prune_ended` in src-tauri/src/commands/terminal.rs).
 * Same constants, same byte arithmetic, so dev:web QA sees what ships.
 */
import { describe, it, expect } from "vitest";
// @ts-expect-error plain .mjs module shared with dev-server.mjs
import * as sessions from "../../dev-terminal-sessions.mjs";

const {
  REPLAY_CAP_BYTES,
  TRIM_LINE_WINDOW_BYTES,
  ENDED_MAX,
  ENDED_TTL_MS,
  DETACHED_IDLE_MS,
  replayPush,
  pruneEnded,
} = sessions as {
  REPLAY_CAP_BYTES: number;
  TRIM_LINE_WINDOW_BYTES: number;
  ENDED_MAX: number;
  ENDED_TTL_MS: number;
  DETACHED_IDLE_MS: number;
  replayPush: (buffer: string, chunk: string) => string;
  pruneEnded: (ended: Array<[number, number]>, now: number) => number[];
};

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

describe("dev-terminal-sessions constants", () => {
  it("match the Rust ones", () => {
    expect(REPLAY_CAP_BYTES).toBe(1 << 20);
    expect(TRIM_LINE_WINDOW_BYTES).toBe(4096);
    expect(ENDED_MAX).toBe(16);
    expect(ENDED_TTL_MS).toBe(600_000);
    expect(DETACHED_IDLE_MS).toBe(600_000);
  });
});

describe("replayPush", () => {
  it("appends while under the cap", () => {
    expect(replayPush("ab", "cd")).toBe("abcd");
    const full = "x".repeat(REPLAY_CAP_BYTES - 1);
    expect(replayPush(full, "y")).toBe(full + "y");
  });

  it("keeps exactly the last cap bytes when no newline is in the window", () => {
    const out = replayPush("x".repeat(REPLAY_CAP_BYTES), "abc");
    expect(bytes(out)).toBe(REPLAY_CAP_BYTES);
    expect(out.endsWith("abc")).toBe(true);
  });

  it("moves the cut to just after a newline in the first 4096 bytes of the rest", () => {
    // 10 bytes over the cap; a newline 100 bytes into what remains.
    const rest = "a".repeat(100) + "\n" + "b".repeat(REPLAY_CAP_BYTES - 101);
    const out = replayPush("0123456789", rest);
    expect(out).toBe("b".repeat(REPLAY_CAP_BYTES - 101));
  });

  it("does not look past the 4096-byte window", () => {
    const rest = "a".repeat(TRIM_LINE_WINDOW_BYTES) + "\n" + "b".repeat(REPLAY_CAP_BYTES - TRIM_LINE_WINDOW_BYTES - 1);
    const out = replayPush("0123456789", rest);
    expect(bytes(out)).toBe(REPLAY_CAP_BYTES);
    expect(out.startsWith("a")).toBe(true);
  });

  it("finds a newline that is the window's last byte", () => {
    const rest = "a".repeat(TRIM_LINE_WINDOW_BYTES - 1) + "\n" + "b".repeat(REPLAY_CAP_BYTES - TRIM_LINE_WINDOW_BYTES);
    const out = replayPush("0123456789", rest);
    expect(out).toBe("b".repeat(REPLAY_CAP_BYTES - TRIM_LINE_WINDOW_BYTES));
  });

  it("keeps a cut that already falls just after a newline", () => {
    // The byte before the cut is `\n`: no search, even with another `\n` near.
    const rest = "a".repeat(5) + "\n" + "c".repeat(REPLAY_CAP_BYTES - 6);
    const out = replayPush("012345678\n", rest);
    expect(bytes(out)).toBe(REPLAY_CAP_BYTES);
    expect(out.startsWith("aaaaa\n")).toBe(true);
  });

  it("rounds the cut up to a UTF-8 char boundary", () => {
    // "é" is 2 bytes; 1 byte over the cap lands inside the first "é".
    const out = replayPush("é".repeat(REPLAY_CAP_BYTES / 2), "z");
    expect(bytes(out)).toBe(REPLAY_CAP_BYTES - 1);
    expect(out.endsWith("z")).toBe(true);
    expect(out.includes("�")).toBe(false);
  });

  it("measures bytes, not UTF-16 units", () => {
    // Half the cap in "€" (3 bytes each) is over the cap in bytes.
    const out = replayPush("", "€".repeat(REPLAY_CAP_BYTES / 2));
    expect(bytes(out)).toBeLessThanOrEqual(REPLAY_CAP_BYTES);
    expect(bytes(out)).toBeGreaterThan(REPLAY_CAP_BYTES - 3);
  });
});

describe("pruneEnded", () => {
  const now = 10_000_000;

  it("drops the oldest beyond 16", () => {
    const fresh: Array<[number, number]> = Array.from({ length: 17 }, (_, i) => [i + 1, now]);
    expect(pruneEnded(fresh, now)).toEqual([1]);
  });

  it("drops those 10 minutes old or more", () => {
    expect(pruneEnded([[1, now - 601_000], [2, now - 599_000]], now)).toEqual([1]);
    expect(pruneEnded([[1, now - ENDED_TTL_MS]], now)).toEqual([1]);
  });

  it("drops expired ones first, then the oldest beyond the cap", () => {
    const ended: Array<[number, number]> = [[100, now - ENDED_TTL_MS - 1]];
    for (let i = 1; i <= 17; i++) ended.push([i, now]);
    expect(pruneEnded(ended, now)).toEqual([100, 1]);
  });

  it("treats a future time as fresh", () => {
    expect(pruneEnded([[1, now + 5_000]], now)).toEqual([]);
  });
});
