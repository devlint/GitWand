/**
 * True for a folder name git could take for its own `.git`: any case, the
 * Windows spellings of the same folder (trailing dots and spaces, `git~1`, an
 * alternate stream), and the invisible characters HFS+ ignores.
 *
 * Cloning a repository under such a name would make every plain folder beside
 * it a working tree of that repository, whose `config` can name commands.
 * Mirrors `is_git_folder_name` in `commands/ops.rs` and `isGitFolderName` in
 * `dev-server.mjs`; the backend is the one that refuses.
 */
export function isGitFolderName(name: string): boolean {
  const base = name
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .split(":")[0]
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return base === ".git" || base === "git~1";
}
