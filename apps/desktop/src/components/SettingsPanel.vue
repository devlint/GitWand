<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from "vue";
import { clampHistoryBudget, DEFAULT_ENTROPY_THRESHOLD } from "@gitwand/core";
import { mergeLlmFallbackForSave } from "../utils/llmFallbackRc";
import { isTyped, useTypedDraft } from "../utils/unsavedWork";
import { useI18n } from "../composables/useI18n";
import type { LocaleKey } from "../locales/en";
import { useTierStats } from "../composables/useTierStats";
import { useSupportPrompt } from "../composables/useSupportPrompt";
import { useTheme } from "../composables/useTheme";
import { useWorkspacePreviewRow } from "../composables/useWorkspacePreviewRow";
import { useClaudeHooksRow } from "../composables/useClaudeHooksRow";
import { tw } from "../utils/workspaceStrings";
import BaseModal from "./BaseModal.vue";
import OpenedReposSection from "./OpenedReposSection.vue";
import HooksPanel from "./HooksPanel.vue";
import AutomationsPanel from "./AutomationsPanel.vue";
import SettingsAccountsTab from "./SettingsAccountsTab.vue";
import SettingsMcpTab from "./SettingsMcpTab.vue";
import {
  localeLabels,
  supportedLocales,
  type SupportedLocale,
} from "../locales";
import {
  detectClaudeCli,
  claudeCliLogin,
  type ClaudeCliInfo,
  detectCodexCli,
  type CodexCliInfo,
  detectOpencodeCli,
  type OpencodeCliInfo,
  detectCopilotCli,
  type CopilotCliInfo,
  detectAntigravityCli,
  type AntigravityCliInfo,
  readGitwandrc,
  writeGitwandrc,
  checkForUpdates,
  fetchBetaUpdate,
  type UpdateInfo,
} from "../utils/backend";

const { t, locale, isAuto, setLocale } = useI18n();

// ─── Statistiques tier locales (onglet Git) ──────────────────────
const { tierStats, reset: resetTierStats } = useTierStats();
const { openSupport } = useSupportPrompt();
const tierRecoverablePct = computed(() =>
  Math.round(tierStats.value.tiers.recoverableBeforeModel * 100),
);
const tierSinceLabel = computed(() => {
  const iso = tierStats.value.since;
  if (!iso) return "";
  try { return new Date(iso).toLocaleDateString(); } catch { return iso; }
});

const { theme, setTheme } = useTheme();

const appVersion = __APP_VERSION__;

// ─── Update check ────────────────────────────────────────
type UpdateCheckStatus = "idle" | "checking" | "upToDate";
const updateCheckStatus = ref<UpdateCheckStatus>("idle");
let _upToDateTimer: ReturnType<typeof setTimeout> | null = null;

async function runUpdateCheck() {
  if (updateCheckStatus.value === "checking") return;
  updateCheckStatus.value = "checking";
  try {
    const channel = settings.value.updateChannel ?? "stable";
    const info = channel === "beta"
      ? await fetchBetaUpdate(appVersion)
      : await checkForUpdates();
    if (info) {
      updateCheckStatus.value = "idle";
      emit("openUpdateModal", info);
    } else {
      updateCheckStatus.value = "upToDate";
      if (_upToDateTimer) clearTimeout(_upToDateTimer);
      _upToDateTimer = setTimeout(() => { updateCheckStatus.value = "idle"; }, 4000);
    }
  } catch {
    updateCheckStatus.value = "idle";
  }
}

export type PullMode = "merge" | "rebase";
export type SwitchBehavior = "stash" | "ask" | "refuse";
export type PullDirtyBehavior = "ask" | "refuse" | "autostash";
export type NotificationLevel = "all" | "reviews" | "ci" | "none";
// Single source of truth for the provider union — re-export so other files
// importing from SettingsPanel don't break, but the canonical declaration
// lives in `useAIProvider`.
import {
  type AIProvider,
  type AIModelOption,
  CLI_AGENT_PROVIDERS,
  DEFAULT_CLAUDE_API_MODEL,
  fallbackModelsForProvider,
  isFetchableEndpoint,
  isStaleEffort,
  listModelsForProvider,
  probeOllama,
  providerEfforts,
  openAICompatUsable,
} from "../composables/useAIProvider";
import { useLogs, type LogEntry } from "../composables/useLogs";
import { useIdentity } from "../composables/useIdentity";
import type { SettingsSectionTarget } from "../composables/branchPickerBridge";
import { useCommitTemplates } from "../composables/useCommitTemplates";
import {
  AI_TEMPLATE_KINDS,
  builtinTemplates,
  userTemplates,
  addTemplate as addAiTemplate,
  updateTemplate as updateAiTemplate,
  removeTemplate as removeAiTemplate,
  requestedAiTemplateKind,
  type AiTemplate,
  type AiTemplateKind,
} from "../composables/useAiTemplates";
import { DEFAULT_TEMPLATE_ID } from "../composables/aiTemplateDefaults";
import type { IdentityProfile, CommitTemplate, AiPromptPreset, DockEntryId, ReleaseNoteTemplate, PersonalRunAction } from "../composables/useSettings";
import {
  DEFAULT_DOCK_ORDER,
  normalizeDockOrder,
  refreshSettings as refreshSharedSettings,
  settingsRevision,
} from "../composables/useSettings";
import { openExternalUrl, telemetryGetState, telemetrySetEnabled, softwareRenderingGetState, softwareRenderingSetEnabled } from "../utils/backend";
import { useAiApiKey, useAiApiKeyDraft, stripAiApiKey, toPersistedSettings, normalizeEndpointSetting } from "../composables/useAiApiKey";
import { useAllowedAiEndpoints } from "../composables/useAllowedAiEndpoints";
export type { AIProvider };

// Re-export for back-compat — earlier callers imported this shape from
// SettingsPanel. The canonical definition lives in `useLogs.ts`.
export type ErrorLogEntry = LogEntry;

const props = defineProps<{
  /** Accumulated error log passed down from App.vue */
  errorLog?: LogEntry[];
  /** Open directly on this tab (e.g. "logs" when clicking the error badge) */
  initialTab?: "general" | "dock" | "dashboard" | "git" | "editor" | "terminal" | "ai" | "automations" | "logs" | "hooks" | "accounts" | "mcp" | "aiTemplates";
  /** Scroll to this section of the initial tab once open (e.g. "identities") */
  initialSection?: SettingsSectionTarget;
  /** Current repo path (for Hooks tab) */
  cwd?: string;
}>();

const emit = defineEmits<{
  close: [];
  "update:commitSignature": [enabled: boolean];
  "update:diffMode": [mode: DiffMode];
  "update:pullMode": [mode: PullMode];
  "update:fontSize": [size: number];
  "update:tabSize": [size: number];
  clearLogs: [];
  openUpdateModal: [info: UpdateInfo];
}>();

// ─── Settings state (persisted in localStorage) ────────
const SETTINGS_KEY = "gitwand-settings";

import type { DiffMode } from "../utils/diffMode";
import type { BlameAlgorithm } from "../utils/backend";

interface Settings {
  editor: string;
  gitPath: string;
  defaultBranch: string;
  commitSignature: boolean;
  commitMessageLang: string; // locale code; "" (older saves) = English
  releaseNotesLang: string; // locale code; "" (older saves) = English
  prDescriptionLang: string; // locale code; "" (older saves) = English
  diffMode: DiffMode;
  pullMode: PullMode;
  switchBehavior: SwitchBehavior;
  pullDirtyBehavior: PullDirtyBehavior;
  fontSize: number;
  tabSize: number;
  notifications: boolean;
  notificationLevel: NotificationLevel;
  notificationsByPeople: boolean;
  blameAlgorithm: BlameAlgorithm;
  // Auto-update channel (v2.0)
  updateChannel: "stable" | "beta";
  // AI settings
  aiEnabled: boolean;
  aiProvider: AIProvider;
  aiApiEndpoint: string;
  aiModel: string;
  // Per-provider model selection for CLI agents (v2.17)
  aiModelByProvider: Partial<Record<AIProvider, string>>;
  // Per-provider reasoning effort (low … max)
  aiEffortByProvider: Partial<Record<AIProvider, string>>;
  aiOllamaUrl: string;
  aiOllamaModel: string;
  // v3.11.1 — send commit history for the conflicting lines with AI prompts.
  aiHistoryEnabled: boolean;
  aiHistoryBudgetTokens: number;
  // Review AI (E3, v3.6.0) — opt-in pre-review pass + PR summary settings.
  reviewAiPreReview: boolean;
  reviewAiConfidenceThreshold: number;
  reviewAiMaxFindings: number;
  reviewAiSummary: boolean;
  // Today view — last active surface persisted between openings (v2.9 / Phase 2)
  // Only "inbox" and "team" are live surfaces after Phase 2.
  launchpadActiveTab: "inbox" | "wip" | "prs" | "issues" | "team";
  // Today view — Team tab enable/disable (v2.9). Hides tab + skips fetch.
  launchpadTeamTabEnabled: boolean;
  // Dashboard layout
  dashboardReadmeFirst: boolean;
  dashboardHideContributors: boolean;
  dashboardHideActivity: boolean;
  dashboardHideReadme: boolean;
  // Dock & startup view (v3)
  startupView: "default" | "launchpad" | "dashboard" | "prs" | "graph" | "changes";
  dockHideLaunchpad: boolean;
  dockHideDashboard: boolean;
  dockHidePrs: boolean;
  dockHideTerminal: boolean;
  dockHideFiles: boolean;
  dockIconsOnly: boolean;
  dockVertical: boolean;
  dockIdleOpacity: number;
  dockUnlocked: boolean;
  dockPosition: { x: number; y: number } | null;
  dockOrder: DockEntryId[];
  // v3.11 — numeric confidence bar shared by every apply path (see useSettings)
  resolution: {
    minConfidenceScore: number;
  };
  // Automation settings (v2.8)
  automations: {
    autoResolve: { enabled: boolean };
    nightlyPull: { enabled: boolean; hour: number; minute: number };
    releaseNotes: { enabled: boolean };
    aiCommitBatch: { enabled: boolean };
  };
  // v2.12 Branch Management & Identity
  archivedBranches: Record<string, string[]>;
  pinnedBranchesByRepo: Record<string, string[]>;
  branchUpdatePromptSkips: Record<string, string[]>;
  stackBridgeDismissals: Record<string, string[]>;
  inactiveBranchDays: number;
  identities: IdentityProfile[];
  activeIdentityId: string | null;
  identityOverrideByRepo: Record<string, string>;
  commitTemplates: CommitTemplate[];
  // v2.13 AI Prompt Presets
  aiPromptPresets: AiPromptPreset[];
  activePresetIdByRepo: Record<string, string | null>;
  // v3 Release Note Templates
  prTemplates: AiPromptPreset[];
  aiTemplateLangByRepo: Record<string, Record<string, string>>;
  activePrTemplateIdByRepo: Record<string, string | null>;
  releaseNoteTemplates: ReleaseNoteTemplate[];
  activeReleaseNoteTemplateIdByRepo: Record<string, string | null>;
  // v3.x terminal
  terminalFontSize: number;
  terminalShell: string;
  terminalMode: "floating" | "fullscreen" | "bottom";
  terminalPrevMode: "floating" | "bottom";
  terminalHideOnNav: boolean;
  terminalContextMenu: boolean;
  terminalCopyOnSelect: boolean;
  terminalPasteOnRightClick: boolean;
  filesMode: "floating" | "fullscreen" | "bottom";
  filesPrevMode: "floating" | "bottom";
  filesHideOnNav: boolean;
  // v3.5.0 Secrets scanner
  secretsScannerEnabled: boolean;
  secretsEntropyThreshold: number;
  // v3.7.0 Commit Review
  commitReviewEnabled: boolean;
  commitReviewAutoReReview: boolean;
  /**
   * Time Machine (v3.8). When false, no snapshot is taken before destructive
   * operations and the timeline shows the reflog only. Default true: the
   * safety net is the point of the feature.
   */
  snapshotsEnabled: boolean;
  /** Snapshots older than this are pruned on repo open. */
  snapshotRetentionDays: number;
  /** Hard cap on snapshots kept per repo, newest first. */
  snapshotMaxCount: number;
  /** Opt-in: one-line AI summaries for snapshots in the timeline. */
  snapshotAiLabels: boolean;
  /** Live Repo (v3.10.0): subscribe to filesystem events instead of polling. */
  liveRepoWatcher: boolean;
  /** Opt-in: fast-forward a purely-behind current branch after the background fetch. */
  autoFastForward: boolean;
  /** Load remote images in rendered markdown (off: tracking pixels). */
  allowRemoteImages: boolean;
  /** README remote-image consent per project (normaliseCwd keys). */
  remoteImagesByRepo: Record<string, boolean>;
  /** Look up commit authors on Gravatar (off: leaks author emails). */
  gravatarEnabled: boolean;
  /** GitWand 4 preview: start in the workspace (changed via switchInterface, which reloads). */
  workspacePreview: boolean;
  /** After a merge, now and then, offer to support GitWand (useSupportPrompt). */
  supportPrompt: boolean;
  /** Background runs: turn limit (1-200) and dollar limit with an API key (0.01-100). */
  runMaxTurns: number;
  runMaxBudgetUsd: number;
  /** Personal Actions: edited in the workspace, only mirrored here so a save never writes a stale list. */
  runActions: PersonalRunAction[];
}

const defaultSettings: Settings = {
  editor: "",
  gitPath: "",
  defaultBranch: "main",
  commitSignature: true,
  commitMessageLang: "en",
  releaseNotesLang: "en",
  prDescriptionLang: "en",
  diffMode: "inline",
  pullMode: "rebase",
  switchBehavior: "ask",
  pullDirtyBehavior: "ask",
  fontSize: 12,
  tabSize: 4,
  notifications: true,
  notificationLevel: "all",
  notificationsByPeople: true,
  updateChannel: "stable",
  // AI defaults
  aiEnabled: false,
  aiProvider: "none",
  aiApiEndpoint: "https://api.anthropic.com",
  aiModel: DEFAULT_CLAUDE_API_MODEL,
  aiModelByProvider: {},
  aiEffortByProvider: {},
  aiOllamaUrl: "http://localhost:11434",
  aiOllamaModel: "codellama",
  aiHistoryEnabled: true,
  aiHistoryBudgetTokens: 1500,
  reviewAiPreReview: false,
  reviewAiConfidenceThreshold: 60,
  reviewAiMaxFindings: 15,
  reviewAiSummary: false,
  blameAlgorithm: "histogram",
  launchpadActiveTab: "inbox",
  launchpadTeamTabEnabled: true,
  dashboardReadmeFirst: false,
  dashboardHideContributors: false,
  dashboardHideActivity: false,
  dashboardHideReadme: false,
  startupView: "default",
  dockHideLaunchpad: false,
  dockHideDashboard: false,
  dockHidePrs: false,
  dockHideTerminal: false,
  dockHideFiles: false,
  dockIconsOnly: false,
  dockVertical: false,
  dockIdleOpacity: 0.45,
  dockUnlocked: false,
  dockPosition: null,
  dockOrder: [...DEFAULT_DOCK_ORDER],
  resolution: { minConfidenceScore: 0 },
  automations: {
    autoResolve: { enabled: false },
    nightlyPull: { enabled: false, hour: 8, minute: 0 },
    releaseNotes: { enabled: false },
    aiCommitBatch: { enabled: false },
  },
  // v2.12
  archivedBranches: {},
  pinnedBranchesByRepo: {},
  branchUpdatePromptSkips: {},
  stackBridgeDismissals: {},
  inactiveBranchDays: 30,
  identities: [],
  activeIdentityId: null,
  identityOverrideByRepo: {},
  commitTemplates: [],
  // v2.13
  aiPromptPresets: [],
  activePresetIdByRepo: {},
  // v3 Release Note Templates
  prTemplates: [],
  aiTemplateLangByRepo: {},
  activePrTemplateIdByRepo: {},
  releaseNoteTemplates: [],
  activeReleaseNoteTemplateIdByRepo: {},
  // v3.x terminal
  terminalFontSize: 13,
  terminalShell: "",
  terminalMode: "bottom",
  terminalPrevMode: "bottom",
  terminalHideOnNav: true,
  terminalContextMenu: true,
  terminalCopyOnSelect: false,
  terminalPasteOnRightClick: false,
  filesMode: "floating",
  filesPrevMode: "floating",
  filesHideOnNav: true,
  secretsScannerEnabled: true,
  secretsEntropyThreshold: DEFAULT_ENTROPY_THRESHOLD,
  commitReviewEnabled: false,
  commitReviewAutoReReview: true,
  snapshotsEnabled: true,
  snapshotRetentionDays: 14,
  snapshotMaxCount: 200,
  snapshotAiLabels: false,
  liveRepoWatcher: true,
  autoFastForward: false,
  allowRemoteImages: false,
  remoteImagesByRepo: {},
  gravatarEnabled: false,
  workspacePreview: false,
  supportPrompt: true,
  runMaxTurns: 30,
  runMaxBudgetUsd: 2,
  runActions: [],
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    // `aiApiKey` lives in the keychain now (useAiApiKey); never round-trip it.
    if (raw) {
      const s: Settings = stripAiApiKey({ ...defaultSettings, ...JSON.parse(raw) });
      // Same repair as useSettings.loadSettings for a scheme-less endpoint.
      s.aiApiEndpoint = normalizeEndpointSetting(s.aiApiEndpoint);
      return s;
    }
  } catch { /* ignore */ }
  return { ...defaultSettings };
}

function saveSettings(s: Settings) {
  try {
    // See useSettings.saveSettings: a legacy key awaiting migration is kept.
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(toPersistedSettings(s)));
  } catch { /* ignore */ }
}

const settings = ref<Settings>(loadSettings());

/**
 * Numeric settings whose degenerate values are destructive, clamped at the
 * source. A `<input type="number">` reports `""` while the user is retyping,
 * and `Number("")` is `0` — which for the snapshot retention fields means
 * "delete every snapshot on the next repo open". `min`/`max` attributes do
 * not prevent that: nothing validates on `input`.
 */
function updateClampedSetting<K extends keyof Settings>(
  key: K,
  raw: string,
  min: number,
  max: number,
) {
  // The empty field has to be tested as a STRING: `Number("")` is `0`, which
  // is finite, so a `Number.isFinite` guard never fires and the value snaps
  // to `min` under the user's cursor the moment they backspace to retype.
  if (raw.trim() === "") return;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return;
  const clamped = Math.min(max, Math.max(min, Math.round(parsed)));
  updateSetting(key, clamped as Settings[K]);
}

// GitWand 4 preview: not an updateSetting (switching interface reloads the window).
const previewRow = useWorkspacePreviewRow(settings);
const hooksRow = useClaudeHooksRow();
/**
 * The clicked button may unmount with the state change: focus then moves to
 * what is left in the row. If it is still there and enabled (a failed write),
 * it gets the focus back.
 */
async function hooksAct(act: () => Promise<void>, e: Event) {
  const clicked = e.currentTarget as HTMLButtonElement | null;
  await act();
  await nextTick();
  const group = document.getElementById("setting-claude-hooks-actions");
  // Only if the focus was lost with the button (or is in the row already): never steal it from elsewhere.
  const active = document.activeElement;
  if (active && active !== document.body && !group?.contains(active)) return;
  const target = clicked?.isConnected && !clicked.disabled ? clicked : group?.querySelector<HTMLElement>("button:not([disabled])");
  (target ?? group)?.focus();
}

/** A background-run limit: kept within its range, the default when the field is empty or not a number. */
function setRunLimit(
  key: "runMaxTurns" | "runMaxBudgetUsd",
  e: Event,
  min: number,
  max: number,
  fallback: number,
  whole: boolean,
) {
  const el = e.target as HTMLInputElement;
  const n = Number(el.value);
  let v = el.value.trim() === "" || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
  v = whole ? Math.round(v) : Math.round(v * 100) / 100;
  el.value = String(v);
  updateSetting(key, v);
}

function updateSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  settings.value[key] = value;
  // Identities are written by useIdentity, possibly elsewhere (the commit
  // menu) while this panel is open: never write back a stale copy. Same for
  // the per-repo AI template / language picked from the AI button menus.
  const fresh = loadSettings();
  syncIdentityFields(fresh);
  syncAiTemplateSettings(fresh);
  // Personal Actions are saved from the workspace, never from this panel.
  settings.value.runActions = fresh.runActions;
  saveSettings(settings.value);
  // Keep the shared reactive settings (read by AppDock and friends) in sync so
  // changes like dock order / position apply live, not only on panel close.
  refreshSharedSettings();
}

// Terminal layout — mirrors the dock context menu. Fullscreen is an overlay on
// top of a base layout (floating/bottom), so entering it preserves the base in
// terminalPrevMode; floating/bottom set both so fullscreen returns to it.
function setTerminalLayout(mode: "floating" | "bottom" | "fullscreen") {
  if (mode === "fullscreen") {
    if (settings.value.terminalMode !== "fullscreen") {
      updateSetting("terminalPrevMode", settings.value.terminalMode as "floating" | "bottom");
    }
    updateSetting("terminalMode", "fullscreen");
  } else {
    updateSetting("terminalMode", mode);
    updateSetting("terminalPrevMode", mode);
  }
}

// ─── Dock order ───────────────────────────────────────────
function dockEntryLabel(id: DockEntryId): string {
  switch (id) {
    case "launchpad": return t("settings.dock.itemToday");
    case "dashboard": return t("settings.dock.itemDashboard");
    case "prs": return t("settings.dock.itemPrs");
    case "graph": return t("settings.dock.itemGitTree");
  }
}

/** Persisted order, normalised so all four entries are always present. */
const dockOrder = computed<DockEntryId[]>(() => normalizeDockOrder(settings.value.dockOrder));

function moveDockEntry(id: DockEntryId, dir: -1 | 1) {
  const arr = [...dockOrder.value];
  const i = arr.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j], arr[i]];
  updateSetting("dockOrder", arr);
}

function resetDockPosition() {
  updateSetting("dockPosition", null);
}

// ─── Tab navigation ──────────────────────────────────────
type SettingsTab = "general" | "dock" | "dashboard" | "git" | "editor" | "terminal" | "ai" | "automations" | "logs" | "hooks" | "accounts" | "mcp" | "aiTemplates";
const activeSettingsTab = ref<SettingsTab>(props.initialTab ?? "general");

// ─── Logs tab — formatting + clipboard ──────────────────
// Pull the formatter (and markAllRead helper) from the singleton composable
// so the formatting is shared with anything that might want to log to the
// console in the same style.
const {
  formatEntry: formatLogEntry,
  formatTimestamp: formatLogTimestamp,
  markAllRead: markLogsRead,
} = useLogs();

/**
 * Per-level i18n label for the LEVEL chip rendered next to each log line.
 * Falls back to the upper-cased raw level if the locale somehow misses the
 * key (defensive — the keys are present in all 5 locale files).
 */
function logLevelLabel(level: LogEntry["level"]): string {
  switch (level) {
    case "error": return t("settings.logsLevelError");
    case "warn": return t("settings.logsLevelWarn");
    case "info": return t("settings.logsLevelInfo");
    default: return String(level).toUpperCase();
  }
}

// Reset the unread counter when the Logs tab actually becomes visible — both
// when the panel opens directly on it and when the user later switches to it.
// Probing the AI CLI agents (`claude --version`, `codex --version`, …) spawns
// external processes that can each take ~0.5–1 s to boot. Running all five at
// mount froze the Settings panel for seconds even though the default tab is
// "general". Detect lazily, once, the first time the AI tab is opened.
let aiDetectDone = false;
function ensureAiDetect() {
  if (aiDetectDone) return;
  aiDetectDone = true;
  detectOllama();
  runClaudeCliDetect();
  runCodexCliDetect();
  runOpencodeCliDetect();
  runCopilotCliDetect();
  runAntigravityCliDetect();
  loadModels();
}

// Not `immediate` — the initial tab is handled in `onMounted`, which runs
// after all refs below are initialised (this watcher sits above them, so an
// immediate run would hit a TDZ on the detection refs).
watch(activeSettingsTab, (tab) => {
  if (tab === "logs") markLogsRead();
  if (tab === "ai") {
    ensureAiDetect();
    void allowedAi.load();
  }
});

async function copyAllLogs() {
  const all = (props.errorLog ?? []).map(formatLogEntry).join("\n");
  try {
    await navigator.clipboard.writeText(all);
  } catch {
    // Clipboard API can fail (permissions, non-secure context). Fall back to
    // a hidden textarea + execCommand — best-effort, no error surfaced.
    const ta = document.createElement("textarea");
    ta.value = all;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch { /* give up */ }
    document.body.removeChild(ta);
  }
}

const settingsTabs: { id: SettingsTab; icon: string }[] = [
  { id: "general", icon: "general" },
  { id: "dock", icon: "dock" },
  { id: "dashboard", icon: "dashboard" },
  { id: "git", icon: "git" },
  { id: "editor", icon: "editor" },
  { id: "terminal", icon: "terminal" },
  { id: "ai", icon: "ai" },
  { id: "aiTemplates", icon: "aiTemplates" },
  { id: "accounts", icon: "accounts" },
  { id: "mcp", icon: "mcp" },
  { id: "automations", icon: "automations" },
  { id: "hooks", icon: "hooks" },
  { id: "logs", icon: "logs" },
];

// ─── Nav sidebar groups (OpenCode-style left nav) ────────
// v3.7.0 review-round fix (finding #13a): these four group headers used to
// be hardcoded strings (three of them French), rendered raw with no t()
// call, shown untranslated in every locale. Every sibling tab label already
// goes through t() via tabLabel() below.
// `templateKinds`: the group lists one entry per AI template kind instead of
// tabs; each opens the aiTemplates tab on that kind.
const settingsNavGroups: Array<{ labelKey: LocaleKey | null; tabs: SettingsTab[]; templateKinds?: boolean }> = [
  { labelKey: "settings.navGroupApplication", tabs: ["general", "dock", "dashboard", "editor", "terminal"] },
  { labelKey: "settings.navGroupRepo", tabs: ["git", "hooks", "accounts"] },
  { labelKey: "settings.navGroupAi", tabs: ["ai", "mcp", "automations"] },
  { labelKey: "settings.tabAiTemplates", tabs: [], templateKinds: true },
  { labelKey: "settings.navGroupSystem", tabs: ["logs"] },
];

function tabLabel(id: SettingsTab): string {
  switch (id) {
    case "general": return t("settings.tabGeneral");
    case "dock": return t("settings.tabDock");
    case "dashboard": return t("settings.tabDashboard");
    case "git": return t("settings.tabGit");
    case "editor": return t("settings.tabEditor");
    case "terminal": return t("settings.tabTerminal");
    case "ai": return t("settings.tabAi");
    case "aiTemplates": return t("settings.tabAiTemplates");
    case "accounts": return t("settings.tabAccounts");
    case "mcp": return t("settings.tabMcp");
    case "automations": return t("settings.tabAutomations");
    case "hooks": return t("settings.tabHooks");
    case "logs": return t("settings.tabLogs");
  }
}

// AI Templates is entered per template kind from the nav, so its page title
// names the kind rather than the tab.
const pageTitle = computed(() =>
  activeSettingsTab.value === "aiTemplates"
    ? t(aiTemplateKindLabel[aiTemplateKind.value])
    : tabLabel(activeSettingsTab.value),
);

function tabDescription(id: SettingsTab): string {
  return t(`settings.pageDesc.${id}` as LocaleKey);
}

// ─── Language ──────────────────────────────────────────
const selectedLocale = computed({
  get: () => (isAuto.value ? "auto" : locale.value),
  set: (val: string) => {
    if (val === "auto") {
      setLocale(null);
    } else {
      setLocale(val as SupportedLocale);
    }
  },
});

// ─── Theme ─────────────────────────────────────────────
type ThemeSetting = "dark" | "light" | "system";

const themeSetting = ref<ThemeSetting>(
  (() => {
    try {
      return (localStorage.getItem("gitwand-theme-setting") as ThemeSetting) ?? "system";
    } catch {
      return "system";
    }
  })(),
);

function onThemeChange(val: ThemeSetting) {
  themeSetting.value = val;
  try {
    localStorage.setItem("gitwand-theme-setting", val);
  } catch { /* ignore */ }
  if (val === "system") {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    setTheme(prefersDark ? "dark" : "light");
  } else {
    setTheme(val);
  }
}

function onSignatureChange(e: Event) {
  const checked = (e.target as HTMLInputElement).checked;
  updateSetting("commitSignature", checked);
  emit("update:commitSignature", checked);
}

function onDiffModeChange(val: DiffMode) {
  updateSetting("diffMode", val);
  emit("update:diffMode", val);
}

function onPullModeChange(val: PullMode) {
  updateSetting("pullMode", val);
  emit("update:pullMode", val);
}

function onFontSizeChange(val: number) {
  const clamped = Math.max(10, Math.min(18, val));
  updateSetting("fontSize", clamped);
  emit("update:fontSize", clamped);
}

function onTabSizeChange(val: number) {
  updateSetting("tabSize", val);
  emit("update:tabSize", val);
}

function onPullDirtyBehaviorChange(val: PullDirtyBehavior) {
  updateSetting("pullDirtyBehavior", val);
}

function onSwitchBehaviorChange(val: SwitchBehavior) {
  updateSetting("switchBehavior", val);
}

function onResetBranchUpdatePrompts() {
  updateSetting("branchUpdatePromptSkips", {});
}

function onNotificationsChange(e: Event) {
  const checked = (e.target as HTMLInputElement).checked;
  updateSetting("notifications", checked);
}

function onNotificationLevelChange(e: Event) {
  updateSetting("notificationLevel", (e.target as HTMLSelectElement).value as NotificationLevel);
}

function onNotificationsByPeopleChange(e: Event) {
  updateSetting("notificationsByPeople", (e.target as HTMLInputElement).checked);
}

// ─── AI Provider ──────────────────────────────────────
function onAIEnabledChange(e: Event) {
  const checked = (e.target as HTMLInputElement).checked;
  updateSetting("aiEnabled", checked);
  if (checked && settings.value.aiProvider === "none") {
    updateSetting("aiProvider", "claude");
  }
}

function onAIProviderChange(val: AIProvider) {
  updateSetting("aiProvider", val);
  // Set sensible defaults per provider
  if (val === "claude-code-cli") {
    // Refresh detection when the user picks this provider.
    runClaudeCliDetect();
  } else if (val === "codex-cli") {
    runCodexCliDetect();
  } else if (val === "opencode-cli") {
    runOpencodeCliDetect();
  } else if (val === "copilot-cli") {
    runCopilotCliDetect();
  } else if (val === "antigravity-cli") {
    runAntigravityCliDetect();
  } else if (val === "claude") {
    if (!settings.value.aiApiEndpoint || settings.value.aiApiEndpoint === "https://api.openai.com/v1") {
      updateSetting("aiApiEndpoint", "https://api.anthropic.com");
    }
    if (!settings.value.aiModel || settings.value.aiModel.startsWith("gpt-")) {
      updateSetting("aiModel", DEFAULT_CLAUDE_API_MODEL);
    }
  } else if (val === "openai-compat") {
    if (!settings.value.aiApiEndpoint || settings.value.aiApiEndpoint === "https://api.anthropic.com") {
      updateSetting("aiApiEndpoint", "https://api.openai.com/v1");
    }
    if (!settings.value.aiModel || settings.value.aiModel.startsWith("claude-")) {
      updateSetting("aiModel", "gpt-4o");
    }
  }
}

// Ollama detection
const ollamaAvailable = ref(false);
const ollamaModels = ref<string[]>([]);
/** Why the last check failed, "" when there is nothing more to say than "not connected". */
const ollamaError = ref("");
/** A check of a just-edited URL is pending: nothing is known about it yet. */
const ollamaChecking = ref(false);

// A slower probe for a previous URL must not overwrite a newer one.
let ollamaRequest = 0;
/** Probe Ollama (`probeOllama`); `explicit` is the Test button. */
async function detectOllama(explicit = false) {
  // An explicit Test replaces a background check still waiting to run: that
  // one would fail at once ("not allowed yet") while the question is open,
  // and its newer request number would drop the answer to the question.
  if (explicit) clearTimeout(ollamaProbeTimer);
  const request = ++ollamaRequest;
  ollamaError.value = "";
  const r = await probeOllama(settings.value.aiOllamaUrl, explicit);
  if (request !== ollamaRequest) return;
  ollamaChecking.value = false;
  ollamaAvailable.value = r.available;
  ollamaModels.value = r.models;
  ollamaError.value = r.error;
}
// A result about the previous URL says nothing about the new one: a probe
// still running for it lands nowhere (the counter), and the new URL is
// checked once typing pauses, in the background (no question).
let ollamaProbeTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  () => settings.value.aiOllamaUrl,
  () => {
    ollamaRequest++;
    // Nothing is known about the new URL yet: neither the previous server's
    // models nor "not connected".
    ollamaChecking.value = true;
    ollamaAvailable.value = false;
    ollamaModels.value = [];
    ollamaError.value = "";
    clearTimeout(ollamaProbeTimer);
    ollamaProbeTimer = setTimeout(() => detectOllama(), 500);
  },
);
onUnmounted(() => clearTimeout(ollamaProbeTimer));

// API key — stored in the OS keychain, never read back: the panel only sees
// a masked hint. The input holds a draft that is saved on change.
const aiKey = useAiApiKey();
// Origins allowed through the AI endpoint question, reloaded each time the AI tab opens.
const allowedAi = useAllowedAiEndpoints();
const aiKeyConfigured = aiKey.configured;
const maskedApiKey = computed(() => aiKey.hint.value ?? "");
const showApiKey = ref(false);

/**
 * Endpoint the key is bound to when saved: the backend only ever sends it to
 * this origin (see useAiApiKey).
 */
function apiKeyEndpoint(): string {
  return settings.value.aiApiEndpoint?.trim() || "https://api.anthropic.com";
}
/**
 * Warning shown under the key, or null: a stored key bound to another
 * endpoint (or to none), or a key from an earlier version still unencrypted
 * in the settings because its move to the keychain failed.
 */
const aiKeyWarning = computed<string | null>(() => {
  if (aiKey.legacyKeyStuck.value) return t("settings.aiLegacyKeyStuck");
  if (!aiKey.boundElsewhere(apiKeyEndpoint())) return null;
  return aiKey.origin.value
    ? t("settings.aiApiKeyBoundElsewhere", aiKey.origin.value)
    : t("settings.aiApiKeyUnbound");
});

// Draft of the key input, saved on `change` and when the panel closes.
const {
  draft: apiKeyDraft,
  error: apiKeyError,
  save: saveApiKeyDraft,
} = useAiApiKeyDraft(apiKeyEndpoint);

async function clearApiKey() {
  try {
    await aiKey.clear();
    apiKeyError.value = null;
  } catch (e) {
    apiKeyError.value = (e as Error).message;
  }
}

// Launch telemetry — the setting lives in the backend (it must be readable
// before the webview loads), not in localStorage.
const telemetryEnabled = ref(true);
const telemetryForcedOff = ref(false);
telemetryGetState()
  .then((st) => {
    telemetryEnabled.value = st.enabled;
    telemetryForcedOff.value = st.forced_off_by_env;
  })
  .catch(() => { /* backend unavailable — keep defaults */ });

async function onTelemetryChange(enabled: boolean) {
  telemetryEnabled.value = enabled;
  try {
    await telemetrySetEnabled(enabled);
  } catch {
    telemetryEnabled.value = !enabled;
  }
}

// Linux software rendering — read before the webview exists, so it lives in
// the backend like telemetry. Applies at the next launch.
const softwareRenderingSupported = ref(false);
const softwareRendering = ref(false);
const softwareRenderingAuto = ref(false);
softwareRenderingGetState()
  .then((st) => {
    softwareRenderingSupported.value = st.supported;
    softwareRendering.value = st.enabled;
    softwareRenderingAuto.value = st.auto_enabled;
  })
  .catch(() => { /* backend unavailable — keep the row hidden */ });

async function onSoftwareRenderingChange(enabled: boolean) {
  softwareRendering.value = enabled;
  softwareRenderingAuto.value = false;
  try {
    await softwareRenderingSetEnabled(enabled);
  } catch {
    softwareRendering.value = !enabled;
  }
}

// ─── Claude OAuth-like Connect flow ─────────────────────
const claudeAuthMode = ref<"apikey" | "connect">(
  aiKeyConfigured.value ? "apikey" : "connect",
);
const claudeConnectStep = ref<"idle" | "waiting" | "success" | "error">("idle");
const claudeConnectError = ref<string | null>(null);

function startClaudeConnect() {
  // Open the Anthropic console key creation page
  void openExternalUrl("https://console.anthropic.com/settings/keys");
  claudeConnectStep.value = "waiting";
  claudeConnectError.value = null;
}

async function validateAndSaveClaudeKey(key: string) {
  const trimmed = key.trim();
  if (!trimmed) {
    claudeConnectError.value = t("settings.aiConnectErrorEmpty");
    claudeConnectStep.value = "error";
    return;
  }
  if (!trimmed.startsWith("sk-ant-")) {
    claudeConnectError.value = t("settings.aiConnectErrorPrefix");
    claudeConnectStep.value = "error";
    return;
  }
  try {
    await aiKey.save(trimmed, apiKeyEndpoint());
  } catch (e) {
    claudeConnectError.value = (e as Error).message;
    claudeConnectStep.value = "error";
    return;
  }
  claudeConnectKeyInput.value = "";
  claudeConnectStep.value = "success";
  claudeConnectError.value = null;
  // Auto-dismiss after 2s
  setTimeout(() => {
    if (claudeConnectStep.value === "success") {
      claudeConnectStep.value = "idle";
      claudeAuthMode.value = "apikey";
    }
  }, 2000);
}

async function disconnectClaude() {
  await clearApiKey();
  claudeAuthMode.value = "connect";
  claudeConnectStep.value = "idle";
}

const claudeConnectKeyInput = ref("");

// ─── Claude Code CLI detection ──────────────────────────
const claudeCliInfo = ref<ClaudeCliInfo | null>(null);
const claudeCliDetecting = ref(false);
const claudeCliLoginLoading = ref(false);

async function runClaudeCliDetect() {
  claudeCliDetecting.value = true;
  try {
    claudeCliInfo.value = await detectClaudeCli();
  } catch (e) {
    claudeCliInfo.value = {
      found: false,
      path: "",
      version: "",
      logged_in: false,
      status: "error",
      detail: (e as Error).message,
    };
  } finally {
    claudeCliDetecting.value = false;
  }
}

// ─── Codex CLI detection (v2.0) ─────────────────────────
// Same shape as the Claude CLI block; no `runCodexCliLogin` because the
// CLI's `codex login` flow is interactive and Laurent's existing
// claudeCliLogin opens a terminal — for Codex, the user authenticates
// once outside GitWand (browser OAuth or env var) and we re-detect on
// demand. Adding a terminal-launch helper is a follow-up if needed.
const codexCliInfo = ref<CodexCliInfo | null>(null);
const codexCliDetecting = ref(false);

async function runCodexCliDetect() {
  codexCliDetecting.value = true;
  try {
    codexCliInfo.value = await detectCodexCli();
  } catch (e) {
    codexCliInfo.value = {
      found: false,
      path: "",
      version: "",
      logged_in: false,
      status: "error",
      detail: (e as Error).message,
    };
  } finally {
    codexCliDetecting.value = false;
  }
}

// ─── opencode CLI detection (v2.17) ─────────────────────
const opencodeCliInfo = ref<OpencodeCliInfo | null>(null);
const opencodeCliDetecting = ref(false);

async function runOpencodeCliDetect() {
  opencodeCliDetecting.value = true;
  try {
    opencodeCliInfo.value = await detectOpencodeCli();
  } catch (e) {
    opencodeCliInfo.value = {
      found: false,
      path: "",
      version: "",
      logged_in: false,
      status: "error",
      detail: (e as Error).message,
    };
  } finally {
    opencodeCliDetecting.value = false;
  }
}

// ─── GitHub Copilot CLI detection ───────────────────────
const copilotCliInfo = ref<CopilotCliInfo | null>(null);
const copilotCliDetecting = ref(false);

async function runCopilotCliDetect() {
  copilotCliDetecting.value = true;
  try {
    copilotCliInfo.value = await detectCopilotCli();
  } catch (e) {
    copilotCliInfo.value = {
      found: false,
      path: "",
      version: "",
      logged_in: false,
      status: "error",
      detail: (e as Error).message,
    };
  } finally {
    copilotCliDetecting.value = false;
  }
}

// ─── Antigravity CLI detection ──────────────────────────
const antigravityCliInfo = ref<AntigravityCliInfo | null>(null);
const antigravityCliDetecting = ref(false);

async function runAntigravityCliDetect() {
  antigravityCliDetecting.value = true;
  try {
    antigravityCliInfo.value = await detectAntigravityCli();
  } catch (e) {
    antigravityCliInfo.value = {
      found: false,
      path: "",
      version: "",
      logged_in: false,
      status: "error",
      detail: (e as Error).message,
    };
  } finally {
    antigravityCliDetecting.value = false;
  }
}

// ─── Per-provider model + effort picker ───
// The list comes from whatever the provider can enumerate (see
// `listModelsForProvider`); an empty list means free-text entry.
const modelOptions = ref<AIModelOption[]>([]);
const modelsLoading = ref(false);
const modelsError = ref("");
const isCliAgentProvider = computed(() =>
  (CLI_AGENT_PROVIDERS as readonly string[]).includes(settings.value.aiProvider),
);
/** Providers whose model is picked in the shared model row. */
const hasModelPicker = computed(() =>
  isCliAgentProvider.value
  || settings.value.aiProvider === "claude"
  || settings.value.aiProvider === "openai-compat",
);
/** The API providers store their model in `aiModel`, CLIs per provider. */
const usesApiModelField = computed(() =>
  settings.value.aiProvider === "claude" || settings.value.aiProvider === "openai-compat",
);

// A slow fetch for a previous provider/key must not overwrite a newer one.
// `explicit`: only Refresh may pop the backend's question for an address
// not allowed yet; the loads on tab open, on a provider/key change and on
// leaving the endpoint field fail instead, with a message pointing at Refresh.
let modelsRequest = 0;
async function loadModels(explicit = false, provider: AIProvider = settings.value.aiProvider) {
  // Refresh replaces a background reload still waiting to run (see
  // detectOllama).
  if (explicit) clearTimeout(modelsReloadTimer);
  const request = ++modelsRequest;
  modelsError.value = "";
  modelsLoading.value = true;
  try {
    const list = await listModelsForProvider(provider, settings.value, {
      ask: explicit ? "always" : "never",
    });
    if (request === modelsRequest) modelOptions.value = list;
  } catch (e) {
    if (request === modelsRequest) {
      modelOptions.value = fallbackModelsForProvider(provider);
      // Tauri rejects with the command's error string, not an Error.
      modelsError.value = e instanceof Error ? e.message : String(e);
    }
  } finally {
    if (request === modelsRequest) modelsLoading.value = false;
    // Refresh may have asked about the endpoint and been allowed: list it.
    if (explicit) void allowedAi.load();
  }
}

// Refetch when the provider or key changes — debounced so typing a key does
// not fire one request per keystroke. The endpoint is deliberately NOT
// watched: the fetch sends the API key to it, so every keystroke would leak
// the key to each half-typed host. It refetches on blur instead (see
// `onEndpointBlur`). Only once the AI tab has been opened: before that,
// nobody is looking at the list.
let modelsReloadTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  () => [settings.value.aiProvider, aiKey.revision.value],
  () => {
    if (!aiDetectDone) return;
    modelOptions.value = [];
    clearTimeout(modelsReloadTimer);
    modelsReloadTimer = setTimeout(() => loadModels(), 500);
  },
);
onUnmounted(() => clearTimeout(modelsReloadTimer));

/**
 * Endpoint field committed: refetch, but only for a complete URL. Not
 * explicit: every blur would otherwise ask again for an address the user
 * refused; Refresh asks.
 */
function onEndpointBlur() {
  if (!aiDetectDone || !isFetchableEndpoint(settings.value.aiApiEndpoint)) return;
  clearTimeout(modelsReloadTimer);
  modelOptions.value = [];
  loadModels();
}

const currentModel = computed(() =>
  usesApiModelField.value
    ? settings.value.aiModel
    : settings.value.aiModelByProvider?.[settings.value.aiProvider] ?? "",
);
const currentModelOption = computed(() =>
  modelOptions.value.find((m) => m.id === currentModel.value),
);
const currentEffort = computed(
  () => settings.value.aiEffortByProvider?.[settings.value.aiProvider] ?? "",
);
/**
 * Effort levels for the selected model. A listed model says what it supports;
 * otherwise fall back to what the provider accepts in general (empty for the
 * API providers, where an unlisted model may support no effort at all).
 */
const effortOptions = computed(() =>
  currentModelOption.value
    ? currentModelOption.value.efforts
    : providerEfforts(settings.value.aiProvider),
);

/** "Claude Opus 5.5 · claude-opus-5-5 · effort: low/medium/high". */
function modelOptionLabel(m: AIModelOption): string {
  const parts = [m.name];
  if (m.id !== m.name) parts.push(m.id);
  if (m.efforts.length) parts.push(`${t("settings.aiEffortShort")}: ${m.efforts.join("/")}`);
  return parts.join(" · ");
}

// A saved effort can outlive the model that accepted it (model changed
// elsewhere, list refreshed, provider renamed it). Only judged when the
// current model is in the list: an unlisted model (fallback list after a
// failed fetch, no key yet, free text) says nothing about what it accepts,
// so its saved effort is kept.
watch([modelOptions, currentModel], () => {
  if (isStaleEffort(currentEffort.value, effortOptions.value, currentModelOption.value != null)) {
    onEffortChange("");
  }
});

function onModelChange(val: string) {
  if (usesApiModelField.value) {
    updateSetting("aiModel", val);
  } else {
    const next = { ...(settings.value.aiModelByProvider ?? {}) };
    next[settings.value.aiProvider] = val;
    updateSetting("aiModelByProvider", next);
  }
  // An effort the new model does not take would fail the next request. (The
  // watch above covers it once the list is known; this also covers a
  // free-text model, where the list is empty.)
  if (currentEffort.value && !effortOptions.value.includes(currentEffort.value)) {
    onEffortChange("");
  }
}

function onEffortChange(val: string) {
  const next = { ...(settings.value.aiEffortByProvider ?? {}) };
  next[settings.value.aiProvider] = val;
  updateSetting("aiEffortByProvider", next);
}

async function runClaudeCliLogin() {
  claudeCliLoginLoading.value = true;
  try {
    await claudeCliLogin();
    // After launching the terminal, re-poll a few times so the UI flips to
    // "logged in" without the user having to click Detect again.
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      await runClaudeCliDetect();
      if (claudeCliInfo.value?.logged_in) break;
    }
  } catch (e) {
    claudeCliInfo.value = {
      found: claudeCliInfo.value?.found ?? false,
      path: claudeCliInfo.value?.path ?? "",
      version: claudeCliInfo.value?.version ?? "",
      logged_in: false,
      status: "error",
      detail: (e as Error).message,
    };
  } finally {
    claudeCliLoginLoading.value = false;
  }
}

// ─── LLM fallback (v2.5 — .gitwandrc) ───────────────────
//
// Persisted in the repo's `.gitwandrc` (per-repo, not localStorage),
// because the LLM fallback config travels with the repository and is
// also consumed by the CLI / MCP / CI runners. The `endpoint` field
// itself is NOT written to disk — it's injected programmatically by
// useGitWand at call time (cf. PLAN-v2.5-tie-in §2.1).
//
// TDZ caveat: all refs / computeds below MUST be declared BEFORE the
// `watch(..., { immediate: true })` that reloads on `props.cwd` change,
// otherwise the watcher fires during script setup and reads `undefined`.

type LlmFallbackProvider =
  | "claude"
  | "claude-code-cli"
  | "codex-cli"
  | "opencode-cli"
  | "copilot-cli"
  | "antigravity-cli"
  | "openai-compat"
  | "ollama"
  | "mcp";

type MinMode = "off" | "balanced" | "strict";

interface LlmFallbackState {
  enabled: boolean;
  provider: LlmFallbackProvider;
  minPostMergeScore: number;
  contextLines: number;
  minMode: MinMode;
}

const DEFAULT_LLM_FALLBACK: LlmFallbackState = {
  enabled: false,
  provider: "claude",
  minPostMergeScore: 80,
  contextLines: 50,
  minMode: "strict",
};

const llmFallback = ref<LlmFallbackState>({ ...DEFAULT_LLM_FALLBACK });
const llmFallbackLoading = ref(false);
const llmFallbackSaving = ref(false);
const llmFallbackSaveError = ref<string | null>(null);
const llmFallbackSaveSuccess = ref(false);
// The .gitwandrc could not be read: saving would drop whatever else it holds.
const llmFallbackUnread = ref(false);
// The full parsed .gitwandrc — needed so that Save round-trips the rest
// of the user's config (policy, structural, refmerge, …) unchanged.
const llmFallbackRcCache = ref<Record<string, unknown>>({});
// Policy read from .gitwandrc (read-only here, edited elsewhere or by hand).
// Used to surface a warning when the active policy will skip the LLM
// fallback (see PLAN-v2.5-tie-in §Risques #4).
const llmFallbackPolicy = ref<string | null>(null);

const llmFallbackHasRepo = computed(() => !!(props.cwd && props.cwd.trim()));

const llmFallbackPolicyConflict = computed(() => {
  const p = llmFallbackPolicy.value;
  return p === "prefer-safety" || p === "strict";
});

// The last read asked for, and the folder whose .gitwandrc the cache holds
// (null while it is read): an answer for another folder is dropped, and Save
// writes only where the cache comes from.
let llmFallbackLoad = 0;
let llmFallbackFolder: string | null = null;

async function loadLlmFallback() {
  const load = ++llmFallbackLoad;
  const folder = props.cwd ?? "";
  llmFallbackFolder = null;
  llmFallbackUnread.value = false;
  // A save still running is for the folder shown before.
  llmFallbackSaving.value = false;
  llmFallbackSaveError.value = null;
  llmFallbackSaveSuccess.value = false;
  if (!llmFallbackHasRepo.value) {
    llmFallback.value = { ...DEFAULT_LLM_FALLBACK };
    llmFallbackRcCache.value = {};
    llmFallbackPolicy.value = null;
    llmFallbackLoading.value = false;
    return;
  }
  llmFallbackLoading.value = true;
  try {
    const raw = await readGitwandrc(folder);
    if (load !== llmFallbackLoad) return;
    let parsed: Record<string, unknown> = {};
    if (raw && raw.trim()) {
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // .gitwandrc may be JSONC with comments — best-effort strip
        // single-line comments, then retry once. If that still fails,
        // it counts as unread, below.
        const stripped = raw
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/(^|[^:])\/\/.*$/gm, "$1");
        parsed = JSON.parse(stripped) as Record<string, unknown>;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("not a JSON object");
      }
    }
    llmFallbackRcCache.value = parsed;

    const llm = (parsed.llmFallback ?? {}) as Partial<LlmFallbackState>;
    const merged: LlmFallbackState = {
      enabled: typeof llm.enabled === "boolean" ? llm.enabled : DEFAULT_LLM_FALLBACK.enabled,
      provider: (typeof llm.provider === "string" && llm.provider
        ? (llm.provider as LlmFallbackProvider)
        : DEFAULT_LLM_FALLBACK.provider),
      minPostMergeScore: typeof llm.minPostMergeScore === "number"
        ? Math.max(50, Math.min(100, llm.minPostMergeScore))
        : DEFAULT_LLM_FALLBACK.minPostMergeScore,
      contextLines: typeof llm.contextLines === "number"
        ? Math.max(10, Math.min(200, llm.contextLines))
        : DEFAULT_LLM_FALLBACK.contextLines,
      minMode: (llm.minMode === "off" || llm.minMode === "balanced" || llm.minMode === "strict")
        ? llm.minMode
        : DEFAULT_LLM_FALLBACK.minMode,
    };
    llmFallback.value = merged;

    const policy = parsed.policy;
    llmFallbackPolicy.value = typeof policy === "string" ? policy : null;
    llmFallbackFolder = folder;
  } catch (e) {
    if (load !== llmFallbackLoad) return;
    // No .gitwandrc yet (most common case) reads as "": this one is there.
    llmFallbackUnread.value = true;
    llmFallbackSaveError.value = t("settings.ai.fallback.unread", (e as Error).message || String(e));
    llmFallback.value = { ...DEFAULT_LLM_FALLBACK };
    llmFallbackRcCache.value = {};
    llmFallbackPolicy.value = null;
  } finally {
    if (load === llmFallbackLoad) llmFallbackLoading.value = false;
  }
}

async function saveLlmFallback() {
  const load = llmFallbackLoad;
  const folder = llmFallbackFolder;
  if (folder === null || folder !== props.cwd) return;
  llmFallbackSaving.value = true;
  llmFallbackSaveError.value = null;
  llmFallbackSaveSuccess.value = false;
  try {
    // Round-trip the rest of the .gitwandrc untouched; replace only
    // the llmFallback key. Endpoint is never persisted (cf. §1.0).
    const next = {
      ...llmFallbackRcCache.value,
      // Keep the keys this panel does not edit (history opt-out, model, …).
      llmFallback: mergeLlmFallbackForSave(llmFallbackRcCache.value.llmFallback, {
        enabled: llmFallback.value.enabled,
        provider: llmFallback.value.provider,
        minPostMergeScore: llmFallback.value.minPostMergeScore,
        contextLines: llmFallback.value.contextLines,
        minMode: llmFallback.value.minMode,
      }),
    };
    await writeGitwandrc(folder, next);
    if (load !== llmFallbackLoad) return;
    llmFallbackRcCache.value = next;
    llmFallbackSaveSuccess.value = true;
    // Auto-dismiss the success message after 2s, same UX as the
    // Claude Connect success badge above.
    setTimeout(() => {
      llmFallbackSaveSuccess.value = false;
    }, 2000);
  } catch (e) {
    if (load === llmFallbackLoad) llmFallbackSaveError.value = (e as Error).message || String(e);
  } finally {
    if (load === llmFallbackLoad) llmFallbackSaving.value = false;
  }
}

function onLlmFallbackEnabledChange(e: Event) {
  llmFallback.value.enabled = (e.target as HTMLInputElement).checked;
}

function onLlmFallbackProviderChange(val: LlmFallbackProvider) {
  llmFallback.value.provider = val;
}

function onLlmFallbackMinScoreChange(val: number) {
  llmFallback.value.minPostMergeScore = Math.max(50, Math.min(100, Math.round(val)));
}

function onLlmFallbackContextLinesChange(val: number) {
  llmFallback.value.contextLines = Math.max(10, Math.min(200, Math.round(val)));
}

function onLlmFallbackMinModeChange(val: MinMode) {
  llmFallback.value.minMode = val;
}

/** Target of `initialSection: "identities"`. */
const identitiesSection = ref<HTMLElement | null>(null);

onMounted(() => {
  if (props.initialSection === "identities") {
    nextTick(() => identitiesSection.value?.scrollIntoView({ block: "start" }));
  }
  // The non-immediate `activeSettingsTab` watcher above does not fire for the
  // tab we open on, so replay its side effects for the initial tab here. The
  // AI CLI detection only runs when the AI tab is actually shown — probing the
  // five agents spawns external processes and used to freeze the panel at mount
  // even though the default tab is "general".
  if (activeSettingsTab.value === "logs") markLogsRead();
  if (activeSettingsTab.value === "ai") {
    ensureAiDetect();
    void allowedAi.load();
  }
});

// Reload `.gitwandrc` when the active repo changes (or on first mount
// if `cwd` is already set). All refs read inside the handler are
// declared above, so this `immediate: true` watcher is TDZ-safe.
watch(
  () => props.cwd,
  () => {
    loadLlmFallback();
  },
  { immediate: true },
);

// ─── v2.12 Identities ────────────────────────────────────

const {
  identities,
  repoOverrideId: projectIdentityId,
  add: addIdentity,
  update: updateIdentity,
  remove: removeIdentity,
  setActive: setActiveIdentity,
  setRepoOverride: setProjectIdentity,
} = useIdentity(() => props.cwd ?? "");

/**
 * useIdentity() writes straight to localStorage; mirror its fields into the
 * panel's local copy so the next updateSetting() does not write them back stale.
 */
function syncIdentityFields(fresh = loadSettings()) {
  settings.value.identities = fresh.identities;
  settings.value.activeIdentityId = fresh.activeIdentityId;
  settings.value.identityOverrideByRepo = fresh.identityOverrideByRepo;
}

const projectName = computed(() => (props.cwd ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "");

function onDefaultIdentityChange(e: Event) {
  setActiveIdentity((e.target as HTMLSelectElement).value || null);
  syncIdentityFields();
}

async function onProjectIdentityChange(e: Event) {
  if (!props.cwd) return;
  await setProjectIdentity(props.cwd, (e.target as HTMLSelectElement).value || null);
  syncIdentityFields();
}

const identityForm = ref<{ label: string; gitName: string; gitEmail: string; gpgKey: string }>({
  label: "", gitName: "", gitEmail: "", gpgKey: "",
});
const editingIdentityId = ref<string | null>(null);
const showIdentityForm = ref(false);

function openAddIdentity() {
  identityForm.value = { label: "", gitName: "", gitEmail: "", gpgKey: "" };
  editingIdentityId.value = null;
  showIdentityForm.value = true;
}

function openEditIdentity(p: IdentityProfile) {
  identityForm.value = { label: p.label, gitName: p.gitName, gitEmail: p.gitEmail, gpgKey: p.gpgKey ?? "" };
  editingIdentityId.value = p.id;
  showIdentityForm.value = true;
}

function saveIdentityForm() {
  const { label, gitName, gitEmail, gpgKey } = identityForm.value;
  if (!label.trim() || !gitName.trim() || !gitEmail.trim()) return;
  if (editingIdentityId.value) {
    updateIdentity(editingIdentityId.value, { label, gitName, gitEmail, gpgKey: gpgKey || undefined });
  } else {
    addIdentity({ label, gitName, gitEmail, gpgKey: gpgKey || undefined });
  }
  syncIdentityFields();
  showIdentityForm.value = false;
}

function deleteIdentity(id: string) {
  removeIdentity(id);
  syncIdentityFields();
}

// ─── v2.12 Commit Templates ──────────────────────────────

const { templates, add: addTemplate, update: updateTemplate, remove: removeTemplate, importFromGit } = useCommitTemplates();

const templateForm = ref<{ name: string; subject: string; body: string }>({
  name: "", subject: "", body: "",
});
const editingTemplateId = ref<string | null>(null);
useTypedDraft(() => {
  const start = templates.value.find((x) => x.id === editingTemplateId.value);
  const { subject, body } = templateForm.value;
  return showTemplateForm.value && (isTyped(subject, start?.subject) || isTyped(body, start?.body));
});
const showTemplateForm = ref(false);
const importingTemplate = ref(false);
/** Why the last .gitmessage import failed (git's or the backend's message), or null. */
const templateImportError = ref<string | null>(null);
/** The last import found no commit.template configured. */
const templateImportNone = ref(false);
// Another repository: the last import's outcome was about the previous one.
watch(() => props.cwd, () => {
  templateImportError.value = null;
  templateImportNone.value = false;
});

function openAddTemplate() {
  templateForm.value = { name: "", subject: "", body: "" };
  editingTemplateId.value = null;
  showTemplateForm.value = true;
}

function openEditTemplate(tmpl: CommitTemplate) {
  templateForm.value = { name: tmpl.name, subject: tmpl.subject, body: tmpl.body };
  editingTemplateId.value = tmpl.id;
  showTemplateForm.value = true;
}

function saveTemplateForm() {
  const { name, subject, body } = templateForm.value;
  if (!name.trim()) return;
  if (editingTemplateId.value) {
    updateTemplate(editingTemplateId.value, { name, subject, body });
  } else {
    addTemplate({ name, subject, body });
  }
  showTemplateForm.value = false;
}

async function doImportFromGitMessage() {
  if (!props.cwd) return;
  importingTemplate.value = true;
  templateImportError.value = null;
  templateImportNone.value = false;
  // The repository may change before git answers. The template is still
  // added (templates are global, not per repository); only the outcome
  // message, which is about the previous repository, is not shown.
  const forCwd = props.cwd;
  try {
    // Null: no commit.template configured, nothing to import (said, not an error).
    const imported = await importFromGit(forCwd);
    if (props.cwd === forCwd) templateImportNone.value = imported === null;
  } catch (e) {
    if (props.cwd === forCwd) templateImportError.value = e instanceof Error ? e.message : String(e);
  } finally {
    importingTemplate.value = false;
  }
}

// ─── AI Templates (commit / PR / release notes) ─────────────
// Built-ins (Default included) are read-only: view + duplicate. User
// templates: edit + duplicate + delete. Duplicating opens a prefilled "add"
// form, so cancelling leaves nothing behind.

const aiTemplateKind = ref<AiTemplateKind>(requestedAiTemplateKind.value ?? "commit");
requestedAiTemplateKind.value = null;

const aiTemplateKindLabel: Record<AiTemplateKind, LocaleKey> = {
  commit: "settings.aiTemplates.kindCommit",
  pr: "settings.aiTemplates.kindPr",
  releaseNotes: "settings.aiTemplates.kindReleaseNotes",
};
// Nav icon per template kind. Keyed by kind so a new kind is a type error
// here instead of silently borrowing another kind's icon.
type SvgShape = { tag: "circle" | "path"; attrs: Record<string, string> };
const aiTemplateKindIcon: Record<AiTemplateKind, SvgShape[]> = {
  commit: [
    { tag: "circle", attrs: { cx: "8", cy: "8", r: "2.5" } },
    { tag: "path", attrs: { d: "M1 8h4.5M10.5 8H15" } },
  ],
  pr: [
    { tag: "circle", attrs: { cx: "4", cy: "3.5", r: "1.5" } },
    { tag: "circle", attrs: { cx: "4", cy: "12.5", r: "1.5" } },
    { tag: "circle", attrs: { cx: "12", cy: "12.5", r: "1.5" } },
    { tag: "path", attrs: { d: "M4 5v6M12 11V6.5A2 2 0 0 0 10 4.5H7.5M9 3l-1.5 1.5L9 6" } },
  ],
  releaseNotes: [
    { tag: "path", attrs: { d: "M2 2.5h6.5L14 8l-5.5 5.5L2 8z" } },
    { tag: "circle", attrs: { cx: "5.5", cy: "5.5", r: "1", fill: "currentColor", stroke: "none" } },
  ],
};
const aiTemplateKindHint: Record<AiTemplateKind, LocaleKey> = {
  commit: "settings.aiTemplates.hintCommit",
  pr: "settings.aiTemplates.hintPr",
  releaseNotes: "settings.aiTemplates.hintReleaseNotes",
};

const aiBuiltinTemplates = computed(() => builtinTemplates(aiTemplateKind.value));
const aiUserTemplates = computed(() => {
  void settingsRevision.value;
  return userTemplates(aiTemplateKind.value);
});

const aiTemplateForm = ref<{ name: string; description: string; systemPrompt: string }>({
  name: "", description: "", systemPrompt: "",
});
/** null = form closed; "view" = read-only built-in. */
const aiTemplateFormMode = ref<"add" | "edit" | "view" | null>(null);
const aiTemplateFormId = ref<string | null>(null);
/** The prompt the form opened with (a template edited, duplicated or viewed). */
const aiTemplateStart = ref("");
useTypedDraft(() => aiTemplateFormMode.value !== null && isTyped(aiTemplateForm.value.systemPrompt, aiTemplateStart.value));

function aiTemplateName(tpl: AiTemplate): string {
  return tpl.id === DEFAULT_TEMPLATE_ID ? t("settings.aiTemplates.default") : tpl.name;
}

function aiTemplateMeta(tpl: AiTemplate): string {
  if (tpl.id === DEFAULT_TEMPLATE_ID) return t("settings.aiTemplates.defaultDescription");
  return tpl.description || tpl.systemPrompt.split("\n", 1)[0];
}

function openAiTemplateForm(mode: "add" | "edit" | "view", tpl?: AiTemplate, name?: string) {
  aiTemplateForm.value = {
    name: name ?? (tpl ? aiTemplateName(tpl) : ""),
    description: tpl?.description ?? "",
    systemPrompt: tpl?.systemPrompt ?? "",
  };
  aiTemplateStart.value = aiTemplateForm.value.systemPrompt;
  aiTemplateFormMode.value = mode;
  aiTemplateFormId.value = mode === "add" ? null : tpl?.id ?? null;
}

function closeAiTemplateForm() {
  aiTemplateFormMode.value = null;
  aiTemplateFormId.value = null;
}

function duplicateAiTemplate(tpl: AiTemplate) {
  openAiTemplateForm("add", tpl, t("settings.aiTemplates.copyName", aiTemplateName(tpl)));
}

function duplicateViewedAiTemplate() {
  const tpl = aiBuiltinTemplates.value.find((b) => b.id === aiTemplateFormId.value);
  if (tpl) duplicateAiTemplate(tpl);
}

/**
 * The composable writes straight to localStorage; mirror the template fields
 * into this panel's own copy so a later updateSetting() doesn't persist a
 * stale list over them.
 */
function syncAiTemplateSettings(fresh = loadSettings()) {
  settings.value.aiPromptPresets = fresh.aiPromptPresets;
  settings.value.activePresetIdByRepo = fresh.activePresetIdByRepo;
  settings.value.prTemplates = fresh.prTemplates;
  settings.value.aiTemplateLangByRepo = fresh.aiTemplateLangByRepo;
  settings.value.activePrTemplateIdByRepo = fresh.activePrTemplateIdByRepo;
  settings.value.releaseNoteTemplates = fresh.releaseNoteTemplates;
  settings.value.activeReleaseNoteTemplateIdByRepo = fresh.activeReleaseNoteTemplateIdByRepo;
}

function saveAiTemplateForm() {
  const name = aiTemplateForm.value.name.trim();
  const systemPrompt = aiTemplateForm.value.systemPrompt;
  if (!name || !systemPrompt.trim()) return;
  const description = aiTemplateForm.value.description.trim() || undefined;
  if (aiTemplateFormMode.value === "edit" && aiTemplateFormId.value) {
    updateAiTemplate(aiTemplateKind.value, aiTemplateFormId.value, { name, description, systemPrompt });
  } else if (aiTemplateFormMode.value === "add") {
    addAiTemplate(aiTemplateKind.value, { name, description, systemPrompt });
  }
  syncAiTemplateSettings();
  closeAiTemplateForm();
}

function deleteAiTemplate(id: string) {
  removeAiTemplate(aiTemplateKind.value, id);
  syncAiTemplateSettings();
  if (aiTemplateFormId.value === id) closeAiTemplateForm();
}

watch(aiTemplateKind, closeAiTemplateForm);

function openAiTemplateKind(kind: AiTemplateKind) {
  activeSettingsTab.value = "aiTemplates";
  aiTemplateKind.value = kind;
}

</script>

<template>
  <BaseModal size="screen" :title="t('settings.title')" :bodyFlush="true" :scrollOwn="true" @close="emit('close')">
    <template #title-icon>
      <span class="bm-title-icon" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 16 16" fill="none">
          <path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          <circle cx="5.5" cy="4" r="1.5" fill="var(--color-bg-secondary)" stroke="currentColor" stroke-width="1.2"/>
          <circle cx="10.5" cy="8" r="1.5" fill="var(--color-bg-secondary)" stroke="currentColor" stroke-width="1.2"/>
          <circle cx="7" cy="12" r="1.5" fill="var(--color-bg-secondary)" stroke="currentColor" stroke-width="1.2"/>
        </svg>
      </span>
    </template>

    <!-- Two-column layout: left nav + right content -->
    <div class="sp-layout">

      <!-- ── Left nav sidebar ── -->
      <nav class="sp-nav">
        <template v-for="group in settingsNavGroups" :key="group.labelKey ?? group.tabs[0]">
          <div class="sp-nav-group">
            <span v-if="group.labelKey" class="sp-nav-group-label">{{ t(group.labelKey) }}</span>
            <button v-for="tab in settingsTabs.filter(t => (group.tabs as string[]).includes(t.id))" :key="tab.id"
              class="sp-nav-item" :class="{ 'sp-nav-item--active': activeSettingsTab === tab.id }"
              @click="activeSettingsTab = tab.id">
              <svg v-if="tab.icon === 'general'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4">
                <circle cx="8" cy="8" r="3" />
                <path
                  d="M8 1v2m0 10v2m-7-7h2m10 0h2m-2.05-4.95-1.41 1.41m-7.08 7.08-1.41 1.41m0-9.9 1.41 1.41m7.08 7.08 1.41 1.41" />
              </svg>
              <svg v-else-if="tab.icon === 'dock'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" />
                <rect x="4" y="9.5" width="8" height="2.25" rx="1.1" fill="currentColor" stroke="none" />
              </svg>
              <svg v-else-if="tab.icon === 'dashboard'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4">
                <rect x="2" y="2" width="5" height="5" rx="1" />
                <rect x="9" y="2" width="5" height="5" rx="1" />
                <rect x="2" y="9" width="5" height="5" rx="1" />
                <rect x="9" y="9" width="5" height="5" rx="1" />
              </svg>
              <svg v-else-if="tab.icon === 'git'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4">
                <circle cx="8" cy="3" r="2" />
                <circle cx="8" cy="13" r="2" />
                <path d="M8 5v6" />
                <circle cx="13" cy="8" r="2" />
                <path d="M11 8H9.5c-.83 0-1.5-.67-1.5-1.5V5" />
              </svg>
              <svg v-else-if="tab.icon === 'editor'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4">
                <rect x="2" y="2" width="12" height="12" rx="2" />
                <path d="M5 6h6M5 8.5h4M5 11h5" />
              </svg>
              <svg v-else-if="tab.icon === 'terminal'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="2" width="12" height="12" rx="2" />
                <path d="M5 6l2.5 2L5 10M9 10h3" />
              </svg>
              <svg v-else-if="tab.icon === 'ai'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4">
                <path d="M8 1v2m0 10v2M1 8h2m10 0h2" />
                <circle cx="8" cy="8" r="4" />
                <circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none" />
              </svg>
              <svg v-else-if="tab.icon === 'aiTemplates'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 2h7l3 3v9H3z" />
                <path d="M9 2v4h4" />
                <path d="M5.5 8.5h5M5.5 11h3" />
              </svg>
              <svg v-else-if="tab.icon === 'hooks'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 4l2 2-2 2M7 8h6" />
                <path d="M3 12h10" />
              </svg>
              <svg v-else-if="tab.icon === 'automations'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M8 1v2m0 10v2M1 8h2m10 0h2" />
                <path d="M5.5 5.5L4 4M11.5 11.5L10 10M10.5 5.5L12 4M4.5 11.5L3 13" />
                <circle cx="8" cy="8" r="2.5" />
              </svg>
              <svg v-else-if="tab.icon === 'accounts'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="6" cy="5" r="2.5" />
                <path d="M1 14c0-2.76 2.24-5 5-5s5 2.24 5 5" />
                <path d="M13 7v4m-2-2h4" />
              </svg>
              <svg v-else-if="tab.icon === 'mcp'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="8" cy="3" r="1.5" />
                <circle cx="3" cy="11" r="1.5" />
                <circle cx="13" cy="11" r="1.5" />
                <path d="M8 4.5v3L3 9.6M8 7.5l5 2.1" />
              </svg>
              <svg v-else-if="tab.icon === 'logs'" width="15" height="15" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" stroke-width="1.4">
                <path d="M2 4h12M2 8h8M2 12h6" stroke-linecap="round" />
              </svg>
              <span>{{ tabLabel(tab.id) }}</span>
              <span v-if="tab.id === 'logs' && (props.errorLog?.length ?? 0) > 0" class="sp-nav-badge">
                {{ props.errorLog!.length > 99 ? '99+' : props.errorLog!.length }}
              </span>
            </button>
            <template v-if="group.templateKinds">
              <button v-for="kind in AI_TEMPLATE_KINDS" :key="kind" class="sp-nav-item"
                :class="{ 'sp-nav-item--active': activeSettingsTab === 'aiTemplates' && aiTemplateKind === kind }"
                @click="openAiTemplateKind(kind)">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                  stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <component :is="shape.tag" v-for="(shape, i) in aiTemplateKindIcon[kind]" :key="i"
                    v-bind="shape.attrs" />
                </svg>
                <span>{{ t(aiTemplateKindLabel[kind]) }}</span>
              </button>
            </template>
          </div>
        </template>

        <!-- Check for updates — action, not a tab -->
        <div class="sp-nav-group">
          <button class="sp-nav-item sp-nav-action" :class="{ 'sp-nav-action--ok': updateCheckStatus === 'upToDate' }"
            :disabled="updateCheckStatus === 'checking'" @click="runUpdateCheck">
            <!-- Spinner while checking -->
            <svg v-if="updateCheckStatus === 'checking'" class="sp-nav-action-spin" width="15" height="15"
              viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
              <path d="M8 1.5A6.5 6.5 0 1 1 1.5 8" />
            </svg>
            <!-- Check mark when up to date -->
            <svg v-else-if="updateCheckStatus === 'upToDate'" width="15" height="15" viewBox="0 0 16 16" fill="none"
              stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 8.5l3.5 3.5 6.5-7" />
            </svg>
            <!-- Refresh icon (idle) -->
            <svg v-else width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"
              stroke-linecap="round" stroke-linejoin="round">
              <path d="M13.5 8A5.5 5.5 0 1 1 8 2.5" />
              <path d="M11 1v4h4" />
            </svg>
            <span>{{
              updateCheckStatus === 'checking' ? t('common.loading') :
                updateCheckStatus === 'upToDate' ? t('settings.upToDate') :
                  t('settings.checkForUpdates')
            }}</span>
          </button>
        </div>

        <div class="sp-nav-spacer" />
        <button type="button" class="sp-nav-support" @click="openSupport('coffee')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
            stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 10h13v4a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6v-4z" />
            <path d="M17 11h1.5a2.5 2.5 0 0 1 0 5H17" />
          </svg>
          <span>{{ t('support.link') }}</span>
        </button>
        <div class="sp-nav-footer">{{ t('settings.versionLabel', appVersion) }}</div>
      </nav>

      <!-- ── Right content area ── -->
      <div class="sp-content">

        <!-- Page title + intro, same look as HelpView's section header -->
        <header class="sp-page-header">
          <h2 class="sp-page-title">{{ pageTitle }}</h2>
          <p class="sp-page-intro">{{ tabDescription(activeSettingsTab) }}</p>
        </header>

        <!-- ═══ GÉNÉRAL ═══ -->
        <template v-if="activeSettingsTab === 'general'">
          <!-- Interface language -->
          <div class="sp-row">
            <label class="sp-label" for="setting-lang">{{ t('settings.language') }}</label>
            <select id="setting-lang" class="sp-select" v-model="selectedLocale">
              <option value="auto">{{ t('settings.languageAuto') }}</option>
              <option v-for="loc in supportedLocales" :key="loc" :value="loc">{{ localeLabels[loc] }}</option>
            </select>
          </div>

          <!-- Theme -->
          <div class="sp-row">
            <label class="sp-label" for="setting-theme">{{ t('settings.theme') }}</label>
            <select id="setting-theme" class="sp-select" :value="themeSetting"
              @change="onThemeChange(($event.target as HTMLSelectElement).value as ThemeSetting)">
              <option value="system">{{ t('settings.themeSystem') }}</option>
              <option value="dark">{{ t('settings.themeDark') }}</option>
              <option value="light">{{ t('settings.themeLight') }}</option>
            </select>
          </div>

          <!-- Notifications -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-notifications">
              <input id="setting-notifications" type="checkbox" class="sp-checkbox" :checked="settings.notifications"
                @change="onNotificationsChange" />
              <span>{{ t('settings.notifications') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.notificationsHint') }}</span>
          </div>

          <!-- PR activity notification granularity (v2.16) -->
          <div class="sp-row" v-if="settings.notifications">
            <label for="setting-notification-level">{{ t('settings.notificationLevel') }}</label>
            <select id="setting-notification-level" class="sp-select"
              :value="settings.notificationLevel" @change="onNotificationLevelChange">
              <option value="all">{{ t('settings.notificationLevelAll') }}</option>
              <option value="reviews">{{ t('settings.notificationLevelReviews') }}</option>
              <option value="ci">{{ t('settings.notificationLevelCi') }}</option>
              <option value="none">{{ t('settings.notificationLevelNone') }}</option>
            </select>
            <span class="sp-hint">{{ t('settings.notificationLevelHint') }}</span>
          </div>

          <div class="sp-row sp-row--checkbox" v-if="settings.notifications && settings.notificationLevel !== 'none'">
            <label class="sp-checkbox-label" for="setting-notifications-by-people">
              <input id="setting-notifications-by-people" type="checkbox" class="sp-checkbox"
                :checked="settings.notificationsByPeople" @change="onNotificationsByPeopleChange" />
              <span>{{ t('settings.notificationsByPeople') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.notificationsByPeopleHint') }}</span>
          </div>

          <!-- Auto-update channel (v2.0) -->
          <div class="sp-row">
            <label class="sp-label" for="setting-update-channel">{{ t('settings.updateChannelLabel') }}</label>
            <select id="setting-update-channel" class="sp-select" :value="settings.updateChannel"
              @change="updateSetting('updateChannel', ($event.target as HTMLSelectElement).value as 'stable' | 'beta')">
              <option value="stable">{{ t('settings.updateChannelStable') }}</option>
              <option value="beta">{{ t('settings.updateChannelBeta') }}</option>
            </select>
            <span class="sp-hint">
              {{ settings.updateChannel === 'beta' ? t('settings.updateChannelBetaHint') :
                t('settings.updateChannelStableHint') }}
            </span>
          </div>

          <!-- Privacy: third-party requests the app makes on its own -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-remote-images">
              <input id="setting-remote-images" type="checkbox" class="sp-checkbox"
                :checked="settings.allowRemoteImages"
                @change="updateSetting('allowRemoteImages', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.allowRemoteImages') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.allowRemoteImagesHint') }}</span>
          </div>

          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-gravatar">
              <input id="setting-gravatar" type="checkbox" class="sp-checkbox"
                :checked="settings.gravatarEnabled"
                @change="updateSetting('gravatarEnabled', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.gravatarEnabled') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.gravatarEnabledHint') }}</span>
          </div>

          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-support-prompt">
              <input id="setting-support-prompt" type="checkbox" class="sp-checkbox"
                :checked="settings.supportPrompt"
                @change="updateSetting('supportPrompt', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.supportPrompt') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.supportPromptHint') }}</span>
          </div>

          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-telemetry">
              <input id="setting-telemetry" type="checkbox" class="sp-checkbox"
                :checked="telemetryEnabled && !telemetryForcedOff" :disabled="telemetryForcedOff"
                @change="onTelemetryChange(($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.telemetryEnabled') }}</span>
            </label>
            <span class="sp-hint">{{ telemetryForcedOff ? t('settings.telemetryForcedOff') : t('settings.telemetryEnabledHint') }}</span>
          </div>

          <div v-if="softwareRenderingSupported" class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-software-rendering">
              <input id="setting-software-rendering" type="checkbox" class="sp-checkbox"
                :checked="softwareRendering"
                @change="onSoftwareRenderingChange(($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.softwareRendering') }}</span>
            </label>
            <span class="sp-hint">{{ softwareRenderingAuto ? t('settings.softwareRenderingAuto') : t('settings.softwareRenderingHint') }}</span>
          </div>

          <!-- GitWand 4 preview: the workspace interface (switching reloads) -->
          <h3 class="sp-section-label">{{ tw('preview.title') }}</h3>
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-workspace-preview">
              <input id="setting-workspace-preview" type="checkbox" class="sp-checkbox"
                :checked="previewRow.checked.value" @change="previewRow.onChange" />
              <span>{{ tw('preview.workspace') }}</span>
            </label>
            <span class="sp-hint">{{ tw('preview.workspaceHint') }}</span>
            <template v-if="previewRow.requested.value !== null">
              <span class="sp-hint sp-hint--warning" role="alert">{{ previewRow.sessionsText.value }}</span>
              <div class="sp-preview-actions">
                <button type="button" class="btn btn--ghost sp-btn--sm" @click="previewRow.cancel">
                  {{ t('common.cancel') }}
                </button>
                <button type="button" class="btn btn--danger sp-btn--sm" @click="previewRow.confirm">
                  {{ previewRow.confirmLabel.value }}
                </button>
              </div>
            </template>
          </div>
          <div class="sp-row">
            <label class="sp-label" for="setting-run-max-turns">{{ tw('settings.runMaxTurns') }}</label>
            <input id="setting-run-max-turns" class="sp-input mono" type="number" min="1" max="200" step="1"
              :value="settings.runMaxTurns"
              @change="setRunLimit('runMaxTurns', $event, 1, 200, 30, true)" />
            <span class="sp-hint">{{ tw('settings.runMaxTurnsHint') }}</span>
          </div>
          <div class="sp-row">
            <label class="sp-label" for="setting-run-max-budget">{{ tw('settings.runMaxBudget') }}</label>
            <input id="setting-run-max-budget" class="sp-input mono" type="number" min="0.01" max="100" step="0.01"
              :value="settings.runMaxBudgetUsd"
              @change="setRunLimit('runMaxBudgetUsd', $event, 0.01, 100, 2, false)" />
            <span class="sp-hint">{{ tw('settings.runMaxBudgetHint') }}</span>
          </div>
          <div class="sp-row">
            <span class="sp-label">{{ tw('settings.runActions') }}</span>
            <span class="sp-hint">{{ tw('settings.runActionsHint') }}</span>
          </div>
        </template>

        <!-- ═══ DASHBOARD ═══ -->
        <!-- ═══ DOCK ═══ -->
        <template v-if="activeSettingsTab === 'dock'">
          <!-- Starting view -->
          <div class="sp-row">
            <label class="sp-label" for="setting-startup-view">{{ t('settings.dock.startupView.label') }}</label>
            <select id="setting-startup-view" class="sp-select" :value="settings.startupView"
              @change="updateSetting('startupView', ($event.target as HTMLSelectElement).value as Settings['startupView'])">
              <option value="default">{{ t('settings.dock.startupView.default') }}</option>
              <option value="launchpad">{{ t('settings.dock.itemToday') }}</option>
              <option value="dashboard">{{ t('settings.dock.itemDashboard') }}</option>
              <option value="prs">{{ t('settings.dock.itemPrs') }}</option>
              <option value="graph">{{ t('settings.dock.itemGitTree') }}</option>
              <option value="changes">{{ t('settings.dock.itemChanges') }}</option>
            </select>
            <span class="sp-hint">{{ t('settings.dock.startupView.help') }}</span>
          </div>

          <div class="sp-row">
            <span class="sp-label">{{ t('settings.dock.visibility.label') }}</span>
            <span class="sp-hint">{{ t('settings.dock.visibility.help') }}</span>
          </div>

          <!-- Show Today -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dock-today">
              <input id="setting-dock-today" type="checkbox" class="sp-checkbox"
                :checked="!settings.dockHideLaunchpad"
                @change="updateSetting('dockHideLaunchpad', !($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.showToday') }}</span>
            </label>
          </div>

          <!-- Launchpad Team tab toggle (v2.9) — child of "Show Today":
               disabled/greyed out when Today is hidden entirely. -->
          <div class="sp-row sp-row--checkbox sp-row--child">
            <label class="sp-checkbox-label"
              :class="{ 'sp-checkbox-label--locked': settings.dockHideLaunchpad }"
              for="setting-launchpad-team">
              <input id="setting-launchpad-team" type="checkbox" class="sp-checkbox"
                :checked="settings.launchpadTeamTabEnabled"
                :disabled="settings.dockHideLaunchpad"
                @change="updateSetting('launchpadTeamTabEnabled', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.launchpad.showTeamTab.label') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.launchpad.showTeamTab.help') }}</span>
          </div>

          <!-- Show Dashboard -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dock-dashboard">
              <input id="setting-dock-dashboard" type="checkbox" class="sp-checkbox"
                :checked="!settings.dockHideDashboard"
                @change="updateSetting('dockHideDashboard', !($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.showDashboard') }}</span>
            </label>
          </div>

          <!-- Show PRs -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dock-prs">
              <input id="setting-dock-prs" type="checkbox" class="sp-checkbox"
                :checked="!settings.dockHidePrs"
                @change="updateSetting('dockHidePrs', !($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.showPrs') }}</span>
            </label>
          </div>

          <!-- Show Terminal -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dock-terminal">
              <input id="setting-dock-terminal" type="checkbox" class="sp-checkbox"
                :checked="!settings.dockHideTerminal"
                @change="updateSetting('dockHideTerminal', !($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.showTerminal') }}</span>
            </label>
          </div>

          <!-- Show Files -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dock-files">
              <input id="setting-dock-files" type="checkbox" class="sp-checkbox"
                :checked="!settings.dockHideFiles"
                @change="updateSetting('dockHideFiles', !($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.showFiles') }}</span>
            </label>
          </div>

          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label sp-checkbox-label--locked">
              <input type="checkbox" class="sp-checkbox" checked disabled />
              <span>{{ t('settings.dock.gitTreeLocked') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.dock.lockedHint') }}</span>
          </div>

          <!-- ── Appearance ── -->
          <div class="sp-row">
            <span class="sp-label">{{ t('settings.dock.appearance.label') }}</span>
          </div>

          <!-- Icons only — forced on (and disabled) while the dock is vertical. -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" :class="{ 'sp-checkbox-label--locked': settings.dockVertical }"
              for="setting-dock-icons-only">
              <input id="setting-dock-icons-only" type="checkbox" class="sp-checkbox"
                :checked="settings.dockVertical || settings.dockIconsOnly"
                :disabled="settings.dockVertical"
                @change="updateSetting('dockIconsOnly', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.iconsOnly.label') }}</span>
            </label>
            <span class="sp-hint">{{ settings.dockVertical ? t('settings.dock.iconsOnly.verticalHint') : t('settings.dock.iconsOnly.help') }}</span>
          </div>

          <!-- Idle opacity -->
          <div class="sp-row">
            <label class="sp-label" for="setting-dock-idle-opacity">
              {{ t('settings.dock.idleOpacity.label') }} — {{ Math.round(settings.dockIdleOpacity * 100) }}%
            </label>
            <input id="setting-dock-idle-opacity" type="range" class="sp-range" style="max-width: 300px;"
              min="0.1" max="1" step="0.05" :value="settings.dockIdleOpacity"
              @input="updateSetting('dockIdleOpacity', parseFloat(($event.target as HTMLInputElement).value))" />
            <span class="sp-hint">{{ t('settings.dock.idleOpacity.help') }}</span>
          </div>

          <!-- ── Position ── -->
          <div class="sp-row">
            <span class="sp-label">{{ t('settings.dock.position.label') }}</span>
            <span class="sp-hint">{{ t('settings.dock.position.help') }}</span>
          </div>

          <!-- Unlock position + reset button -->
          <div class="sp-row sp-row--checkbox sp-dock-pos-row">
            <label class="sp-checkbox-label" for="setting-dock-unlocked">
              <input id="setting-dock-unlocked" type="checkbox" class="sp-checkbox"
                :checked="settings.dockUnlocked"
                @change="updateSetting('dockUnlocked', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.unlock.label') }}</span>
            </label>
            <button type="button" class="btn btn--ghost sp-btn--sm sp-dock-reset"
              :disabled="!settings.dockPosition"
              @click="resetDockPosition">
              {{ t('settings.dock.resetPosition') }}
            </button>
          </div>
          <span class="sp-hint">{{ t('settings.dock.unlock.help') }}</span>

          <!-- Turn to vertical -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dock-vertical">
              <input id="setting-dock-vertical" type="checkbox" class="sp-checkbox"
                :checked="settings.dockVertical"
                @change="updateSetting('dockVertical', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dock.vertical.label') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.dock.vertical.help') }}</span>
          </div>

          <!-- ── Dock order ── -->
          <div class="sp-row">
            <span class="sp-label">{{ t('settings.dock.order.label') }}</span>
            <span class="sp-hint">{{ t('settings.dock.order.help') }}</span>
          </div>

          <ul class="sp-dock-order">
            <li v-for="(id, i) in dockOrder" :key="id" class="sp-dock-order-item">
              <span class="sp-dock-order-name">{{ dockEntryLabel(id) }}</span>
              <span class="sp-dock-order-actions">
                <button type="button" class="sp-dock-order-btn" :disabled="i === 0"
                  :aria-label="t('settings.dock.order.moveUp')" :title="t('settings.dock.order.moveUp')"
                  @click="moveDockEntry(id, -1)">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4" /></svg>
                </button>
                <button type="button" class="sp-dock-order-btn" :disabled="i === dockOrder.length - 1"
                  :aria-label="t('settings.dock.order.moveDown')" :title="t('settings.dock.order.moveDown')"
                  @click="moveDockEntry(id, 1)">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4" /></svg>
                </button>
              </span>
            </li>
          </ul>
        </template>

        <template v-if="activeSettingsTab === 'dashboard'">
          <!-- ── Layout ── -->
          <h3 class="sp-section-label">{{ t('settings.dashboard.layout.label') }}</h3>

          <!-- README first row -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dashboard-readme-first">
              <input id="setting-dashboard-readme-first" type="checkbox" class="sp-checkbox"
                :checked="settings.dashboardReadmeFirst"
                @change="updateSetting('dashboardReadmeFirst', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dashboard.readmeFirst.label') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.dashboard.readmeFirst.help') }}</span>
          </div>

          <!-- Hide contributors row -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dashboard-hide-contributors">
              <input id="setting-dashboard-hide-contributors" type="checkbox" class="sp-checkbox"
                :checked="settings.dashboardHideContributors"
                @change="updateSetting('dashboardHideContributors', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dashboard.hideContributors.label') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.dashboard.hideContributors.help') }}</span>
          </div>

          <!-- Hide activity row -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dashboard-hide-activity">
              <input id="setting-dashboard-hide-activity" type="checkbox" class="sp-checkbox"
                :checked="settings.dashboardHideActivity"
                @change="updateSetting('dashboardHideActivity', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dashboard.hideActivity.label') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.dashboard.hideActivity.help') }}</span>
          </div>

          <!-- Hide README -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-dashboard-hide-readme">
              <input id="setting-dashboard-hide-readme" type="checkbox" class="sp-checkbox"
                :checked="settings.dashboardHideReadme"
                @change="updateSetting('dashboardHideReadme', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.dashboard.hideReadme.label') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.dashboard.hideReadme.help') }}</span>
          </div>
        </template>

        <!-- ═══ GIT ═══ -->
        <template v-if="activeSettingsTab === 'git'">
          <!-- Git path -->
          <div class="sp-row">
            <label class="sp-label" for="setting-git">{{ t('settings.gitPath') }}</label>
            <input id="setting-git" class="sp-input mono" type="text" :value="settings.gitPath"
              @input="updateSetting('gitPath', ($event.target as HTMLInputElement).value)"
              :placeholder="t('settings.gitPathAuto')" />
          </div>

          <!-- Default branch -->
          <div class="sp-row">
            <label class="sp-label" for="setting-branch">{{ t('settings.defaultBranch') }}</label>
            <input id="setting-branch" class="sp-input mono" type="text" :value="settings.defaultBranch"
              @input="updateSetting('defaultBranch', ($event.target as HTMLInputElement).value)" placeholder="main" />
          </div>

          <!-- Pull mode -->
          <div class="sp-row">
            <label class="sp-label" for="setting-pull-mode">{{ t('settings.pullMode') }}</label>
            <select id="setting-pull-mode" class="sp-select" :value="settings.pullMode"
              @change="onPullModeChange(($event.target as HTMLSelectElement).value as PullMode)">
              <option value="merge">{{ t('settings.pullMerge') }}</option>
              <option value="rebase">{{ t('settings.pullRebase') }}</option>
            </select>
          </div>

          <!-- Dirty-tree behavior on pull -->
          <div class="sp-row">
            <label class="sp-label" for="setting-pull-dirty">{{ t('settings.pullDirtyBehavior') }}</label>
            <select id="setting-pull-dirty" class="sp-select" :value="settings.pullDirtyBehavior"
              @change="onPullDirtyBehaviorChange(($event.target as HTMLSelectElement).value as PullDirtyBehavior)">
              <option value="autostash">{{ t('settings.pullDirtyAutostash') }}</option>
              <option value="ask">{{ t('settings.pullDirtyAsk') }}</option>
              <option value="refuse">{{ t('settings.pullDirtyRefuse') }}</option>
            </select>
            <span class="sp-hint">{{ t('settings.pullDirtyHint') }}</span>
          </div>

          <!-- Switch behavior -->
          <div class="sp-row">
            <label class="sp-label" for="setting-switch-behavior">{{ t('settings.switchBehavior') }}</label>
            <select id="setting-switch-behavior" class="sp-select" :value="settings.switchBehavior"
              @change="onSwitchBehaviorChange(($event.target as HTMLSelectElement).value as SwitchBehavior)">
              <option value="stash">{{ t('settings.switchStash') }}</option>
              <option value="ask">{{ t('settings.switchAsk') }}</option>
              <option value="refuse">{{ t('settings.switchRefuse') }}</option>
            </select>
          </div>

          <!-- Re-enable post-checkout "Update branch" reminders -->
          <div class="sp-row">
            <span class="sp-label">{{ t('settings.resetBranchUpdatePrompts') }}</span>
            <button class="btn btn--ghost sp-btn--sm" type="button" @click="onResetBranchUpdatePrompts">
              {{ t('settings.resetBranchUpdatePromptsBtn') }}
            </button>
            <span class="sp-hint">{{ t('settings.resetBranchUpdatePromptsHint') }}</span>
          </div>

          <!-- Commit signature -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-signature">
              <input id="setting-signature" type="checkbox" class="sp-checkbox" :checked="settings.commitSignature"
                @change="onSignatureChange" />
              <span>{{ t('settings.commitSignature') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.commitSignatureHint') }}</span>
          </div>

          <!-- Live repo watcher (v3.10.0) -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-live-repo-watcher">
              <input id="setting-live-repo-watcher" type="checkbox" class="sp-checkbox"
                :checked="settings.liveRepoWatcher"
                @change="updateSetting('liveRepoWatcher', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.liveRepoWatcher') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.liveRepoWatcherHint') }}</span>
          </div>

          <!-- Auto fast-forward after fetch -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-auto-fast-forward">
              <input id="setting-auto-fast-forward" type="checkbox" class="sp-checkbox"
                :checked="settings.autoFastForward"
                @change="updateSetting('autoFastForward', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.autoFastForward') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.autoFastForwardHint') }}</span>
          </div>

          <!-- Blame diff algorithm -->
          <div class="sp-row">
            <label class="sp-label" for="setting-blame-algo">{{ t('settings.blameAlgorithm') }}</label>
            <select id="setting-blame-algo" class="sp-select" :value="settings.blameAlgorithm"
              @change="updateSetting('blameAlgorithm', ($event.target as HTMLSelectElement).value as BlameAlgorithm)">
              <option value="histogram">histogram {{ t('settings.blameAlgoRecommended') }}</option>
              <option value="patience">patience</option>
              <option value="minimal">minimal</option>
              <option value="myers">myers</option>
            </select>
            <span class="sp-hint">{{ t('settings.blameAlgorithmHint') }}</span>
          </div>

          <!-- Secrets scanner (v3.5.0) -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-secrets-scanner">
              <input id="setting-secrets-scanner" type="checkbox" class="sp-checkbox"
                :checked="settings.secretsScannerEnabled"
                @change="updateSetting('secretsScannerEnabled', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.secretsScannerEnabled') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.secretsScannerEnabledHint') }}</span>
          </div>
          <div class="sp-row" v-if="settings.secretsScannerEnabled">
            <label class="sp-label" for="setting-secrets-entropy">{{ t('settings.secretsEntropyThreshold') }}</label>
            <input id="setting-secrets-entropy" class="sp-input mono" type="number" min="0" max="8" step="0.1"
              :value="settings.secretsEntropyThreshold"
              @input="updateSetting('secretsEntropyThreshold', Number(($event.target as HTMLInputElement).value))" />
            <span class="sp-hint">{{ t('settings.secretsEntropyThresholdHint') }}</span>
          </div>

          <!-- Statistiques tier locales (recoverable-before-model) -->
          <h3 class="sp-section-label">{{ t('settings.tierStats.title') }}</h3>
          <span class="sp-hint">{{ t('settings.tierStats.hint') }}</span>
          <div v-if="tierStats.totalHunks === 0" class="sp-row">
            <span class="sp-hint">{{ t('settings.tierStats.empty') }}</span>
          </div>
          <template v-else>
            <div class="sp-row sp-tier-grid">
              <div class="sp-tier-cell">
                <span class="sp-tier-value mono">{{ tierStats.filesRecorded }}</span>
                <span class="sp-hint">{{ t('settings.tierStats.files') }}</span>
              </div>
              <div class="sp-tier-cell">
                <span class="sp-tier-value mono">{{ tierStats.totalHunks }}</span>
                <span class="sp-hint">{{ t('settings.tierStats.hunks') }}</span>
              </div>
              <div class="sp-tier-cell">
                <span class="sp-tier-value mono">{{ tierStats.tiers.byTier.trivial }}</span>
                <span class="sp-hint">{{ t('settings.tierStats.trivial') }}</span>
              </div>
              <div class="sp-tier-cell">
                <span class="sp-tier-value mono">{{ tierStats.tiers.byTier.advancedDeterministic }}</span>
                <span class="sp-hint">{{ t('settings.tierStats.advanced') }}</span>
              </div>
              <div class="sp-tier-cell">
                <span class="sp-tier-value mono">{{ tierStats.tiers.byTier.model }}</span>
                <span class="sp-hint">{{ t('settings.tierStats.model') }}</span>
              </div>
              <div class="sp-tier-cell">
                <span class="sp-tier-value mono">{{ tierStats.tiers.byTier.unresolved }}</span>
                <span class="sp-hint">{{ t('settings.tierStats.unresolved') }}</span>
              </div>
            </div>
            <div class="sp-row" v-if="tierStats.tiers.residual > 0">
              <span class="sp-label">{{ t('settings.tierStats.recoverable') }}</span>
              <span class="sp-tier-value mono">{{ tierRecoverablePct }}%</span>
            </div>
            <div class="sp-row sp-tier-footer">
              <span class="sp-hint" v-if="tierSinceLabel">{{ t('settings.tierStats.since', tierSinceLabel) }}</span>
              <button class="btn btn--ghost sp-btn--sm" type="button" @click="resetTierStats">{{ t('settings.tierStats.reset') }}</button>
            </div>
          </template>

          <!-- Inactive branch threshold -->
          <div class="sp-row">
            <label class="sp-label" for="setting-inactive-days">{{ t('settings.git.inactiveDays') }}</label>
            <div class="sp-range-row">
              <input id="setting-inactive-days" class="sp-range" type="range" min="0" max="180" step="7"
                :value="settings.inactiveBranchDays"
                @input="updateSetting('inactiveBranchDays', Number(($event.target as HTMLInputElement).value))" />
              <span class="sp-range-value mono">
                {{ settings.inactiveBranchDays === 0 ? t('settings.git.inactiveDaysOff') :
                  t('settings.git.inactiveDaysValue', settings.inactiveBranchDays) }}
              </span>
            </div>
            <span class="sp-hint">{{ t('settings.git.inactiveDaysHint') }}</span>
          </div>

          <!-- The folders GitWand may use -->
          <h3 class="sp-section-label">{{ t('openedRepos.title') }}</h3>
          <OpenedReposSection />

          <!-- ── Identités ── -->
          <div ref="identitiesSection" class="sp-group">
            <div class="sp-group__head">
              <span class="sp-group__label">{{ t('settings.git.identities') }}</span>
              <button v-if="!showIdentityForm" class="sp-group__action" @click="openAddIdentity">
                <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.5"
                  aria-hidden="true">
                  <path d="M8 3v10M3 8h10" />
                </svg>
                {{ t('settings.git.identityAdd') }}
              </button>
            </div>

            <div class="sp-group__body">
              <div v-if="identities.length === 0 && !showIdentityForm" class="sp-group__empty">
                {{ t('settings.git.identitiesEmpty') }}
              </div>

              <div v-for="p in identities" :key="p.id" class="sp-group__row">
                <div class="sp-group__row-info">
                  <span class="sp-group__row-name sp-profile-name">{{ p.label }}</span>
                  <span class="sp-group__row-meta sp-profile-meta mono">{{ p.gitName }} &lt;{{ p.gitEmail }}&gt;</span>
                </div>
                <div class="sp-group__row-aside">
                  <span v-if="p.gpgKey" class="sp-tag">GPG</span>
                  <button class="sp-ghost-btn" @click="openEditIdentity(p)" :title="t('settings.git.identityEdit')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5">
                      <path d="M11.5 2.5l2 2L5 13H3v-2L11.5 2.5z" />
                    </svg>
                  </button>
                  <button class="sp-ghost-btn sp-ghost-btn--danger" @click="deleteIdentity(p.id)"
                    :title="t('settings.git.identityDelete')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5">
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </div>
              </div>

              <div v-if="showIdentityForm" class="sp-group__form">
                <div class="sp-group__form-grid">
                  <div class="sp-field">
                    <label class="sp-field__label">{{ t('settings.git.identityLabel') }}</label>
                    <input class="sp-input sp-input--sm" v-model="identityForm.label" placeholder="Ex. Perso" />
                  </div>
                  <div class="sp-field">
                    <label class="sp-field__label">{{ t('settings.git.identityName') }}</label>
                    <input class="sp-input sp-input--sm" v-model="identityForm.gitName" placeholder="Jean Dupont" />
                  </div>
                  <div class="sp-field sp-field--wide">
                    <label class="sp-field__label">{{ t('settings.git.identityEmail') }}</label>
                    <input class="sp-input sp-input--sm" v-model="identityForm.gitEmail" placeholder="jean@example.com"
                      type="email" />
                  </div>
                  <div class="sp-field sp-field--wide">
                    <label class="sp-field__label">{{ t('settings.git.identityGpg') }} <span
                        class="sp-field__optional">— optionnel</span></label>
                    <input class="sp-input sp-input--sm mono" v-model="identityForm.gpgKey" placeholder="ABC123…" />
                  </div>
                </div>
                <div class="sp-group__form-footer">
                  <button class="btn btn--ghost sp-btn--sm" @click="showIdentityForm = false">{{ t('common.cancel')
                  }}</button>
                  <button class="btn btn--primary sp-btn--sm" @click="saveIdentityForm">{{ t('common.save') }}</button>
                </div>
              </div>
            </div>
          </div>

          <!-- Which identity commits: global default + this project's own choice -->
          <template v-if="identities.length > 0">
            <div class="sp-field">
              <label class="sp-field__label" for="setting-identity-default">{{ t('settings.git.identityDefault') }}</label>
              <select id="setting-identity-default" class="sp-select" :value="settings.activeIdentityId ?? ''"
                @change="onDefaultIdentityChange">
                <option value="">{{ t('commit.identityDefault') }}</option>
                <option v-for="p in identities" :key="p.id" :value="p.id">{{ p.label }} — {{ p.gitEmail }}</option>
              </select>
              <span class="sp-hint">{{ t('settings.git.identityDefaultHint') }}</span>
            </div>
            <div v-if="props.cwd" class="sp-field">
              <label class="sp-field__label" for="setting-identity-project">
                {{ t('settings.git.identityProject', projectName) }}
              </label>
              <select id="setting-identity-project" class="sp-select" :value="projectIdentityId ?? ''"
                @change="onProjectIdentityChange">
                <option value="">{{ t('commit.identityFollowDefault') }}</option>
                <option v-for="p in identities" :key="p.id" :value="p.id">{{ p.label }} — {{ p.gitEmail }}</option>
              </select>
              <span class="sp-hint">{{ t('settings.git.identityProjectHint') }}</span>
            </div>
          </template>

          <!-- ── Templates de commit ── -->
          <div class="sp-group">
            <div class="sp-group__head">
              <span class="sp-group__label">{{ t('settings.git.templates') }}</span>
              <div v-if="!showTemplateForm" class="sp-group__actions">
                <button class="sp-group__action" @click="openAddTemplate">
                  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.5"
                    aria-hidden="true">
                    <path d="M8 3v10M3 8h10" />
                  </svg>
                  {{ t('settings.git.templateAdd') }}
                </button>
                <button v-if="props.cwd" class="sp-group__action sp-group__action--muted"
                  @click="doImportFromGitMessage" :disabled="importingTemplate">
                  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"
                    aria-hidden="true">
                    <path d="M8 2v8M4 7l4 4 4-4" />
                    <path d="M2 13h12" />
                  </svg>
                  {{ importingTemplate ? '…' : t('settings.git.templateImport') }}
                </button>
              </div>
            </div>

            <div class="sp-group__body">
              <div v-if="templateImportError !== null" class="sp-connect-error">
                {{ t('settings.git.templateImportFailed', templateImportError) }}
              </div>
              <div v-else-if="templateImportNone" class="sp-hint">
                {{ t('settings.git.templateImportNone') }}
              </div>
              <div v-if="templates.length === 0 && !showTemplateForm" class="sp-group__empty">
                {{ t('settings.git.templatesEmpty') }}
              </div>

              <div v-for="tmpl in templates" :key="tmpl.id" class="sp-group__row">
                <div class="sp-group__row-info">
                  <span class="sp-group__row-name">{{ tmpl.name }}</span>
                  <span class="sp-group__row-meta mono">{{ tmpl.subject || '—' }}</span>
                </div>
                <div class="sp-group__row-aside">
                  <button class="sp-ghost-btn" @click="openEditTemplate(tmpl)" :title="t('settings.git.identityEdit')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5">
                      <path d="M11.5 2.5l2 2L5 13H3v-2L11.5 2.5z" />
                    </svg>
                  </button>
                  <button class="sp-ghost-btn sp-ghost-btn--danger" @click="removeTemplate(tmpl.id)"
                    :title="t('settings.git.identityDelete')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5">
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </div>
              </div>

              <div v-if="showTemplateForm" class="sp-group__form">
                <div class="sp-group__form-grid">
                  <div class="sp-field sp-field--wide">
                    <label class="sp-field__label">{{ t('settings.git.templateName') }}</label>
                    <input class="sp-input sp-input--sm" v-model="templateForm.name"
                      placeholder="Ex. Conventional commit" />
                  </div>
                  <div class="sp-field sp-field--wide">
                    <label class="sp-field__label">{{ t('settings.git.templateSubject') }}</label>
                    <input class="sp-input sp-input--sm mono" v-model="templateForm.subject"
                      placeholder="feat(${cursor}): " />
                  </div>
                  <div class="sp-field sp-field--wide">
                    <label class="sp-field__label">{{ t('settings.git.templateBody') }} <span
                        class="sp-field__optional">— optionnel</span></label>
                    <textarea class="sp-textarea sp-input--sm mono" v-model="templateForm.body"
                      placeholder="Corps du commit…" rows="3" />
                  </div>
                </div>
                <div class="sp-group__form-footer">
                  <button class="btn btn--ghost sp-btn--sm" @click="showTemplateForm = false">{{ t('common.cancel')
                  }}</button>
                  <button class="btn btn--primary sp-btn--sm" @click="saveTemplateForm">{{ t('common.save') }}</button>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- ═══ ÉDITEUR ═══ -->
        <template v-if="activeSettingsTab === 'editor'">
          <!-- External editor -->
          <div class="sp-row">
            <label class="sp-label" for="setting-editor">{{ t('settings.editor') }}</label>
            <input id="setting-editor" class="sp-input mono" type="text" :value="settings.editor"
              @input="updateSetting('editor', ($event.target as HTMLInputElement).value)"
              :placeholder="t('settings.editorPlaceholder')" />
          </div>

          <!-- Diff display -->
          <div class="sp-row">
            <label class="sp-label" for="setting-diff-mode">{{ t('settings.diffDisplay') }}</label>
            <select id="setting-diff-mode" class="sp-select" :value="settings.diffMode"
              @change="onDiffModeChange(($event.target as HTMLSelectElement).value as DiffMode)">
              <option value="inline">{{ t('settings.diffInline') }}</option>
              <option value="side-by-side">{{ t('settings.diffSideBySide') }}</option>
            </select>
          </div>

          <!-- Font size -->
          <div class="sp-row">
            <label class="sp-label" for="setting-font-size">{{ t('settings.fontSize') }}</label>
            <div class="sp-range-row">
              <input id="setting-font-size" class="sp-range" type="range" min="10" max="18" step="1"
                :value="settings.fontSize"
                @input="onFontSizeChange(Number(($event.target as HTMLInputElement).value))" />
              <span class="sp-range-value mono">{{ settings.fontSize }}px</span>
            </div>
          </div>

          <!-- Tab size -->
          <div class="sp-row">
            <label class="sp-label" for="setting-tab-size">{{ t('settings.tabSize') }}</label>
            <select id="setting-tab-size" class="sp-select" :value="settings.tabSize"
              @change="onTabSizeChange(Number(($event.target as HTMLSelectElement).value))">
              <option :value="2">2 {{ t('settings.spaces') }}</option>
              <option :value="4">4 {{ t('settings.spaces') }}</option>
              <option :value="8">8 {{ t('settings.spaces') }}</option>
            </select>
          </div>

        </template>

        <!-- ═══ TERMINAL ═══ -->
        <template v-if="activeSettingsTab === 'terminal'">
          <!-- Layout mode -->
          <div class="sp-row">
            <label class="sp-label" for="setting-terminal-mode">{{ t('terminal.menuLayout') }}</label>
            <select id="setting-terminal-mode" class="sp-select" :value="settings.terminalMode"
              @change="setTerminalLayout(($event.target as HTMLSelectElement).value as 'floating' | 'bottom' | 'fullscreen')">
              <option value="floating">{{ t('terminal.modeFloating') }}</option>
              <option value="bottom">{{ t('terminal.modeBottom') }}</option>
              <option value="fullscreen">{{ t('terminal.modeFullscreen') }}</option>
            </select>
          </div>

          <!-- Claude Code hooks (consent: installed only on a click) -->
          <div class="sp-row">
            <span id="setting-claude-hooks-label" class="sp-label">{{ tw('hooks.setting') }}</span>
            <span class="sp-hint" role="status">{{ hooksRow.stateText.value }}</span>
            <span v-if="hooksRow.status.value?.state === 'unreadable'" class="sp-hint sp-hint--warning">{{ tw('hooks.unreadable') }}</span>
            <details v-if="hooksRow.status.value && hooksRow.status.value.state !== 'installed' && hooksRow.status.value.state !== 'unreadable'" class="sp-hooks-disclosure">
              <summary>{{ tw('hooks.disclosure') }}</summary>
              <p class="sp-hint mono">{{ hooksRow.status.value.path }}</p>
              <pre class="sp-hooks-json mono" tabindex="0">{{ JSON.stringify(hooksRow.status.value.planned, null, 2) }}</pre>
            </details>
            <span v-if="hooksRow.error.value" class="sp-hint sp-hint--warning" role="alert">{{ hooksRow.error.value }}</span>
            <span v-if="hooksRow.note.value && hooksRow.status.value?.state === 'installed'" class="sp-hint" role="status">{{ hooksRow.note.value }}</span>
            <div v-if="hooksRow.status.value" id="setting-claude-hooks-actions" class="sp-preview-actions" tabindex="-1" role="group" aria-labelledby="setting-claude-hooks-label">
              <button v-if="hooksRow.status.value.state === 'absent' || hooksRow.status.value.state === 'outdated'"
                type="button" class="btn btn--primary sp-btn--sm" :disabled="hooksRow.blocked.value" @click="hooksAct(hooksRow.install, $event)">
                {{ tw('hooks.install') }}
              </button>
              <button v-if="hooksRow.status.value.state === 'installed' || hooksRow.status.value.state === 'outdated'"
                type="button" class="btn btn--ghost sp-btn--sm" :disabled="hooksRow.blocked.value" @click="hooksAct(hooksRow.remove, $event)">
                {{ tw('hooks.remove') }}
              </button>
            </div>
          </div>

          <!-- Hide on menu switch -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-terminal-hide-on-nav">
              <input id="setting-terminal-hide-on-nav" type="checkbox" class="sp-checkbox"
                :checked="settings.terminalHideOnNav"
                @change="updateSetting('terminalHideOnNav', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('terminal.menuHideOnNav') }}</span>
            </label>
          </div>

          <!-- Terminal font size -->
          <div class="sp-row">
            <label class="sp-label" for="setting-terminal-font-size">{{ t('settings.terminalFontSize') }}</label>
            <div class="sp-range-row">
              <input id="setting-terminal-font-size" class="sp-range" type="range" min="10" max="24" step="1"
                :value="settings.terminalFontSize"
                @input="updateSetting('terminalFontSize', Math.max(10, Math.min(24, Number(($event.target as HTMLInputElement).value))))" />
              <span class="sp-range-value mono">{{ settings.terminalFontSize }}px</span>
            </div>
          </div>

          <!-- Terminal shell override -->
          <div class="sp-row">
            <label class="sp-label" for="setting-terminal-shell">{{ t('settings.terminalShell') }}</label>
            <input id="setting-terminal-shell" class="sp-input mono" type="text" :value="settings.terminalShell"
              @input="updateSetting('terminalShell', ($event.target as HTMLInputElement).value)"
              :placeholder="t('settings.terminalShellHint')" />
          </div>

          <!-- Right-click context menu -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-terminal-context-menu">
              <input id="setting-terminal-context-menu" type="checkbox" class="sp-checkbox"
                :checked="settings.terminalContextMenu"
                @change="updateSetting('terminalContextMenu', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.terminalContextMenu') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.terminalContextMenuHint') }}</span>
          </div>

          <!-- Copy on select -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-terminal-copy-on-select">
              <input id="setting-terminal-copy-on-select" type="checkbox" class="sp-checkbox"
                :checked="settings.terminalCopyOnSelect"
                @change="updateSetting('terminalCopyOnSelect', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.terminalCopyOnSelect') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.terminalCopyOnSelectHint') }}</span>
          </div>

          <!-- Paste on right-click -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-terminal-paste-right-click">
              <input id="setting-terminal-paste-right-click" type="checkbox" class="sp-checkbox"
                :checked="settings.terminalPasteOnRightClick"
                @change="updateSetting('terminalPasteOnRightClick', ($event.target as HTMLInputElement).checked)" />
              <span>{{ t('settings.terminalPasteOnRightClick') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.terminalPasteOnRightClickHint') }}</span>
          </div>
        </template>

        <!-- ═══ INTELLIGENCE ARTIFICIELLE ═══ -->
        <template v-if="activeSettingsTab === 'ai'">
          <h3 class="sp-section-label">{{ t('settings.sectionLabel.ai') }}</h3>

          <!-- Enable AI -->
          <div class="sp-row sp-row--checkbox">
            <label class="sp-checkbox-label" for="setting-ai-enabled">
              <input id="setting-ai-enabled" type="checkbox" class="sp-checkbox" :checked="settings.aiEnabled"
                @change="onAIEnabledChange" />
              <span>{{ t('settings.aiEnable') }}</span>
            </label>
            <span class="sp-hint">{{ t('settings.aiEnableHint') }}</span>
          </div>

          <template v-if="settings.aiEnabled">
            <!-- Provider -->
            <div class="sp-row">
              <label class="sp-label" for="setting-ai-provider">{{ t('settings.aiProviderLabel') }}</label>
              <select id="setting-ai-provider" class="sp-select" :value="settings.aiProvider"
                @change="onAIProviderChange(($event.target as HTMLSelectElement).value as AIProvider)">
                <option value="claude">{{ t('settings.aiProviderClaude') }}</option>
                <option value="claude-code-cli">
                  {{ t('settings.aiProviderClaudeCli') }}{{ claudeCliInfo && !claudeCliInfo.found ?
                    t('settings.aiProviderClaudeCliNotFound') : '' }}
                </option>
                <option value="codex-cli">
                  {{ t('settings.aiProviderCodexCli') }}{{ codexCliInfo && !codexCliInfo.found ?
                    t('settings.aiProviderCodexCliNotFound') : '' }}
                </option>
                <option value="opencode-cli">
                  {{ t('settings.aiProviderOpencodeCli') }}{{ opencodeCliInfo && !opencodeCliInfo.found ?
                    t('settings.aiProviderOpencodeCliNotFound') : '' }}
                </option>
                <option value="copilot-cli">
                  {{ t('settings.aiProviderCopilotCli') }}{{ copilotCliInfo && !copilotCliInfo.found ?
                    t('settings.aiProviderCopilotCliNotFound') : '' }}
                </option>
                <option value="antigravity-cli">
                  {{ t('settings.aiProviderAntigravityCli') }}{{ antigravityCliInfo && !antigravityCliInfo.found ?
                    t('settings.aiProviderAntigravityCliNotFound') : '' }}
                </option>
                <option value="openai-compat">{{ t('settings.aiProviderOpenAiCompat') }}</option>
                <!-- Selectable when the check failed with a reason (a remote
                     address not allowed yet): its Test button lives in the
                     Ollama section, which needs the provider selected. -->
                <option value="ollama" :disabled="!ollamaAvailable && !ollamaError && !ollamaChecking">
                  {{ t('settings.aiProviderOllama') }}{{ ollamaAvailable ? '' : t('settings.aiProviderOllamaNotFound')
                  }}
                </option>
              </select>
            </div>

            <!-- v3.7.0 review-round fix (finding #13b): useAIProvider.ts's isAvailable
                 falls through to the local Claude Code CLI when the selected provider
                 is genuinely misconfigured (a confirmed, intentional fallback, not a
                 bug: no behavior change here, just an indicator so this isn't invisible
                 in the provider UI). -->
            <div
              v-if="claudeCliInfo?.found && ((settings.aiProvider === 'claude' && !aiKeyConfigured)
                || (settings.aiProvider === 'openai-compat' && !openAICompatUsable(settings.aiApiEndpoint)))"
              class="sp-row"
            >
              <span class="sp-hint">{{ t('settings.aiProviderCliFallbackHint') }}</span>
            </div>

            <!-- Claude provider -->
            <template v-if="settings.aiProvider === 'claude'">
              <!-- Auth mode selector -->
              <div class="sp-row">
                <div class="sp-label">{{ t('settings.aiAuthLabel') }}</div>
                <div class="sp-auth-toggle">
                  <button :class="['sp-auth-btn', { 'sp-auth-btn--active': claudeAuthMode === 'connect' }]"
                    @click="claudeAuthMode = 'connect'">
                    {{ t('settings.aiAuthConnect') }}
                  </button>
                  <button :class="['sp-auth-btn', { 'sp-auth-btn--active': claudeAuthMode === 'apikey' }]"
                    @click="claudeAuthMode = 'apikey'">
                    {{ t('settings.aiAuthApiKey') }}
                  </button>
                </div>
              </div>

              <!-- Connect flow -->
              <template v-if="claudeAuthMode === 'connect'">
                <div v-if="aiKeyWarning" class="sp-row sp-connect-error">
                  {{ aiKeyWarning }}
                  <button v-if="aiKey.legacyKeyStuck.value" class="sp-text-btn" @click="aiKey.discardLegacyKey()">{{ t('settings.aiLegacyKeyRemove') }}</button>
                </div>
                <div v-if="aiKeyConfigured" class="sp-row">
                  <div class="sp-connected-badge">
                    <span class="sp-connected-dot"></span>
                    <span>{{ t('settings.aiAuthConnected', maskedApiKey) }}</span>
                    <button class="sp-disconnect-btn" @click="disconnectClaude">{{ t('settings.aiAuthDisconnect')
                    }}</button>
                  </div>
                </div>
                <div v-else class="sp-row">
                  <div class="sp-connect-flow">
                    <!-- Step 1: Start -->
                    <div v-if="claudeConnectStep === 'idle'" class="sp-connect-start">
                      <button class="sp-connect-btn" @click="startClaudeConnect">
                        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor"
                          stroke-width="1.5">
                          <path d="M9 1C4.58 1 1 4.58 1 9s3.58 8 8 8 8-3.58 8-8-3.58-8-8-8z" />
                          <path d="M6 9h6M9 6v6" />
                        </svg>
                        {{ t('settings.aiConnectButton') }}
                      </button>
                      <span class="sp-hint">{{ t('settings.aiConnectHint') }}</span>
                    </div>

                    <!-- Step 2: Waiting for key -->
                    <div v-if="claudeConnectStep === 'waiting'" class="sp-connect-waiting">
                      <p class="sp-connect-instruction">
                        {{ t('settings.aiConnectInstruction1') }}<br />
                        {{ t('settings.aiConnectInstruction2') }}
                      </p>
                      <div class="sp-key-row">
                        <input v-model="claudeConnectKeyInput" class="sp-input mono sp-input--key" type="password"
                          placeholder="sk-ant-api03-..."
                          @keydown.enter="validateAndSaveClaudeKey(claudeConnectKeyInput)" />
                        <button class="sp-connect-save-btn" :disabled="!claudeConnectKeyInput.trim()"
                          @click="validateAndSaveClaudeKey(claudeConnectKeyInput)">
                          {{ t('settings.aiConnectSave') }}
                        </button>
                      </div>
                      <div v-if="claudeConnectError" class="sp-connect-error">{{ claudeConnectError }}</div>
                      <button class="sp-text-btn" @click="claudeConnectStep = 'idle'">{{ t('settings.aiConnectCancel')
                      }}</button>
                    </div>

                    <!-- Step 3: Success -->
                    <div v-if="claudeConnectStep === 'success'" class="sp-connect-success">
                      {{ t('settings.aiConnectSuccess') }}
                    </div>

                    <!-- Step 3b: Error -->
                    <div v-if="claudeConnectStep === 'error'" class="sp-connect-error-block">
                      <div class="sp-connect-error">{{ claudeConnectError }}</div>
                      <button class="sp-text-btn" @click="claudeConnectStep = 'waiting'">{{ t('settings.aiConnectRetry')
                      }}</button>
                    </div>
                  </div>
                </div>
              </template>

              <!-- Manual API key mode -->
              <template v-if="claudeAuthMode === 'apikey'">
                <div class="sp-row">
                  <label class="sp-label" for="setting-ai-key">{{ t('settings.aiApiKeyLabel') }}</label>
                  <div class="sp-key-row">
                    <input id="setting-ai-key" class="sp-input mono sp-input--key"
                      :type="showApiKey ? 'text' : 'password'" v-model="apiKeyDraft"
                      autocomplete="off" @change="saveApiKeyDraft"
                      :placeholder="maskedApiKey || 'sk-ant-api03-...'" />
                    <button class="sp-key-toggle" @click="showApiKey = !showApiKey"
                      :title="showApiKey ? t('settings.aiHideKey') : t('settings.aiShowKey')">
                      <svg v-if="showApiKey" width="16" height="16" viewBox="0 0 16 16" fill="none"
                        stroke="currentColor" stroke-width="1.3">
                        <path d="M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4z" />
                        <circle cx="8" cy="8" r="2" />
                      </svg>
                      <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                        stroke-width="1.3">
                        <path d="M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4z" />
                        <circle cx="8" cy="8" r="2" />
                        <path d="M3 13L13 3" stroke-width="1.5" />
                      </svg>
                    </button>
                  </div>
                  <div v-if="aiKeyConfigured" class="sp-key-stored">
                    <span class="sp-hint">{{ t('settings.aiApiKeyStored', maskedApiKey) }}</span>
                    <button class="sp-text-btn" @click="clearApiKey">{{ t('settings.aiAuthDisconnect') }}</button>
                  </div>
                  <div v-if="aiKeyWarning" class="sp-connect-error">
                    {{ aiKeyWarning }}
                    <button v-if="aiKey.legacyKeyStuck.value" class="sp-text-btn" @click="aiKey.discardLegacyKey()">{{ t('settings.aiLegacyKeyRemove') }}</button>
                  </div>
                  <div v-if="apiKeyError" class="sp-connect-error">{{ apiKeyError }}</div>
                  <span class="sp-hint">{{ t('settings.aiApiKeyAvailable') }} <a
                      href="https://console.anthropic.com/settings/keys" target="_blank"
                      class="sp-link">console.anthropic.com</a></span>
                </div>
              </template>

            </template>

            <!-- Claude Code CLI provider (piggyback on user's subscription) -->
            <template v-if="settings.aiProvider === 'claude-code-cli'">
              <div class="sp-row">
                <div class="sp-label">{{ t('settings.aiCliStatus') }}</div>
                <div class="sp-cli-status">
                  <template v-if="claudeCliDetecting">
                    <span class="sp-hint">{{ t('settings.aiCliDetecting') }}</span>
                  </template>
                  <template v-else-if="!claudeCliInfo || !claudeCliInfo.found">
                    <div class="sp-connect-error-block">
                      <div class="sp-connect-error">
                        {{ t('settings.aiCliNotFound') }} <code>claude</code> {{ t('settings.aiCliNotFoundSuffix') }}
                      </div>
                      <span class="sp-hint">
                        {{ t('settings.aiCliInstallHint') }}
                        <code>npm install -g @anthropic-ai/claude-code</code>
                        {{ t('settings.aiCliInstallHintSuffix') }}
                      </span>
                      <button class="sp-text-btn" @click="runClaudeCliDetect">{{ t('settings.aiCliRedetect') }}</button>
                    </div>
                  </template>
                  <template v-else-if="claudeCliInfo.logged_in">
                    <div class="sp-connected-badge">
                      <span class="sp-connected-dot"></span>
                      <span>{{ t('settings.aiCliConnected', claudeCliInfo.version || 'claude') }}</span>
                      <button class="sp-disconnect-btn" @click="runClaudeCliDetect">{{ t('settings.aiCliRedetect')
                      }}</button>
                    </div>
                    <span class="sp-hint">{{ t('settings.aiCliConnectedHint') }}</span>
                  </template>
                  <template v-else-if="claudeCliInfo.status === 'detected'">
                    <!-- R6/#6 — Detected but auth NOT verified. We no
                         longer send an unsolicited `claude -p ping` prompt
                         at panel mount (would bill the user's account for
                         a check they didn't ask for). Auth is verified
                         implicitly on first real use. -->
                    <div class="sp-connected-badge">
                      <span class="sp-connected-dot sp-connected-dot--neutral"></span>
                      <span>{{ t('settings.aiCliDetected', claudeCliInfo.version || 'claude') }}</span>
                      <button class="sp-disconnect-btn" @click="runClaudeCliDetect">{{ t('settings.aiCliRedetect')
                      }}</button>
                    </div>
                    <span class="sp-hint">{{ t('settings.aiCliDetectedHint') }}</span>
                  </template>
                  <template v-else>
                    <div class="sp-connect-error-block">
                      <div class="sp-connect-error">
                        {{ t('settings.aiCliNotAuthenticated') }}
                      </div>
                      <span class="sp-hint">{{ claudeCliInfo.detail || t('settings.aiCliLoginHint') }}</span>
                      <button class="sp-connect-btn" :disabled="claudeCliLoginLoading" @click="runClaudeCliLogin">
                        {{ claudeCliLoginLoading ? t('settings.aiCliLoginWaiting') : t('settings.aiCliLoginButton') }}
                      </button>
                    </div>
                  </template>
                </div>
              </div>

              <div v-if="claudeCliInfo?.logged_in" class="sp-info-box">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                  <circle cx="8" cy="8" r="7" />
                  <path d="M8 7v4" stroke-linecap="round" />
                  <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
                </svg>
                <p>{{ t('settings.aiCliInfoBox') }}</p>
              </div>
            </template>

            <!-- Codex CLI provider (v2.0) — same shape as Claude CLI block -->
            <template v-if="settings.aiProvider === 'codex-cli'">
              <div class="sp-row">
                <div class="sp-label">{{ t('settings.aiCliStatus') }}</div>
                <div class="sp-cli-status">
                  <template v-if="codexCliDetecting">
                    <span class="sp-hint">{{ t('settings.aiCliDetecting') }}</span>
                  </template>
                  <template v-else-if="!codexCliInfo || !codexCliInfo.found">
                    <div class="sp-connect-error-block">
                      <div class="sp-connect-error">
                        {{ t('settings.aiCliNotFound') }} <code>codex</code> {{ t('settings.aiCliNotFoundSuffix') }}
                      </div>
                      <span class="sp-hint">
                        {{ t('settings.aiCliInstallHint') }}
                        <code>npm install -g @openai/codex</code>
                        {{ t('settings.aiCliInstallHintSuffix') }}
                      </span>
                      <button class="sp-text-btn" @click="runCodexCliDetect">{{ t('settings.aiCliRedetect') }}</button>
                    </div>
                  </template>
                  <template v-else-if="codexCliInfo.logged_in">
                    <div class="sp-connected-badge">
                      <span class="sp-connected-dot"></span>
                      <span>{{ t('settings.aiCliConnected', codexCliInfo.version || 'codex') }}</span>
                      <button class="sp-disconnect-btn" @click="runCodexCliDetect">{{ t('settings.aiCliRedetect')
                      }}</button>
                    </div>
                    <span class="sp-hint">{{ t('settings.aiCodexCliConnectedHint') }}</span>
                  </template>
                  <template v-else-if="codexCliInfo.status === 'detected'">
                    <!-- Detected, auth not verified — see Claude block above. -->
                    <div class="sp-connected-badge">
                      <span class="sp-connected-dot sp-connected-dot--neutral"></span>
                      <span>{{ t('settings.aiCliDetected', codexCliInfo.version || 'codex') }}</span>
                      <button class="sp-disconnect-btn" @click="runCodexCliDetect">{{ t('settings.aiCliRedetect')
                      }}</button>
                    </div>
                    <span class="sp-hint">{{ t('settings.aiCliDetectedHint') }}</span>
                  </template>
                  <template v-else>
                    <div class="sp-connect-error-block">
                      <div class="sp-connect-error">
                        {{ t('settings.aiCliNotAuthenticated') }}
                      </div>
                      <span class="sp-hint">{{ codexCliInfo.detail || t('settings.aiCodexCliLoginHint') }}</span>
                      <button class="sp-text-btn" @click="runCodexCliDetect">{{ t('settings.aiCliRedetect') }}</button>
                    </div>
                  </template>
                </div>
              </div>

              <div v-if="codexCliInfo?.logged_in" class="sp-info-box">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                  <circle cx="8" cy="8" r="7" />
                  <path d="M8 7v4" stroke-linecap="round" />
                  <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
                </svg>
                <p>{{ t('settings.aiCodexCliInfoBox') }}</p>
              </div>
            </template>

            <!-- opencode CLI provider (v2.17) — same shape as the Codex block -->
            <template v-if="settings.aiProvider === 'opencode-cli'">
              <div class="sp-row">
                <div class="sp-label">{{ t('settings.aiCliStatus') }}</div>
                <div class="sp-cli-status">
                  <template v-if="opencodeCliDetecting">
                    <span class="sp-hint">{{ t('settings.aiCliDetecting') }}</span>
                  </template>
                  <template v-else-if="!opencodeCliInfo || !opencodeCliInfo.found">
                    <div class="sp-connect-error-block">
                      <div class="sp-connect-error">
                        {{ t('settings.aiCliNotFound') }} <code>opencode</code> {{ t('settings.aiCliNotFoundSuffix') }}
                      </div>
                      <span class="sp-hint">
                        {{ t('settings.aiCliInstallHint') }}
                        <code>npm install -g opencode-ai</code>
                        {{ t('settings.aiCliInstallHintSuffix') }}
                      </span>
                      <button class="sp-text-btn" @click="runOpencodeCliDetect">{{ t('settings.aiCliRedetect') }}</button>
                    </div>
                  </template>
                  <template v-else>
                    <!-- Detected. Auth is provider-scoped inside opencode and
                         verified implicitly on first use; we don't ping. -->
                    <div class="sp-connected-badge">
                      <span class="sp-connected-dot sp-connected-dot--neutral"></span>
                      <span>{{ t('settings.aiCliDetected', opencodeCliInfo.version || 'opencode') }}</span>
                      <button class="sp-disconnect-btn" @click="runOpencodeCliDetect">{{ t('settings.aiCliRedetect')
                      }}</button>
                    </div>
                    <span class="sp-hint">{{ t('settings.aiOpencodeCliDetectedHint') }}</span>
                  </template>
                </div>
              </div>

              <div v-if="opencodeCliInfo?.found" class="sp-info-box">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                  <circle cx="8" cy="8" r="7" />
                  <path d="M8 7v4" stroke-linecap="round" />
                  <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
                </svg>
                <p>{{ t('settings.aiOpencodeCliInfoBox') }}</p>
              </div>
            </template>

            <!-- GitHub Copilot CLI provider — same shape as the opencode block -->
            <template v-if="settings.aiProvider === 'copilot-cli'">
              <div class="sp-row">
                <div class="sp-label">{{ t('settings.aiCliStatus') }}</div>
                <div class="sp-cli-status">
                  <template v-if="copilotCliDetecting">
                    <span class="sp-hint">{{ t('settings.aiCliDetecting') }}</span>
                  </template>
                  <template v-else-if="!copilotCliInfo || !copilotCliInfo.found">
                    <div class="sp-connect-error-block">
                      <div class="sp-connect-error">
                        {{ t('settings.aiCliNotFound') }} <code>copilot</code> {{ t('settings.aiCliNotFoundSuffix') }}
                      </div>
                      <span class="sp-hint">
                        {{ t('settings.aiCliInstallHint') }}
                        <code>npm install -g @github/copilot</code>
                        {{ t('settings.aiCliInstallHintSuffix') }}
                      </span>
                      <button class="sp-text-btn" @click="runCopilotCliDetect">{{ t('settings.aiCliRedetect') }}</button>
                    </div>
                  </template>
                  <template v-else>
                    <!-- Detected. Auth is managed by Copilot itself and
                         verified implicitly on first use; we don't ping. -->
                    <div class="sp-connected-badge">
                      <span class="sp-connected-dot sp-connected-dot--neutral"></span>
                      <span>{{ t('settings.aiCliDetected', copilotCliInfo.version || 'copilot') }}</span>
                      <button class="sp-disconnect-btn sp-disconnect-btn--neutral" @click="runCopilotCliDetect">{{ t('settings.aiCliRedetect')
                      }}</button>
                    </div>
                    <span class="sp-hint">{{ t('settings.aiCopilotCliDetectedHint') }}</span>
                  </template>
                </div>
              </div>

              <div v-if="copilotCliInfo?.found" class="sp-info-box">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                  <circle cx="8" cy="8" r="7" />
                  <path d="M8 7v4" stroke-linecap="round" />
                  <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
                </svg>
                <p>{{ t('settings.aiCopilotCliInfoBox') }}</p>
              </div>
            </template>

            <!-- Antigravity CLI provider — same shape as the Copilot block -->
            <template v-if="settings.aiProvider === 'antigravity-cli'">
              <div class="sp-row">
                <div class="sp-label">{{ t('settings.aiCliStatus') }}</div>
                <div class="sp-cli-status">
                  <template v-if="antigravityCliDetecting">
                    <span class="sp-hint">{{ t('settings.aiCliDetecting') }}</span>
                  </template>
                  <template v-else-if="!antigravityCliInfo || !antigravityCliInfo.found">
                    <div class="sp-connect-error-block">
                      <div class="sp-connect-error">
                        {{ t('settings.aiCliNotFound') }} <code>agy</code> {{ t('settings.aiCliNotFoundSuffix') }}
                      </div>
                      <span class="sp-hint">
                        {{ t('settings.aiCliInstallHint') }}
                        <code>curl -fsSL https://antigravity.google/cli/install.sh | bash</code>
                        {{ t('settings.aiCliInstallHintSuffix') }}
                      </span>
                      <button class="sp-text-btn" @click="runAntigravityCliDetect">{{ t('settings.aiCliRedetect') }}</button>
                    </div>
                  </template>
                  <template v-else>
                    <!-- Detected. Auth is managed by Antigravity itself and
                         verified implicitly on first use; we don't ping. -->
                    <div class="sp-connected-badge">
                      <span class="sp-connected-dot sp-connected-dot--neutral"></span>
                      <span>{{ t('settings.aiCliDetected', antigravityCliInfo.version || 'antigravity') }}</span>
                      <button class="sp-disconnect-btn sp-disconnect-btn--neutral" @click="runAntigravityCliDetect">{{ t('settings.aiCliRedetect')
                      }}</button>
                    </div>
                    <span class="sp-hint">{{ t('settings.aiAntigravityCliDetectedHint') }}</span>
                  </template>
                </div>
              </div>

              <div v-if="antigravityCliInfo?.found" class="sp-info-box">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                  <circle cx="8" cy="8" r="7" />
                  <path d="M8 7v4" stroke-linecap="round" />
                  <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
                </svg>
                <p>{{ t('settings.aiAntigravityCliInfoBox') }}</p>
              </div>
            </template>

            <!-- OpenAI-compatible provider -->
            <template v-if="settings.aiProvider === 'openai-compat'">
              <div class="sp-row">
                <label class="sp-label" for="setting-ai-endpoint">{{ t('settings.aiCompatEndpoint') }}</label>
                <input id="setting-ai-endpoint" class="sp-input mono" type="text" :value="settings.aiApiEndpoint"
                  @input="updateSetting('aiApiEndpoint', ($event.target as HTMLInputElement).value)"
                  @blur="onEndpointBlur"
                  placeholder="https://api.openai.com/v1" />
                <span class="sp-hint">{{ t('settings.aiCompatEndpointHint') }}</span>
              </div>

              <div class="sp-row">
                <label class="sp-label" for="setting-ai-key-compat">{{ t('settings.aiCompatApiKey') }}</label>
                <div class="sp-key-row">
                  <input id="setting-ai-key-compat" class="sp-input mono sp-input--key"
                    :type="showApiKey ? 'text' : 'password'" v-model="apiKeyDraft"
                    autocomplete="off" @change="saveApiKeyDraft"
                    :placeholder="maskedApiKey || 'sk-...'" />
                  <button class="sp-key-toggle" @click="showApiKey = !showApiKey"
                    :title="showApiKey ? t('settings.aiHideKey') : t('settings.aiShowKey')">
                    <svg v-if="showApiKey" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.3">
                      <path d="M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4z" />
                      <circle cx="8" cy="8" r="2" />
                    </svg>
                    <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.3">
                      <path d="M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4z" />
                      <circle cx="8" cy="8" r="2" />
                      <path d="M3 13L13 3" stroke-width="1.5" />
                    </svg>
                  </button>
                </div>
                <span v-if="!aiKeyConfigured" class="sp-hint">{{ t('settings.aiCompatApiKeyOptional') }}</span>
                <div v-if="aiKeyConfigured" class="sp-key-stored">
                  <span class="sp-hint">{{ t('settings.aiApiKeyStored', maskedApiKey) }}</span>
                  <button class="sp-text-btn" @click="clearApiKey">{{ t('settings.aiAuthDisconnect') }}</button>
                </div>
                <div v-if="aiKeyWarning" class="sp-connect-error">
                  {{ aiKeyWarning }}
                  <button v-if="aiKey.legacyKeyStuck.value" class="sp-text-btn" @click="aiKey.discardLegacyKey()">{{ t('settings.aiLegacyKeyRemove') }}</button>
                </div>
                <div v-if="apiKeyError" class="sp-connect-error">{{ apiKeyError }}</div>
              </div>

            </template>

            <!-- Model + effort picker. The list is fetched from the provider
                 (Anthropic / OpenAI-compatible `models` endpoint, `opencode
                 models`, `agy models`, `copilot help config`, `codex debug
                 models`) or curated
                 (Claude Code aliases); an
                 empty list falls back to free-text entry. -->
            <template v-if="hasModelPicker">
              <div class="sp-row">
                <div class="sp-label-row">
                  <label class="sp-label" for="setting-ai-model">{{ t('settings.aiModelLabel') }}</label>
                  <span class="sp-label-aside">(<button class="sp-text-btn sp-label-aside__btn"
                      :disabled="modelsLoading" @click="loadModels(true)">{{ t('settings.aiModelCliRefresh') }}</button>)</span>
                </div>
                <select v-if="modelOptions.length > 0" id="setting-ai-model" class="sp-select"
                  :value="currentModel"
                  @change="onModelChange(($event.target as HTMLSelectElement).value)">
                  <option v-if="isCliAgentProvider" value="">{{ t('settings.aiModelCliDefault') }}</option>
                  <option v-else-if="!currentModelOption && currentModel" :value="currentModel">{{ currentModel }}</option>
                  <option v-for="m in modelOptions" :key="m.id" :value="m.id">{{ modelOptionLabel(m) }}</option>
                </select>
                <input v-else id="setting-ai-model" class="sp-input mono" type="text"
                  :value="currentModel"
                  @input="onModelChange(($event.target as HTMLInputElement).value)"
                  :placeholder="settings.aiProvider === 'openai-compat' ? 'gpt-4o' : t('settings.aiModelCliPlaceholder')" />
                <span class="sp-hint">
                  <template v-if="modelsLoading">{{ t('settings.aiModelCliLoading') }}</template>
                  <template v-else-if="modelsError">{{ t('settings.aiModelsFetchError', modelsError) }}</template>
                  <template v-else-if="isCliAgentProvider">{{ t('settings.aiModelCliHint') }}</template>
                  <template v-else>{{ t('settings.aiModelsFetchedHint') }}</template>
                </span>
              </div>

              <div v-if="effortOptions.length > 0" class="sp-row">
                <label class="sp-label" for="setting-ai-effort">{{ t('settings.aiEffortLabel') }}</label>
                <select id="setting-ai-effort" class="sp-select" :value="currentEffort"
                  @change="onEffortChange(($event.target as HTMLSelectElement).value)">
                  <option value="">{{ t('settings.aiEffortDefault') }}</option>
                  <option v-for="e in effortOptions" :key="e" :value="e">{{ e }}</option>
                </select>
                <span class="sp-hint">{{ t('settings.aiEffortHint') }}</span>
              </div>
            </template>

            <!-- Ollama provider -->
            <template v-if="settings.aiProvider === 'ollama'">
              <div class="sp-row">
                <label class="sp-label" for="setting-ai-ollama-url">{{ t('settings.aiOllamaUrl') }}</label>
                <div class="sp-key-row">
                  <input id="setting-ai-ollama-url" class="sp-input mono sp-input--key" type="text"
                    :value="settings.aiOllamaUrl"
                    @input="updateSetting('aiOllamaUrl', ($event.target as HTMLInputElement).value)"
                    placeholder="http://localhost:11434" />
                  <button class="sp-key-toggle" @click="detectOllama(true)" :title="t('settings.aiOllamaTest')">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.3">
                      <path d="M14 8A6 6 0 112 8" />
                      <path d="M14 8l-2-2m2 2l-2 2" />
                    </svg>
                  </button>
                </div>
                <span class="sp-hint" :class="{ 'sp-hint--ok': ollamaAvailable }">
                  {{ ollamaAvailable ? t('settings.aiOllamaConnected', ollamaModels.length) :
                    ollamaChecking ? t('settings.aiOllamaChecking') :
                    ollamaError || t('settings.aiOllamaNotConnected') }}
                </span>
              </div>

              <div class="sp-row" v-if="ollamaAvailable">
                <label class="sp-label" for="setting-ai-ollama-model">{{ t('settings.aiModelLabel') }}</label>
                <select v-if="ollamaModels.length > 0" id="setting-ai-ollama-model" class="sp-select"
                  :value="settings.aiOllamaModel"
                  @change="updateSetting('aiOllamaModel', ($event.target as HTMLSelectElement).value)">
                  <option v-for="model in ollamaModels" :key="model" :value="model">{{ model }}</option>
                </select>
                <input v-else id="setting-ai-ollama-model" class="sp-input mono" type="text"
                  :value="settings.aiOllamaModel"
                  @input="updateSetting('aiOllamaModel', ($event.target as HTMLInputElement).value)"
                  placeholder="codellama" />
              </div>
            </template>

            <!-- ─── AI history (v3.11.1) ─────────────────── -->
            <div class="sp-section-divider sp-section-divider--inner"></div>
            <div class="sp-group">
              <div class="sp-group__head">
                <div class="sp-group__head-text">
                  <span class="sp-group__label">{{ t('settings.aiHistory.title') }}</span>
                  <span class="sp-group__sublabel">{{ t('settings.aiHistory.hint') }}</span>
                </div>
              </div>

              <div class="sp-row sp-row--checkbox">
                <label class="sp-checkbox-label" for="setting-ai-history-enabled">
                  <input id="setting-ai-history-enabled" type="checkbox" class="sp-checkbox"
                    :checked="settings.aiHistoryEnabled"
                    @change="updateSetting('aiHistoryEnabled', ($event.target as HTMLInputElement).checked)" />
                  <span>{{ t('settings.aiHistory.enabled') }}</span>
                </label>
                <span class="sp-hint">{{ t('settings.aiHistory.enabledHint') }}</span>
              </div>

              <div v-if="settings.aiHistoryEnabled" class="sp-row">
                <label class="sp-label" for="setting-ai-history-budget">{{ t('settings.aiHistory.budget') }}</label>
                <input id="setting-ai-history-budget" class="sp-input mono" type="number" min="200" max="8000" step="100"
                  :value="settings.aiHistoryBudgetTokens"
                  @change="updateSetting('aiHistoryBudgetTokens', clampHistoryBudget(Number(($event.target as HTMLInputElement).value)))" />
                <span class="sp-hint">{{ t('settings.aiHistory.budgetHint') }}</span>
              </div>
            </div>

            <!-- ─── Review AI (E3, v3.6.0) ─────────────────── -->
            <div class="sp-section-divider sp-section-divider--inner"></div>
            <div class="sp-group">
              <div class="sp-group__head">
                <div class="sp-group__head-text">
                  <span class="sp-group__label">{{ t('settings.reviewAi.title') }}</span>
                  <span class="sp-group__sublabel">{{ t('settings.reviewAi.hint') }}</span>
                </div>
              </div>

              <div class="sp-row sp-row--checkbox">
                <label class="sp-checkbox-label" for="setting-review-ai-pre-review">
                  <input id="setting-review-ai-pre-review" type="checkbox" class="sp-checkbox"
                    :checked="settings.reviewAiPreReview"
                    @change="updateSetting('reviewAiPreReview', ($event.target as HTMLInputElement).checked)" />
                  <span>{{ t('settings.reviewAi.preReview') }}</span>
                </label>
                <span class="sp-hint">{{ t('settings.reviewAi.preReviewHint') }}</span>
              </div>

              <template v-if="settings.reviewAiPreReview">
                <div class="sp-row">
                  <label class="sp-label" for="setting-review-ai-threshold">{{ t('settings.reviewAi.threshold') }}</label>
                  <div class="sp-range-row">
                    <input id="setting-review-ai-threshold" type="range" class="sp-range" min="0" max="100" step="5"
                      :value="settings.reviewAiConfidenceThreshold"
                      @input="updateSetting('reviewAiConfidenceThreshold', Number(($event.target as HTMLInputElement).value))" />
                    <span class="sp-range-value">{{ settings.reviewAiConfidenceThreshold }}</span>
                  </div>
                  <span class="sp-hint">{{ t('settings.reviewAi.thresholdHint') }}</span>
                </div>

                <div class="sp-row">
                  <label class="sp-label" for="setting-review-ai-cap">{{ t('settings.reviewAi.cap') }}</label>
                  <input id="setting-review-ai-cap" type="number" class="sp-input" min="1" max="50" step="1"
                    :value="settings.reviewAiMaxFindings"
                    @input="updateSetting('reviewAiMaxFindings', Number(($event.target as HTMLInputElement).value))" />
                  <span class="sp-hint">{{ t('settings.reviewAi.capHint') }}</span>
                </div>
              </template>

              <div class="sp-row sp-row--checkbox">
                <label class="sp-checkbox-label" for="setting-review-ai-summary">
                  <input id="setting-review-ai-summary" type="checkbox" class="sp-checkbox"
                    :checked="settings.reviewAiSummary"
                    @change="updateSetting('reviewAiSummary', ($event.target as HTMLInputElement).checked)" />
                  <span>{{ t('settings.reviewAi.summary') }}</span>
                </label>
                <span class="sp-hint">{{ t('settings.reviewAi.summaryHint') }}</span>
              </div>
            </div>

            <!-- ─── Commit Review (v3.7.0) ─────────────────── -->
            <div class="sp-section-divider sp-section-divider--inner"></div>
            <div class="sp-group">
              <div class="sp-group__head">
                <div class="sp-group__head-text">
                  <span class="sp-group__label">{{ t('settings.commitReview.title') }}</span>
                  <span class="sp-group__sublabel">{{ t('settings.commitReview.hint') }}</span>
                </div>
              </div>

              <div class="sp-row sp-row--checkbox">
                <label class="sp-checkbox-label" for="setting-commit-review-enabled">
                  <input id="setting-commit-review-enabled" type="checkbox" class="sp-checkbox"
                    :checked="settings.commitReviewEnabled"
                    @change="updateSetting('commitReviewEnabled', ($event.target as HTMLInputElement).checked)" />
                  <span>{{ t('settings.commitReview.enabled') }}</span>
                </label>
                <span class="sp-hint">{{ t('settings.commitReview.enabledHint') }}</span>
                <span class="sp-hint">{{ t('settings.commitReview.rcOverrideHint') }}</span>
              </div>

              <!-- commitReviewAutoReReview (Task 3, v3.7.0) — now wired to the
                   "Fix with agent" one-shot re-review trigger
                   (useCommitReview.armReReview / onStagedSetChanged). Shown
                   only when Commit Review itself is on, matching the shape
                   of the master switch it depends on. -->
              <div v-if="settings.commitReviewEnabled" class="sp-row sp-row--checkbox">
                <label class="sp-checkbox-label" for="setting-commit-review-auto-re-review">
                  <input id="setting-commit-review-auto-re-review" type="checkbox" class="sp-checkbox"
                    :checked="settings.commitReviewAutoReReview"
                    @change="updateSetting('commitReviewAutoReReview', ($event.target as HTMLInputElement).checked)" />
                  <span>{{ t('settings.commitReview.autoReReview') }}</span>
                </label>
                <span class="sp-hint">{{ t('settings.commitReview.autoReReviewHint') }}</span>
              </div>
            </div>

            <!-- ─── Resolution confidence bar (v3.11) ──────── -->
            <div class="sp-section-divider sp-section-divider--inner"></div>
            <div class="sp-group">
              <div class="sp-group__head">
                <div class="sp-group__head-text">
                  <span class="sp-group__label">{{ t('settings.resolution.title') }}</span>
                  <span class="sp-group__sublabel">{{ t('settings.resolution.subtitle') }}</span>
                </div>
              </div>

              <div class="sp-row">
                <label class="sp-label" for="setting-min-confidence-score">
                  {{ t('settings.resolution.minConfidenceScore') }}
                </label>
                <select
                  id="setting-min-confidence-score"
                  class="sp-select"
                  :value="String(settings.resolution.minConfidenceScore)"
                  @change="updateSetting('resolution', { minConfidenceScore: Number(($event.target as HTMLSelectElement).value) })"
                >
                  <option value="0">{{ t('settings.resolution.barOff') }}</option>
                  <option value="60">60%</option>
                  <option value="75">75%</option>
                  <option value="90">90%</option>
                  <option value="95">95%</option>
                </select>
                <span class="sp-hint">{{ t('settings.resolution.minConfidenceScoreHint') }}</span>
              </div>
            </div>

            <!-- ─── Time Machine (v3.8) ────────────────────── -->
            <div class="sp-section-divider sp-section-divider--inner"></div>
            <div class="sp-group">
              <div class="sp-group__head">
                <div class="sp-group__head-text">
                  <span class="sp-group__label">{{ t('timeMachine.settingsTitle') }}</span>
                  <span class="sp-group__sublabel">{{ t('timeMachine.subtitle') }}</span>
                </div>
              </div>

              <div class="sp-row sp-row--checkbox">
                <label class="sp-checkbox-label" for="setting-snapshots-enabled">
                  <input id="setting-snapshots-enabled" type="checkbox" class="sp-checkbox"
                    :checked="settings.snapshotsEnabled"
                    @change="updateSetting('snapshotsEnabled', ($event.target as HTMLInputElement).checked)" />
                  <span>{{ t('timeMachine.settingsEnabled') }}</span>
                </label>
                <span class="sp-hint">{{ t('timeMachine.settingsEnabledHint') }}</span>
              </div>

              <div class="sp-row" v-if="settings.snapshotsEnabled">
                <label class="sp-label" for="setting-snapshot-retention">{{ t('timeMachine.settingsRetentionDays') }}</label>
                <input id="setting-snapshot-retention" type="number" class="sp-input" min="1" max="365" step="1"
                  :value="settings.snapshotRetentionDays"
                  @input="updateClampedSetting('snapshotRetentionDays', ($event.target as HTMLInputElement).value, 1, 365)" />
              </div>

              <div class="sp-row" v-if="settings.snapshotsEnabled">
                <label class="sp-label" for="setting-snapshot-max">{{ t('timeMachine.settingsMaxCount') }}</label>
                <input id="setting-snapshot-max" type="number" class="sp-input" min="10" max="2000" step="10"
                  :value="settings.snapshotMaxCount"
                  @input="updateClampedSetting('snapshotMaxCount', ($event.target as HTMLInputElement).value, 10, 2000)" />
              </div>

              <div class="sp-row sp-row--checkbox" v-if="settings.snapshotsEnabled">
                <label class="sp-checkbox-label" for="setting-snapshot-ai-labels">
                  <input id="setting-snapshot-ai-labels" type="checkbox" class="sp-checkbox"
                    :checked="settings.snapshotAiLabels"
                    @change="updateSetting('snapshotAiLabels', ($event.target as HTMLInputElement).checked)" />
                  <span>{{ t('timeMachine.settingsAiLabels') }}</span>
                </label>
              </div>
            </div>

            <!-- Allowed AI endpoints: the origins the user allowed when asked -->
            <div class="sp-row">
              <span class="sp-label">{{ t('settings.aiAllowedEndpoints') }}</span>
              <span class="sp-hint">{{ t('settings.aiAllowedEndpointsHint') }}</span>
              <p v-if="allowedAi.origins.value.length === 0 && (allowedAi.loading.value || !allowedAi.error.value)" class="sp-hint">
                {{ allowedAi.loading.value ? t('common.loading') : t('settings.aiAllowedEndpointsEmpty') }}
              </p>
              <ul v-else-if="allowedAi.origins.value.length > 0" class="sp-allowed-endpoints">
                <li v-for="origin in allowedAi.origins.value" :key="origin" class="sp-allowed-endpoint">
                  <code class="mono">{{ origin }}</code>
                  <button class="sp-text-btn" :disabled="allowedAi.revoking.value !== null"
                    @click="allowedAi.revoke(origin)">{{ t('settings.aiAllowedEndpointsRevoke') }}</button>
                </li>
              </ul>
              <div v-if="allowedAi.error.value" class="sp-connect-error">{{ allowedAi.error.value }}</div>
            </div>

            <!-- AI info box -->
            <div class="sp-info-box">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                <circle cx="8" cy="8" r="7" />
                <path d="M8 7v4" stroke-linecap="round" />
                <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
              </svg>
              <p>{{ t('settings.aiPrivacyNote') }}</p>
            </div>
          </template>

          <!-- ─── AI fallback (v2.5 — .gitwandrc per-repo) ─────── -->
          <h3 class="sp-section-label">{{ t('settings.ai.fallback.title') }}</h3>

          <!-- No repo open → disable the entire block with an info message -->
          <div v-if="!llmFallbackHasRepo" class="sp-info-box">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
              <circle cx="8" cy="8" r="7" />
              <path d="M8 7v4" stroke-linecap="round" />
              <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
            </svg>
            <p>{{ t('settings.ai.fallback.noRepo.message') }}</p>
          </div>

          <template v-else>
            <!-- Enable toggle + disclaimer -->
            <div class="sp-row sp-row--checkbox">
              <label class="sp-checkbox-label" for="setting-llm-fallback-enabled">
                <input id="setting-llm-fallback-enabled" type="checkbox" class="sp-checkbox"
                  :checked="llmFallback.enabled" :disabled="llmFallbackLoading" @change="onLlmFallbackEnabledChange" />
                <span>{{ t('settings.ai.fallback.enable.label') }}</span>
              </label>
              <span class="sp-hint">{{ t('settings.ai.fallback.enable.help') }}</span>
            </div>

            <div v-if="llmFallback.enabled" class="sp-warning-box">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
                <path d="M8 1.5L1 14h14L8 1.5z" stroke-linejoin="round" />
                <path d="M8 6v4" stroke-linecap="round" />
                <circle cx="8" cy="12" r="0.7" fill="currentColor" stroke="none" />
              </svg>
              <p>{{ t('settings.ai.fallback.warning') }}</p>
            </div>

            <!-- Policy conflict warning -->
            <div v-if="llmFallback.enabled && llmFallbackPolicyConflict" class="sp-info-box sp-info-box--warning">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
                <circle cx="8" cy="8" r="7" />
                <path d="M8 5v4" stroke-linecap="round" />
                <circle cx="8" cy="11.5" r="0.7" fill="currentColor" stroke="none" />
              </svg>
              <p>{{ t('settings.ai.fallback.policyConflict.warning') }}</p>
            </div>

            <template v-if="llmFallback.enabled">
              <!-- Provider -->
              <div class="sp-row">
                <label class="sp-label" for="setting-llm-fallback-provider">{{ t('settings.ai.fallback.provider.label')
                }}</label>
                <select id="setting-llm-fallback-provider" class="sp-select" :value="llmFallback.provider"
                  @change="onLlmFallbackProviderChange(($event.target as HTMLSelectElement).value as LlmFallbackProvider)">
                  <option value="claude">{{ t('settings.aiProviderClaude') }}</option>
                  <option value="claude-code-cli">{{ t('settings.aiProviderClaudeCli') }}</option>
                  <option value="codex-cli">{{ t('settings.aiProviderCodexCli') }}</option>
                  <option value="opencode-cli">{{ t('settings.aiProviderOpencodeCli') }}</option>
                  <option value="copilot-cli">{{ t('settings.aiProviderCopilotCli') }}</option>
                  <option value="antigravity-cli">{{ t('settings.aiProviderAntigravityCli') }}</option>
                  <option value="openai-compat">{{ t('settings.aiProviderOpenAiCompat') }}</option>
                  <option value="ollama">{{ t('settings.aiProviderOllama') }}</option>
                  <option value="mcp">MCP (Claude Code / Cursor)</option>
                </select>
              </div>

              <!-- Min post-merge score (slider 50-100) -->
              <div class="sp-row">
                <label class="sp-label" for="setting-llm-fallback-min-score">{{ t('settings.ai.fallback.minScore.label')
                }}</label>
                <div class="sp-range-row">
                  <input id="setting-llm-fallback-min-score" type="range" class="sp-range" min="50" max="100" step="1"
                    :value="llmFallback.minPostMergeScore"
                    @input="onLlmFallbackMinScoreChange(Number(($event.target as HTMLInputElement).value))" />
                  <span class="sp-range-value">{{ llmFallback.minPostMergeScore }}</span>
                </div>
                <span class="sp-hint">{{ t('settings.ai.fallback.minScore.help') }}</span>
              </div>

              <!-- Context lines (input number 10-200) -->
              <div class="sp-row">
                <label class="sp-label" for="setting-llm-fallback-context-lines">{{
                  t('settings.ai.fallback.contextLines.label') }}</label>
                <input id="setting-llm-fallback-context-lines" type="number" class="sp-input" min="10" max="200"
                  step="1" :value="llmFallback.contextLines"
                  @input="onLlmFallbackContextLinesChange(Number(($event.target as HTMLInputElement).value))" />
              </div>

              <!-- Min mode -->
              <div class="sp-row">
                <label class="sp-label" for="setting-llm-fallback-min-mode">{{ t('settings.ai.fallback.minMode.label')
                }}</label>
                <select id="setting-llm-fallback-min-mode" class="sp-select" :value="llmFallback.minMode"
                  @change="onLlmFallbackMinModeChange(($event.target as HTMLSelectElement).value as MinMode)">
                  <option value="off">off</option>
                  <option value="balanced">balanced</option>
                  <option value="strict">strict</option>
                </select>
              </div>
            </template>

            <!-- Save button (always visible when a repo is open) -->
            <div class="sp-row">
              <button class="bm-btn bm-btn--primary sp-llm-save-btn" :disabled="llmFallbackSaving || llmFallbackLoading || llmFallbackUnread"
                @click="saveLlmFallback">
                {{ llmFallbackSaving ? t('common.loading') : t('settings.ai.fallback.save.button') }}
              </button>
              <span v-if="llmFallbackSaveSuccess" class="sp-hint sp-hint--ok">{{ t('settings.ai.fallback.save.button')
              }} OK</span>
              <span v-if="llmFallbackSaveError" class="sp-connect-error">{{ llmFallbackSaveError }}</span>
            </div>
          </template>
        </template>

        <!-- ═══ AI TEMPLATES ═══ -->
        <template v-if="activeSettingsTab === 'aiTemplates'">
          <!-- Commit message language -->
          <div v-if="aiTemplateKind === 'commit'" class="sp-row">
            <label class="sp-label" for="setting-commit-lang">{{ t('settings.commitMessageLang') }}</label>
            <select id="setting-commit-lang" class="sp-select" :value="settings.commitMessageLang || 'en'"
              @change="updateSetting('commitMessageLang', ($event.target as HTMLSelectElement).value)">
              <option v-for="loc in supportedLocales" :key="loc" :value="loc">{{ localeLabels[loc] }}</option>
            </select>
            <span class="sp-hint">{{ t('settings.commitMessageLangHint') }}</span>
            <span class="sp-hint">{{ t('settings.aiTemplates.langDefaultNote') }}</span>
            <span class="sp-hint">{{ t('settings.aiTemplates.langOverrideNote') }}</span>
          </div>

          <!-- PR AI language -->
          <div v-if="aiTemplateKind === 'pr'" class="sp-row">
            <label class="sp-label" for="setting-pr-ai-lang">{{ t('settings.prAiLanguage') }}</label>
            <select id="setting-pr-ai-lang" class="sp-select" :value="settings.prDescriptionLang || 'en'"
              @change="updateSetting('prDescriptionLang', ($event.target as HTMLSelectElement).value)">
              <option v-for="loc in supportedLocales" :key="loc" :value="loc">{{ localeLabels[loc] }}</option>
            </select>
            <span class="sp-hint">{{ t('settings.prAiLanguageHint') }}</span>
            <span class="sp-hint">{{ t('settings.aiTemplates.langDefaultNote') }}</span>
            <span class="sp-hint">{{ t('settings.aiTemplates.langOverrideNote') }}</span>
          </div>

          <!-- Release notes language -->
          <div v-if="aiTemplateKind === 'releaseNotes'" class="sp-row">
            <label class="sp-label" for="setting-release-notes-lang">{{ t('settings.releaseNotesLang') }}</label>
            <select id="setting-release-notes-lang" class="sp-select" :value="settings.releaseNotesLang || 'en'"
              @change="updateSetting('releaseNotesLang', ($event.target as HTMLSelectElement).value)">
              <option v-for="loc in supportedLocales" :key="loc" :value="loc">{{ localeLabels[loc] }}</option>
            </select>
            <span class="sp-hint">{{ t('settings.releaseNotesLangHint') }}</span>
            <span class="sp-hint">{{ t('settings.aiTemplates.langDefaultNote') }}</span>
            <span class="sp-hint">{{ t('settings.aiTemplates.langOverrideNote') }}</span>
          </div>

          <!-- ── Prompt templates ── -->
          <h3 class="sp-section-label">{{ t('settings.aiTemplates.promptTemplatesLabel') }}</h3>

          <div class="sp-group sp-group--ait">
            <div class="sp-group__head">
              <div class="sp-group__head-text">
                <span class="sp-group__sublabel">
                  {{ t(aiTemplateKindHint[aiTemplateKind]) }}
                  <span class="sp-ait-shared">{{ t('settings.aiTemplates.sharedNote') }}</span>
                </span>
              </div>
            </div>

            <div class="sp-group__body">
              <div class="sp-group__sep">{{ t('settings.aiTemplates.default') }}</div>

              <!-- Built-in templates (Default first): read-only, view + duplicate -->
              <div v-for="tpl in aiBuiltinTemplates" :key="tpl.id" class="sp-group__row sp-group__row--muted">
                <div class="sp-group__row-info">
                  <span class="sp-group__row-name sp-profile-name">{{ aiTemplateName(tpl) }}</span>
                  <span class="sp-group__row-meta sp-profile-meta">{{ aiTemplateMeta(tpl) }}</span>
                </div>
                <div class="sp-group__row-aside" style="opacity:1">
                  <span class="sp-tag">{{ t('settings.aiTemplates.builtinBadge') }}</span>
                  <button class="sp-ghost-btn" @click="openAiTemplateForm('view', tpl)"
                    :title="t('settings.aiTemplates.view')" :aria-label="t('settings.aiTemplates.view')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z" />
                      <circle cx="8" cy="8" r="2" />
                    </svg>
                  </button>
                  <button class="sp-ghost-btn" @click="duplicateAiTemplate(tpl)"
                    :title="t('settings.aiTemplates.duplicate')" :aria-label="t('settings.aiTemplates.duplicate')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5" stroke-linejoin="round">
                      <rect x="5" y="5" width="9" height="9" rx="1.5" />
                      <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" />
                    </svg>
                  </button>
                </div>
              </div>

              <div class="sp-group__sep">{{ t('settings.aiTemplates.customLabel') }}</div>

              <div v-if="aiUserTemplates.length === 0 && aiTemplateFormMode !== 'add'" class="sp-group__empty">
                {{ t('settings.aiTemplates.empty') }}
              </div>

              <!-- User templates: edit + duplicate + delete -->
              <div v-for="tpl in aiUserTemplates" :key="tpl.id" class="sp-group__row">
                <div class="sp-group__row-info">
                  <span class="sp-group__row-name sp-profile-name">{{ tpl.name }}</span>
                  <span class="sp-group__row-meta sp-profile-meta">{{ aiTemplateMeta(tpl) }}</span>
                </div>
                <div class="sp-group__row-aside">
                  <button class="sp-ghost-btn" @click="openAiTemplateForm('edit', tpl)"
                    :title="t('settings.aiTemplates.edit')" :aria-label="t('settings.aiTemplates.edit')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5">
                      <path d="M11.5 2.5l2 2L5 13H3v-2L11.5 2.5z" />
                    </svg>
                  </button>
                  <button class="sp-ghost-btn" @click="duplicateAiTemplate(tpl)"
                    :title="t('settings.aiTemplates.duplicate')" :aria-label="t('settings.aiTemplates.duplicate')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5" stroke-linejoin="round">
                      <rect x="5" y="5" width="9" height="9" rx="1.5" />
                      <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" />
                    </svg>
                  </button>
                  <button class="sp-ghost-btn sp-ghost-btn--danger" @click="deleteAiTemplate(tpl.id)"
                    :title="t('settings.aiTemplates.delete')" :aria-label="t('settings.aiTemplates.delete')">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                      stroke-width="1.5">
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </div>
              </div>

              <button v-if="!aiTemplateFormMode" class="sp-group__row sp-ait-add" @click="openAiTemplateForm('add')">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.5"
                  aria-hidden="true">
                  <path d="M8 3v10M3 8h10" />
                </svg>
                {{ t('settings.aiTemplates.add') }}
              </button>

              <!-- Add / edit / view form -->
              <div v-if="aiTemplateFormMode" class="sp-group__form">
                <div class="sp-group__form-grid sp-group__form-grid--1col">
                  <div class="sp-field">
                    <label class="sp-field__label">{{ t('settings.aiTemplates.formName') }}</label>
                    <input class="sp-input sp-input--sm" v-model="aiTemplateForm.name"
                      :readonly="aiTemplateFormMode === 'view'"
                      :placeholder="t('settings.aiTemplates.formName')" />
                  </div>
                  <div class="sp-field">
                    <label class="sp-field__label">{{ t('settings.aiTemplates.formDescription') }}</label>
                    <input class="sp-input sp-input--sm" v-model="aiTemplateForm.description"
                      :readonly="aiTemplateFormMode === 'view'"
                      :placeholder="t('settings.aiTemplates.formDescription')" />
                  </div>
                  <div class="sp-field">
                    <label class="sp-field__label">{{ t('settings.aiTemplates.formPrompt') }}</label>
                    <textarea class="sp-textarea sp-input--sm mono sp-ait-prompt" v-model="aiTemplateForm.systemPrompt"
                      :readonly="aiTemplateFormMode === 'view'"
                      :placeholder="t('settings.aiTemplates.formPromptPlaceholder')" rows="14" />
                    <span class="sp-field__hint">
                      {{ aiTemplateFormMode === 'view' ? t('settings.aiTemplates.readOnlyHint') : t('settings.aiTemplates.formLangHint') }}
                    </span>
                    <span v-if="aiTemplateKind === 'pr' && aiTemplateFormMode !== 'view'" class="sp-field__hint">
                      {{ t('settings.aiTemplates.prFormatHint') }}
                    </span>
                  </div>
                </div>
                <div class="sp-group__form-footer">
                  <template v-if="aiTemplateFormMode === 'view'">
                    <button class="btn btn--ghost sp-btn--sm" @click="closeAiTemplateForm">{{ t('common.close') }}</button>
                    <button class="btn btn--primary sp-btn--sm" @click="duplicateViewedAiTemplate">
                      {{ t('settings.aiTemplates.duplicate') }}
                    </button>
                  </template>
                  <template v-else>
                    <button class="btn btn--ghost sp-btn--sm" @click="closeAiTemplateForm">{{ t('common.cancel') }}</button>
                    <button class="btn btn--primary sp-btn--sm" @click="saveAiTemplateForm"
                      :disabled="!aiTemplateForm.name.trim() || !aiTemplateForm.systemPrompt.trim()">
                      {{ t('common.save') }}
                    </button>
                  </template>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- ═══ AUTOMATIONS ═══ -->
        <!-- ═══ ACCOUNTS ═══ -->
        <template v-if="activeSettingsTab === 'accounts'">
          <h3 class="sp-section-label">{{ t('settings.sectionLabel.accounts') }}</h3>
          <SettingsAccountsTab />
        </template>

        <!-- ═══ MCP ═══ -->
        <template v-if="activeSettingsTab === 'mcp'">
          <h3 class="sp-section-label">{{ t('settings.sectionLabel.mcp') }}</h3>
          <SettingsMcpTab :cwd="props.cwd" />
        </template>

        <template v-if="activeSettingsTab === 'automations'">
          <h3 class="sp-section-label">{{ t('settings.sectionLabel.automations') }}</h3>
          <AutomationsPanel />
        </template>

        <!-- ═══ HOOKS ═══ -->
        <template v-if="activeSettingsTab === 'hooks'">
          <HooksPanel v-if="props.cwd" :cwd="props.cwd" />
          <div v-else class="sp-logs-empty">{{ t('hooks.empty') }}</div>
        </template>

        <!-- ═══ LOGS ═══ -->
        <template v-if="activeSettingsTab === 'logs'">
          <div v-if="(props.errorLog?.length ?? 0) > 0" class="sp-logs-header">
            <div class="sp-logs-actions">
              <button class="bm-btn bm-btn--ghost" @click="copyAllLogs">
                {{ t('settings.logsCopyAll') }}
              </button>
              <button class="bm-btn bm-btn--ghost" @click="emit('clearLogs')">
                {{ t('settings.logsClear') }}
              </button>
            </div>
          </div>
          <div v-if="!props.errorLog?.length" class="sp-logs-empty">{{ t('settings.logsEmpty') }}</div>
          <ul v-else class="sp-logs-list">
            <!-- Newest entries first — the underlying buffer is append-only,
                 so we reverse a shallow copy at render time. -->
            <li v-for="entry in [...(props.errorLog ?? [])].reverse()"
              :key="entry.id ?? (entry.timestamp + ':' + entry.message)" class="sp-log-entry"
              :class="`sp-log-entry--${entry.level}`">
              <span class="sp-log-line">
                <span class="log-ts">{{ formatLogTimestamp(entry.timestamp) }}</span>
                <span class="log-level" :class="`log-level--${entry.level}`">{{ logLevelLabel(entry.level) }}</span>
                <span class="log-msg">{{ entry.message }}</span>
              </span>
              <div v-if="entry.context" class="sp-log-context">{{ entry.context }}</div>
            </li>
          </ul>
        </template>

      </div><!-- sp-content -->
    </div><!-- sp-layout -->
  </BaseModal>
</template>

<style scoped>
/* .sp-title-icon removed — use global .bm-title-icon from BaseModal instead */

/* ─── Two-column layout ────────────────────────────────── */
.sp-layout {
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* ─── Left nav sidebar ─────────────────────────────────── */
/* Mirrors HelpView's .help-nav / .help-nav__item look. */
.sp-nav {
  width: 220px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--color-border);
  padding: var(--space-5, 16px) 0 var(--space-3);
  overflow-y: auto;
}

.sp-nav-group {
  display: flex;
  flex-direction: column;
  gap: var(--space-1, 2px);
  padding: 0 var(--space-4, 12px) var(--space-5);
}

.sp-nav-group-label {
  display: block;
  padding: var(--space-2) var(--space-4, 12px);
  font-size: 12px;
  font-weight: var(--font-weight-bold, 700);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.07em;
  user-select: none;
}

.sp-nav-item {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  padding: var(--space-3, 6px) var(--space-4, 12px);
  border-radius: var(--radius-md, 6px);
  font-size: var(--font-size-base, 13px);
  font-weight: var(--font-weight-semibold, 600);
  color: var(--color-text);
  background: transparent;
  border: none;
  cursor: pointer;
  text-align: left;
  transition: background var(--transition-base), color var(--transition-base);
}

.sp-nav-item:hover {
  background: var(--color-bg-tertiary);
  color: var(--color-text);
}

.sp-nav-item--active,
.sp-nav-item--active:hover {
  background: var(--color-accent-soft, rgba(99, 102, 241, 0.1));
  color: var(--color-accent);
}

.sp-nav-item svg {
  flex-shrink: 0;
  opacity: 0.75;
}

.sp-nav-item--active svg,
.sp-nav-item:hover svg {
  opacity: 1;
}

.sp-nav-action:hover {
  color: var(--color-accent) !important;
  background: var(--color-accent-soft) !important;
}

.sp-nav-action:hover svg {
  opacity: 1;
  stroke: var(--color-accent);
}

.sp-nav-action--ok,
.sp-nav-action--ok:hover {
  color: var(--color-success) !important;
  background: var(--color-success-soft) !important;
}

.sp-nav-action--ok svg {
  stroke: var(--color-success) !important;
  opacity: 1 !important;
}

.sp-nav-action:disabled {
  opacity: 0.7;
  cursor: default;
}

@keyframes sp-spin {
  to {
    transform: rotate(360deg);
  }
}

.sp-nav-action-spin {
  animation: sp-spin 0.8s linear infinite;
}

.sp-nav-badge {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--color-error, #f38ba8);
  color: #fff;
  font-size: 10px;
  font-weight: var(--font-weight-semibold);
  line-height: 1;
}

.sp-nav-spacer {
  flex: 1;
}

/* Version centred both ways in the strip below the line. The negative
   bottom margin cancels .sp-nav's bottom padding so the strip is symmetric. */
.sp-nav-support {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  margin: 0 var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: none;
  border-radius: var(--radius-sm);
  background: none;
  font: inherit;
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  cursor: pointer;
}
.sp-nav-support:hover {
  background: var(--color-accent-soft);
  color: var(--color-text);
}
.sp-nav-support svg { color: var(--color-accent); }

.sp-nav-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  margin-bottom: calc(-1 * var(--space-3));
  padding: var(--space-3) var(--space-5);
  font-size: 11px;
  font-weight: var(--font-weight-semibold);
  color: var(--color-text-muted);
  border-top: 1px solid var(--color-border);
  margin-top: var(--space-2);
}

/* ─── Right content area ───────────────────────────────── */
/* Content is capped at 1200px wide, but the scroll container itself spans
   to the window edge so the scrollbar sits at the far right. The cap comes
   from a growing right padding: % padding resolves against .sp-layout's
   width, so (100% - 220px nav) is this element's width, and subtracting
   the 1200px cap and the left padding leaves exactly 1200px of content —
   the same as HelpView's .help-content__inner. Base padding matches
   HelpView's .help-content. */
.sp-content {
  flex: 1;
  min-width: 0;
  padding: var(--space-8, 32px) var(--space-10, 48px);
  padding-right: max(var(--space-10, 48px), calc(100% - 220px - 1200px - var(--space-10, 48px)));
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  overflow-y: auto;
}

/* Mirrors HelpView's .help-section__title / .help-section__intro. The
   header's margin stacks on .sp-content's gap for extra air before the
   first setting. */
.sp-page-header {
  padding-bottom: var(--space-7);
  border-bottom: 1px solid var(--color-border);
}

.sp-page-title {
  font-size: var(--font-size-2xl, 20px);
  font-weight: var(--font-weight-bold, 700);
  color: var(--color-text);
  line-height: 1.2;
  margin: 0 0 var(--space-1, 2px);
}

.sp-page-intro {
  font-size: var(--font-size-lg, 14px);
  color: var(--color-text-muted);
  line-height: 1.6;
  margin: 0;
}

.sp-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.sp-tier-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 16px;
}

.sp-tier-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sp-tier-value {
  font-size: 15px;
  font-weight: 600;
}

.sp-tier-footer {
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.sp-tier-footer .btn {
  margin-left: auto;
  white-space: nowrap;
  flex-shrink: 0;
}


.sp-label {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

/* Section title inside a tab (accent bar on the left). Distinct from
   .sp-label, which every form-field label uses. AutomationsPanel's
   .aup-section-title mirrors it. */
.sp-section-label {
  margin: var(--space-6) 0 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding-left: var(--space-4);
  border-left: 2px solid var(--color-accent);
  line-height: 1.2;
}

/* First section right under the header line: tighter top spacing. */
.sp-page-header + .sp-section-label {
  margin-top: var(--space-4);
}

/* Label with a small inline action after it — "MODEL (Refresh)". */
.sp-label-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}

.sp-label-aside {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}

.sp-label-aside__btn {
  font-size: inherit;
}

.sp-label-aside__btn:disabled {
  opacity: 0.5;
  cursor: default;
}

/* Dock — position row: checkbox on the left, reset button pushed to the right. */
.sp-dock-pos-row {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.sp-dock-reset {
  flex-shrink: 0;
}

/* Dock — reorderable entry list. */
.sp-dock-order {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.sp-dock-order-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}

.sp-dock-order-name {
  font-size: var(--font-size-md);
  color: var(--color-text);
}

.sp-dock-order-actions {
  display: inline-flex;
  gap: var(--space-1);
}

.sp-dock-order-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary);
  color: var(--color-text-muted);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.sp-dock-order-btn:hover:not(:disabled) {
  background: var(--color-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--color-text);
}

.sp-dock-order-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.sp-select,
.sp-input {
  padding: var(--space-4) var(--space-3);
  font-size: var(--font-size-md);
  background: var(--color-bg);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  outline: none;
  transition: border-color var(--transition-base);
}

.sp-select:focus,
.sp-input:focus {
  border-color: var(--color-accent);
}

.sp-select {
  cursor: pointer;
  appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M3 4.5l3 3 3-3' stroke='%23888' stroke-width='1.5' fill='none' stroke-linecap='round'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right var(--space-3) center;
  padding-right: var(--space-8);
}

.sp-input::placeholder {
  color: var(--color-text-muted);
}

.sp-row--checkbox {
  gap: var(--space-2);
}

.sp-checkbox-label {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  font-size: var(--font-size-md);
  cursor: pointer;
}

.sp-checkbox-label--locked {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Nested sub-setting: indented with a subtle left rule tying it to its parent. */
.sp-row--child {
  padding-left: var(--space-6);
  margin-left: var(--space-3);
  border-left: 1px solid var(--color-border);
}

.sp-row--child.sp-row--checkbox .sp-hint {
  padding-left: var(--space-6);
}

/* Drawn by hand: the native WebKitGTK checkbox misplaces its check mark
   (pushed to the top-right corner) once resized to 16px. */
.sp-checkbox {
  appearance: none;
  -webkit-appearance: none;
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  margin: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm, 4px);
  background: var(--color-bg) center / 12px 12px no-repeat;
  cursor: pointer;
  transition: background-color var(--transition-hover), border-color var(--transition-hover);
}

.sp-checkbox:hover:not(:disabled) {
  border-color: var(--color-accent);
}

.sp-checkbox:checked {
  border-color: var(--color-accent);
  background-color: var(--color-accent);
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.5 6.2 5 8.6 9.5 3.6'/%3E%3C/svg%3E");
}

.sp-checkbox:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.sp-checkbox:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sp-hint {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}

.sp-row--checkbox .sp-hint {
  padding-left: var(--space-8);
}

.sp-hint--ok {
  color: var(--color-success);
}

.sp-hint--warning {
  color: var(--color-warning);
}

.sp-hooks-disclosure {
  padding-left: var(--space-8);
  color: var(--color-text-muted);
}
.sp-hooks-json {
  margin: var(--space-2) 0 0;
  padding: var(--space-3);
  max-height: 200px;
  overflow: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-sm);
}
.sp-preview-actions {
  display: flex;
  gap: var(--space-2);
  padding-left: var(--space-8);
}

.sp-link {
  color: var(--color-accent);
  text-decoration: none;
}

.sp-link:hover {
  text-decoration: underline;
}

.sp-range-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.sp-range {
  flex: 1;
  accent-color: var(--color-accent);
  cursor: pointer;
  height: 4px;
}

.sp-range-value {
  font-size: var(--font-size-base);
  color: var(--color-text-muted);
  min-width: 36px;
  text-align: right;
}

/* ─── API key row ──────────────────────────────────────── */
.sp-key-row {
  display: flex;
  gap: var(--space-3);
}

.sp-key-stored {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.sp-allowed-endpoints {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.sp-allowed-endpoint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-width: 0;
}

.sp-allowed-endpoint code {
  overflow-wrap: anywhere;
}

.sp-input--key {
  flex: 1;
  min-width: 0;
}

.sp-key-toggle {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  color: var(--color-text-muted);
  cursor: pointer;
  transition: color var(--transition-fast), border-color var(--transition-fast);
}

.sp-key-toggle:hover {
  color: var(--color-text);
  border-color: var(--color-accent);
}

/* ─── Info box ─────────────────────────────────────────── */
.sp-info-box {
  display: flex;
  gap: var(--space-3);
  padding: var(--space-5) var(--space-5);
  border-radius: var(--radius-md);
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  font-size: var(--font-size-base);
  line-height: 1.5;
  color: var(--color-text-muted);
}

.sp-info-box svg {
  flex-shrink: 0;
  margin-top: 1px;
}

.sp-info-box p {
  margin: 0;
}

/* ─── Claude Auth flow ────────────────────────────────── */
.sp-auth-toggle {
  display: flex;
  gap: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.sp-auth-btn {
  flex: 1;
  padding: var(--space-1) var(--space-5);
  font-size: var(--font-size-base);
  background: transparent;
  border: none;
  color: var(--color-text-muted);
  cursor: pointer;
  transition: all var(--transition-base);
}

.sp-auth-btn:first-child {
  border-right: 1px solid var(--color-border);
}

.sp-auth-btn--active {
  background: var(--color-accent);
  color: var(--color-accent-text);
  font-weight: var(--font-weight-semibold);
}

.sp-ait-shared {
  display: block;
  margin-top: 4px;
  font-style: italic;
  opacity: 0.85;
}

.sp-ait-prompt {
  min-height: 260px;
}

.sp-connect-flow {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.sp-connect-start {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.sp-connect-btn {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-6);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
  transition: all var(--transition-base);
}

.sp-connect-btn:hover {
  opacity: 0.8;
}

.sp-connect-waiting {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.sp-connect-instruction {
  font-size: var(--font-size-base);
  color: var(--color-text-muted);
  line-height: 1.6;
  margin: 0;
}

.sp-connect-save-btn {
  padding: var(--space-2) var(--space-5);
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: var(--color-accent);
  color: var(--color-accent-text);
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
  white-space: nowrap;
  transition: filter var(--transition-base);
}

.sp-connect-save-btn:hover {
  filter: brightness(1.1);
}

.sp-connect-save-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.sp-connect-error {
  font-size: 12px;
  color: var(--color-danger);
}

.sp-connect-error-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.sp-connect-success {
  font-size: var(--font-size-md);
  color: var(--color-success);
  font-weight: var(--font-weight-semibold);
  padding: var(--space-4);
  background: var(--color-success-soft);
  border-radius: var(--radius-sm);
  text-align: center;
}

.sp-text-btn {
  background: none;
  border: none;
  color: var(--color-text-muted);
  font-size: var(--font-size-sm);
  cursor: pointer;
  text-decoration: underline;
  padding: 0;
  align-self: flex-start;
}

.sp-text-btn:hover {
  color: var(--color-text);
}

.sp-cli-status {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.sp-cli-status code {
  font-family: var(--font-mono, monospace);
  font-size: 0.9em;
  padding: 0 var(--space-2);
  background: var(--color-bg);
  border-radius: var(--radius-xs);
}

.sp-connected-badge {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
  border-radius: var(--radius-sm);
  background: var(--color-success-soft);
  border: 1px solid var(--color-success);
  font-size: var(--font-size-base);
  color: var(--color-success);
}

.sp-connected-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--radius-pill);
  background: var(--color-success);
  flex-shrink: 0;
}

/* Neutral variant — shown when a CLI is detected but auth wasn't
   verified (we skip the unsolicited ping at panel mount). */
.sp-connected-dot--neutral {
  background: var(--color-text-subtle);
}

.sp-disconnect-btn {
  margin-left: auto;
  padding: var(--space-1) var(--space-4);
  border-radius: var(--radius-sm);
  border: 1px solid rgba(243, 139, 168, 0.4);
  background: transparent;
  color: var(--color-error, #f38ba8);
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: all var(--transition-base);
}

.sp-disconnect-btn:hover {
  background: rgba(243, 139, 168, 0.15);
}

.sp-disconnect-btn--neutral {
  border-color: rgba(255, 255, 255, 0.4);
  color: #ffffff;
}

.sp-disconnect-btn--neutral:hover {
  background: rgba(255, 255, 255, 0.15);
}

/* .sp-tab-badge removed — replaced by .sp-nav-badge in sidebar */

/* ─── Logs tab ─────────────────────────────────────────── */
.sp-logs-header {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-4);
}

.sp-logs-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.sp-logs-empty {
  padding: var(--space-8) 0;
  text-align: center;
  color: var(--color-text-muted);
  font-size: var(--font-size-sm);
}

.sp-logs-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  /* Bounded height — past ~10 lines the list gets unwieldy. */
  max-height: 480px;
  overflow-y: auto;
}

.sp-log-entry {
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-sm);
  background: var(--color-bg);
  font-size: var(--font-size-sm);
  line-height: 1.5;
  border-left: 3px solid transparent;
}

.sp-log-line {
  font-family: var(--font-family-mono, ui-monospace, monospace);
  font-size: var(--font-size-xs);
  word-break: break-word;
  white-space: pre-wrap;
  display: inline;
  color: var(--color-text);
}

/* Three-span layout: [timestamp] LEVEL message. Each span keeps its own
   colour so the monospace line stays readable while the level chip pops. */
.log-ts {
  color: var(--color-text-muted);
}

.log-level {
  display: inline-block;
  padding: 0 var(--space-2);
  margin: 0 var(--space-2);
  border-radius: var(--radius-sm);
  font-weight: var(--font-weight-semibold);
  font-size: var(--font-size-xs);
  letter-spacing: 0.02em;
}

.log-level--error {
  color: var(--color-danger, #f38ba8);
  background: var(--color-danger-soft, rgba(243, 139, 168, 0.12));
}

.log-level--warn {
  color: var(--color-warning, #d39e3a);
  background: var(--color-warning-soft, rgba(249, 226, 175, 0.15));
}

.log-level--info {
  color: var(--color-text-muted);
  background: var(--color-bg-tertiary, rgba(127, 127, 127, 0.12));
}

.log-msg {
  color: var(--color-text);
}

.sp-log-context {
  margin-top: var(--space-2);
  padding-left: var(--space-3);
  border-left: 2px solid var(--color-border);
  font-family: var(--font-family-mono, ui-monospace, monospace);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  white-space: pre-wrap;
  word-break: break-word;
}

/* Per-level coloring — left-border accent only. Body text inherits
   --color-text so the message stays legible on both themes. */
.sp-log-entry--error {
  border-left-color: var(--color-danger, #f38ba8);
}

.sp-log-entry--warn {
  border-left-color: var(--color-warning, #f9e2af);
}

.sp-log-entry--info {
  border-left-color: var(--color-info, #89b4fa);
}

/* ─── v2.5 LLM fallback section ─────────────────────────── */
.sp-section-divider {
  height: 1px;
  background: var(--color-border);
  margin: var(--space-3) 0;
}

.sp-warning-box {
  display: flex;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  border-radius: var(--radius-md);
  background: var(--color-danger-soft, rgba(220, 80, 80, 0.08));
  border: 1px solid var(--color-danger, #d65d5d);
  color: var(--color-danger, #d65d5d);
  font-size: var(--font-size-base);
  line-height: 1.5;
}

.sp-warning-box svg {
  flex-shrink: 0;
  margin-top: 1px;
}

.sp-warning-box p {
  margin: 0;
}

.sp-info-box--warning {
  border-color: var(--color-warning, #d39e3a);
  color: var(--color-warning, #d39e3a);
}

.sp-llm-save-btn {
  align-self: flex-start;
}

/* ── v2.12 section header ── */
.sp-section-header {
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-text-muted);
  margin-top: var(--space-5);
  margin-bottom: var(--space-2);
  padding-bottom: var(--space-1);
  border-bottom: 1px solid var(--color-border);
}

.sp-empty-hint {
  font-size: var(--font-size-sm);
  color: var(--color-text-subtle);
  padding: var(--space-2) 0;
}

/* ── sp-group (identities / templates) ── */
.sp-group {
  margin-top: var(--space-5);
}

.sp-group__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-2);
}

.sp-group__label {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-text-muted);
}

.sp-group__actions {
  display: flex;
  gap: var(--space-2);
}

.sp-group__action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 var(--space-2);
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-accent);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
  transition: background var(--transition-base);
}

.sp-group__action:hover:not(:disabled) {
  background: var(--color-accent-soft, rgba(var(--color-accent-rgb, 100 100 255) / 0.1));
}

.sp-group__action:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.sp-group__action--muted {
  color: var(--color-text-muted);
}

.sp-group__action--muted:hover:not(:disabled) {
  background: var(--color-bg-tertiary);
  color: var(--color-text);
}

.sp-group__body {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}

/* ── Group rows ── */
.sp-group__row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  background: var(--color-bg);
  border-bottom: 1px solid var(--color-border);
  transition: background var(--transition-base);
}

.sp-group__row:last-child {
  border-bottom: none;
}

.sp-group__row:hover {
  background: var(--color-bg-secondary);
}

.sp-group__row:hover .sp-group__row-aside {
  opacity: 1;
}

.sp-group__row-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.sp-group__row-name {
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  color: var(--color-text);
}

.sp-group__row-meta {
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Identity and AI template rows: same look as the commit panel's profile
   menu (RepoSidebar) and the AI template menu (AiTemplateMenu). */
.sp-profile-name {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-semibold);
}

.sp-profile-meta {
  font-size: 11px;
  color: var(--color-text-meta);
}

.sp-group__row-aside {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex-shrink: 0;
  opacity: 0;
  transition: opacity var(--transition-base);
}

/* ── Empty state ── */
.sp-group__empty {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 41px;
  padding: var(--space-4) var(--space-3);
  font-size: var(--font-size-sm);
  color: var(--color-text-subtle);
  text-align: center;
  background: var(--color-bg);
}

/* ── Inline form ── */
.sp-group__form {
  padding: var(--space-4);
}

.sp-group__form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-3) var(--space-4);
}

.sp-group__form-footer {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-border);
}

/* ── Ghost icon buttons ── */
.sp-ghost-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  transition: background var(--transition-base), color var(--transition-base);
}

.sp-ghost-btn:hover {
  background: var(--color-bg-tertiary);
  color: var(--color-text);
}

.sp-ghost-btn--danger:hover {
  background: var(--color-danger-soft, rgba(220 80 80 / 0.1));
  color: var(--color-danger);
}

/* ── Tag chip (GPG etc.) ── */
.sp-tag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  font-size: 10px;
  font-weight: var(--font-weight-semibold);
  letter-spacing: 0.04em;
  border: 1px solid #ffffff;
  border-radius: var(--radius-sm);
  background: #ffffff;
  color: #000000;
  text-shadow: none;
}

/* ── Form fields ── */
.sp-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.sp-field--wide {
  grid-column: span 2;
}

.sp-field__label {
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text-muted);
  letter-spacing: 0.02em;
}

.sp-field__optional {
  font-weight: var(--font-weight-normal);
  color: var(--color-text-subtle);
  font-style: italic;
}

/* inputs inside sp-group__form get a slightly stronger border */
.sp-group__form .sp-input {
  border-color: var(--color-border);
  transition: border-color var(--transition-base), box-shadow var(--transition-base);
}

.sp-group__form .sp-input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-focus-ring);
}

.sp-input--sm {
  width: 100%;
  font-size: var(--font-size-sm);
  padding: var(--space-1) var(--space-2);
  height: 30px;
}

.sp-textarea {
  width: 100%;
  resize: vertical;
  font-size: var(--font-size-sm);
  padding: var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg);
  color: var(--color-text);
  outline: none;
  font-family: inherit;
  line-height: 1.5;
}

.sp-textarea:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 2px var(--color-focus-ring);
}

.sp-textarea.mono {
  font-family: monospace;
}

.sp-btn--sm {
  height: 28px;
  padding: 0 var(--space-3);
  font-size: var(--font-size-sm);
}

/* "New template": a full-width row of the list, not a header action. */
/* Filled accent strip so "Add template" reads as a real button. */
.sp-ait-add {
  width: 100%;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-5) var(--space-3);
  border-top: none;
  border-left: none;
  border-right: none;
  background: var(--color-accent);
  color: var(--color-accent-text);
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
}

/* Same hover as AutomationsPanel's .aup-add-btn. Darken on hover rather than using --color-accent-hover: in the dark theme
   that token is a light violet (#a78bfa) and white text on it drops to
   ~2.7:1. Mixing in black keeps the label above 4.5:1 in both themes. */
.sp-ait-add:hover {
  background: color-mix(in srgb, var(--color-accent) 82%, #000);
}

/* ── v2.13 / sp-group extensions ─────────────────────── */

/* AI Templates tab: list text is brighter than the default muted group look. */
/* Sits right under its "Prompt templates" section label: pull it up to eat
   part of .sp-content's gap so the hint reads as the label's subtext. */
.sp-group--ait {
  margin-top: calc(-1 * var(--space-5));
}

.sp-group--ait .sp-group__sublabel {
  font-size: var(--font-size-base);
  padding: var(--space-3) 0;
  color: var(--color-text);
  opacity: 0.85;
}

.sp-group--ait .sp-group__row--muted {
  opacity: 1;
}

.sp-group--ait .sp-group__empty {
  color: var(--color-text-muted);
}

.sp-section-divider--inner {
  margin: var(--space-4) 0 var(--space-2);
}

/* Head with stacked label + sublabel */
.sp-group__head-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sp-group__sublabel {
  font-size: var(--font-size-xs);
  color: var(--color-text-subtle);
  font-weight: var(--font-weight-normal);
  text-transform: none;
  letter-spacing: 0;
}

/* Muted row (built-ins) — no hover, slightly dimmed */
.sp-group__row--muted {
  opacity: 0.7;
  pointer-events: none;
}

.sp-group__row--muted .sp-group__row-aside {
  pointer-events: all;
}

/* Separator between built-ins and custom */
/* First divider: the body's own border already draws the top edge. */
.sp-group__sep:first-child {
  border-top: none;
}

.sp-group__sep {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 0 var(--space-3);
  height: 31px;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-bold);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  /* Text only (opacity would also fade the strip's background/borders). */
  color: color-mix(in srgb, var(--color-text) 80%, transparent);
  background: var(--color-bg-secondary);
  border-top: 1px solid var(--color-border);
  border-bottom: 1px solid var(--color-border);
}

/* 1-column form grid override */
.sp-group__form-grid--1col {
  grid-template-columns: 1fr;
}

/* Hint text below a field */
.sp-field__hint {
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  margin-top: 2px;
}
</style>
