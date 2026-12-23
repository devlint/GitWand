/**
 * True for a folder name git could take for its own `.git`: any case, the
 * Windows spellings of the same folder (trailing dots and spaces, `git~1`, an
 * alternate stream), and the invisible characters HFS+ ignores.
 *
 * Cloning a repository under such a name would make every plain folder beside
 * it a working tree of that repository, whose `config` can name commands.
 * Mirrors `is_git_folder_name` in `commands/ops.rs` and `isGitFolderName` in
 * `devRepoRegistry.mjs`; the backend is the one that refuses.
 */
export function isGitFolderName(name: string): boolean {
  const base = name
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .split(":")[0]
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return base === ".git" || base === "git~1";
}

/**
 * The folder name a clone of `url` gets: its last segment, one `.git` suffix
 * removed. Empty when the address gives none. A backslash separates too: on
 * Windows, `x/..\\..\\y` would otherwise be one name that leaves the chosen
 * folder. Mirrors `repo_name_from_url` in `git/parse.rs`.
 */
export function repoNameFromUrl(url: string): string {
  const trimmed = url.trim().replace(/[/\\]+$/, "").replace(/\.git$/, "");
  const name = trimmed.split(/[/\\:]/).pop() ?? "";
  return /^[. ]*$/.test(name) ? "" : name;
}
