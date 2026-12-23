import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", () => ({ isTauri: vi.fn(() => false), registerBrowserFolderPicker: vi.fn() }));

import { isTauri, registerBrowserFolderPicker } from "../../utils/backend";
import { useBrowserFolderPicker } from "../useBrowserFolderPicker";

const request = () => vi.mocked(registerBrowserFolderPicker).mock.calls[0][0]();

describe("useBrowserFolderPicker", () => {
  it("keeps the start folder of the request on screen, for the modal", () => {
    vi.mocked(registerBrowserFolderPicker).mockClear();
    const { pickerStart } = useBrowserFolderPicker();
    const ask = vi.mocked(registerBrowserFolderPicker).mock.calls[0][0];
    void ask("/start");
    expect(pickerStart.value).toBe("/start");
    void ask();
    expect(pickerStart.value).toBeUndefined();
  });

  beforeEach(() => vi.clearAllMocks());

  it("shows the picker until it is answered", async () => {
    const { showFolderPicker, onFolderPicked } = useBrowserFolderPicker();
    const picked = request();
    expect(showFolderPicker.value).toBe(true);
    onFolderPicked("/a");
    expect(await picked).toBe("/a");
    expect(showFolderPicker.value).toBe(false);
  });

  it("a second request cancels the first instead of leaving it pending", async () => {
    const { showFolderPicker, onFolderPicked } = useBrowserFolderPicker();
    const first = request();
    const second = request();
    expect(await first).toBeNull();
    expect(showFolderPicker.value).toBe(true);
    onFolderPicked("/b");
    expect(await second).toBe("/b");
  });

  it("registers nothing in the app, which has native windows", () => {
    vi.mocked(isTauri).mockReturnValueOnce(true);
    useBrowserFolderPicker();
    expect(registerBrowserFolderPicker).not.toHaveBeenCalled();
  });
});
