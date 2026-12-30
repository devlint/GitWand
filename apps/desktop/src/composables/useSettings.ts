/**
 * useSettings — Centralized settings reader.
 *
 * SettingsPanel owns the write logic (localStorage + emit for immediate effects).
 * This composable provides a read path for any component that needs settings
 * at action time (switch behavior, notifications gate, default branch sort, etc.)
 *
 * Usage:
 *   const { settings, refreshSettings } = useSettings()
 */

import { ref, toRaw } from "vue";
import { DEFAULT_ENTROPY_THRESHOLD } from "@gitwand/core";
import { detectLocale, isSupportedLocale } from "../locales";
import type { DiffMode } from "../utils/diffMode";
import type { BlameAlgorithm } from "../utils/backend";
import type { AIProvider } from "./useAIProvider";
import { normalizeEndpointSetting, stashLegacyAiApiKey, stripAiApiKey, toPersistedSettings } from "./useAiApiKey";
import { DEFAULT_TEMPLATE_PROMPTS, LEGACY_RELEASE_NOTES_RULES_HEADER } from "./aiTemplateDefaults";
import type { SwitchBehavior } from "../utils/branchSwitchDecision";
import type { PullDirtyBehavior } from "../utils/pullDirtyDecision";

// ─── Types ────────────────────────────────────────────────

export type PullMode = "merge" | "rebase";
// SwitchBehavior is owned by the pure branch-switch decision helper (lowest
// layer) and re-exported here so settings consumers keep a single source of truth.
export type { SwitchBehavior };
export type { PullDirtyBehavior };
/** Active tab in the Today view — only "inbox" (unified list) and "team" survive Phase 2. */
export type LaunchpadTab = "inbox" | "wip" | "prs" | "issues" | "team";
/** Granularity of PR-activity OS notifications (v2.16). */
export type NotificationLevel = "all" | "reviews" | "ci" | "none";
/** Dock entry ids (subset of ViewMode) — used for dock ordering (v3). */
export type DockEntryId = "launchpad" | "dashboard" | "prs" | "graph";
/** Canonical default dock order, left → right. */
export const DEFAULT_DOCK_ORDER: DockEntryId[] = ["launchpad", "dashboard", "prs", "graph"];

/**
 * Normalise a stored dock order so every entry is present exactly once:
 * keep the known/persisted order, then append any missing entries in default
 * order. Shared by AppDock (render order) and SettingsPanel (reorder list).
 * Unknown ids are dropped — e.g. the retired "changes" entry, now the WIP tab
 * glued to the Git Tree entry.
 */
export function normalizeDockOrder(stored: DockEntryId[] | undefined): DockEntryId[] {
  const order = stored?.length ? stored : DEFAULT_DOCK_ORDER;
  const known = order.filter((id) => DEFAULT_DOCK_ORDER.includes(id));
  const missing = DEFAULT_DOCK_ORDER.filter((id) => !known.includes(id));
  return [...known, ...missing];
}

/** Per-entry "hidden from dock" flag. Git Tree (and its WIP tab) is never hideable. */
export function isDockEntryHidden(
  id: DockEntryId,
  flags: Pick<AppSettings, "dockHideLaunchpad" | "dockHideDashboard" | "dockHidePrs">,
): boolean {
  if (id === "launchpad") return flags.dockHideLaunchpad;
  if (id === "dashboard") return flags.dockHideDashboard;
  if (id === "prs") return flags.dockHidePrs;
  return false;
}

/** Named committer identity — stored in AppSettings, selected per-commit or per-repo (v2.12). */
export interface IdentityProfile {
  /** UUID v4 — stable key across renames. */
  id: string;
  /** Human label shown in the selector, e.g. "Perso", "Pro", "Client Acme". */
  label: string;
  /** git user.name */
  gitName: string;
  /** git user.email */
  gitEmail: string;
  /** Optional GPG key ID (short, e.g. "A1B2C3D4"). */
  gpgKey?: string;
}

/** Named commit message template (v2.12). */
export interface CommitTemplate {
  /** UUID v4. */
  id: string;
  /** Display name, e.g. "Fix one-liner", "RFC", "ADR". */
  name: string;
  /** Subject line. Use ${cursor} to mark caret position after insertion. */
  subject: string;
  /** Optional body text. */
  body: string;
}

/**
 * Named release note template. Same shape as every AI template: a full system
 * prompt replacing the default one (see useAiTemplates).
 */
export type ReleaseNoteTemplate = AiPromptPreset;


/**
 * Named AI prompt preset for commit message generation (v2.13).
 *
 * When a preset is active, its `systemPrompt` replaces the default
 * Conventional Commits system prompt built by `buildSystemPrompt()`.
 * The language substitution (`${lang}`) is still applied after injection.
 */
export interface AiPromptPreset {
  /** UUID v4. */
  id: string;
  /** Display name shown in the picker, e.g. "Concis", "Emoji", "RFC". */
  name: string;
  /** Optional short description shown as a hint in the preset list. */
  description?: string;
  /**
   * Full system prompt sent to the LLM.
   * Use `${lang}` as a placeholder — it is replaced at generation time with
   * the resolved language name (e.g. "French", "English").
   */
  systemPrompt: string;
}

export interface AppSettings {
  editor: string;
  gitPath: string;
  defaultBranch: string;
  commitSignature: boolean;
  diffMode: DiffMode;
  pullMode: PullMode;
  switchBehavior: SwitchBehavior;
  pullDirtyBehavior: PullDirtyBehavior;
  fontSize: number;
  tabSize: number;
  notifications: boolean;
  /** Granularity of PR-activity OS notifications (v2.16). "none" disables them. */
  notificationLevel: NotificationLevel;
  /** When true, suppress PR-activity events authored by bots (Actions, Dependabot, Renovate). */
  notificationsByPeople: boolean;
  /** Diff algorithm used for git blame. "histogram" gives the best blame results for most codebases. */
  blameAlgorithm: BlameAlgorithm;
  /** Auto-update channel (v2.0). "stable" = Tauri plugin auto-install; "beta" = manual fetch + browser-open. */
  updateChannel: "stable" | "beta";
  /** Language used for AI-generated commit messages (locale code). "" = English. */
  commitMessageLang: string;
  /** Language used for AI-generated release notes (locale code). "" = English. */
  releaseNotesLang: string;
  /** Language used for AI-generated PR titles and descriptions (locale code). "" = English. */
  prDescriptionLang: string;
  /** Whether AI features are enabled. */
  aiEnabled: boolean;
  /** Active AI provider. */
  aiProvider: AIProvider;
  /** API endpoint override (Claude / OpenAI-compatible). */
  aiApiEndpoint: string;
  /** Model name for Claude / OpenAI providers. */
  aiModel: string;
  /**
   * Per-provider model selection for the CLI agents — Claude Code, Codex,
   * opencode (v2.17). Keyed by AIProvider id. Switching providers restores
   * each one's previous choice; empty/absent means "CLI default".
   */
  aiModelByProvider: Partial<Record<AIProvider, string>>;
  /**
   * Per-provider reasoning effort (`low` … `max`), keyed like
   * `aiModelByProvider`. Empty/absent means "the model's own default".
   */
  aiEffortByProvider: Partial<Record<AIProvider, string>>;
  /** Ollama base URL. */
  aiOllamaUrl: string;
  /** Ollama model name. */
  aiOllamaModel: string;
  /**
   * v3.11.1 — Send the commits that changed the conflicting lines to the AI
   * provider with every conflict prompt. `.gitwandrc` `llmFallback.history.enabled: false`
   * overrides this to off for that repository.
   */
  aiHistoryEnabled: boolean;
  /** v3.11.1 — Token budget for that history (200–8000). */
  aiHistoryBudgetTokens: number;
  /**
   * Review AI settings (E3, v3.6.0) — provider is inherited from the
   * existing `aiProvider`/`aiEnabled` fields above; these four control the
   * opt-in pre-review pass (C) and PR summary (D). All opt-in — false/off
   * by default so the pipeline never runs unless the user turns it on.
   */
  /** Opt-in: run the local multi-hop pre-review pass when a PR is opened. */
  reviewAiPreReview: boolean;
  /** Confidence threshold (0-100) below which a finding is dropped. */
  reviewAiConfidenceThreshold: number;
  /** Top-N cap on findings shown per PR, by confidence descending. */
  reviewAiMaxFindings: number;
  /** Opt-in: generate a PR summary block on the Info tab. */
  reviewAiSummary: boolean;
  /**
   * Last active tab in Today view — persisted between openings (v2.9).
   * After Phase 2 only "inbox" and "team" are live surfaces; legacy values
   * ("wip"|"prs"|"issues") are migrated to "inbox" at read time.
   */
  launchpadActiveTab: LaunchpadTab;
  /**
   * Whether the Today Team tab is enabled (v2.9). When false, the tab
   * is hidden and the (expensive) team activity fetch — one `gh pr view
   * --json files` per colleague PR, ~10s on a 50-PR workspace — is never
   * triggered. Default: true.
   */
  launchpadTeamTabEnabled: boolean;
  /**
   * Launchpad repo scope (v3): explicit list of repo paths to show. Empty array
   * means "all open repos" (the default). Persisted so the user's filter
   * (e.g. only Dendreo) survives across sessions; stale paths are ignored at
   * read time (intersected with the currently-open tabs).
   */
  launchpadScopePaths: string[];

  // ── Dashboard layout ──────────────────────────────────────

  /** Render the README card above the contributors/activity rows. */
  dashboardReadmeFirst: boolean;
  /** Hide the contributors row on the dashboard. */
  dashboardHideContributors: boolean;
  /** Hide the activity row (heatmap / commits-per-day / recent commits). */
  dashboardHideActivity: boolean;
  /** Hide the README card on the dashboard. */
  dashboardHideReadme: boolean;

  // ── Dock & startup view (v3) ──────────────────────────────

  /**
   * View shown when the app opens. "default" keeps the built-in dashboard
   * landing; other values force Today (launchpad), Dashboard, PRs, the
   * Git Tree (graph), or Changes as the starting page.
   */
  startupView: "default" | "launchpad" | "dashboard" | "prs" | "graph" | "changes";
  /** Hide the Today (launchpad) entry from the bottom dock. */
  dockHideLaunchpad: boolean;
  /** Hide the Dashboard entry from the bottom dock. */
  dockHideDashboard: boolean;
  /** Hide the PRs entry from the bottom dock. */
  dockHidePrs: boolean;
  /** Hide the Terminal tile from the bottom dock. */
  dockHideTerminal: boolean;
  /** Hide the Files (File Explorer) tile from the bottom dock. */
  dockHideFiles: boolean;
  /** Show only icons in the bottom dock (hide text labels). */
  dockIconsOnly: boolean;
  /** Lay the dock out vertically (column) with vertically-oriented labels. */
  dockVertical: boolean;
  /** Dock opacity (0–1) when the cursor is not over it. 1 = always opaque. */
  dockIdleOpacity: number;
  /**
   * When true, the dock can be dragged to a free position via its left handle.
   * When false (default) it stays pinned bottom-center.
   */
  dockUnlocked: boolean;
  /**
   * Custom dock position in viewport pixels (top-left of the pill). null means
   * the default bottom-center anchor. Persisted across sessions; survives a
   * lock (lock only disables dragging, it keeps the chosen spot).
   */
  dockPosition: { x: number; y: number } | null;
  /**
   * Order of dock entries, by ViewMode id. Entries absent from the list fall
   * back to the default order; hidden entries stay in the list but are not
   * rendered.
   */
  dockOrder: DockEntryId[];

  /**
   * v3.11 — resolution policy shared by every apply path.
   *
   * `minConfidenceScore` is a numeric bar, 0-100, on the engine's per-hunk
   * confidence. 0 disables it. It sits here rather than under
   * `automations.autoResolve` on purpose: it governs the merge editor's
   * "Resolve auto", the Conflict Predictor's apply and the MERGE_HEAD
   * automation alike. One bar everywhere, or "apply only above 90%" would mean
   * three different things in three places.
   */
  resolution: {
    minConfidenceScore: number;
  };

  /** Automation settings (v2.8). */
  automations: {
    /** Auto-resolve conflicts the moment MERGE_HEAD appears. */
    autoResolve: { enabled: boolean };
    /** Pull + rebase all repos in workspace at a fixed time each day. */
    nightlyPull: { enabled: boolean; hour: number; minute: number };
    /** Generate release notes when a v* tag is created. */
    releaseNotes: { enabled: boolean };
    /** Suggest an AI commit message when staged files are present at app close. */
    aiCommitBatch: { enabled: boolean };
  };

  // ── v2.12 Branch Management & Identity ────────────────────

  /**
   * Branches archived by the user, keyed by normalised repo path (cwd).
   * Archived branches are hidden from the main branch list and shown in a
   * collapsed "Archivées" section. Never deleted from git — only hidden in GitWand.
   */
  archivedBranches: Record<string, string[]>;

  /**
   * User-chosen pinned branches, keyed by cwd, in display order.
   * Replaces the former auto-computed top-5-by-activity heuristic.
   */
  pinnedBranchesByRepo: Record<string, string[]>;

  /**
   * Branches for which the post-checkout "Update branch" prompt is muted
   * ("Continue on local branch"), keyed by normalised repo path (cwd).
   * Cleared automatically when the branch is successfully pulled/updated.
   */
  branchUpdatePromptSkips: Record<string, string[]>;

  /**
   * v3.14 stacked branches: branches whose "stack on its PR's base" offer was
   * dismissed, keyed by normalised repo path (cwd). No Settings UI.
   */
  stackBridgeDismissals: Record<string, string[]>;

  /**
   * Number of days without a commit after which a branch receives an "Inactif"
   * badge in the sidebar. 0 = disabled. Default: 30.
   */
  inactiveBranchDays: number;

  /** Named committer identity profiles (v2.12). */
  identities: IdentityProfile[];

  /**
   * ID of the globally active identity profile, or null to use the git
   * global config (user.name / user.email).
   */
  activeIdentityId: string | null;

  /**
   * Per-repo identity override. Keys are normalised cwd paths; values are
   * IdentityProfile.id. Takes precedence over activeIdentityId.
   */
  identityOverrideByRepo: Record<string, string>;

  /** Saved commit message templates (v2.12). */
  commitTemplates: CommitTemplate[];

  // ── v2.13 AI & Review ─────────────────────────────────────

  /**
   * User-defined AI prompt presets for commit message generation (v2.13).
   * The default Conventional Commits prompt is always available implicitly;
   * these extend it with named custom prompts.
   */
  aiPromptPresets: AiPromptPreset[];

  /**
   * ID of the active preset per repo (keyed by cwd). Null / absent means
   * "use the default prompt". Special value "__builtin_*" for built-in presets.
   */
  activePresetIdByRepo: Record<string, string | null>;
  // ── AI Templates: pull requests ───────────────────────────
  /** User-defined AI templates for PR title + description generation. */
  prTemplates: AiPromptPreset[];

  /**
   * Output language picked per repo (keyed by cwd) and per AI template kind
   * ("commit" | "pr" | "releaseNotes") from the AI button menu. Absent = the
   * global default (commitMessageLang / prDescriptionLang / releaseNotesLang).
   */
  aiTemplateLangByRepo: Record<string, Record<string, string>>;

  /**
   * ID of the active PR template per repo (keyed by cwd).
   * Null / absent / "__builtin_default" means "use the default prompt".
   */
  activePrTemplateIdByRepo: Record<string, string | null>;

  // ── v3 Release Note Templates ─────────────────────────────
  /** Saved release note templates (v3). */
  releaseNoteTemplates: ReleaseNoteTemplate[];

  /**
   * ID of the active release note template per repo (keyed by cwd).
   * Null / absent / "__builtin_default" means "use the default prompt".
   */
  activeReleaseNoteTemplateIdByRepo: Record<string, string | null>;

  // ── v3.x Terminal ─────────────────────────────────────────

  /** Font size for the integrated PTY terminal (px). Default: 13. */
  terminalFontSize: number;
  /**
   * Shell override for the integrated PTY terminal.
   * Empty string = auto (OS default shell). E.g. "/bin/zsh", "pwsh".
   */
  terminalShell: string;
  /**
   * Terminal layout mode.
   * - "floating": resizable/movable panel overlaying the content (default).
   * - "fullscreen": fills the app-body area.
   * - "bottom": full-width strip docked at the bottom that pushes the content
   *   up (nothing hidden behind it).
   */
  terminalMode: TerminalMode;
  /**
   * Layout to restore when leaving fullscreen — captured on entering it so the
   * fullscreen toggle returns to the prior layout (floating/bottom), not always
   * floating. Never "fullscreen" itself.
   */
  terminalPrevMode: Exclude<TerminalMode, "fullscreen">;
  /** Hide the terminal when switching views from the dock. Default: true. */
  terminalHideOnNav: boolean;
  /** Show the right-click context menu in the terminal. Default: true. */
  terminalContextMenu: boolean;
  /** Copy the current selection to the clipboard as soon as it is made. Default: false. */
  terminalCopyOnSelect: boolean;
  /** Paste the clipboard on right-click instead of opening the context menu. Default: false. */
  terminalPasteOnRightClick: boolean;

  // ── v3.x File Explorer ───────────────────────────────────
  /**
   * File Explorer panel layout mode — same semantics as `terminalMode`:
   * "floating" (default), "fullscreen", or "bottom".
   */
  filesMode: FilesMode;
  /** Layout to restore when leaving fullscreen. Never "fullscreen" itself. */
  filesPrevMode: Exclude<FilesMode, "fullscreen">;
  /** Hide the File Explorer when switching views from the dock. Default: true. */
  filesHideOnNav: boolean;

  // ── v3.5.0 Secrets scanner ────────────────────────────────
  /**
   * Master switch for the local secrets scanner (staged-diff detection of
   * cloud/token/private-key/JWT/high-entropy secrets). Non-blocking — only
   * surfaces a badge + confirm-to-commit, never hard-stops a commit.
   * Default: true.
   */
  secretsScannerEnabled: boolean;
  /**
   * Shannon entropy threshold (bits/char) over tokens ≥ 20 chars for the
   * high-entropy detection pass. 0 disables it. Default: 4.0.
   */
  secretsEntropyThreshold: number;

  // ── v3.7.0 Commit Review ──────────────────────────────────
  /**
   * Master switch for the local, opt-in AI review pass over the staged diff
   * (Commit Review). Off by default — it spends tokens on every "Review
   * staged changes" click. A repo's `.gitwandrc` `commitReview.enabled` can
   * override this per-repo in either direction (task 6, out of scope here).
   * Default: false.
   */
  commitReviewEnabled: boolean;
  /**
   * After a "Fix with agent" handoff (task 3, out of scope here), arm exactly
   * one automatic re-review on the next staging change. Only consulted once
   * that phase ships. Default: true.
   */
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
  /**
   * Live Repo (v3.10.0): subscribe to filesystem events instead of relying on
   * the 2 s status poll. Off falls back to the pre-v3.10 polling behavior,
   * which is what network mounts and FUSE filesystems need.
   */
  liveRepoWatcher: boolean;
  /**
   * Opt-in: after the 30 s background fetch, fast-forward the current branch
   * when it is purely behind its upstream (no local commits, no tracked edits,
   * no operation in progress). Never merges, rebases or stashes. Off by default.
   */
  autoFastForward: boolean;
  /**
   * Load images from remote hosts in rendered markdown (PR bodies, comments,
   * READMEs). Off by default: an image URL in someone else's PR is a tracking
   * pixel that learns your IP and when you read it.
   */
  allowRemoteImages: boolean;
  /**
   * Projects whose README may load remote images although
   * `allowRemoteImages` is off — the user clicked "Always show for this
   * project" on the README. Keyed by `normaliseCwd(repo path)`.
   */
  remoteImagesByRepo: Record<string, boolean>;
  /**
   * Look up commit authors on Gravatar. Off by default: it sends a hash of
   * every author email of the repos you browse to a third party.
   */
  gravatarEnabled: boolean;
  /**
   * GitWand 4 preview: start in the workspace interface instead of the
   * classic one. Read once at startup by `main.ts` (`storedInterface`);
   * changed only through `switchInterface`, which reloads. Default: false.
   */
  workspacePreview: boolean;
  /**
   * Now and then, after a merge GitWand helped with, offer to support the
   * project (useSupportPrompt: at most twice, local thresholds). Default: true.
   */
  supportPrompt: boolean;
  /** Background runs: the turn limit a run starts with (1-200; each run may change it). */
  runMaxTurns: number;
  /** Background runs: the dollar limit offered with an API key (0.01-100; a subscription login has none). */
  runMaxBudgetUsd: number;
  /** Personal Actions (background runs, slice 5). Read and written through `workspace/personalActions.ts`. */
  runActions: PersonalRunAction[];
}

/** A personal Action (v4 background runs, slice 5): a saved run form. Validated when read (`workspace/personalActions.ts`). */
export interface PersonalRunAction {
  id: string;                  // crypto.randomUUID()
  name: string;                // 1-60 characters; unique (case-insensitive) among personal Actions
  instruction: string;         // 1-16,000 characters; may use the variables
  agent: string;               // a run agent id; an unknown id reads as "claude"
  level: "read" | "write";
  maxTurns: number | null;     // null: settings.runMaxTurns
  maxBudgetUsd: number | null; // null: the form's login rule
  startWithoutAsking: boolean; // off by default
}

export type TerminalMode = "floating" | "fullscreen" | "bottom";
export type FilesMode = "floating" | "fullscreen" | "bottom";

// ─── Defaults ─────────────────────────────────────────────

export const defaultAppSettings: AppSettings = {
  editor: "",
  gitPath: "",
  defaultBranch: "main",
  commitSignature: true,
  diffMode: "inline",
  pullMode: "rebase",
  switchBehavior: "ask",
  pullDirtyBehavior: "ask",
  fontSize: 12,
  tabSize: 4,
  notifications: true,
  notificationLevel: "all",
  notificationsByPeople: true,
  blameAlgorithm: "histogram",
  updateChannel: "stable",
  commitMessageLang: "en",
  releaseNotesLang: "en",
  prDescriptionLang: "en",
  aiEnabled: false,
  aiProvider: "none",
  aiApiEndpoint: "https://api.anthropic.com",
  // Same as `DEFAULT_CLAUDE_API_MODEL` (useAIProvider) — not imported, since
  // loading useAIProvider starts CLI detection as a side effect.
  aiModel: "claude-opus-5-5",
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
  launchpadActiveTab: "inbox",
  launchpadTeamTabEnabled: true,
  launchpadScopePaths: [],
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
    autoResolve:    { enabled: false },
    nightlyPull:    { enabled: false, hour: 8, minute: 0 },
    releaseNotes:   { enabled: false },
    aiCommitBatch:  { enabled: false },
  },
  // v2.12
  archivedBranches:        {},
  pinnedBranchesByRepo:    {},
  branchUpdatePromptSkips: {},
  stackBridgeDismissals:   {},
  inactiveBranchDays:     30,
  identities:             [],
  activeIdentityId:       null,
  identityOverrideByRepo: {},
  commitTemplates:        [],
  // v2.13
  aiPromptPresets:        [],
  activePresetIdByRepo:   {},
  // v3
  prTemplates:                       [],
  aiTemplateLangByRepo:              {},
  activePrTemplateIdByRepo:          {},
  releaseNoteTemplates:              [],
  activeReleaseNoteTemplateIdByRepo: {},
  // v3.x terminal
  terminalFontSize:                  13,
  terminalShell:                     "",
  terminalMode:                      "bottom",
  terminalPrevMode:                  "bottom",
  terminalHideOnNav:                 true,
  terminalContextMenu:               true,
  terminalCopyOnSelect:              false,
  terminalPasteOnRightClick:         false,
  filesMode:                         "floating",
  filesPrevMode:                     "floating",
  filesHideOnNav:                    true,
  secretsScannerEnabled:             true,
  secretsEntropyThreshold:           DEFAULT_ENTROPY_THRESHOLD,
  commitReviewEnabled:               false,
  commitReviewAutoReReview:          true,
  snapshotsEnabled:                  true,
  snapshotRetentionDays:             14,
  snapshotMaxCount:                  200,
  snapshotAiLabels:                  false,
  liveRepoWatcher:                   true,
  autoFastForward:                   false,
  allowRemoteImages:                 false,
  remoteImagesByRepo:                {},
  gravatarEnabled:                   false,
  workspacePreview:                  false,
  supportPrompt:                     true,
  runMaxTurns:                       30,
  runMaxBudgetUsd:                   2,
  runActions:                        [],
};

const SETTINGS_KEY = "gitwand-settings";

/**
 * Normalise a repo path used as a key in per-repo AppSettings records
 * (archivedBranches, pinnedBranchesByRepo, branchUpdatePromptSkips, …):
 * backslashes → "/", no trailing slash.
 */
export function normaliseCwd(cwd: string): string {
  return cwd.replace(/\\/g, "/").replace(/\/+$/, "");
}

// ─── Load / save helpers ──────────────────────────────────

/**
 * Release note templates used to hold only `customRules` appended to the
 * default prompt. Turn such a legacy entry into a full-prompt template that
 * sends the model exactly what it used to receive.
 */
function migrateReleaseNoteTemplates(list: unknown): ReleaseNoteTemplate[] {
  if (!Array.isArray(list)) return [];
  return list.map((tpl) => {
    if (typeof tpl?.systemPrompt === "string") return tpl as ReleaseNoteTemplate;
    const rules = typeof tpl?.customRules === "string" ? tpl.customRules.trim() : "";
    const base = DEFAULT_TEMPLATE_PROMPTS.releaseNotes;
    return {
      id: String(tpl?.id ?? crypto.randomUUID()),
      name: String(tpl?.name ?? ""),
      systemPrompt: rules ? `${base}\n\n${LEGACY_RELEASE_NOTES_RULES_HEADER}\n${rules}` : base,
    };
  });
}

/** UI locale as useI18n resolves it: the saved override, else OS detection. */
function resolveUiLocale(): string {
  try {
    const saved = localStorage.getItem("gitwand-locale");
    if (saved && isSupportedLocale(saved)) return saved;
  } catch {
    // ignore
  }
  return detectLocale();
}

/**
 * Before the AI templates unification, "which language does the AI write in"
 * followed the UI locale in most places: `commitMessageLang: ""` = UI locale,
 * `prAiLanguage: "ui" | "english"` (default "english"), release notes always
 * the UI locale. The new settings hold an explicit language code each (default
 * "en"), so an existing install must carry its old behaviour over once.
 *
 * `stored` is the raw persisted object. Returns the patch to apply, or null
 * when the settings are already migrated (`releaseNotesLang` present) or were
 * never stored.
 */
export function migrateAiLanguages(
  stored: Record<string, unknown>,
  uiLocale: string,
): Pick<AppSettings, "commitMessageLang" | "prDescriptionLang" | "releaseNotesLang"> | null {
  if (typeof stored.releaseNotesLang === "string") return null;
  const commit = stored.commitMessageLang;
  return {
    commitMessageLang: typeof commit === "string" && commit ? commit : uiLocale,
    prDescriptionLang:
      typeof stored.prDescriptionLang === "string"
        ? stored.prDescriptionLang
        : stored.prAiLanguage === "ui" ? uiLocale : "en",
    releaseNotesLang: uiLocale,
  };
}

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const stored = JSON.parse(raw);
      // The AI API key moved to the OS keychain: hand a legacy value over and
      // keep it out of the in-memory settings (see useAiApiKey).
      if (stored && typeof stored === "object" && "aiApiKey" in stored) {
        stashLegacyAiApiKey(stored.aiApiKey, stored.aiApiEndpoint);
      }
      const s: AppSettings = stripAiApiKey({ ...defaultAppSettings, ...stored });
      s.releaseNoteTemplates = migrateReleaseNoteTemplates(s.releaseNoteTemplates);
      // An endpoint saved without a scheme (`localhost:8080/v1`) never worked
      // and cannot carry the key binding: give it the one the migration of
      // the key used (see repairLegacyEndpoint), in memory — persisted with
      // the next save.
      s.aiApiEndpoint = normalizeEndpointSetting(s.aiApiEndpoint);
      const langs = migrateAiLanguages(stored, resolveUiLocale());
      if (langs) {
        Object.assign(s, langs);
        saveSettings(s); // once: the keys now exist, so it never runs again
      }
      return s;
    }
  } catch {
    // ignore
  }
  return { ...defaultAppSettings };
}

export function saveSettings(s: AppSettings): void {
  try {
    // Never the key itself — except a legacy one whose move to the keychain
    // has not succeeded yet, which is its only copy (see useAiApiKey).
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(toPersistedSettings(s)));
  } catch {
    // ignore
  }
  // Notify reactive readers that persisted settings changed. Composables that
  // read settings directly from localStorage (usePinnedBranches,
  // useArchivedBranches, …) have no other reactive dependency, so without this
  // bump their computeds would stay stale until a full reload.
  settingsRevision.value++;
  // Keep the shared ref in step with what was just written. Many writers
  // (useAiTemplates, useIdentity, …) save a fresh loadSettings() copy; if the
  // ref kept its old value, the next saveSettings(settings.value) from a
  // component (dock, terminal, file explorer…) would write that stale copy
  // back and silently drop their changes — e.g. the per-repo AI language and
  // template picked from the commit AI menu.
  // Merged in place: only the keys whose value changed notify their readers.
  if (toRaw(s) !== toRaw(_settings.value)) Object.assign(_settings.value, stripAiApiKey({ ...s }));
}

// ─── Singleton reactive ref ───────────────────────────────
// Shared across all useSettings() calls in the same Vue app instance.

/**
 * Monotonic counter bumped on every saveSettings() / refreshSettings().
 * Read it inside a computed (`settingsRevision.value`) to register a reactive
 * dependency on "settings changed", even when the underlying value is read
 * straight from localStorage rather than the `_settings` ref.
 */
// Declared before `_settings`: the one-time AI language migration in
// loadSettings() saves (and bumps this) while the module is still loading.
export const settingsRevision = ref(0);

// Created before the first loadSettings(): its one-time migration saves, and
// saveSettings() syncs this ref.
const _settings = ref<AppSettings>({ ...defaultAppSettings });
_settings.value = loadSettings();

/** Re-read all settings from localStorage (call after SettingsPanel saves). */
export function refreshSettings(): void {
  _settings.value = loadSettings();
  settingsRevision.value++;
}

// ─── Composable ───────────────────────────────────────────

export function useSettings() {
  return {
    /** Reactive settings ref. Updated by refreshSettings(). */
    settings: _settings,
    /** Re-sync settings from localStorage (call on settings panel close). */
    refreshSettings,
    /** One-shot read without reactivity. Useful in event handlers. */
    loadSettings,
    /** Persist the current settings object to localStorage. */
    saveSettings,
  };
}
