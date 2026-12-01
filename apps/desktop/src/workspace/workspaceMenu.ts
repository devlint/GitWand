import { onMounted, onBeforeUnmount, watch } from "vue";
import { Menu, MenuItem, PredefinedMenuItem, Submenu, type PredefinedMenuItemOptions } from "@tauri-apps/api/menu";
import { useI18n, type t as translate } from "../composables/useI18n";
import { isTauri } from "../utils/backend";
import { IS_MAC } from "../utils/platform";

/**
 * The workspace's native menu bar (macOS, under Tauri). Without one, Tauri
 * installs its default macOS menu, whose File › Close Window sits on Cmd+W
 * and would close the window and every session without asking.
 *
 * Not `useAppMenu`: the classic menu's Repository / View / Help entries have
 * no meaning here, and teaching it to leave them out would add code to the
 * main chunk. This menu holds only what the workspace does: Settings, open a
 * repository, close the selected task's active terminal tab (Cmd+W), the
 * standard Edit items (copy / paste / select all in the webview and the
 * terminal) and the Window items. Labels are the classic menu's keys.
 */

export interface WorkspaceMenuActions {
  openSettings(): void;
  openRepository(): void;
  /** Cmd+W: closes the selected task's active tab when a terminal has focus. */
  closeTab(): void;
}

export type MenuEntry =
  | { predefined: PredefinedMenuItemOptions["item"] }
  | { id: string; text: string; accelerator?: string; action: () => void };

export interface SubmenuSpec {
  text: string;
  items: MenuEntry[];
  /** macOS adds its window list to this one. */
  windowsMenu?: true;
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
        SEP,
        { predefined: "Services" },
        SEP,
        { predefined: "Hide" },
        { predefined: "HideOthers" },
        { predefined: "ShowAll" },
        SEP,
        { predefined: "Quit" },
      ],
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
      text: t("menu.window"),
      items: [{ predefined: "Minimize" }, { predefined: "Maximize" }, SEP, { predefined: "Fullscreen" }],
      windowsMenu: true,
    },
  ];
}

async function build(spec: SubmenuSpec[]): Promise<void> {
  const submenus = await Promise.all(
    spec.map(async (s) => {
      const items = await Promise.all(
        s.items.map((e) => ("predefined" in e ? PredefinedMenuItem.new({ item: e.predefined }) : MenuItem.new(e))),
      );
      const sub = await Submenu.new({ text: s.text, items });
      if (s.windowsMenu) await sub.setAsWindowsMenuForNSApp();
      return sub;
    }),
  );
  await (await Menu.new({ items: submenus })).setAsAppMenu();
}

/** Installs the menu (macOS under Tauri only) and rebuilds it on a language change. */
export function useWorkspaceMenu(actions: WorkspaceMenuActions): void {
  if (!isTauri() || !IS_MAC) return;
  const { t, locale } = useI18n();
  const install = () =>
    build(workspaceMenuSpec(t, actions)).catch((err) => console.error("[workspace] menu:", err));
  let stop: (() => void) | null = null;
  onMounted(() => {
    void install();
    stop = watch(locale, () => void install());
  });
  onBeforeUnmount(() => stop?.());
}
