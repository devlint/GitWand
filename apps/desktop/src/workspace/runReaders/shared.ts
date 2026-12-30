/** Helpers the stream readers share (`claude.ts`, `codex.ts`). Pure. */
import { showControls, stripHidden } from "../../utils/agentPermissions";
import type { RunItem } from "./types";

export const OUTPUT_CAP = 64 * 1024;
export const RAW_CAP = 2 * 1024;
export const SUMMARY_CAP = 200;

export type Json = Record<string, unknown>;

export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A summary line: control characters stripped, one line, bounded. */
export function oneLine(text: string, cap = SUMMARY_CAP): string {
  const t = stripHidden(text).replace(/\s+/g, " ").trim();
  return t.length > cap ? `${t.slice(0, cap - 1)}…` : t;
}

export function compactJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

export function capOutput(text: string): { output: string; truncated: boolean } {
  const shown = showControls(text);
  return shown.length > OUTPUT_CAP
    ? { output: shown.slice(0, OUTPUT_CAP), truncated: true }
    : { output: shown, truncated: false };
}

export function unknownItem(type: string | null, line: string): RunItem[] {
  return [{ op: "unknown", type, raw: line.length > RAW_CAP ? line.slice(0, RAW_CAP) : line }];
}

/** The `gitwand/*` marker lines both agents share. `null` when `type` is not one of them. */
export function markerNotice(type: string | null, o: Json): RunItem[] | null {
  switch (type) {
    case "gitwand/stderr":
      return [{ op: "notice", code: "stderr", text: showControls(str(o.line) ?? "") }];
    case "gitwand/stderr-cut":
      return [{ op: "notice", code: "stderr-cut", text: "" }];
    case "gitwand/truncated":
      return [{ op: "notice", code: "truncated", text: String(num(o.bytes) ?? "") }];
    default:
      return null;
  }
}
