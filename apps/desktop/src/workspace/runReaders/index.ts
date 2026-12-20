import { readClaudeLine } from "./claude";
import { readCodexLine } from "./codex";
import type { RunAgentId } from "../../utils/backend-runs";
import type { RunReader } from "./types";

export type { RunItem, RunOutcome, RunReader } from "./types";

/** The reader for an agent's stream. */
export function readerFor(agent: RunAgentId): RunReader {
  switch (agent) {
    // Temporary: Vibe and OpenCode read as Claude until their readers land.
    case "vibe": // replaced in Task 12
    case "opencode": // replaced in Task 13
    case "claude":
      return readClaudeLine;
    case "codex":
      return readCodexLine;
  }
}
