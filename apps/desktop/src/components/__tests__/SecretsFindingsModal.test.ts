// @vitest-environment jsdom
/**
 * SecretsFindingsModal.vue — findings list + per-finding/per-pattern actions.
 *
 * Mounted with native `createApp` into jsdom (no @vue/test-utils dep), mirroring
 * LlmTracePanel.test.ts / LaunchpadView.test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, type App } from "vue";
import SecretsFindingsModal from "../SecretsFindingsModal.vue";
import type { SecretFinding } from "@gitwand/core";

const findings: SecretFinding[] = [
  {
    file: "src/config.ts",
    line: 3,
    patternId: "aws_access_key_id",
    severity: "high",
    redactedExcerpt: "AKI…NOP",
  },
  {
    file: "src/blob.ts",
    line: 10,
    patternId: "high_entropy",
    severity: "low",
    redactedExcerpt: "aZ3…3k",
  },
];

let app: App | null = null;
let container: HTMLElement;

function mount(props: Record<string, unknown> = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(SecretsFindingsModal, { findings, ...props });
  app.mount(container);
}

beforeEach(() => {
  localStorage.clear(); // ensure default (English) locale
});

afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
});

describe("SecretsFindingsModal", () => {
  // BaseModal renders its content via <Teleport to="body">, so queries target
  // `document` rather than the local `container` the app was mounted into.

  it("renders one row per finding with file:line and the redacted excerpt", () => {
    mount();
    const rows = document.querySelectorAll(".sfm-item");
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain("src/config.ts");
    expect(rows[0].textContent).toContain("3");
    expect(rows[0].textContent).toContain("AKI…NOP");
    expect(rows[1].textContent).toContain("src/blob.ts");
    expect(rows[1].textContent).toContain("aZ3…3k");
  });

  it("never renders the raw secret — only the redacted excerpt text is present", () => {
    mount();
    expect(document.body.innerHTML).not.toContain("AKIAABCDEFGHIJKLMNOP");
  });

  it("emits dismiss with the finding key when a row's Dismiss button is clicked", async () => {
    const onDismiss = vi.fn();
    mount({ onDismiss });
    document.querySelectorAll<HTMLButtonElement>(".sfm-item__dismiss")[0].click();
    expect(onDismiss).toHaveBeenCalledWith("src/config.ts:3:aws_access_key_id");
  });

  it("emits ignore with the patternId when a row's Ignore button is clicked", async () => {
    const onIgnore = vi.fn();
    mount({ onIgnore });
    document.querySelectorAll<HTMLButtonElement>(".sfm-item__ignore")[1].click();
    expect(onIgnore).toHaveBeenCalledWith("high_entropy");
  });

  it("emits commit-anyway when the footer action is clicked", async () => {
    const onCommitAnyway = vi.fn();
    mount({ onCommitAnyway });
    document.querySelector<HTMLButtonElement>(".sfm-footer-commit")!.click();
    expect(onCommitAnyway).toHaveBeenCalled();
  });

  it("emits close when Cancel is clicked", async () => {
    const onClose = vi.fn();
    mount({ onClose });
    document.querySelector<HTMLButtonElement>(".sfm-footer-cancel")!.click();
    expect(onClose).toHaveBeenCalled();
  });
  describe("send to agent (workspace only)", () => {
    const agentSend = { one: "Send one", all: "Send every one", reason: null, error: "", titleOne: "Paste one", titleAll: "Paste all" };

    it("without the prop, renders as v3: no send button, no failure line, the same buttons", () => {
      mount();
      expect(document.querySelector("[data-agent-send]")).toBeNull();
      expect(document.querySelector(".sfm-send-error")).toBeNull();
      expect(document.body.textContent).not.toContain("Send");
      const row = document.querySelector(".sfm-item__actions")!;
      expect([...row.querySelectorAll("button")].map((b) => b.className)).toEqual([
        "bm-btn bm-btn--ghost sfm-btn-compact sfm-item__dismiss",
        "bm-btn bm-btn--ghost sfm-btn-compact sfm-item__ignore",
      ]);
      const footer = document.querySelector(".base-modal__footer")!;
      expect([...footer.querySelectorAll("button")].map((b) => b.className)).toEqual([
        "bm-btn bm-btn--ghost sfm-footer-cancel",
        "bm-btn bm-btn--danger sfm-footer-commit",
      ]);
    });

    it("with the prop, one button per finding and one in the footer, emitting the finding or null", () => {
      const onSendToAgent = vi.fn();
      mount({ agentSend, onSendToAgent });
      const ones = document.querySelectorAll<HTMLButtonElement>('[data-agent-send="one"]');
      expect(ones.length).toBe(2);
      expect(ones[1].textContent!.trim()).toBe("Send one");
      expect(ones[1].className).toContain("bm-btn bm-btn--ghost sfm-btn-compact");
      ones[1].click();
      expect(onSendToAgent).toHaveBeenLastCalledWith(findings[1]);
      const all = document.querySelector<HTMLButtonElement>('[data-agent-send="all"]')!;
      expect(all.textContent!.trim()).toBe("Send every one");
      all.click();
      expect(onSendToAgent).toHaveBeenLastCalledWith(null);
    });

    it("enabled send buttons carry their tooltip", () => {
      mount({ agentSend });
      const one = document.querySelector<HTMLButtonElement>('[data-agent-send="one"]')!;
      const all = document.querySelector<HTMLButtonElement>('[data-agent-send="all"]')!;
      expect(one.title).toBe("Paste one");
      expect(all.title).toBe("Paste all");
    });

    it("a reason disables every send button with the reason as title", () => {
      const onSendToAgent = vi.fn();
      mount({ agentSend: { ...agentSend, reason: "Start an agent" }, onSendToAgent });
      const buttons = [...document.querySelectorAll<HTMLButtonElement>("[data-agent-send]")];
      expect(buttons.length).toBe(3);
      for (const b of buttons) {
        expect(b.disabled).toBe(true);
        expect(b.title).toBe("Start an agent");
        b.click();
      }
      expect(onSendToAgent).not.toHaveBeenCalled();
    });

    it("send all is off with no finding", () => {
      mount({ findings: [], agentSend });
      expect(document.querySelector<HTMLButtonElement>('[data-agent-send="all"]')!.disabled).toBe(true);
    });

    it("shows the failure line", () => {
      mount({ agentSend: { ...agentSend, error: "Could not paste" } });
      const line = document.querySelector(".sfm-send-error")!;
      expect(line.textContent).toBe("Could not paste");
      expect(line.getAttribute("role")).toBe("alert");
    });
  });
});
