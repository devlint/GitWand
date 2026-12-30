/**
 * The workspace preview's strings (`locales/workspace/<code>.ts`), in the UI
 * language.
 *
 * They are not in the main locale files: `locales/en.ts` is in the main chunk
 * and these strings are only shown by lazy code (the workspace shell, the
 * Settings panel). English is imported here; the UI language's dictionary is
 * loaded on demand, by the first string asked for in that language. Until it
 * has arrived, or if its import fails, the English string is shown; the cache
 * is reactive, so what was rendered from it updates once the dictionary lands.
 * A failure is not remembered: the next string asked for tries again (one
 * import at a time per language).
 *
 * Besides `tw`, it has two helpers for status text: `twJoin` joins the
 * non-empty parts with the language's own separator (`status.sep`), and
 * `tabStatusText` builds a tab's status text for its tooltip and aria-label.
 *
 * Never import this module statically from code in the main chunk: it would
 * pull the English dictionary in with it.
 */
import { shallowReactive } from "vue";
import { useI18n } from "../composables/useI18n";
import type { TerminalTab } from "../composables/useTerminalSessions";
import type { UnsavedIn } from "./unsavedWork";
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
 * for English. Never rejects: a failed import leaves English in place, and the
 * next call tries again.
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

/**
 * A workspace string in the UI language, with `{0}`, `{1}`… replaced by
 * `args` as `t()` does: in one pass, canonical indexes only.
 */
export function tw(key: WorkspaceKey, ...args: Array<string | number>): string {
  // Reading `locale` makes a render depend on it: after a language change the
  // next render asks again, and that call starts the new dictionary's load.
  const dict = dictionaries[locale.value];
  // English has no loader (it is imported above): nothing to start for it.
  if (!dict && LOADERS[locale.value]) void loadWorkspaceStrings(locale.value);
  const template = dict?.[key] ?? en[key];
  return template.replace(/\{(0|[1-9]\d*)\}/g, (placeholder, index: string) => {
    const i = Number(index);
    return i < args.length ? String(args[i]) : placeholder;
  });
}

/**
 * A count in the UI language's plural form: `one` where its plural rules say
 * so (English 1; French 0 and 1), `other` otherwise. Both take the count as `{0}`.
 */
export function twCount(n: number, one: WorkspaceKey, other: WorkspaceKey, ...rest: Array<string | number>): string {
  let form: Intl.LDMLPluralRule = n === 1 ? "one" : "other";
  try {
    form = new Intl.PluralRules(locale.value).select(n);
  } catch {
    // An unknown locale tag: the English rule above.
  }
  return tw(form === "one" ? one : other, n, ...rest);
}

/** Non-empty parts joined with the language's own separator (", " or "，"). */
export function twJoin(parts: readonly string[]): string {
  return parts.filter(Boolean).join(tw("status.sep"));
}

/** Live sessions that end, in a sentence. */
export function sessionsLine(n: number): string {
  return n === 1 ? tw("preview.sessionsWarningOne") : tw("preview.sessionsWarningOther", n);
}

/** "1 file has unsaved changes." / "{0} files have unsaved changes.". */
export function unsavedLine(n: number): string {
  return n === 1 ? tw("unsaved.one") : tw("unsaved.other", n);
}

/** What is on screen only, in sentences; "" for nothing. */
export function unsavedSentences({ files, merge, prText }: UnsavedIn): string {
  return [files.length > 0 ? unsavedLine(files.length) : "", merge ? tw("unsaved.merge") : "", prText ? tw("unsaved.prText") : ""]
    .filter(Boolean)
    .join(" ");
}

/** What leaving for the other interface costs (the reload closes every terminal session and drops what is not saved); "" for nothing. */
export function leaveWarning(sessions: number, unsaved: UnsavedIn): string {
  return [sessions > 0 ? sessionsLine(sessions) : "", unsavedSentences(unsaved)].filter(Boolean).join(" ");
}

/** The confirm button of that question: "Close sessions and reload" only when sessions are lost. */
export function leaveLabel(sessions: number): string {
  return sessions > 0 ? tw("preview.reload") : tw("leave.discardReload");
}

/** "Needs an answer, since 14:02, from Claude Code hooks": a tab mark's tooltip and spoken name. */
export function tabStatusText(tab: Pick<TerminalTab, "status" | "statusSource" | "statusSince">): string {
  const label = tw(
    tab.status === "blocked"
      ? "status.blocked"
      : tab.status === "yourTurn"
        ? "status.yourTurn"
        : tab.status === "exited"
          ? "status.exited"
          : "status.working",
  );
  const source =
    tab.statusSource === "hook"
      ? tw("status.fromHooks")
      : tab.statusSource === "osc"
        ? tw("status.fromOsc")
        : tab.statusSource === "title"
          ? tw("status.fromTitle")
          : tab.statusSource === "process"
            ? tw("status.fromProcess")
            : tab.statusSource === "run"
              ? tw("status.fromRun")
              : "";
  const time = tab.statusSince
    ? tw("status.since", new Date(tab.statusSince).toLocaleTimeString(locale.value, { hour: "2-digit", minute: "2-digit" }))
    : "";
  return twJoin([label, time, source]);
}
