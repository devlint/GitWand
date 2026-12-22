#!/usr/bin/env node
/**
 * A stand-in for `codex`, for the run tests. Copied as `codex` into a temp
 * `bin/` put first on the dev-server's PATH.
 *
 *  - `exec --help` / `exec resume --help`: name the flags a run needs
 *    (`FAKE_CODEX_OLD=1` leaves `--json` out);
 *  - `login status`: "Logged in using ChatGPT" on stderr, exit 0;
 *  - otherwise: appends its argv to `$FAKE_CODEX_ARGV` (one line per turn),
 *    reads the prompt on stdin to EOF, then prints a turn: thread.started
 *    (a fixed id; none on `exec resume`, which has it already),
 *    turn.started, an agent_message echoing the prompt, a command_execution
 *    pair (two when the prompt says "two steps") and turn.completed.
 *    `FAKE_CODEX_SLOW=1` waits 1 s before the end. With `$FAKE_CODEX_ENV`,
 *    each turn also appends its `GIT_CONFIG_PARAMETERS` (JSON) to that file. A prompt that says
 *    "own session" starts a `sleep` in a session of its own (as Codex starts
 *    its commands), says its pid in an agent_message and stays in the turn.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const THREAD = "00000000-0000-4000-8000-000000000001";

if (args.includes("--help")) {
  const flags = args.includes("resume") ? ["--json", "--config"] : ["--json", "--sandbox", "--config"];
  console.log(flags.filter((f) => !(process.env.FAKE_CODEX_OLD && f === "--json")).join("\n"));
  process.exit(0);
}
if (args[0] === "login") {
  console.error("Logged in using ChatGPT");
  process.exit(0);
}

if (process.env.FAKE_CODEX_ARGV) appendFileSync(process.env.FAKE_CODEX_ARGV, JSON.stringify(args) + "\n");
if (process.env.FAKE_CODEX_ENV) appendFileSync(process.env.FAKE_CODEX_ENV, JSON.stringify(process.env.GIT_CONFIG_PARAMETERS ?? null) + "\n");

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", async () => {
  const out = (o) => console.log(JSON.stringify(o));
  if (args[1] !== "resume") out({ type: "thread.started", thread_id: THREAD });
  out({ type: "turn.started" });
  if (prompt.includes("own session")) {
    const c = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    out({ type: "item.completed", item: { id: "item_s", type: "agent_message", text: `pid ${c.pid}` } });
    await new Promise(() => {});
  }
  out({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: `echo: ${prompt}`, phase: "final_answer" } });
  out({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "/bin/sh -lc 'ls'", aggregated_output: "", exit_code: null, status: "in_progress" } });
  out({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "/bin/sh -lc 'ls'", aggregated_output: "a.txt\n", exit_code: 0, status: "completed" } });
  // A prompt that asks for two steps gets a second command, for the step limit.
  if (prompt.includes("two steps")) {
    out({ type: "item.started", item: { id: "item_2", type: "command_execution", command: "/bin/sh -lc 'pwd'", aggregated_output: "", exit_code: null, status: "in_progress" } });
    out({ type: "item.completed", item: { id: "item_2", type: "command_execution", command: "/bin/sh -lc 'pwd'", aggregated_output: "/x\n", exit_code: 0, status: "completed" } });
  }
  if (process.env.FAKE_CODEX_SLOW) await new Promise((r) => setTimeout(r, 1000));
  out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } });
});
