// @vitest-environment jsdom
/**
 * Task 1b (v3.7.0) — `CommitReviewModal`: summary + severity-sorted finding
 * list + jump/dismiss/close. Mounted with native `createApp`, mirroring
 * `SecretsFindingsModal.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, type App } from "vue";
import CommitReviewModal from "../CommitReviewModal.vue";
import type { ReviewFinding } from "../../composables/usePrPreReview";

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id: "f1",
    path: "src/a.ts",
    line: 1,
    side: "RIGHT",
    severity: "nit",
    confidence: 50,
    title: "A nit",
    detail: "A nit detail",
    ...overrides,
  };
}

const findings: ReviewFinding[] = [
  finding({ id: "nit-1", severity: "nit", confidence: 90, title: "High-confidence nit" }),
  finding({ id: "risk-1", severity: "risk", confidence: 60, title: "A risk", path: "src/b.ts", line: 5 }),
  finding({ id: "suggestion-1", severity: "suggestion", confidence: 80, title: "A suggestion" }),
];

let app: App | null = null;
let container: HTMLElement;

function mount(props: Record<string, unknown> = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(CommitReviewModal, { findings, ...props });
  app.mount(container);
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
});

describe("CommitReviewModal", () => {
  it("renders findings sorted by severity (risk > suggestion > nit), then confidence descending", () => {
    mount();
    const rows = document.querySelectorAll(".crm-item");
    expect(rows.length).toBe(3);
    expect(rows[0].textContent).toContain("A risk");
    expect(rows[1].textContent).toContain("A suggestion");
    expect(rows[2].textContent).toContain("High-confidence nit");
  });

  it("renders path:line, confidence, title, and detail for each finding", () => {
    mount();
    const rows = document.querySelectorAll(".crm-item");
    expect(rows[0].textContent).toContain("src/b.ts");
    expect(rows[0].textContent).toContain("5");
    expect(rows[0].textContent).toContain("60");
    expect(rows[0].textContent).toContain("A risk");
  });

  it("shows the empty state when there are no findings", () => {
    mount({ findings: [] });
    expect(document.querySelector(".crm-empty")).not.toBeNull();
    expect(document.querySelectorAll(".crm-item").length).toBe(0);
  });

  it("emits jump with the finding's id when Jump to is clicked", () => {
    const onJump = vi.fn();
    mount({ onJump });
    document.querySelectorAll<HTMLButtonElement>(".crm-item__jump")[0].click();
    expect(onJump).toHaveBeenCalledWith("risk-1");
  });

  it("emits dismiss with the finding's id when Dismiss is clicked", () => {
    const onDismiss = vi.fn();
    mount({ onDismiss });
    document.querySelectorAll<HTMLButtonElement>(".crm-item__dismiss")[0].click();
    expect(onDismiss).toHaveBeenCalledWith("risk-1");
  });

  it("emits close when the footer Close action is clicked", () => {
    const onClose = vi.fn();
    mount({ onClose });
    document.querySelector<HTMLButtonElement>(".crm-footer-close")!.click();
    expect(onClose).toHaveBeenCalled();
  });

  // ── Task 3 (v3.7.0) — "Fix with agent" ────────────────────────────────
  // Scope-narrowed for PR2 (deliberate, not a bug fix): manual QA against
  // real claude/codex CLIs found that a brand-new scratch worktree hits a
  // first-run "trust this directory?" onboarding screen that misinterprets
  // the piped prompt as menu navigation (it drove a real `brew upgrade
  // --cask codex` in testing). The scratch-worktree option is removed from
  // this flow until there's a real fix (pre-trusting the directory, or
  // detecting the onboarding screen before writing) — tracked as a roadmap
  // follow-up. "Fix with agent" only ever targets the current repo now.
  describe("Fix with agent", () => {
    it("emits fix-with-agent with only the selected tool — no scratch option", () => {
      const onFixWithAgent = vi.fn();
      mount({ onFixWithAgent });

      const select = document.querySelector<HTMLSelectElement>(".crm-fix-tool")!;
      select.value = "codex";
      select.dispatchEvent(new Event("change"));

      document.querySelector<HTMLButtonElement>(".crm-fix-btn")!.click();

      expect(onFixWithAgent).toHaveBeenCalledWith({ tool: "codex" });
    });

    it("defaults to claude when the tool is left untouched", () => {
      const onFixWithAgent = vi.fn();
      mount({ onFixWithAgent });
      document.querySelector<HTMLButtonElement>(".crm-fix-btn")!.click();
      expect(onFixWithAgent).toHaveBeenCalledWith({ tool: "claude" });
    });

    it("disables the Fix with agent button when there are no findings", () => {
      const onFixWithAgent = vi.fn();
      mount({ findings: [], onFixWithAgent });
      const btn = document.querySelector<HTMLButtonElement>(".crm-fix-btn")!;
      expect(btn.disabled).toBe(true);
      btn.click();
      expect(onFixWithAgent).not.toHaveBeenCalled();
    });

    it("is hidden, picker and button, when allowFixWithAgent is false; Close stays", () => {
      mount({ allowFixWithAgent: false });
      expect(document.querySelector(".crm-fix-tool")).toBeNull();
      expect(document.querySelector(".crm-fix-btn")).toBeNull();
      expect(document.querySelector(".crm-footer-close")).not.toBeNull();
    });

    it("never renders a scratch-worktree checkbox", () => {
      mount();
      expect(document.querySelector(".crm-fix-scratch")).toBeNull();
      expect(document.querySelector(".crm-fix-scratch-label")).toBeNull();
    });
  });

  // ── Task 4 (v3.7.0) — iteration / coverage display ────────────────────
  describe("iteration / coverage display", () => {
    it("shows iter:N and coverage:X% when iterations > 0", () => {
      mount({ iterations: 2, coverage: 87 });
      const el = document.querySelector(".crm-stats");
      expect(el).not.toBeNull();
      expect(el!.textContent).toContain("2");
      expect(el!.textContent).toContain("87");
    });

    it("hides the iteration/coverage line before any review has run", () => {
      mount({ iterations: 0, coverage: 0 });
      expect(document.querySelector(".crm-stats")).toBeNull();
    });
  });
  // ── v4 sixteenth slice — Send to agent (workspace only) ─────────────────
  describe("send to agent", () => {
    const agentSend = { one: "Send one", all: "Send every one", reason: null, error: "", titleOne: "Paste one", titleAll: "Paste all" };

    it("without the prop, renders as v3: no send button, no failure line, the same buttons", () => {
      mount();
      expect(document.querySelector("[data-agent-send]")).toBeNull();
      expect(document.querySelector(".crm-send-error")).toBeNull();
      expect(document.body.textContent).not.toContain("Send");
      const row = document.querySelector(".crm-item__actions")!;
      expect([...row.querySelectorAll("button")].map((b) => b.className)).toEqual([
        "bm-btn bm-btn--ghost crm-btn-compact crm-item__jump",
        "bm-btn bm-btn--ghost crm-btn-compact crm-item__dismiss",
      ]);
      const footer = document.querySelector(".base-modal__footer")!;
      expect([...footer.querySelectorAll("button")].map((b) => b.className)).toEqual([
        "bm-btn bm-btn--primary crm-btn-compact crm-fix-btn",
        "bm-btn bm-btn--ghost crm-footer-close",
      ]);
    });

    it("with the prop, one button per finding and one in the footer, emitting the finding or null", () => {
      const onSendToAgent = vi.fn();
      mount({ agentSend, allowFixWithAgent: false, onSendToAgent });
      const ones = document.querySelectorAll<HTMLButtonElement>('[data-agent-send="one"]');
      expect(ones.length).toBe(3);
      expect(ones[0].textContent!.trim()).toBe("Send one");
      expect(ones[0].className).toContain("bm-btn bm-btn--ghost crm-btn-compact");
      ones[0].click();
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
      expect(buttons.length).toBe(4);
      for (const b of buttons) {
        expect(b.disabled).toBe(true);
        expect(b.title).toBe("Start an agent");
        b.click();
      }
      expect(onSendToAgent).not.toHaveBeenCalled();
    });

    it("shows the failure line", () => {
      mount({ agentSend: { ...agentSend, error: "Could not paste" } });
      const line = document.querySelector(".crm-send-error")!;
      expect(line.textContent).toBe("Could not paste");
      expect(line.getAttribute("role")).toBe("alert");
    });

    it("only one footer group pushes to the left: the picker when shown, else send all", () => {
      mount({ agentSend, allowFixWithAgent: false });
      expect(document.querySelector('[data-agent-send="all"]')!.classList.contains("crm-send--push")).toBe(true);
      app!.unmount();
      container.remove();
      mount({ agentSend });
      expect(document.querySelector('[data-agent-send="all"]')!.classList.contains("crm-send--push")).toBe(false);
      expect(document.querySelector(".crm-fix-agent")).not.toBeNull();
    });

    it("send all is off with no finding", () => {
      mount({ findings: [], agentSend });
      expect(document.querySelector<HTMLButtonElement>('[data-agent-send="all"]')!.disabled).toBe(true);
    });
  });
});
