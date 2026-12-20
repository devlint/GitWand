import { readClaudeLine } from "./claude";
import { readCodexLine } from "./codex";
import { readVibeLine } from "./vibe";
import type { RunAgentId } from "../../utils/backend-runs";
import type { RunReader, Tokens } from "./types";

export type { RunItem, RunOutcome, RunReader, Tokens } from "./types";

/** The reader for an agent's stream. */
export function readerFor(agent: RunAgentId): RunReader {
  switch (agent) {
    case "vibe":
      return readVibeLine;
    // Temporary: OpenCode reads as Claude until its reader lands.
    case "opencode": // replaced in Task 13
    case "claude":
      return readClaudeLine;
    case "codex":
      return readCodexLine;
  }
}
