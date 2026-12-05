/**
 * OSC 7501 "Program Status Protocol" (draft rev 0.4): a program running in the
 * terminal reports its state as `OSC 7501 ; key=value:key=value ST`, and asks
 * whether the terminal understands it with `OSC 7501 ; ?`.
 */

export type ProgramState = "idle" | "working" | "done" | "blocked" | "error" | "clear";

export interface ProgramStatusRecord {
  state: ProgramState;
  /** "" when absent. */
  id: string;
  app?: string;
  kind?: string;
  msg?: string;
  title?: string;
  progress?: number;
}

/** What we answer to the probe: the states and kinds we understand. */
export const PROGRAM_STATUS_PROBE_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

const STATES: readonly string[] = ["idle", "working", "done", "blocked", "error", "clear"];

function decodeBase64Utf8(b64: string): string | undefined {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** `arg` is the text after `7501;`. Returns null when it is not a valid record. */
export function parseProgramStatus(arg: string): ProgramStatusRecord | null {
  let state: ProgramState | null = null;
  const r: Partial<ProgramStatusRecord> & { id: string } = { id: "" };
  for (const pair of arg.split(":")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    switch (key) {
      case "state":
        if (STATES.includes(value)) state = value as ProgramState;
        break;
      case "id": r.id = value; break;
      case "app": r.app = value; break;
      case "kind": r.kind = value; break;
      case "title": r.title = value; break;
      case "msg": {
        const m = decodeBase64Utf8(value);
        if (m !== undefined) r.msg = m;
        break;
      }
      case "progress": {
        if (/^\d+$/.test(value)) r.progress = Number(value);
        break;
      }
    }
  }
  if (!state) return null;
  return { state, ...r };
}
