import { readClaudeLine } from "./claude";
import type { RunReader } from "./types";

export type { RunItem, RunOutcome, RunReader } from "./types";

/** The reader for an agent's stream. Slice 3 adds Codex here. */
export function readerFor(agent: "claude"): RunReader {
  switch (agent) {
    case "claude":
      return readClaudeLine;
  }
}
