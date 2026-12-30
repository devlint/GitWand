/**
 * What `terminal_open` and `terminal_attach` stream on their one channel
 * (`TerminalEvent` in Rust). A `replay` is the session's buffer, sent once on
 * attach, before any live chunk.
 */
export type TerminalEvent =
  | { type: "chunk"; data: string }
  | { type: "replay"; data: string }
  | { type: "exit"; code: number | null; timedOutAfter?: number };

/** `timedOutAfter`: GitWand stopped the session after this many seconds, its limit. */
export type OnTerminalExit = (code: number | null, timedOutAfter?: number) => void;

/**
 * Routes one channel event: chunks to `onOutput`, the final exit to `onExit`.
 * A replay goes to `onReplay`, or to `onOutput` when there is none.
 */
export function dispatchTerminalEvent(
  event: TerminalEvent,
  onOutput: (chunk: string) => void,
  onExit: OnTerminalExit | undefined,
  onReplay?: (data: string) => void,
): void {
  if (event.type === "chunk") onOutput(event.data);
  else if (event.type === "replay") (onReplay ?? onOutput)(event.data);
  else if (event.timedOutAfter === undefined) onExit?.(event.code ?? null);
  else onExit?.(event.code ?? null, event.timedOutAfter);
}
