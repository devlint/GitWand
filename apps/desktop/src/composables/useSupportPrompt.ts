/**
 * useSupportPrompt — the "buy me a coffee" invitation.
 *
 * Shown once, right after a merge GitWand helped complete, when the user has
 * had GitWand for MIN_DAYS and the engine has resolved MIN_RESOLVED conflicts
 * for them. "Maybe later" snoozes it SNOOZE_DAYS; a second "later", a click on
 * either support link, or turning the setting off ends it for good.
 *
 * 100 % local: the state lives in localStorage, the numbers come from
 * useTierStats (also local). Nothing is sent anywhere.
 */
import { ref, computed, readonly } from "vue";
import { useTierStats } from "./useTierStats";
import { useSettings } from "./useSettings";
import { openExternalUrl } from "../utils/backend";

export const SUPPORT_URL = "https://buymeacoffee.com/devlint";
export const GITHUB_URL = "https://github.com/devlint/GitWand";

export const MIN_DAYS = 14;
export const MIN_RESOLVED = 10;
export const SNOOZE_DAYS = 90;
/** A "later" past this count ends the invitation. */
export const MAX_LATERS = 2;

const STORAGE_KEY = "gitwand-support-prompt";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SupportPromptState {
  /** First launch with this feature, ISO. Null until recorded. */
  firstSeenAt: string | null;
  /** No invitation before this date (ISO). */
  snoozedUntil: string | null;
  /** How many times "Maybe later" was chosen. */
  laters: number;
  /** Ended for good: supported, or declined MAX_LATERS times. */
  done: boolean;
}

export interface SupportInputs {
  /** Conflicts the engine resolved without the model (local tier stats). */
  resolved: number;
  /** When the tier stats started counting, ISO or null. */
  statsSince: string | null;
  /** The `supportPrompt` setting. */
  enabled: boolean;
  now: Date;
}

function emptyState(): SupportPromptState {
  return { firstSeenAt: null, snoozedUntil: null, laters: 0, done: false };
}

function time(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * The earliest evidence of use: the first launch recorded here, or, for
 * someone who used GitWand before this feature existed, the first conflict
 * the tier stats counted.
 */
export function usedSince(state: SupportPromptState, statsSince: string | null): number | null {
  const times = [time(state.firstSeenAt), time(statsSince)].filter((t): t is number => t !== null);
  return times.length ? Math.min(...times) : null;
}

/** Pure decision: may the invitation be shown now? */
export function shouldOfferSupport(state: SupportPromptState, input: SupportInputs): boolean {
  if (!input.enabled || state.done || state.laters >= MAX_LATERS) return false;
  if (input.resolved < MIN_RESOLVED) return false;
  const since = usedSince(state, input.statsSince);
  if (since === null || input.now.getTime() - since < MIN_DAYS * DAY_MS) return false;
  const snoozed = time(state.snoozedUntil);
  if (snoozed !== null && input.now.getTime() < snoozed) return false;
  return true;
}

/** State after "Maybe later". */
export function afterLater(state: SupportPromptState, now: Date): SupportPromptState {
  const laters = state.laters + 1;
  return {
    ...state,
    laters,
    snoozedUntil: new Date(now.getTime() + SNOOZE_DAYS * DAY_MS).toISOString(),
    done: state.done || laters >= MAX_LATERS,
  };
}

function load(): SupportPromptState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyState();
    const p = JSON.parse(raw);
    if (typeof p !== "object" || p === null) return emptyState();
    return {
      firstSeenAt: typeof p.firstSeenAt === "string" ? p.firstSeenAt : null,
      snoozedUntil: typeof p.snoozedUntil === "string" ? p.snoozedUntil : null,
      laters: typeof p.laters === "number" && p.laters >= 0 ? p.laters : 0,
      done: p.done === true,
    };
  } catch {
    return emptyState();
  }
}

function save(s: SupportPromptState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // localStorage unavailable: the state lives for this session only.
  }
}

// ─── Module state (singleton) ─────────────────────────────────────
let state = load();
const visible = ref(false);

function setState(next: SupportPromptState): void {
  state = next;
  save(next);
}

/** Records the first launch. Called once at startup; idempotent. */
function recordFirstSeen(now: Date = new Date()): void {
  if (state.firstSeenAt === null) setState({ ...state, firstSeenAt: now.toISOString() });
}

const { tierStats } = useTierStats();
const resolvedCount = computed(() => {
  const t = tierStats.value.tiers.byTier;
  return t.trivial + t.advancedDeterministic;
});
const statsSince = computed(() => tierStats.value.since);

/** After a merge GitWand helped complete: show the invitation if it is due. */
function offerAfterMerge(now: Date = new Date()): void {
  const enabled = useSettings().settings.value.supportPrompt !== false;
  if (shouldOfferSupport(state, { resolved: resolvedCount.value, statsSince: statsSince.value, enabled, now })) {
    visible.value = true;
  }
}

function later(now: Date = new Date()): void {
  visible.value = false;
  setState(afterLater(state, now));
}

/** A support link was followed: thank-you received, never ask again. */
function openSupport(which: "coffee" | "github"): void {
  visible.value = false;
  setState({ ...state, done: true });
  void openExternalUrl(which === "coffee" ? SUPPORT_URL : GITHUB_URL).catch(() => {});
}

export function useSupportPrompt() {
  return {
    visible: readonly(visible),
    resolvedCount,
    statsSince,
    recordFirstSeen,
    offerAfterMerge,
    later,
    openSupport,
  };
}

/** Test-only: reload the module state from storage (simulates a restart). */
export function __resetSupportPromptForTests(): void {
  state = load();
  visible.value = false;
}
