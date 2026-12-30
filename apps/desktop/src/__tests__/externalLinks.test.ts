// @vitest-environment jsdom
/**
 * A link to the web opens in the user's browser, through `open_url`: the only
 * way out since the shell plugin, which also caught these clicks, is gone.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const invoke = vi.hoisted(() => vi.fn((_cmd: string, _args?: unknown) => Promise.resolve(null)));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
const { createGitWandApp } = await import("../bootstrap");
createGitWandApp({ render: () => null });

function click(html: string, init: MouseEventInit = {}): MouseEvent {
  document.body.innerHTML = html;
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  document.querySelector("a *, a")!.dispatchEvent(e);
  return e;
}
const opened = () => invoke.mock.calls.filter(([cmd]) => cmd === "open_url").map(([, args]) => args);

describe("external links in the app", () => {
  beforeEach(() => invoke.mockClear());

  it("opens a target=_blank link in the browser, once", async () => {
    const e = click(`<a href="https://example.com/a" target="_blank"><b>x</b></a>`);
    await vi.waitFor(() => expect(opened()).toEqual([{ url: "https://example.com/a" }]));
    expect(e.defaultPrevented).toBe(true);
  });

  it.each(["metaKey", "ctrlKey", "shiftKey"] as const)("opens it with %s too", async (key) => {
    click(`<a href="https://example.com/b" target="_blank">x</a>`, { [key]: true });
    await vi.waitFor(() => expect(opened()).toHaveLength(1));
  });

  it("leaves other links alone", async () => {
    expect(click(`<a href="#top">x</a>`).defaultPrevented).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(opened()).toEqual([]);
  });
});
