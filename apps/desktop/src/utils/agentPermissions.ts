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

/** "<tool>: <first line of the text>", at most 200 characters. */
export function notificationLine(info: PermissionRequestInfo): string {
  const first = info.summary.text.split(/\r?\n/, 1)[0] ?? "";
  return `${info.toolName}: ${first}`.slice(0, 200);
}

export function normalizePermissionEvent(raw: PermissionEvent): PermissionEvent {
  return raw.kind === "added" ? { kind: "added", request: normalizePermission(raw.request) } : raw;
}
