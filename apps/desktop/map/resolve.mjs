/**
 * Pure resolution of the hand-written domain declaration against a `Scan`:
 * which domain owns each source file and each Tauri command, and every way the
 * declaration disagrees with the tree. No filesystem access, no globals.
 *
 * @typedef {import("./scan.mjs").Scan} Scan
 * @typedef {import("./resolve.mjs").Declaration} Declaration
 */

export const DOMAIN_IDS = [
  "repository",
  "history",
  "diff",
  "merge",
  "forges",
  "ai",
  "worktrees",
  "terminal",
  "settings",
  "shell",
  "shared",
];

export const REHOME_TARGETS = [
  "sidebar",
  "session",
  "files",
  "integration",
  "integrate",
  "instrument",
  "palette",
  "settings",
];

const ADD_HINT = "add it to apps/desktop/map/domains.mjs";
const FATE_HINT =
  "add it to FATES in apps/desktop/map/domains.mjs (keep / rehome + to / replace + by / remove + note, reviewed: false)";

/** `*` matches any run of characters except `/`; nothing else is special. */
function globToRegExp(glob) {
  const body = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${body}$`);
}

/** Add `value` to the set stored under `key`. */
function addTo(map, key, value) {
  const set = map.get(key) ?? new Set();
  set.add(value);
  map.set(key, set);
}

/** Validate one fate; returns an error message or null. */
function fateError(path, entry) {
  switch (entry.fate) {
    case "keep":
      return null;
    case "rehome":
      return REHOME_TARGETS.includes(entry.to)
        ? null
        : `${path}: rehome needs "to" (${REHOME_TARGETS.join(", ")})`;
    case "replace":
      return entry.by ? null : `${path}: replace needs "by"`;
    case "remove":
      return entry.note ? null : `${path}: remove needs "note"`;
    default:
      return `${path}: unknown fate "${entry.fate}"`;
  }
}

/**
 * @param {Declaration} declaration
 * @param {Scan} scan
 * @returns {import("./resolve.mjs").Resolution}
 */
export function resolve(declaration, scan) {
  const { DOMAINS, FATES } = declaration;
  const errors = [];

  for (const id of Object.keys(DOMAINS)) {
    if (!DOMAIN_IDS.includes(id)) errors.push(`unknown domain "${id}"`);
  }
  for (const id of DOMAIN_IDS) {
    if (!(id in DOMAINS)) errors.push(`domain "${id}" is missing`);
  }

  // `test: true` on a source means it HAS a test, not that it is one: it is
  // filed like any other source. Test files themselves are not sources (the
  // scan never lists them), so they are never required, and a `files` entry
  // that matches only test files reports "matches no file".
  const sources = scan.sources;

  // Files: every source must match the `files` of exactly one domain.
  const fileOwners = new Map();
  const TESTS_KEYS = ["unit", "parity", "devWeb", "devWebCannot", "packagedOnly"];
  for (const [id, domain] of Object.entries(DOMAINS)) {
    const t = domain.tests;
    if (!t || typeof t !== "object" || TESTS_KEYS.some((k) => typeof t[k] !== "string")) {
      errors.push(`${id}: "tests" needs ${TESTS_KEYS.join(", ")}`);
    }
    if (!Array.isArray(domain.files)) {
      errors.push(`${id}: "files" must be an array`);
      continue;
    }
    for (const entry of domain.files) {
      const re = globToRegExp(entry);
      let matched = false;
      for (const s of sources) {
        if (!re.test(s.path)) continue;
        matched = true;
        addTo(fileOwners, s.path, id);
      }
      if (!matched) errors.push(`${id}.files: "${entry}" matches no file`);
    }
  }
  const fileDomain = new Map();
  for (const s of sources) {
    const owners = [...(fileOwners.get(s.path) ?? [])].sort();
    if (owners.length === 0) errors.push(`${s.path} has no domain — ${ADD_HINT}`);
    else if (owners.length > 1) errors.push(`${s.path} is in two domains: ${owners.join(", ")}`);
    else fileDomain.set(s.path, owners[0]);
  }

  // Commands: a module is listed whole in `rustModules`, or its commands are
  // listed one by one under `commands`.
  const byName = new Map(scan.commands.map((c) => [c.name, c]));
  const modules = new Set(scan.commands.map((c) => c.module));
  const commandOwners = new Map();
  for (const [id, domain] of Object.entries(DOMAINS)) {
    for (const m of domain.rustModules ?? []) {
      if (!modules.has(m)) {
        errors.push(`${id}.rustModules: "${m}" has no registered command`);
        continue;
      }
      for (const c of scan.commands) if (c.module === m) addTo(commandOwners, c.name, id);
    }
    for (const name of domain.commands ?? []) {
      if (!byName.has(name)) {
        errors.push(`${id}.commands: "${name}" is not a registered command`);
        continue;
      }
      addTo(commandOwners, name, id);
    }
  }
  const commandDomain = new Map();
  for (const c of scan.commands) {
    const owners = [...(commandOwners.get(c.name) ?? [])].sort();
    if (owners.length === 0) errors.push(`${c.name} (${c.module}) has no domain — ${ADD_HINT}`);
    else if (owners.length > 1) errors.push(`${c.name} is in two domains: ${owners.join(", ")}`);
    else commandDomain.set(c.name, owners[0]);
  }

  // Fates: required for every component, and only for those.
  const components = new Set(sources.filter((s) => s.kind === "component").map((s) => s.path));
  for (const path of components) {
    if (!Object.hasOwn(FATES, path)) errors.push(`${path} has no fate — ${FATE_HINT}`);
  }
  for (const [path, entry] of Object.entries(FATES)) {
    if (!components.has(path)) {
      errors.push(`FATES: "${path}" matches no component`);
      continue;
    }
    if (!entry || typeof entry !== "object") {
      errors.push(`FATES: "${path}" must be an object`);
      continue;
    }
    const message = fateError(path, entry);
    if (message) errors.push(message);
  }

  return { fileDomain, commandDomain, errors: errors.sort() };
}
