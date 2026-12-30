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
import { shallowRef, type ShallowRef } from "vue";
import type { PersonalRunAction } from "../composables/useSettings";
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RepoActionListing, runActionsList } from "../utils/backend-actions";
import type { runAgentInfo } from "../utils/backend-runs";
import { tw } from "../utils/workspaceStrings";
import {
  actionErrorText, buildCatalog, entryForKey, untrustedEntries, type CatalogEntry,
} from "./actionCatalog";
import { markInvisible } from "./actionFile";
import { resolveInstruction, type KnownFacts, type ResolveDeps, type Resolved, type ResolveRefusal } from "./actionResolve";
import type { ActionRun } from "./actionRun";
import type { ActionTrust } from "./actionTrust";
import { deletePersonalAction, savePersonalAction, type PersonalDraft } from "./personalActions";
import type { RunOrigin } from "./runRecords";
import { PROMPT_MAX_BYTES, directForm, formRequest, presetAgent, promptBytes, type ActionPreset, type RunStartRequest } from "./runLaunch";
import type { ConfirmOptions } from "./useConfirmDialog";
import type { Task } from "./useTasks";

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
  /** Increases with every question: the dialog is keyed by it, and an answer carries it back. */
  id: number;
  entries: { entry: CatalogEntry; text: string }[];
  busy: boolean;
}
export interface EditorState {
  action: PersonalRunAction | null;
  /** The saved Actions other than the edited one, read when the editor opens and after a refused save. */
  others: PersonalRunAction[];
  /** The sentence of the last refused save, null otherwise. */
  error: string | null;
  /** How many saves were refused: the dialog watches it, so the same refusal twice still frees Save. */
  refusals: number;
}

const RESOLVE_KEYS: Record<Exclude<ResolveRefusal, "failed">, WorkspaceKey> = {
  needsBranch: "action.needsBranch",
  needsTarget: "action.needsTarget",
  needsChanges: "action.needsChanges",
  needsGithub: "action.needsGithub",
  needsPr: "action.needsPr",
  needsFailingChecks: "action.needsFailingChecks",
  needsComments: "action.needsComments",
  needsConflicts: "action.needsConflicts",
  tooLong: "action.tooLong",
};
/** The sentence of a refused resolve. */
export function resolveRefusalText(r: Extract<Resolved, { ok: false }>): string {
  return r.refusal === "failed" ? tw("action.resolveFailed", r.detail ?? "") : tw(RESOLVE_KEYS[r.refusal]);
}

/**
 * The preset an Action starts with, from its expanded instruction: what the form shows and a direct start sends.
 * null: too long to send once marked.
 */
export function actionPreset(entry: CatalogEntry, text: string): ActionPreset | null {
  // Both paths send these bytes: the form marks the same way (idempotently), and a direct start sends them as they are.
  const prompt = markInvisible(text);
  // Marking grows the text (one character becomes up to 12 bytes): Rust's limit is checked on what is sent.
  if (promptBytes(prompt) > PROMPT_MAX_BYTES) return null;
  return {
    key: entry.key,
    prompt,
    agent: entry.agent,
    level: entry.level,
    maxTurns: entry.maxTurns,
    maxBudgetUsd: entry.maxBudgetUsd,
    source: entry.source,
    name: entry.name,
    fileName: entry.file?.name ?? null,
  };
}

const SAVE_KEYS: Record<string, WorkspaceKey> = {
  badName: "action.badName",
  reservedName: "action.reservedName",
  nameTaken: "action.nameTaken",
  badInstruction: "action.badInstruction",
  badTurns: "action.badTurns",
  badBudget: "action.badBudget",
  tooMany: "action.tooMany",
};

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface LaunchReq {
  task: Task;
  /** The picker's choice; when null, `key` is resolved against a fresh listing. */
  entry: CatalogEntry | null;
  key: string;
  known: KnownFacts | undefined;
  viaPicker: boolean;
  /** Personal Actions left out of the catalog (a Bot's resolution, R14). */
  withoutPersonal: boolean;
  /** `gen` when the launch began: a picker launch is stale once the picker was closed or reopened. */
  gen0?: number;
}

/** What a run started from this Action records. */
function actionOrigin(e: CatalogEntry): RunOrigin {
  return { kind: "action", key: e.key, source: e.source, name: e.name };
}

export function createActionLaunch(deps: ActionLaunchDeps) {
  const picker: ShallowRef<PickerState | null> = shallowRef(null);
  const trustAsk: ShallowRef<TrustAskState | null> = shallowRef(null);
  const editor: ShallowRef<EditorState | null> = shallowRef(null);

  let launching = false;
  let current: Promise<unknown> | null = null;
  let gen = 0;
  /** The open trust question: the listing it was read from and who waits for the answer. */
  let questionId = 0;
  let ask: { listing: RepoActionListing; waiter: ((ok: boolean) => void) | null; answering: boolean } | null = null;

  const catalogOf = (listing: RepoActionListing | null, withoutPersonal = false): CatalogEntry[] =>
    buildCatalog({ listing, personal: withoutPersonal ? [] : deps.personal(), trust: deps.trust, builtinText: (k) => tw(k) });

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
      const task = deps.task(taskPath);
      return task?.isMain ? tw("action.mainTask") : (task?.error ?? null);
    },
    async runByKey(taskPath, key, known, options) {
      const task = deps.task(taskPath);
      if (!task) return tw("action.noTask");
      if (task.isMain) return tw("action.mainTask");
      // Its repository is not available.
      if (task.error !== null) return task.error;
      return launch({ task, entry: null, key, known, viaPicker: false, withoutPersonal: options?.withoutPersonal === true });
    },
  };

  // ---- the launch ----

  async function launch(req: LaunchReq): Promise<string | null> {
    if (launching) return null;
    launching = true;
    req = { ...req, gen0: gen };
    if (req.viaPicker) patchPicker(req.task, { busy: true, refusal: null });
    const p = launchLocked(req).catch((e): string => tw("action.resolveFailed", message(e)));
    current = p;
    try {
      const sentence = await p;
      if (sentence && !stale(req)) patchPicker(req.task, { refusal: sentence });
      return sentence;
    } finally {
      launching = false;
      current = null;
      if (!stale(req) && req.viaPicker) patchPicker(req.task, { busy: false });
    }
  }

  /** A picker launch whose picker was closed or reopened since: it opens no form and starts nothing. */
  function stale(req: LaunchReq): boolean {
    return req.viaPicker && gen !== req.gen0;
  }

  /** Why an entry cannot start, or null. Not left to the picker's disabled button. */
  function notStartable(e: CatalogEntry): string | null {
    // An agent this version does not know: never run as another one.
    if (e.unknownAgent !== null) return tw("run.notInstalled", e.unknownAgent.slice(0, 40));
    if (e.state === "error" && e.error) return actionErrorText(e.error, tw);
    if (e.source === "repository" && e.shadowedBy !== null) return tw("action.pickerShadowedRepo");
    if (e.source === "builtin" && e.shadowedBy !== null) {
      return tw(e.shadowedBy === "repository" ? "action.refuseReplacedRepo" : "action.refuseReplacedMine");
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
    const { task } = req;
    let entry: CatalogEntry | null = req.entry;
    let listing: RepoActionListing | null = null;
    let catalog: CatalogEntry[];

    if (entry && entry.source !== "repository") {
      const refusal = notStartable(entry);
      if (refusal) return refusal;
      return finish(req, entry);
    }

    // A repository entry, or a key to resolve: read the repository again.
    if (entry) {
      const refusal = notStartable(entry);
      if (refusal) return refusal;
    }
    const read = await readListing(task);
    listing = read.listing;
    catalog = catalogOf(listing, req.withoutPersonal);
    if (stale(req)) return null;
    if (req.viaPicker) patchPicker(task, { listing, catalog, listError: read.error });
    if (entry) {
      if (read.error !== null) return tw("action.listError", read.error);
      const wanted = entry.file;
      const fresh = catalog.find((c) => c.source === "repository" && c.file?.name === wanted?.name) ?? null;
      if (!fresh || !fresh.file || !wanted || fresh.file.hash !== wanted.hash) return tw("action.changedSinceListed");
      entry = fresh;
    } else {
      entry = entryForKey(catalog, req.key);
      if (!entry) return tw("action.noSuchKey", Array.from(req.key).slice(0, 64).join(""));
    }
    const refusal = notStartable(entry);
    if (refusal) return refusal;

    if (entry.source === "repository" && entry.state !== "ready") {
      const asked = await askTrust(listing!, catalog, true);
      if (asked === "nothing") return tw("action.changedSinceListed");
      if (asked === "cancel" || stale(req)) return null;
      // The same listing, trusted now: the text the user read is the text that runs.
      catalog = catalogOf(listing, req.withoutPersonal);
      const name = entry.file!.name;
      const hash = entry.file!.hash;
      const again = req.entry
        ? catalog.find((c) => c.source === "repository" && c.file?.name === name && c.file.hash === hash) ?? null
        : entryForKey(catalog, req.key);
      if (!again || notStartable(again) || (again.source === "repository" && again.state !== "ready")) return tw("action.refuseNotTrusted");
      entry = again;
    }
    return finish(req, entry);
  }

  /** Variables, then the form or a direct start. The entry has passed the trust check. */
  async function finish(req: LaunchReq, entry: CatalogEntry): Promise<string | null> {
    const { task, known } = req;
    // Defence in depth: `notStartable` already refused this; `presetAgent` below must never run another agent.
    if (entry.unknownAgent !== null) return tw("run.notInstalled", entry.unknownAgent.slice(0, 40));
    if (entry.source === "repository" && entry.state !== "ready") return tw("action.refuseNotTrusted"); // defence in depth
    const r = await resolveInstruction(entry.instruction, task, deps.resolve, known);
    if (stale(req)) return null;
    if (!r.ok) return resolveRefusalText(r);
    const preset = actionPreset(entry, r.text);
    if (!preset) return tw("action.promptTooLong");
    // Ruling L13: only the picker starts directly; a contextual button always shows the form.
    if (req.viaPicker && entry.source === "personal" && entry.startWithoutAsking && !r.thirdParty) {
      try {
        const info = await deps.agentInfo(presetAgent(preset));
        if (stale(req)) return null;
        const { form, refusal } = directForm(deps.settings(), info, preset);
        if (refusal === null) {
          await deps.start(task, { ...formRequest(form, null), origin: actionOrigin(entry) });
          // The run started as chosen; a picker the user reopened meanwhile stays.
          if (!stale(req)) closePicker();
          return null;
        }
      } catch {
        // Falls through to the form.
      }
    }
    if (stale(req)) return null;
    deps.openForm(task, preset, r.thirdParty);
    // A contextual button never touches a picker the user may have open.
    if (req.viaPicker) closePicker();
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
  function askTrust(listing: RepoActionListing, catalog: CatalogEntry[], wait: boolean): Promise<"trusted" | "cancel" | "nothing"> {
    const entries = shownEntries(listing, catalog);
    if (entries.length === 0) return Promise.resolve("nothing");
    // One question at a time: an open one is cancelled. The new `id` makes the dialog mount again
    // (the caller keys it by `id`) and makes an answer meant for the old question ignored.
    settleTrust(false);
    return new Promise((resolve) => {
      ask = { listing, waiter: wait ? (ok) => resolve(ok ? "trusted" : "cancel") : null, answering: false };
      trustAsk.value = { id: ++questionId, entries, busy: false };
      if (!wait) resolve("cancel");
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

  /** `files` are the pairs the dialog emitted: required to trust, so only what was shown is trusted. */
  function answerTrust(ok: false, id: number, files?: readonly TrustedFile[]): Promise<void>;
  function answerTrust(ok: true, id: number, files: readonly TrustedFile[]): Promise<void>;
  async function answerTrust(ok: boolean, id: number, files: readonly TrustedFile[] = []): Promise<void> {
    const open = ask;
    const shown = trustAsk.value;
    // An answer for another question (a dialog the user had open before a new one) is not an answer.
    if (!open || !shown || open.answering || shown.id !== id) return;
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
    const wanted = files;
    const pairs = shownPairs.filter((s) => wanted.some((w) => w.key === s.key && w.name === s.name && w.hash === s.hash));
    if (pairs.length === 0) {
      settleTrust(false);
      await inFlight;
      return;
    }
    deps.trust.trust(open.listing.repoRoot, pairs.map(({ name, hash }) => ({ name, hash })));
    const p = picker.value;
    if (p && p.listing?.repoRoot === open.listing.repoRoot) refreshPickerCatalog();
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
    await launch({ task: p.task, entry, key: entry.key, known: undefined, viaPicker: true, withoutPersonal: false });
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
    editor.value = { action, others: othersOf(personalId), error: null, refusals: 0 };
  }

  function saveEditor(draft: PersonalDraft): void {
    const ed = editor.value;
    if (!ed) return;
    const id = ed.action?.id ?? null;
    try {
      savePersonalAction(draft, id);
    } catch (e) {
      const name = message(e);
      const key = hasOwn(SAVE_KEYS, name) ? SAVE_KEYS[name] : undefined;
      editor.value = { ...ed, others: name === "nameTaken" || name === "tooMany" ? othersOf(id) : ed.others, error: tw(key ?? "action.saveFailed"), refusals: ed.refusals + 1 };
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

  /** Another launch is running: a `runByKey` now would be ignored (it returns null). */
  const isLaunching = (): boolean => launching;

  return { run, picker, trustAsk, editor, openPicker, choose, reviewTrust, answerTrust, openEditor, saveEditor, deleteAction, blank, close, isLaunching };
}
