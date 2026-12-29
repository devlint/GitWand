/**
 * useIdentity — multiple committer identity profiles (v2.12).
 *
 * Allows users to maintain several named git identities (Perso, Pro, Client…)
 * and select which one is active globally or per-repo. Each repo remembers its
 * own choice (`identityOverrideByRepo`). `utils/backend.ts` gives the resolved
 * identity (`commitIdentityFor`) to every command that writes a commit, which
 * passes it to git as `-c user.name=… -c user.email=…` (and `user.signingkey`
 * when the profile has one) for that command only (`identity_args` in
 * commands/identity.rs / dev-identity.mjs).
 *
 * Resolution order:
 *   the project's own choice > activeIdentityId > null (use git global config)
 *
 * The project's choice is kept under its main worktree (`repoIdentityKey`), so
 * every worktree of a repository, a task's included, commits as the same person.
 *
 * State persisted in AppSettings via localStorage.
 */

import { computed, ref, watch } from "vue";
import { repoIdentityKey } from "../utils/backend";
import { loadSettings, normaliseCwd, saveSettings, settingsRevision, type IdentityProfile } from "./useSettings";

// ─── helpers ─────────────────────────────────────────────────────────────────

function uuid(): string {
  // Crypto UUID — supported in Tauri's WebView and modern browsers.
  return crypto.randomUUID();
}

// ─── read ─────────────────────────────────────────────────────────────────────

/** Return all saved identity profiles. */
export function allIdentities(): IdentityProfile[] {
  return loadSettings().identities;
}

/** Find a profile by id, or undefined. */
export function findIdentity(id: string): IdentityProfile | undefined {
  return loadSettings().identities.find((p) => p.id === id);
}

/** What the settings used to keep a project's choice under: the path as it was opened. */
function oldKeys(mainRoot: string, cwd: string): string[] {
  return [normaliseCwd(mainRoot), normaliseCwd(cwd)];
}

/**
 * The key of the project `cwd` belongs to. A choice kept under an old key moves
 * to it the first time, the main worktree's before the one of `cwd`. A folder
 * without a main worktree keeps its own path: an identity never stops a commit.
 */
async function identityKey(cwd: string): Promise<string> {
  let repo: { key: string; mainRoot: string };
  try {
    repo = await repoIdentityKey(cwd);
  } catch {
    return normaliseCwd(cwd);
  }
  const s = loadSettings();
  const kept = s.identityOverrideByRepo;
  const old = oldKeys(repo.mainRoot, cwd).filter((k) => k !== repo.key && kept[k] !== undefined);
  if (old.length) {
    kept[repo.key] ??= kept[old[0]];
    for (const k of old) delete kept[k];
    saveSettings(s);
  }
  return repo.key;
}

/** The profile chosen under `key`, or null. A dangling id (profile since deleted) counts as null. */
function chosenId(key: string): string | null {
  const s = loadSettings();
  const id = s.identityOverrideByRepo[key];
  return id && s.identities.some((p) => p.id === id) ? id : null;
}

function resolveKey(key: string | null): IdentityProfile | null {
  const s = loadSettings();
  const id = (key && chosenId(key)) || s.activeIdentityId;
  return s.identities.find((p) => p.id === id) ?? null;
}

/**
 * The identity used in a folder's project, or the global default without one.
 * Null when neither is set (git's own config is used).
 */
export async function resolveIdentity(cwd?: string): Promise<IdentityProfile | null> {
  return resolveKey(cwd ? await identityKey(cwd) : null);
}

/** The identity chosen for this project, or null when it follows the global default. */
export async function repoIdentityId(cwd: string): Promise<string | null> {
  return chosenId(await identityKey(cwd));
}

/** What a command that writes a commit takes, trimmed. */
export interface CommitIdentity {
  name: string;
  email: string;
  signingKey: string | null;
}

/**
 * The identity a commit in `cwd` is made with, or null to use git's own
 * config. Every command that writes one goes through this, so the profile's signing
 * key travels with its name and email: an overridden email signed with the
 * global key shows as Unverified on the forges.
 */
export async function commitIdentityFor(cwd: string): Promise<CommitIdentity | null> {
  if (!allIdentities().length) return null;
  const p = await resolveIdentity(cwd);
  if (!p) return null;
  const name = p.gitName.trim();
  const email = p.gitEmail.trim();
  if (!name || !email) return null;
  return { name, email, signingKey: p.gpgKey?.trim() || null };
}

// ─── write ────────────────────────────────────────────────────────────────────

/** Add a new identity profile. Returns the generated id. */
export function addIdentity(profile: Omit<IdentityProfile, "id">): string {
  const id = uuid();
  const s = loadSettings();
  s.identities = [...s.identities, { ...profile, id }];
  saveSettings(s);
  return id;
}

/** Update fields on an existing profile. */
export function updateIdentity(id: string, patch: Partial<Omit<IdentityProfile, "id">>): void {
  const s = loadSettings();
  s.identities = s.identities.map((p) => (p.id === id ? { ...p, ...patch } : p));
  saveSettings(s);
}

/**
 * Remove a profile. Clears activeIdentityId and any repo overrides that
 * referenced this profile so the app never references a dangling id.
 */
export function removeIdentity(id: string): void {
  const s = loadSettings();
  s.identities = s.identities.filter((p) => p.id !== id);
  if (s.activeIdentityId === id) s.activeIdentityId = null;
  for (const cwd of Object.keys(s.identityOverrideByRepo)) {
    if (s.identityOverrideByRepo[cwd] === id) delete s.identityOverrideByRepo[cwd];
  }
  saveSettings(s);
}

/** Set the global active identity (null = use git global config). */
export function setActiveIdentity(id: string | null): void {
  const s = loadSettings();
  s.activeIdentityId = id;
  saveSettings(s);
}

/** Choose the identity of a folder's project (null: it follows the global default). */
export async function setRepoIdentity(cwd: string, id: string | null): Promise<void> {
  const key = await identityKey(cwd);
  const s = loadSettings();
  if (id === null) delete s.identityOverrideByRepo[key];
  else s.identityOverrideByRepo[key] = id;
  saveSettings(s);
}

// ─── composable ──────────────────────────────────────────────────────────────

export function useIdentity(cwd?: () => string) {
  // The project's key once known; the path as opened, what most keys are, until then.
  const key = ref<string | null>(null);
  if (cwd) {
    watch(
      cwd,
      async (path) => {
        key.value = path ? normaliseCwd(path) : null;
        if (!path) return;
        const found = await identityKey(path);
        if (cwd() === path) key.value = found;
      },
      { immediate: true },
    );
  }

  // Each reads the settings, which are not reactive: the revision says they changed.
  const identities = computed(() => {
    void settingsRevision.value;
    return allIdentities();
  });
  const activeIdentity = computed(() => {
    void settingsRevision.value;
    return resolveKey(key.value);
  });
  /** Id chosen for the current project, null when it follows the global default. */
  const repoOverrideId = computed(() => {
    void settingsRevision.value;
    return key.value ? chosenId(key.value) : null;
  });
  const globalDefault = computed(() => {
    void settingsRevision.value;
    return resolveKey(null);
  });

  return {
    identities,
    activeIdentity,
    repoOverrideId,
    globalDefault,
    add:             addIdentity,
    update:          updateIdentity,
    remove:          removeIdentity,
    setActive:       setActiveIdentity,
    setRepoOverride: setRepoIdentity,
  };
}
