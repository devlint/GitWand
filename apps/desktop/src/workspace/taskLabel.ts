import type { Task } from "./useTasks";

/** Pure. What names a task: its branch, else its short head (detached), else its folder name. */
export function taskLabel(task: Pick<Task, "branch" | "head" | "path">): string {
  if (task.branch) return task.branch;
  if (task.head) return task.head.slice(0, 7);
  const trimmed = task.path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || task.path;
}

/** Pure. What a row and the centre's header show: the task's name, else its label. */
export function taskTitle(task: Pick<Task, "branch" | "head" | "path" | "name">): string {
  return task.name || taskLabel(task);
}

/**
 * Pure. The worktree name of `name` (spec §4, `[a-z0-9][a-z0-9-]{0,62}`): a
 * port of `devSlugify` (dev-worktree-service.mjs) and `worktree/slug.rs`,
 * keep the three in step. Lowercase ASCII letters and digits; every run of
 * anything else becomes one `-`; no leading or trailing dash; at most 63
 * characters. Null when nothing usable remains.
 */
export function slugify(name: string): string | null {
  let slug = "";
  for (const ch of name) {
    if (/^[A-Za-z0-9]$/.test(ch)) slug += ch.toLowerCase();
    else if (slug && !slug.endsWith("-")) slug += "-";
  }
  slug = slug.slice(0, 63).replace(/-+$/, "");
  return slug || null;
}

/**
 * Pure. The branch a row shows under the task's name: null when the task has
 * no name, is detached, or is on the branch its name gives — the slug, or the
 * `task/<slug>` a creation derives from it. A renamed task, a restored one
 * (`restore/<slug>`) or one switched in a terminal shows its branch.
 */
export function branchUnderName(task: Pick<Task, "branch" | "name">): string | null {
  if (!task.name || !task.branch) return null;
  const slug = slugify(task.name);
  if (slug !== null && (task.branch === slug || task.branch === `task/${slug}`)) return null;
  return task.branch;
}

/**
 * Pure. A terminal tab's title, told apart from the tabs of the same task that
 * share it: "Claude Code (2)" is the second of them (the tab strip itself
 * shows the bare titles). Empty for an unknown tab.
 */
export function uniqueTabTitle(
  tabs: readonly { id: number; title: string }[],
  tabId: number,
  /** Writes the position next to the title; the caller passes the language's own form (`tw("tabTitleNth", …)`). */
  nth: (title: string, n: number) => string = (title, n) => `${title} (${n})`,
): string {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab) return "";
  const same = tabs.filter((t) => t.title === tab.title);
  return same.length > 1 ? nth(tab.title, same.indexOf(tab) + 1) : tab.title;
}
