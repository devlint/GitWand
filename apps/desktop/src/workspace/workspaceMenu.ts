import { onMounted, onBeforeUnmount, watch } from "vue";
import { Menu, MenuItem, PredefinedMenuItem, Submenu, type PredefinedMenuItemOptions } from "@tauri-apps/api/menu";
import { useI18n, type t as translate } from "../composables/useI18n";
import { appMenuAddQuit, isTauri } from "../utils/backend";
import { IS_MAC } from "../utils/platform";
import { tw } from "../utils/workspaceStrings";

/**
 * The workspace's native menu bar (macOS, under Tauri). Without one, Tauri
 * installs its default macOS menu, whose File › Close Window sits on Cmd+W
 * and would close the window and every session without asking.
 *
 * Not `useAppMenu`: the classic menu's Repository / View / Help entries have
 * no meaning here, and teaching it to leave them out would add code to the
 * main chunk. This menu holds only what the workspace does: Settings, Check
 * for Updates (no Help menu here, so it sits under GitWand), open a
 * repository, close the selected task's active tab (Cmd+W: a terminal's, or a
 * file's in Files mode), the
 * standard Edit items (copy / paste / select all in the webview and the
 * terminal) and the Window items. Labels are the classic menu's keys.
 */

export interface WorkspaceMenuActions {
  openSettings(): void;
  openRepository(): void;
  /** Cmd+W: closes the selected task's active tab: a file's in Files mode, else a terminal's when one has focus. */
  closeTab(): void;
  /** The updater's check, as the classic menu's Help › Check for Updates. */
  checkForUpdates(): void;
  /** View › Reload Window: the recovery after a freeze. Sessions survive it, so no confirm. */
  reloadWindow(): void;
}

export type MenuEntry =
  | { predefined: PredefinedMenuItemOptions["item"] }
  | { id: string; text: string; accelerator?: string; action: () => void };

export interface SubmenuSpec {
  text: string;
  items: MenuEntry[];
  /** macOS adds its window list to this one. */
  windowsMenu?: true;
  /** Rust ends this one with Quit: an ordinary item, which can ask first and whose choice does not go through the page. */
  quit?: true;
}

const SEP: MenuEntry = { predefined: "Separator" };

/** Pure: what the menu holds. */
export function workspaceMenuSpec(t: typeof translate, a: WorkspaceMenuActions): SubmenuSpec[] {
  return [
    {
      // macOS names the first submenu after the bundle.
      text: "GitWand",
      items: [
        { predefined: { About: { name: "GitWand" } } },
        SEP,
        { id: "app-settings", text: t("menu.preferences"), accelerator: "CmdOrCtrl+,", action: () => a.openSettings() },
        { id: "app-check-updates", text: t("menu.checkForUpdates"), action: () => a.checkForUpdates() },
        SEP,
        { predefined: "Services" },
        SEP,
        { predefined: "Hide" },
        { predefined: "HideOthers" },
        { predefined: "ShowAll" },
        SEP,
      ],
      quit: true,
    },
    {
      text: t("menu.file"),
      items: [
        { id: "open-repository", text: t("menu.openRepository"), accelerator: "CmdOrCtrl+O", action: () => a.openRepository() },
        SEP,
        { id: "close-tab", text: t("terminal.closeTab"), accelerator: "CmdOrCtrl+W", action: () => a.closeTab() },
      ],
    },
    {
      text: t("menu.edit"),
      items: [{ predefined: "Cut" }, { predefined: "Copy" }, { predefined: "Paste" }, SEP, { predefined: "SelectAll" }],
    },
    {
      text: t("menu.view"),
      items: [
        { id: "reload-window", text: tw("menu.reloadWindow"), accelerator: "CmdOrCtrl+Shift+R", action: () => a.reloadWindow() },
      ],
    },
    {
      text: t("menu.window"),
      items: [{ predefined: "Minimize" }, { predefined: "Maximize" }, SEP, { predefined: "Fullscreen" }],
      windowsMenu: true,
    },
  ];
}

/** Builds the menu; `current()` false once a newer build has started (the older one is not installed). */
async function build(spec: SubmenuSpec[], locale: string, current: () => boolean): Promise<void> {
  const submenus = await Promise.all(
    spec.map(async (s) => {
      const items = await Promise.all(
        s.items.map((e) => ("predefined" in e ? PredefinedMenuItem.new({ item: e.predefined }) : MenuItem.new(e))),
      );
      const sub = await Submenu.new({ text: s.text, items });
      if (s.quit) await appMenuAddQuit(sub, locale);
      if (s.windowsMenu && current()) await sub.setAsWindowsMenuForNSApp();
      return sub;
    }),
  );
  const menu = await Menu.new({ items: submenus });
  if (current()) await menu.setAsAppMenu();
}

/** The labels the menu shows: what it is rebuilt on. */
function labels(spec: SubmenuSpec[]): string {
  return spec.map((s) => [s.text, ...s.items.map((e) => ("text" in e ? e.text : ""))].join("\n")).join("\0");
}

/**
 * Installs the menu (macOS under Tauri only) and rebuilds it when its labels
 * change. Watching the labels rather than the language code: a language not
 * loaded yet arrives after the switch (and a non-English start begins in
 * English), and the menu must follow the strings that actually landed.
 */
export function useWorkspaceMenu(actions: WorkspaceMenuActions): void {
  if (!isTauri() || !IS_MAC) return;
  const { t, locale } = useI18n();
  let generation = 0;
  const install = () => {
    const mine = ++generation;
    return build(workspaceMenuSpec(t, actions), locale.value, () => mine === generation).catch((err) =>
      console.error("[workspace] menu:", err),
    );
  };
  let stop: (() => void) | null = null;
  onMounted(() => {
    void install();
    stop = watch(() => labels(workspaceMenuSpec(t, actions)), () => void install());
  });
  onBeforeUnmount(() => stop?.());
}
