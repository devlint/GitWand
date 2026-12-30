/**
 * Parity tests: the Claude hooks install, status and remove (Rust
 * `claude_hooks_parity`) vs `/api/claude-hooks-*` (Node dev-server).
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity`
 *
 * The same fixture goes into a config dir for each side; both must answer the
 * same state and leave byte-identical `settings.json` and
 * `settings.json.gitwand-bak` (or both absent), with the same file modes. Temp
 * dirs only, HOME pointed at one: the real ~/.claude is never touched.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devGitwandHooks } from "../../dev-agent-hooks.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv, runProbe } from "./probe.mjs";

const M = "# gitwand-managed-hook";
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** `bytes` is what lands in settings.json; `link` puts it behind a symlink. */
const FIXTURES = [
  { name: "absent", bytes: null },
  { name: "empty-object", bytes: "{}" },
  { name: "blank", bytes: "  \n" },
  {
    name: "other-hooks",
    bytes: '{"model":"opus","hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]},"zz":1}',
  },
  {
    name: "outdated",
    bytes: `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"old ${M}"}]}],"Legacy":[{"hooks":[{"type":"command","command":"x ${M}"}]}]}}`,
  },
  {
    name: "mixed-group",
    bytes: `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"},{"type":"command","command":"old ${M}"}]}]}}`,
  },
  {
    name: "empty-containers",
    bytes: '{"model":"opus","hooks":{"SessionEnd":[],"Custom":[{"hooks":[]}]}}',
  },
  { name: "bom", bytes: Buffer.concat([BOM, Buffer.from('{"model":"opus"}')]) },
  { name: "invalid", bytes: "{ not json" },
  { name: "array-root", bytes: "[]" },
  { name: "hooks-not-object", bytes: '{"hooks":[]}' },
  { name: "event-not-array", bytes: '{"hooks":{"Stop":{}}}' },
  { name: "not-utf8", bytes: Buffer.from([0x7b, 0xff, 0x7d]) },
  // serde_json refuses a number out of range: unreadable on both sides.
  { name: "number-out-of-range", bytes: '{"a":1e400,"hooks":{}}' },
  // serde_json refuses a lone surrogate escape, in a value or a key.
  { name: "lone-surrogate", bytes: '{"a":"\\ud800","hooks":{}}' },
  { name: "lone-surrogate-key", bytes: '{"\\udc00":1}' },
  // `5.0` is a float for Rust, not equal to GitWand's `5`: outdated. Rust would
  // then rewrite the file (keeping `5.0` elsewhere); JS cannot, and refuses, so
  // only the status is compared (the refusal is covered in agentHooks.devserver.test.ts).
  {
    name: "float-timeout",
    bytes: JSON.stringify({ hooks: devGitwandHooks() }).replace('"timeout":5', '"timeout":5.0'),
    statusOnly: true,
    expectState: "outdated",
  },
  { name: "symlink", bytes: '{"model":"opus","env":{"A":"1"}}', link: true },
];

let root = "";
let dev;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "gw-claude-hooks-parity-"));
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "dev"));
  dev = await startDevServer({
    env: isolatedEnv({ HOME: join(root, "home"), CLAUDE_CONFIG_DIR: join(root, "dev"), GITWAND_DEV_OPEN_REPOS: "" }),
    inherit: false,
  });
}, 30_000);

afterAll(async () => {
  await dev?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

// No repository is involved, so none is opened: the harness would open the
// temporary folder, which contains HOME here.
const probeEnv = () => isolatedEnv({ HOME: join(root, "home"), GITWAND_DEV_OPEN_REPOS: "" });

/** Fresh config dir for a side: the fixture inside (behind a symlink when asked). */
function seed(dir, side, f) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (f.bytes === null) return;
  const target = join(dir, "settings.json");
  if (f.link) {
    const real = join(root, `real-${side}`);
    rmSync(real, { recursive: true, force: true });
    mkdirSync(real);
    writeFileSync(join(real, "settings.json"), f.bytes);
    symlinkSync(join(real, "settings.json"), target);
  } else {
    writeFileSync(target, f.bytes);
  }
}

/** The settings.json path, or null when there is no entry (not even a link). */
const realSettings = (dir) => {
  const p = join(dir, "settings.json");
  try {
    lstatSync(p);
    return p;
  } catch {
    return null;
  }
};

const snap = (dir) => {
  const out = {};
  for (const name of ["settings.json", "settings.json.gitwand-bak"]) {
    const p = join(dir, name);
    out[name] = existsSync(p)
      ? { bytes: readFileSync(p).toString("base64"), mode: process.platform === "win32" ? 0 : statSync(p).mode & 0o777 }
      : null;
  }
  const s = realSettings(dir);
  out.isLink = s ? lstatSync(s).isSymbolicLink() : false;
  return out;
};

async function nodeCall(action) {
  const route = `/api/claude-hooks-${action}`;
  const res = await dev.fetch(route, action === "status" ? undefined : { method: "POST" });
  const data = await res.json();
  return res.ok ? { ok: true, value: data } : { ok: false, error: data.error };
}

const rustCall = (action, dir) => runProbe("claude-hooks", { action, configDir: dir }, probeEnv(), { inherit: false });

/** Same answer on both sides, with each side's own path swapped for a token. */
function same(node, rust, devDir, probeDir) {
  expect(rust.ok, JSON.stringify(rust)).toBe(true);
  expect(node.ok, JSON.stringify(node)).toBe(true);
  expect(node.value.path).toBe(join(devDir, "settings.json"));
  expect(rust.value.path).toBe(join(probeDir, "settings.json"));
  const { path: _a, ...n } = node.value;
  const { path: _b, ...r } = rust.value;
  expect(n).toEqual(r);
  return n.state;
}

for (const f of FIXTURES) {
  describe(`claude hooks parity: ${f.name}`, () => {
    it("install, status, remove: same states and bytes", async () => {
      const devDir = join(root, "dev");
      const probeDir = join(root, "probe");
      seed(devDir, "dev", f);
      seed(probeDir, "probe", f);
      const before = snap(devDir);
      expect(snap(probeDir)).toEqual(before);

      // status
      const first = same(await nodeCall("status"), rustCall("status", probeDir), devDir, probeDir);
      if (f.statusOnly) {
        expect(first).toBe(f.expectState);
        return;
      }

      // install
      const installed = same(await nodeCall("install"), rustCall("install", probeDir), devDir, probeDir);
      const afterInstall = snap(devDir);
      expect(snap(probeDir)).toEqual(afterInstall);
      if (installed === "unreadable") expect(afterInstall).toEqual(before);
      else expect(installed).toBe("installed");
      if (f.link) expect(afterInstall.isLink).toBe(true);

      // status again, then install again: nothing changes
      same(await nodeCall("status"), rustCall("status", probeDir), devDir, probeDir);
      same(await nodeCall("install"), rustCall("install", probeDir), devDir, probeDir);
      expect(snap(devDir)).toEqual(afterInstall);
      expect(snap(probeDir)).toEqual(afterInstall);

      // remove
      const removed = same(await nodeCall("remove"), rustCall("remove", probeDir), devDir, probeDir);
      expect(snap(probeDir)).toEqual(snap(devDir));
      expect(["absent", "unreadable"]).toContain(removed);
    });
  });
}
