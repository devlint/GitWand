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

/**
 * Appends `chunk` to a replay buffer `{ text, bytes }` (`bytes` is the UTF-8
 * length of `text`, kept so a push under the cap counts only the chunk) and
 * keeps the last `REPLAY_CAP_BYTES` bytes. On overflow the cut is rounded up
 * to a char boundary, then moved to just after the first `\n` in the next
 * `TRIM_LINE_WINDOW_BYTES` bytes, unless the byte before the cut already is
 * one — exactly as `ReplayBuffer::push`. Returns the new buffer.
 */
export function replayPush(state, chunk) {
  const total = state.bytes + Buffer.byteLength(chunk, "utf8");
  if (total <= REPLAY_CAP_BYTES) return { text: state.text + chunk, bytes: total };
  // Only the trim encodes: once full, every push lands here.
  const bytes = Buffer.from(state.text + chunk, "utf8");
  let cut = bytes.length - REPLAY_CAP_BYTES;
  // Continuation bytes are 10xxxxxx: skip them to reach a char's first byte.
  while (cut < bytes.length && (bytes[cut] & 0xc0) === 0x80) cut++;
  if (bytes[cut - 1] !== NL) {
    const windowEnd = Math.min(cut + TRIM_LINE_WINDOW_BYTES, bytes.length);
    const nl = bytes.indexOf(NL, cut);
    if (nl !== -1 && nl < windowEnd) cut = nl + 1;
  }
  return { text: bytes.subarray(cut).toString("utf8"), bytes: bytes.length - cut };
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
