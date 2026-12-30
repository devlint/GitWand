#!/usr/bin/env node
/**
 * A stand-in for `vibe`, for the run tests. Copied as `vibe` into a temp
 * `bin/` put first on the dev-server's PATH.
 *
 *  - `--help`: names the flags a run needs (`FAKE_VIBE_OLD=1` leaves
 *    `--disabled-tools` out);
 *  - otherwise: appends its argv to `$FAKE_VIBE_ARGV` (one JSON line per
 *    turn), reads the prompt on stdin to EOF, prints the session's entries
 *    (a user entry holding the prompt, an assistant entry echoing it), each
 *    with the uuid of `--session-id` or `--resume`, writes `export.json` into
 *    `--output-dir` and exits 0. A prompt that says "no export" writes none;
 *    "fail" exits 3 before naming its session.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);

if (args.includes("--help")) {
  const flags = ["--output", "--approval-policy", "--max-turns", "--max-price", "--output-dir", "--session-id", "--resume", "--disabled-tools"];
  console.log(flags.filter((f) => !(process.env.FAKE_VIBE_OLD && f === "--disabled-tools")).join("\n"));
  process.exit(0);
}

if (process.env.FAKE_VIBE_ARGV) appendFileSync(process.env.FAKE_VIBE_ARGV, JSON.stringify(args) + "\n");

const value = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const session = value("--session-id") ?? value("--resume");
const outDir = value("--output-dir");

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  if (prompt.includes("fail")) process.exit(3);
  const entry = (role, text) => ({
    id: `message-${role}`,
    sessionId: session,
    turnId: "turn-1",
    type: "message",
    role,
    content: [{ type: "text", text }],
    generationStatus: "completed",
  });
  console.log(JSON.stringify(entry("user", prompt)));
  console.log(JSON.stringify(entry("assistant", `echo: ${prompt}`)));
  if (outDir && !prompt.includes("no export")) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, "export.json"),
      JSON.stringify({
        outcome: "finished",
        stop_reason: null,
        session_id: session,
        error: null,
        usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 2 },
        cost_usd: 0.0012,
        steps: 1,
        config: { marker: "not-forwarded" },
        warnings: ["not-forwarded"],
      }),
    );
  }
});
