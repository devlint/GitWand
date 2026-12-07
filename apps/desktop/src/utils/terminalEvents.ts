/**
 * What `terminal_open` and `terminal_attach` stream on their one channel
 * (`TerminalEvent` in Rust). A `replay` is the session's buffer, sent once on
 * attach, before any live chunk.
 */
export type TerminalEvent =
  | { type: "chunk"; data: string }
  | { type: "replay"; data: string }
  | { type: "exit"; code: number | null };

/**
 * Routes one channel event: chunks to `onOutput`, the final exit to `onExit`.
 * A replay goes to `onReplay`, or to `onOutput` when there is none.
 */
export function dispatchTerminalEvent(
  event: TerminalEvent,
  onOutput: (chunk: string) => void,
  onExit: ((code: number | null) => void) | undefined,
  onReplay?: (data: string) => void,
): void {
  if (event.type === "chunk") onOutput(event.data);
  else if (event.type === "replay") (onReplay ?? onOutput)(event.data);
  else onExit?.(event.code ?? null);
}
