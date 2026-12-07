/**
 * dev:web mirror of the Rust session model in
 * src-tauri/src/commands/terminal.rs (`ReplayBuffer::push`, `prune_ended`):
 * same constants, same byte arithmetic, so a reload in dev:web replays what
 * the packaged app would. Pure helpers; the PTY maps live in dev-server.mjs.
 */

/** Output kept per session for a page that attaches later (UTF-8 bytes). */
export const REPLAY_CAP_BYTES = 1 << 20;
/** After a trim, how far to look for a line start to cut at. */
export const TRIM_LINE_WINDOW_BYTES = 4096;
/** Sessions that ended with no page attached, kept for a later attach. */
export const ENDED_MAX = 16;
export const ENDED_TTL_MS = 600_000;
/**
 * A live PTY with no page attached for this long is killed: the dev server has
 * no window whose closing would end it, as the packaged app does.
 */
export const DETACHED_IDLE_MS = 600_000;

const NL = 0x0a;
const ESC = 0x1b;

/**
 * Appends `chunk` to a replay buffer `{ text, bytes, modes? }` (`bytes` is
 * the UTF-8 length of `text`, kept so a push under the cap counts only the
 * chunk) and keeps the last `REPLAY_CAP_BYTES` bytes. On overflow the cut is
 * rounded up to a char boundary, then moved to just after the first `\n` in
 * the next `TRIM_LINE_WINDOW_BYTES` bytes, or else to the first ESC there,
 * unless the byte before the cut already is a `\n` — exactly as
 * `ReplayBuffer::push`. What the trim drops goes through the mode tracker
 * (`modes`, made at the first trim). Returns the new buffer.
 */
export function replayPush(state, chunk) {
  const total = state.bytes + Buffer.byteLength(chunk, "utf8");
  if (total <= REPLAY_CAP_BYTES) return { text: state.text + chunk, bytes: total, modes: state.modes };
  // Only the trim encodes: once full, every push lands here.
  const bytes = Buffer.from(state.text + chunk, "utf8");
  let cut = bytes.length - REPLAY_CAP_BYTES;
  // Continuation bytes are 10xxxxxx: skip them to reach a char's first byte.
  while (cut < bytes.length && (bytes[cut] & 0xc0) === 0x80) cut++;
  if (bytes[cut - 1] !== NL) {
    const windowEnd = Math.min(cut + TRIM_LINE_WINDOW_BYTES, bytes.length);
    const nl = bytes.indexOf(NL, cut);
    if (nl !== -1 && nl < windowEnd) cut = nl + 1;
    else {
      // No line start: a sequence start, so the replay does not open mid-sequence.
      const esc = bytes.indexOf(ESC, cut);
      if (esc !== -1 && esc < windowEnd) cut = esc;
    }
  }
  const modes = state.modes ?? newModeTracker();
  trackModes(modes, bytes.subarray(0, cut));
  return { text: bytes.subarray(cut).toString("utf8"), bytes: bytes.length - cut, modes };
}

/** What an attach sends: the modes the trimmed output had set, then the kept text. */
export function replayData(state) {
  return (state.modes ? modePrefix(state.modes) : "") + state.text;
}

// Private modes (`CSI ? Pm h` / `l`) the frontend emulator implements
// (`setPrivateModes` in src/utils/vt/emulator.ts). Mirror of `ModeTracker` in
// commands/terminal.rs: same modes, same order, same scan.
const DEFAULT_ON = [7, 25];
/** The on/off ones, in the order a replay prefix sets them. */
const FLAG_MODES = [1, 6, 7, 25, 1004, 1006, 2004, 2026];
const MODE_MAX_PARAMS = 32;
const S_GROUND = 0;
const S_ESC = 1;
const S_ESC_INTER = 2;
const S_CSI = 3;
const S_STR = 4; // DCS / SOS / PM / APC: the emulator ignores what they hold
const S_STR_ESC = 5;
const S_STR_C2 = 6; // in a string, after 0xC2: a 0x9C next is U+009C, the C1 string terminator

/**
 * Follows the private modes over the output a trim drops, so a replay that
 * lost the sequence setting one can start by setting it again. Not a VT
 * parser: just enough state to see those sequences, across any split.
 */
export function newModeTracker() {
  return {
    scan: S_GROUND,
    prefix: 0, // 0: none, 1: `?`, 2: any other (ignored)
    inter: 0, // CSI intermediates. 0: none, 1: just `!` (DECSTR), 2: any other
    params: [],
    cur: -1,
    alt: 0, // the mode that entered the alternate screen, or 0
    mouse: 0, // the mouse tracking mode, or 0
    flags: FLAG_MODES.map((m) => DEFAULT_ON.includes(m)),
  };
}

function setMode(t, mode, on) {
  if (mode === 9 || mode === 1000 || mode === 1002 || mode === 1003) t.mouse = on ? mode : 0;
  else if (mode === 47 || mode === 1047 || mode === 1049) {
    if (!on) t.alt = 0;
    else if (t.alt === 0) t.alt = mode;
  } else {
    const i = FLAG_MODES.indexOf(mode);
    if (i !== -1) t.flags[i] = on;
  }
}

/** Feeds `bytes` (a Uint8Array of UTF-8) to tracker `t`. */
export function trackModes(t, bytes) {
  for (const b of bytes) {
    switch (t.scan) {
      case S_GROUND:
        if (b === ESC) t.scan = S_ESC;
        break;
      case S_ESC:
        if (b === 0x18 || b === 0x1a) t.scan = S_GROUND;
        else if (b === 0x5b) { // [
          t.params = [];
          t.cur = -1;
          t.prefix = 0;
          t.inter = 0;
          t.scan = S_CSI;
        } else if (b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) t.scan = S_STR; // P X ^ _
        else if (b === 0x63) Object.assign(t, newModeTracker()); // RIS: ESC c
        // ESC itself and the other C0 controls leave the escape open.
        else if (b <= 0x1f) t.scan = S_ESC;
        else if (b <= 0x2f) t.scan = S_ESC_INTER;
        else t.scan = S_GROUND;
        break;
      case S_ESC_INTER:
        if (b < 0x20 || b > 0x2f) t.scan = S_GROUND;
        break;
      case S_CSI:
        if (b >= 0x30 && b <= 0x39) t.cur = Math.min(Math.max(t.cur, 0) * 10 + (b - 0x30), 0xffff);
        else if (b === 0x3b || b === 0x3a) {
          if (t.params.length < MODE_MAX_PARAMS) t.params.push(t.cur);
          t.cur = -1;
        } else if (b >= 0x3c && b <= 0x3f) {
          if (t.params.length === 0 && t.cur < 0) t.prefix = t.prefix === 0 && b === 0x3f ? 1 : 2;
        } else if (b >= 0x40 && b <= 0x7e) {
          if ((t.cur >= 0 || t.params.length > 0) && t.params.length < MODE_MAX_PARAMS) t.params.push(t.cur);
          if (t.prefix === 1 && (b === 0x68 || b === 0x6c)) {
            for (const m of t.params) if (m >= 0) setMode(t, m, b === 0x68);
          } else if (t.prefix === 0 && t.inter === 1 && b === 0x70) {
            // DECSTR: the tracked modes the emulator's `softReset` resets.
            for (const [m, on] of [[1, false], [6, false], [7, true], [25, true]]) setMode(t, m, on);
          }
          t.params = [];
          t.scan = S_GROUND;
        } else if (b === ESC) t.scan = S_ESC;
        else if (b >= 0x20 && b <= 0x2f) t.inter = t.inter === 0 && b === 0x21 ? 1 : 2;
        else if (b > 0x2f) t.scan = S_GROUND;
        break;
      // The emulator reads decoded text: U+009C reaches it only as UTF-8
      // (C2 9C); a lone 0x9C byte was decoded as U+FFFD.
      case S_STR:
      case S_STR_C2:
        if (b === ESC) t.scan = S_STR_ESC;
        else if (b === 0x07 || (b === 0x9c && t.scan === S_STR_C2)) t.scan = S_GROUND;
        else t.scan = b === 0xc2 ? S_STR_C2 : S_STR;
        break;
      case S_STR_ESC:
        t.scan = b === 0x5c ? S_GROUND : S_STR;
        break;
    }
  }
}

/**
 * The sequences that put a fresh emulator in `t`'s modes: the alternate
 * screen, the mouse mode, then each flag not in its default state.
 */
export function modePrefix(t) {
  let out = "";
  for (const m of [t.alt, t.mouse]) if (m) out += `\x1b[?${m}h`;
  FLAG_MODES.forEach((m, i) => {
    if (t.flags[i] !== DEFAULT_ON.includes(m)) out += `\x1b[?${m}${t.flags[i] ? "h" : "l"}`;
  });
  return out;
}

/**
 * The session's stream if it can still be written, else null. An exit can
 * race a disconnect: the response is already destroyed while its `close`
 * handler has not cleared the sink yet. That session is kept as ended, as
 * Rust keeps one whose send failed.
 */
export function liveSink(res) {
  return res && !res.destroyed && !res.writableEnded ? res : null;
}

/**
 * Given ended `[id, endedAt]` oldest first, the ids to drop at `now` (ms):
 * those `ENDED_TTL_MS` old or more, then the oldest beyond `ENDED_MAX`.
 */
export function pruneEnded(ended, now) {
  const expired = [];
  const kept = [];
  for (const entry of ended) {
    // A clock that went back counts as zero elapsed, as Rust's saturating diff.
    (Math.max(0, now - entry[1]) >= ENDED_TTL_MS ? expired : kept).push(entry);
  }
  const excess = Math.max(0, kept.length - ENDED_MAX);
  return [...expired, ...kept.slice(0, excess)].map(([id]) => id);
}
