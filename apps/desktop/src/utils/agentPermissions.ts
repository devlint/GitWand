// agentPermissions.ts — shapes and pure helpers of the permission requests
// Claude Code asks through its PermissionRequest hook. Imported only by the
// lazy workspace code and backend-agent.ts (main-chunk budget).

export interface PermissionSummary {
  text: string;
  /** More of the input (a diff, the JSON); null when the text says it all. */
  detail: string | null;
  lineCount: number | null;
  /** Something was cut: the user must answer in the terminal. */
  truncated: boolean;
}

export interface PermissionRequestInfo {
  /** 32 hex characters. */
  requestId: string;
  sessionId: number;
  toolName: string;
  summary: PermissionSummary;
  /** Milliseconds since the epoch. */
  receivedAt: number;
}

export type ResolvedBy = "gitwand" | "terminal" | "exited" | "timeout" | "detached";

export type PermissionEvent =
  | { kind: "added"; request: PermissionRequestInfo }
  | { kind: "resolved"; requestId: string; by: ResolvedBy };

/** One shape for both backends: Rust sends `null`, the dev-server may omit a field. */
export function normalizePermission(raw: PermissionRequestInfo): PermissionRequestInfo {
  const s = raw.summary;
  return {
    requestId: raw.requestId,
    sessionId: raw.sessionId,
    toolName: raw.toolName,
    summary: {
      text: s.text,
      detail: s.detail ?? null,
      lineCount: s.lineCount ?? null,
      truncated: s.truncated === true,
    },
    receivedAt: raw.receivedAt,
  };
}

/** The first line of a text, at most 200 characters: what a notification shows. */
export function firstLine(text: string): string {
  return (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 200);
}

/** "<tool>: <first line of the text>", at most 200 characters. */
export function notificationLine(info: PermissionRequestInfo): string {
  return firstLine(`${info.toolName}: ${info.summary.text}`);
}

/**
 * Characters that change how the rest of a line reads without showing
 * themselves: bidi embeddings, overrides and isolates (U+202A–U+202E,
 * U+2066–U+2069), the LRM / RLM marks, and the C0 controls but newline and
 * tab (a lone carriage return would let a later part of a line hide an
 * earlier one).
 */
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * Zero-width characters, word joiner, BOM, DEL, the C1 controls, the Arabic
 * letter mark, the Mongolian vowel separator and the line / paragraph
 * separators: invisible (or line-breaking), so dropped from plain text.
 */
const INVISIBLE = /[\u007F-\u009F\u061C\u180E\u200B-\u200D\u2028\u2029\u2060\uFEFF]/g;

/** The text without what `HIDDEN` and `INVISIBLE` match: for plain text that cannot show escapes (a notification). */
export function stripHidden(text: string): string {
  return text.replace(HIDDEN, "").replace(INVISIBLE, "");
}

/**
 * The text as a summary shows it: each hidden character as a visible escape
 * (`⟨U+202E⟩`), a CRLF as a newline. Display only: the input Claude runs is
 * never changed.
 */
export function showControls(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(HIDDEN, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`);
}
