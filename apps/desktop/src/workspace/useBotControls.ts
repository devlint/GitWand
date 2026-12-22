/**
 * useBotControls.ts: the Bots section of the Action picker and the dialog that
 * turns a Bot on (D3, D4).
 *
 * `load` lists the task's own `.gitwand/bots` and `.gitwand/actions` and joins
 * them (`buildBots`, keyed on the root the listing returned, R23). `askEnable`
 * reads both folders again and pins what the dialog shows: the Bot file's hash
 * and the Action's id (`file:<name>:<hash>` / `builtin:<key>`, from the catalog,
 * R21). `answerEnable` reads them a third time and refuses when either moved;
 * only then does it trust exactly the shown hashes (the Bot under
 * `bots/<file>`, a repository Action under its file name) and write the enable
 * record. A Bot is therefore never on with a file nobody saw.
 *
 * Loaded by lazy workspace code only: never import it from the main chunk.
 */
import { shallowRef, type ShallowRef } from "vue";
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RepoActionListing, runActionsList, runBotsList } from "../utils/backend-actions";
import type { RunLevel } from "../utils/backend-runs";
import { tw } from "../utils/workspaceStrings";
import type { ActionTrust } from "./actionTrust";
import { botTrustName, buildBots, type BotEntry } from "./botCatalog";
import type { BotStore } from "./botStore";
import type { Task } from "./useTasks";

/** What `BotList.vue` draws. */
export interface BotListProps {
  /** null: still loading (or the listing failed: see `error`). */
  entries: BotEntry[] | null;
  error: string | null;
  truncated: boolean;
  busy: boolean;
  /** The files with an enable record, whatever their state: each can be turned off. */
  enabled: readonly string[];
}

export interface BotListState extends BotListProps {
  task: Task;
  repoRoot: string | null;
}

export interface EnableAsk {
  entry: BotEntry;
  botText: string;
  actionText: string;
  actionLabel: string;
  suggested: RunLevel | null;
  current: RunLevel | null;
  busy: boolean;
  error: string | null;
}

export interface BotControlsDeps {
  list: typeof runBotsList;
  listActions: typeof runActionsList;
  trust: ActionTrust;
  store: BotStore;
  builtinText(key: WorkspaceKey): string;
  /** A Bot was turned on: the engine reads it within BOT_FIRST_TICK_MS. */
  onEnabled(): void;
}

interface Listings {
  bots: RepoActionListing;
  actions: RepoActionListing;
}

/** What the dialog showed: the answer must find exactly this again. */
interface Shown {
  file: string;
  botHash: string;
  actionId: string;
  /** A repository Action's file, to trust with the Bot; null for a built-in. */
  actionFile: { name: string; hash: string } | null;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const CAN_ENABLE: ReadonlySet<BotEntry["state"]> = new Set(["off", "changed", "on"]);

export function createBotControls(deps: BotControlsDeps) {
  const state: ShallowRef<BotListState | null> = shallowRef(null);
  const enableAsk: ShallowRef<EnableAsk | null> = shallowRef(null);
  /** Bumped by load and close: an answer for an older list lands nowhere. */
  let gen = 0;
  let listings: Listings | null = null;
  let shown: Shown | null = null;

  function entriesOf(l: Listings): BotEntry[] {
    return buildBots({
      repoRoot: l.bots.repoRoot, bots: l.bots, actions: l.actions,
      trust: deps.trust, store: deps.store, builtinText: deps.builtinText,
    });
  }
  function enabledOf(repoRoot: string): string[] {
    return [...deps.store.enabledIn(repoRoot).keys()].sort();
  }
  function patch(p: Partial<BotListState>): void {
    if (state.value) state.value = { ...state.value, ...p };
  }
  /** Shows these listings in the list. */
  function show(l: Listings): BotEntry[] {
    listings = l;
    const entries = entriesOf(l);
    patch({ repoRoot: l.bots.repoRoot, entries, error: null, truncated: l.bots.truncated, enabled: enabledOf(l.bots.repoRoot) });
    return entries;
  }

  async function read(task: Task): Promise<Listings> {
    const [bots, actions] = await Promise.all([deps.list(task.path), deps.listActions(task.path)]);
    return { bots, actions };
  }

  async function load(task: Task): Promise<void> {
    const g = ++gen;
    listings = null;
    shown = null;
    enableAsk.value = null;
    state.value = { task, repoRoot: null, entries: null, error: null, truncated: false, busy: false, enabled: [] };
    try {
      const l = await read(task);
      if (g === gen) show(l);
    } catch (e) {
      if (g === gen) patch({ entries: null, error: message(e) });
    }
  }

  async function askEnable(file: string): Promise<void> {
    const cur = state.value;
    if (!cur || cur.busy || enableAsk.value) return;
    const g = gen;
    patch({ busy: true });
    let entries: BotEntry[];
    try {
      const l = await read(cur.task);
      if (g !== gen) return;
      entries = show(l);
    } catch (e) {
      if (g === gen) patch({ error: message(e) });
      return;
    } finally {
      if (g === gen) patch({ busy: false });
    }
    const entry = entries.find((e) => e.file === file);
    // error, unsupported, unknownAction: the list says why; there is nothing to turn on.
    if (!entry || !CAN_ENABLE.has(entry.state) || !entry.action || !entry.actionId || entry.hash === null || entry.text === null) return;
    const action = entry.action;
    let actionText: string;
    let actionLabel: string;
    let actionFile: Shown["actionFile"] = null;
    if (action.source === "repository" && action.file) {
      const raw = listings!.actions.files.find((f) => f.name === action.file!.name && f.hash === action.file!.hash)?.text ?? null;
      if (raw === null) return;
      actionText = raw;
      actionLabel = tw("bot.enableActionRepo", action.file.name);
      actionFile = { ...action.file };
    } else {
      actionText = action.instruction;
      actionLabel = tw("bot.enableActionBuiltin", action.name);
    }
    shown = { file, botHash: entry.hash, actionId: entry.actionId, actionFile };
    enableAsk.value = {
      entry, botText: entry.text, actionText, actionLabel,
      suggested: action.level,
      current: deps.store.enabled(listings!.bots.repoRoot, file)?.level ?? null,
      busy: false, error: null,
    };
  }

  function patchAsk(p: Partial<EnableAsk>): void {
    if (enableAsk.value) enableAsk.value = { ...enableAsk.value, ...p };
  }

  async function answerEnable(level: RunLevel | null): Promise<void> {
    const ask = enableAsk.value;
    const cur = state.value;
    if (!ask) return;
    if (level === null || !cur || !shown) {
      // A cancel wins over an answer in flight: clearing `shown` makes it drop at its check,
      // before it trusts or stores anything.
      enableAsk.value = null;
      shown = null;
      patch({ busy: false });
      return;
    }
    if (ask.busy) return;
    const pinned = shown;
    const g = gen;
    patchAsk({ busy: true, error: null });
    patch({ busy: true });
    let l: Listings;
    try {
      l = await read(cur.task);
    } catch (e) {
      // Cancelled (and perhaps asked again) meanwhile: the busy flags belong to the newer answer.
      if (g !== gen || shown !== pinned) return;
      patch({ busy: false });
      patchAsk({ busy: false, error: tw("bot.listError", message(e)) });
      return;
    }
    // Closed or reloaded meanwhile: the answer is for a dialog that is gone.
    if (g !== gen || shown !== pinned) return;
    const entries = show(l);
    patch({ busy: false });
    const fresh = entries.find((e) => e.file === pinned.file);
    const same =
      fresh !== undefined &&
      CAN_ENABLE.has(fresh.state) &&
      fresh.on === "ci-failed" &&
      fresh.hash === pinned.botHash &&
      fresh.actionId === pinned.actionId;
    if (!same) {
      patchAsk({ busy: false, error: tw("bot.changedSinceShown") });
      return;
    }
    const repoRoot = l.bots.repoRoot;
    const files = [{ name: botTrustName(pinned.file), hash: pinned.botHash }];
    if (pinned.actionFile) files.push({ name: pinned.actionFile.name, hash: pinned.actionFile.hash });
    deps.trust.trust(repoRoot, files);
    deps.store.enable(repoRoot, pinned.file, {
      level, botHash: pinned.botHash, actionId: pinned.actionId, trigger: "ci-failed", name: fresh.name,
    });
    enableAsk.value = null;
    shown = null;
    show(l);
    deps.onEnabled();
  }

  /** Removes the enable record. The engine reads the store at every pass: nothing to kick. */
  function disable(file: string): void {
    const cur = state.value;
    if (!cur || cur.busy || !cur.repoRoot || !listings) return;
    deps.store.disable(cur.repoRoot, file);
    show(listings);
  }

  function close(): void {
    gen++;
    listings = null;
    shown = null;
    enableAsk.value = null;
    state.value = null;
  }

  return { state, enableAsk, load, askEnable, answerEnable, disable, close };
}

export type BotControls = ReturnType<typeof createBotControls>;
