/**
 * Launching an Action (slice 5): the picker's state, the trust check, the
 * variables, then the run form or a direct start. The security core of the
 * slice; read this before changing the order of anything below.
 *
 * Invariants:
 * - A repository entry runs only when it is `ready` in a listing read for this
 *   launch (the picker's list is never trusted: it is read again, F11).
 * - Trust uses the listing's `repoRoot`, never a task path, and covers exactly
 *   the {key, name, hash} pairs the dialog showed, each with the text of the
 *   same listing. An entry in error is never trusted.
 * - Nothing reaches `resolve`, `start` or `openForm` before the trust check.
 * - `start` (no form) applies to a personal entry only; a repository entry
 *   always goes through the form, which confirms a write.
 * - One launch at a time (`launching`, reset in a `finally`).
 *
 * Loaded by lazy workspace code only: never import it from the main chunk.
 */
import { shallowRef, type InjectionKey, type ShallowRef } from "vue";
import type { PersonalRunAction } from "../composables/useSettings";
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RepoActionListing, runActionsList } from "../utils/backend-actions";
import type { runAgentInfo } from "../utils/backend-runs";
import { tw } from "../utils/workspaceStrings";
import {
  actionErrorText, buildCatalog, entryForKey, untrustedEntries, type BuiltinKey, type CatalogEntry,
} from "./actionCatalog";
import { resolveInstruction, type KnownFacts, type ResolveDeps, type ResolveRefusal } from "./actionResolve";
import type { ActionTrust } from "./actionTrust";
import { deletePersonalAction, savePersonalAction, type PersonalDraft } from "./personalActions";
import { formDefaults, formRefusal, formRequest, type ActionPreset, type RunStartRequest } from "./runLaunch";
import type { ConfirmOptions } from "./useConfirmDialog";
import type { Task } from "./useTasks";

export interface ActionRun {
  /** null when an Action can run on this task, else the sentence (the main task: action.mainTask). */
  disabledReason(taskPath: string): string | null;
  /**
   * A contextual button: resolves `key`, asks for trust when needed, opens the form.
   * Resolves to a refusal sentence, or null (also when the user cancels the trust).
   *
   * A caller passing `known.failed` MUST also pass `known.prUrl`: it is the base
   * repository a failing check's log may be read from; without it no log is read.
   */
  runByKey(taskPath: string, key: BuiltinKey, known?: KnownFacts): Promise<string | null>;
}
export const ACTION_RUN_KEY: InjectionKey<ActionRun> = Symbol("gitwand-action-run");

export interface ActionLaunchDeps {
  task(path: string): Task | null;
  list: typeof runActionsList;
  trust: ActionTrust;
  /** readPersonalActions(loadSettings()) */
  personal(): PersonalRunAction[];
  resolve: ResolveDeps;
  agentInfo: typeof runAgentInfo;
  settings(): { runMaxTurns: number; runMaxBudgetUsd: number };
  /** Opens RunLaunchForm on the task with the preset. */
  openForm(task: Task, preset: ActionPreset | null, thirdParty: boolean): void;
  /** Starts directly. Must rethrow: a throw falls through to the form (L16). */
  start(task: Task, req: RunStartRequest): Promise<void>;
  confirm(o: ConfirmOptions): Promise<boolean>;
}

/** What the trust dialog answers for. */
export interface TrustedFile {
  key: string;
  name: string;
  hash: string;
}

export interface PickerState {
  task: Task;
  /** null: still loading. */
  catalog: CatalogEntry[] | null;
  listing: RepoActionListing | null;
  listError: string | null;
  refusal: string | null;
  busy: boolean;
}
export interface TrustAskState {
  entries: { entry: CatalogEntry; text: string }[];
  busy: boolean;
}
export interface EditorState {
  action: PersonalRunAction | null;
  /** The saved Actions other than the edited one, read when the editor opens and after a refused save. */
  others: PersonalRunAction[];
  /** The sentence of the last refused save, null otherwise. */
  error: string | null;
}

const RESOLVE_KEYS: Record<Exclude<ResolveRefusal, "failed">, WorkspaceKey> = {
  needsBranch: "action.needsBranch",
  needsTarget: "action.needsTarget",
  needsChanges: "action.needsChanges",
  needsGithub: "action.needsGithub",
  needsPr: "action.needsPr",
  needsFailingChecks: "action.needsFailingChecks",
  needsComments: "action.needsComments",
  tooLong: "action.tooLong",
};
const SAVE_KEYS: Record<string, WorkspaceKey> = {
  badName: "action.badName",
  nameTaken: "action.nameTaken",
  badInstruction: "action.badInstruction",
  badTurns: "action.badTurns",
  badBudget: "action.badBudget",
  tooMany: "action.tooMany",
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface LaunchReq {
  task: Task;
  /** The picker's choice; when null, `key` is resolved against a fresh listing. */
  entry: CatalogEntry | null;
  key: string;
  known: KnownFacts | undefined;
  viaPicker: boolean;
}

export function createActionLaunch(deps: ActionLaunchDeps) {
  const picker: ShallowRef<PickerState | null> = shallowRef(null);
  const trustAsk: ShallowRef<TrustAskState | null> = shallowRef(null);
  const editor: ShallowRef<EditorState | null> = shallowRef(null);

  let launching = false;
  let current: Promise<unknown> | null = null;
  let gen = 0;
  /** The open trust question: the listing it was read from and who waits for the answer. */
  let ask: { listing: RepoActionListing; waiter: ((ok: boolean) => void) | null; answering: boolean } | null = null;

  const catalogOf = (listing: RepoActionListing | null): CatalogEntry[] =>
    buildCatalog({ listing, personal: deps.personal(), trust: deps.trust, builtinText: (k) => tw(k) });

  function patchPicker(task: Task | null, p: Partial<PickerState>): void {
    const cur = picker.value;
    if (cur && (task === null || cur.task === task)) picker.value = { ...cur, ...p };
  }
  function closePicker(): void {
    gen++;
    picker.value = null;
  }
  function refreshPickerCatalog(): void {
    const cur = picker.value;
    if (cur && cur.catalog) picker.value = { ...cur, catalog: catalogOf(cur.listing) };
  }

  // ---- ActionRun ----

  const run: ActionRun = {
    disabledReason(taskPath) {
      return deps.task(taskPath)?.isMain ? tw("action.mainTask") : null;
    },
    async runByKey(taskPath, key, known) {
      const task = deps.task(taskPath);
      if (!task) return tw("action.resolveFailed", taskPath);
      if (task.isMain) return tw("action.mainTask");
      return launch({ task, entry: null, key, known, viaPicker: false });
    },
  };

  // ---- the launch ----

  async function launch(req: LaunchReq): Promise<string | null> {
    if (launching) return null;
    launching = true;
    if (req.viaPicker) patchPicker(req.task, { busy: true, refusal: null });
    const p = launchLocked(req).catch((e): string => tw("action.resolveFailed", message(e)));
    current = p;
    try {
      const sentence = await p;
      if (req.viaPicker && sentence) patchPicker(req.task, { refusal: sentence });
      return sentence;
    } finally {
      launching = false;
      current = null;
      if (req.viaPicker) patchPicker(req.task, { busy: false });
    }
  }

  /** Why an entry cannot start, or null. Not left to the picker's disabled button. */
  function notStartable(e: CatalogEntry): string | null {
    if (e.state === "error" && e.error) return actionErrorText(e.error, tw);
    if (e.source === "repository" && e.shadowedBy !== null) return tw("action.pickerShadowedRepo");
    if (e.source === "builtin" && e.shadowedBy !== null) {
      return tw(e.shadowedBy === "repository" ? "action.builtinReplacedRepo" : "action.builtinReplacedMine");
    }
    return null;
  }

  async function readListing(task: Task): Promise<{ listing: RepoActionListing | null; error: string | null }> {
    try {
      return { listing: await deps.list(task.path), error: null };
    } catch (e) {
      return { listing: null, error: message(e) };
    }
  }

  async function launchLocked(req: LaunchReq): Promise<string | null> {
    const { task, known } = req;
    let entry: CatalogEntry | null = req.entry;
    let listing: RepoActionListing | null = null;
    let catalog: CatalogEntry[];

    if (entry && entry.source !== "repository") {
      const refusal = notStartable(entry);
      if (refusal) return refusal;
      return finish(task, entry, known);
    }

    // A repository entry, or a key to resolve: read the repository again.
    if (entry) {
      const refusal = notStartable(entry);
      if (refusal) return refusal;
    }
    const read = await readListing(task);
    listing = read.listing;
    catalog = catalogOf(listing);
    if (req.viaPicker) patchPicker(task, { listing, catalog, listError: read.error });
    if (entry) {
      if (read.error !== null) return tw("action.listError", read.error);
      const wanted = entry.file;
      const fresh = catalog.find((c) => c.source === "repository" && c.file?.name === wanted?.name) ?? null;
      if (!fresh || !fresh.file || !wanted || fresh.file.hash !== wanted.hash) return tw("action.changedSinceListed");
      entry = fresh;
    } else {
      entry = entryForKey(catalog, req.key);
      if (!entry) return null;
    }
    const refusal = notStartable(entry);
    if (refusal) return refusal;

    if (entry.source === "repository" && entry.state !== "ready") {
      const ok = await askTrust(listing!, catalog, true);
      if (!ok) return null;
      // The same listing, trusted now: the text the user read is the text that runs.
      catalog = catalogOf(listing);
      const name = entry.file!.name;
      const hash = entry.file!.hash;
      const again = req.entry
        ? catalog.find((c) => c.source === "repository" && c.file?.name === name && c.file.hash === hash) ?? null
        : entryForKey(catalog, req.key);
      if (!again || notStartable(again) || (again.source === "repository" && again.state !== "ready")) return tw("action.untrusted");
      entry = again;
    }
    return finish(task, entry, known);
  }

  /** Variables, then the form or a direct start. The entry has passed the trust check. */
  async function finish(task: Task, entry: CatalogEntry, known: KnownFacts | undefined): Promise<string | null> {
    if (entry.source === "repository" && entry.state !== "ready") return tw("action.untrusted"); // defence in depth
    const r = await resolveInstruction(entry.instruction, task, deps.resolve, known);
    if (!r.ok) {
      return r.refusal === "failed" ? tw("action.resolveFailed", r.detail ?? "") : tw(RESOLVE_KEYS[r.refusal]);
    }
    const preset: ActionPreset = {
      prompt: r.text,
      agent: entry.agent,
      level: entry.level,
      maxTurns: entry.maxTurns,
      maxBudgetUsd: entry.maxBudgetUsd,
      source: entry.source,
      name: entry.name,
      fileName: entry.file?.name ?? null,
    };
    if (entry.source === "personal" && entry.startWithoutAsking && !r.thirdParty) {
      try {
        const agent = entry.agent ?? "claude";
        const info = await deps.agentInfo(agent);
        const form = formDefaults(deps.settings(), info, null, agent, preset);
        if (formRefusal(form, info) === null) {
          await deps.start(task, formRequest(form, null));
          closePicker();
          return null;
        }
      } catch {
        // Falls through to the form.
      }
    }
    deps.openForm(task, preset, r.thirdParty);
    closePicker();
    return null;
  }

  // ---- trust ----

  /** The shown entries: each with the text of its own file and hash in this listing. An entry with no such text is not shown. */
  function shownEntries(listing: RepoActionListing, catalog: readonly CatalogEntry[]): { entry: CatalogEntry; text: string }[] {
    const out: { entry: CatalogEntry; text: string }[] = [];
    for (const entry of untrustedEntries(catalog)) {
      if (entry.state === "error" || !entry.file) continue;
      const f = listing.files.find((x) => x.name === entry.file!.name && x.hash === entry.file!.hash);
      if (f && f.text !== null && f.hash !== null) out.push({ entry, text: f.text });
    }
    return out;
  }

  /** Opens the dialog and waits for the answer; false when cancelled or nothing can be shown. */
  function askTrust(listing: RepoActionListing, catalog: CatalogEntry[], wait: boolean): Promise<boolean> {
    const entries = shownEntries(listing, catalog);
    if (entries.length === 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      ask = { listing, waiter: wait ? resolve : null, answering: false };
      trustAsk.value = { entries, busy: false };
      if (!wait) resolve(false);
    });
  }

  function reviewTrust(): void {
    const p = picker.value;
    if (!p || !p.catalog || !p.listing || ask) return;
    void askTrust(p.listing, p.catalog, false);
  }

  function settleTrust(ok: boolean): void {
    const waiter = ask?.waiter ?? null;
    ask = null;
    trustAsk.value = null;
    waiter?.(ok);
  }

  async function answerTrust(ok: boolean, files?: readonly TrustedFile[]): Promise<void> {
    const open = ask;
    const shown = trustAsk.value;
    if (!open || !shown || open.answering) return;
    const inFlight = open.waiter ? current : null;
    if (!ok) {
      settleTrust(false);
      await inFlight;
      return;
    }
    open.answering = true;
    trustAsk.value = { ...shown, busy: true };
    // Exactly what was shown: a requested pair that does not match a shown entry is dropped.
    const shownPairs = shown.entries.map(({ entry }) => ({ key: entry.key, name: entry.file!.name, hash: entry.file!.hash }));
    const wanted = files ?? shownPairs;
    const pairs = shownPairs.filter((s) => wanted.some((w) => w.key === s.key && w.name === s.name && w.hash === s.hash));
    if (pairs.length === 0) {
      settleTrust(false);
      await inFlight;
      return;
    }
    deps.trust.trust(open.listing.repoRoot, pairs.map(({ name, hash }) => ({ name, hash })));
    const p = picker.value;
    if (p && p.listing === open.listing) refreshPickerCatalog();
    settleTrust(true);
    await inFlight;
  }

  // ---- picker ----

  async function openPicker(task: Task): Promise<void> {
    settleTrust(false);
    const mine = ++gen;
    picker.value = { task, catalog: null, listing: null, listError: null, refusal: null, busy: false };
    const read = await readListing(task);
    if (mine !== gen) return;
    picker.value = {
      task, catalog: catalogOf(read.listing), listing: read.listing, listError: read.error, refusal: null, busy: false,
    };
  }

  async function choose(entry: CatalogEntry): Promise<void> {
    const p = picker.value;
    if (!p || launching) return;
    await launch({ task: p.task, entry, key: entry.key, known: undefined, viaPicker: true });
  }

  function blank(): void {
    const p = picker.value;
    if (!p || launching) return;
    deps.openForm(p.task, null, false);
    closePicker();
  }

  function close(): void {
    settleTrust(false);
    closePicker();
  }

  // ---- personal Actions ----

  const othersOf = (id: string | null): PersonalRunAction[] => deps.personal().filter((a) => a.id !== id);

  function openEditor(personalId: string | null): void {
    const action = personalId === null ? null : deps.personal().find((a) => a.id === personalId) ?? null;
    if (personalId !== null && !action) return;
    editor.value = { action, others: othersOf(personalId), error: null };
  }

  function saveEditor(draft: PersonalDraft): void {
    const ed = editor.value;
    if (!ed) return;
    const id = ed.action?.id ?? null;
    try {
      savePersonalAction(draft, id);
    } catch (e) {
      const name = message(e);
      const key = SAVE_KEYS[name];
      editor.value = { ...ed, others: name === "nameTaken" || name === "tooMany" ? othersOf(id) : ed.others, error: key ? tw(key) : name };
      return;
    }
    editor.value = null;
    refreshPickerCatalog();
  }

  async function deleteAction(personalId: string): Promise<void> {
    const action = deps.personal().find((a) => a.id === personalId);
    if (!action) return;
    const ok = await deps.confirm({
      title: tw("action.deleteTitle"),
      message: tw("action.deleteMessage", action.name),
      confirmLabel: tw("action.delete"),
      danger: true,
    });
    if (!ok) return;
    deletePersonalAction(personalId);
    refreshPickerCatalog();
  }

  return { run, picker, trustAsk, editor, openPicker, choose, reviewTrust, answerTrust, openEditor, saveEditor, deleteAction, blank, close };
}
