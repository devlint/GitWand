import { createApp, type App, type Component } from "vue";
import "./assets/main.css";
import { vTooltip } from "./directives/tooltip";
import { isTauri } from "./utils/backend";
import { applyGitPath } from "./utils/gitPath";
import { onMarkdownLinkClick } from "./composables/useSafeHtml";
import { useSettings } from "./composables/useSettings";

/**
 * What every root needs before it is mounted, whichever interface it is
 * (inventory: plan, Task 5). Does not mount: `main.ts` does.
 */
export function createGitWandApp(root: Component): App {
  // The Tauri webview ignores `target="_blank"`, so a bare external
  // `<a href="http…">` (Settings has some) opens nothing: one document-level
  // handler hands every such primary click to the OS opener. With Cmd, Ctrl or Shift
  // too: there is no other tab or window to open it in.
  // App-lifetime: the root never unmounts, so it is never removed.
  if (isTauri()) {
    document.addEventListener("click", (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.altKey) return;
      onMarkdownLinkClick(e);
    });
  }
  // Push the configured git binary to the backend before any git command.
  void applyGitPath(useSettings().settings.value.gitPath);
  return createApp(root).directive("tooltip", vTooltip);
}
