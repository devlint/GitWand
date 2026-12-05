import { describe, it, expect } from "vitest";
import { parseProgramStatus, PROGRAM_STATUS_PROBE_REPLY } from "../programStatus";

const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

describe("parseProgramStatus", () => {
  it("parses a blocked permission record", () => {
    expect(
      parseProgramStatus("state=blocked:app=claude-code:kind=permission:msg=" + btoa("Bash: ls")),
    ).toEqual({ state: "blocked", id: "", app: "claude-code", kind: "permission", msg: "Bash: ls" });
  });

  it("reads an id and ignores key order", () => {
    expect(parseProgramStatus("state=clear:id=startup/trust")).toEqual({ state: "clear", id: "startup/trust" });
    expect(parseProgramStatus("id=startup/trust:state=clear")).toEqual({ state: "clear", id: "startup/trust" });
  });

  it("decodes a UTF-8 msg and drops an invalid one", () => {
    expect(parseProgramStatus("state=done:msg=" + b64("é ✓"))?.msg).toBe("é ✓");
    const r = parseProgramStatus("state=done:msg=!!!");
    expect(r).toEqual({ state: "done", id: "" });
    expect("msg" in r!).toBe(false);
  });

  it("rejects records without a valid state", () => {
    expect(parseProgramStatus("app=codex")).toBeNull();
    expect(parseProgramStatus("state=sleeping")).toBeNull();
    expect(parseProgramStatus("?")).toBeNull();
  });

  it("ignores unknown keys and parses progress", () => {
    expect(parseProgramStatus("state=working:foo=1")).toEqual({ state: "working", id: "" });
    expect(parseProgramStatus("state=working:progress=42")?.progress).toBe(42);
    expect(parseProgramStatus("state=working:progress=x")).toEqual({ state: "working", id: "" });
  });

  it("exposes the probe reply", () => {
    expect(PROGRAM_STATUS_PROBE_REPLY).toBe(
      "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\",
    );
  });
});
