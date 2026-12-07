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
  replayPush: replayPushState,
  replayData,
  newModeTracker,
  trackModes,
  modePrefix,
  pruneEnded,
  liveSink,
} = sessions as {
  REPLAY_CAP_BYTES: number;
  TRIM_LINE_WINDOW_BYTES: number;
  ENDED_MAX: number;
  ENDED_TTL_MS: number;
  DETACHED_IDLE_MS: number;
  replayPush: (state: ReplayState, chunk: string) => ReplayState;
  replayData: (state: ReplayState) => string;
  newModeTracker: () => object;
  trackModes: (t: object, bytes: Uint8Array) => void;
  modePrefix: (t: object) => string;
  pruneEnded: (ended: Array<[number, number]>, now: number) => number[];
  liveSink: <T>(res: T | null) => T | null;
};

type ReplayState = { text: string; bytes: number; modes?: object };

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Pushes onto a buffer holding `buffer`, checks the running count, returns the text. */
function replayPush(buffer: string, chunk: string): string {
  const out = replayPushState({ text: buffer, bytes: bytes(buffer) }, chunk);
  expect(out.bytes).toBe(bytes(out.text));
  return out.text;
}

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

describe("replayPush state", () => {
  it("starts from an empty buffer and keeps the byte count across pushes", () => {
    let state = { text: "", bytes: 0 };
    state = replayPushState(state, "é€");
    expect(state).toEqual({ text: "é€", bytes: 5 });
    state = replayPushState(state, "x".repeat(REPLAY_CAP_BYTES));
    expect(state.bytes).toBe(REPLAY_CAP_BYTES);
    expect(state.bytes).toBe(bytes(state.text));
  });
});

describe("liveSink", () => {
  it("is the stream while it can still be written", () => {
    const res = { destroyed: false, writableEnded: false };
    expect(liveSink(res)).toBe(res);
  });

  it("is null for no stream, a destroyed one or an ended one", () => {
    // An exit racing a disconnect: the response is gone before its close
    // handler cleared the sink. The session must be kept as ended.
    expect(liveSink(null)).toBe(null);
    expect(liveSink({ destroyed: true, writableEnded: false })).toBe(null);
    expect(liveSink({ destroyed: false, writableEnded: true })).toBe(null);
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

/** Mirrors the Rust `mode_tracker_*` and trim tests in commands/terminal.rs. */
describe("private modes a trim drops", () => {
  const modesAfter = (chunks: string[]) => {
    const t = newModeTracker();
    for (const c of chunks) trackModes(t, Buffer.from(c, "utf8"));
    return modePrefix(t);
  };

  it("prefixes the modes not in their default state, in a fixed order", () => {
    expect(modesAfter([])).toBe("");
    expect(modesAfter(["\x1b[?2004h\x1b[?1049h\x1b[?25l\x1b[?1002h"])).toBe("\x1b[?1049h\x1b[?1002h\x1b[?25l\x1b[?2004h");
    expect(modesAfter(["\x1b[?2026;2004;1006;1004;25;7;6;1h"])).toBe(
      "\x1b[?1h\x1b[?6h\x1b[?1004h\x1b[?1006h\x1b[?2004h\x1b[?2026h",
    );
    expect(modesAfter(["\x1b[?7l"])).toBe("\x1b[?7l");
  });

  it("reads several params and sequences split across feeds", () => {
    expect(modesAfter(["\x1b", "[", "?10", "00;10", "06h"])).toBe("\x1b[?1000h\x1b[?1006h");
    expect(modesAfter(["\x1b[?1000;1006h", "\x1b[?1000l"])).toBe("\x1b[?1006h");
  });

  it("set then reset leaves nothing", () => {
    expect(modesAfter(["\x1b[?2004h", "text", "\x1b[?2004l"])).toBe("");
    expect(modesAfter(["\x1b[?1049h\x1b[?47l"])).toBe("");
    expect(modesAfter(["\x1b[?47h\x1b[?1049h"])).toBe("\x1b[?47h");
    expect(modesAfter(["\x1b[?1000h\x1b[?1003h"])).toBe("\x1b[?1003h");
    expect(modesAfter(["\x1b[?1003h\x1b[?1000l"])).toBe("");
  });

  it("ignores what the emulator ignores", () => {
    expect(modesAfter(["\x1b[2004h\x1b[>2004h\x1b[??2004h\x1b[?1015h"])).toBe("");
    expect(modesAfter(["\x1bP\x1b[?2004h\x1b\\"])).toBe("");
    expect(modesAfter(["\x1b[?2004h\x1b[?1049h\x1bc"])).toBe("");
    expect(modesAfter(["\x1b]0;title\x07\x1b[?2004h"])).toBe("\x1b[?2004h");
  });

  it("follows a soft reset (DECSTR) as the emulator does", () => {
    expect(modesAfter(["\x1b[?1;6;2004;1000;1049h\x1b[?7;25l", "\x1b[!p"])).toBe("\x1b[?1049h\x1b[?1000h\x1b[?2004h");
    expect(modesAfter(["\x1b[?25l\x1b[", "!", "p"])).toBe("");
    expect(modesAfter(["\x1b[?25l\x1b[0!p"])).toBe("");
    expect(modesAfter(["\x1b[?25l\x1b[?!p\x1b[!!p\x1b[ !p"])).toBe("\x1b[?25l");
  });

  it("ends a DCS at the C1 string terminator U+009C (UTF-8 C2 9C)", () => {
    expect(modesAfter(["\x1bPq\u009c\x1b[?2004h"])).toBe("\x1b[?2004h");
    const t = newModeTracker();
    trackModes(t, Buffer.from([0x1b, 0x50, 0x71, 0xc2]));
    trackModes(t, Buffer.concat([Buffer.from([0x9c]), Buffer.from("\x1b[?2004h")]));
    expect(modePrefix(t)).toBe("\x1b[?2004h");
    // A 0x9C continuation byte of another char does not end it.
    expect(modesAfter(["\x1bP\u071c\x1b[?2004h"])).toBe("");
  });

  it("a replay starts with the modes set before the cut", () => {
    let state: ReplayState = { text: "", bytes: 0 };
    for (const c of ["\x1b[?1049h", "x".repeat(REPLAY_CAP_BYTES), "\x1b[?2004h"]) state = replayPushState(state, c);
    expect(state.text.endsWith("\x1b[?2004h")).toBe(true);
    expect(replayData(state)).toBe("\x1b[?1049h" + state.text);
    expect(replayData(replayPushState({ text: "", bytes: 0 }, "\x1b[?1049hx"))).toBe("\x1b[?1049hx");
  });

  it("trims to an escape when no line starts in the window", () => {
    const fold = (chunks: string[]) => chunks.reduce(replayPushState, { text: "", bytes: 0 }).text;
    expect(fold(["z".repeat(50) + "x".repeat(1000) + "\x1b[31m" + "x".repeat(REPLAY_CAP_BYTES - 1005)]).startsWith("\x1b[31m")).toBe(true);
    // A line start in the window still wins over an earlier escape.
    expect(fold(["z".repeat(50) + "ab\x1b[1mcd\nline" + "x".repeat(REPLAY_CAP_BYTES - 12)]).startsWith("line")).toBe(true);
    // An escape past the window: the byte cut stays.
    const past = fold(["z".repeat(50) + "x".repeat(TRIM_LINE_WINDOW_BYTES) + "\x1b[31m" + "x".repeat(REPLAY_CAP_BYTES - TRIM_LINE_WINDOW_BYTES - 5)]);
    expect(bytes(past)).toBe(REPLAY_CAP_BYTES);
  });
});
