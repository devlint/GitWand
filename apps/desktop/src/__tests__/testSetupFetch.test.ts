import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { DEV_SERVER } from "../utils/backend-core";

describe("test setup — fetch", () => {
  it("never reaches the dev server, even when one is running", async () => {
    await expect(fetch(`${DEV_SERVER}/api/git-status?cwd=x`)).rejects.toThrow("tests do not reach the dev server");
    await expect(fetch(new Request(`${DEV_SERVER}/api/git-exec`))).rejects.toThrow("tests do not reach the dev server");
  });

  it("still reaches a server a test started", async () => {
    const server = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
