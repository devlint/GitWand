// v4 — Dev-server mirror of `src-tauri/src/commands/guard_rules.rs`: which
// paths a task may change and which commands it refuses, as Claude Code asks
// before each call. Held to the Rust side by `tests/parity/guardrails.test.mjs`.

import { lstatSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { safeRepoPath } from "./dev-safe-path.mjs";

const MAX_PATHS = 20;
const MAX_COMMANDS = 50;
const MAX_CHARS = 500;
const FILE_TOOLS = { Edit: "file_path", Write: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };
const COMMAND_TOOLS = ["Bash", "PowerShell", "Monitor"];
const LEADING = ["!", "{", "then", "do", "else", "time", "sudo", "env", "command", "exec", "nohup", "builtin"];
const HIDDEN = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isPlain = (text) => typeof text === "string" && text !== "" && !/^ | $/.test(text) && [...text].length <= MAX_CHARS && !HIDDEN.test(text);

function isRulePath(path) {
  if (!isPlain(path)) return false;
  const bare = path.replace(/\/$/, "");
  const parts = bare.split("/");
  return !bare.includes("\\") && !bare.startsWith("~") && parts.every((c) => !["", ".", ".."].includes(c)) && !parts[0].endsWith(":") && !/^\.git$/i.test(parts[0]);
}

const isRule = (r) => isObject(r) && Object.keys(r).every((k) => k === "match" || k === "text") && ["exact", "prefix"].includes(r.match) && isPlain(r.text);

export const arePaths = (p) => p == null || (Array.isArray(p) && p.length <= MAX_PATHS && p.every(isRulePath));
export const areCommands = (d) => d === undefined || (Array.isArray(d) && d.length <= MAX_COMMANDS && d.every(isRule));

/** What Claude reads as a refusal of the call. */
export const denyJson = (reason) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

const shown = (text) => [...text].slice(0, MAX_CHARS).join("").replace(HIDDEN_ALL, "?");

/** `{ file }`, from the root of the task, or `{ outside }`: what to show. */
function targetIn(root, target, cwd) {
  const outside = { outside: shown(target) };
  if (target === "" || target.trim() !== target || target.startsWith("~")) return outside;
  if (!isAbsolute(target) && !(cwd && isAbsolute(cwd))) return outside;
  try {
    const base = safeRepoPath(root, ".");
    // Joined, not folded: `link/..` is the parent of the link's target.
    const file = safeRepoPath(root, isAbsolute(target) ? target : cwd.endsWith(sep) ? cwd + target : cwd + sep + target);
    try {
      if (lstatSync(file).isSymbolicLink()) return outside;
    } catch {
      // A new file.
    }
    return { file: file === base ? "" : file.slice(join(base, sep).length).split(sep).join("/") };
  } catch {
    return outside;
  }
}

const isWithin = (file, paths) =>
  paths.some((p) => {
    const bare = p.replace(/\/$/, "");
    return file === bare || file.startsWith(`${bare}/`);
  });

const words = (text) => text.split(/[ \t\r\n]+/).filter(Boolean);
const isAssignment = (word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);

function matches(rule, command) {
  const text = words(rule.text);
  if (rule.match === "exact") return words(command).join(" ") === text.join(" ");
  return command
    .replace(/\\\r?\n/g, " ")
    .split(/[;&|\n\r`(]/)
    .some((piece) => {
      const found = words(piece);
      let lead = 0;
      while (lead < found.length && (LEADING.includes(found[lead]) || isAssignment(found[lead]))) lead++;
      for (let n = 0; n <= lead; n++) if (text.every((w, i) => found[n + i] === w)) return true;
      return false;
    });
}

/** Mirror of `evaluate`: what refuses this call (`{ rule, about, reason }`), or null. */
export function evaluateCall({ paths = null, deny = [] }, root, tool, input, cwd = null) {
  const field = (k) => (typeof input[k] === "string" ? input[k] : undefined);
  if (paths && Object.hasOwn(FILE_TOOLS, tool)) {
    const { file, outside } = targetIn(root, field(FILE_TOOLS[tool]) ?? "", cwd);
    if (file !== undefined && isWithin(file, paths)) return null;
    const about = file === undefined ? outside : shown(file);
    return {
      rule: "paths",
      about,
      reason: `GitWand guardrail: this task may only change ${paths.join(", ")}. It may not change ${about || "this file"}. Leave that file as it is, by any means, and tell the person what you would have changed there.`,
    };
  }
  if (deny.length === 0 || !COMMAND_TOOLS.includes(tool)) return null;
  const refused = (about, what) => ({ rule: "deny", about, reason: `GitWand guardrail: ${what}. Do not look for another way to run it: tell the person, who can run it.` });
  const command = field("command");
  if (command === undefined) return refused("", "this command could not be read, and this task refuses some");
  const rule = deny.find((r) => matches(r, command));
  if (!rule) return null;
  return refused(rule.text, rule.match === "exact" ? `this task refuses the command \`${rule.text}\`` : `this task refuses commands that start with \`${rule.text}\``);
}
