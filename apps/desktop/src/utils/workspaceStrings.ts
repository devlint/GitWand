/**
 * The workspace preview's strings (`locales/workspace/<code>.ts`), in the UI
 * language.
 *
 * They are not in the main locale files: `locales/en.ts` is in the main chunk
 * and these strings are only shown by lazy code (the workspace shell, the
 * Settings panel). English is imported here; the UI language's dictionary is
 * loaded on demand — on the first string asked for, then on each language
 * change. Until it has arrived, or if its import fails, the English string is
 * shown; the cache is reactive, so what was rendered from it updates once the
 * dictionary lands.
 *
 * Never import this module statically from code in the main chunk: it would
 * pull the English dictionary in with it.
 */
import { effectScope, shallowReactive, watch } from "vue";
import { useI18n } from "../composables/useI18n";
import en, { type WorkspaceKey } from "../locales/workspace/en";

type Dictionary = Record<WorkspaceKey, string>;

const LOADERS: Record<string, () => Promise<{ default: Dictionary }>> = {
  fr: () => import("../locales/workspace/fr"),
  es: () => import("../locales/workspace/es"),
  "pt-BR": () => import("../locales/workspace/pt-BR"),
  "zh-CN": () => import("../locales/workspace/zh-CN"),
};

const dictionaries = shallowReactive<Record<string, Dictionary>>({});
const pending = new Map<string, Promise<void>>();

/**
 * Loads the dictionary of `code` (once); resolves when it is there, at once
 * for English. A failed import leaves English in place; the next switch to
 * that language tries again.
 */
export function loadWorkspaceStrings(code: string): Promise<void> {
  const load = LOADERS[code];
  if (!load || dictionaries[code]) return Promise.resolve();
  let p = pending.get(code);
  if (!p) {
    p = load()
      .then((m) => {
        dictionaries[code] = m.default;
      })
      .catch(() => {})
      .finally(() => pending.delete(code));
    pending.set(code, p);
  }
  return p;
}

const { locale } = useI18n();

// Follows the UI language from the first string asked for. The watcher lives
// in a detached scope, not in the component rendering first.
let following = false;
function followLocale(): void {
  if (following) return;
  following = true;
  effectScope(true).run(() => watch(locale, (code) => void loadWorkspaceStrings(code), { immediate: true }));
}

/**
 * A workspace string in the UI language, with `{0}`, `{1}`… replaced by
 * `args` as `t()` does: in one pass, canonical indexes only.
 */
export function tw(key: WorkspaceKey, ...args: Array<string | number>): string {
  followLocale();
  const template = dictionaries[locale.value]?.[key] ?? en[key];
  return template.replace(/\{(0|[1-9]\d*)\}/g, (placeholder, index: string) => {
    const i = Number(index);
    return i < args.length ? String(args[i]) : placeholder;
  });
}
