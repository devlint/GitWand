/** Hues for the repository avatar; white initials are at least 4.9:1 on each. */
export const REPO_AVATAR_HUES: readonly string[] = [
  "#c2410c",
  "#1d4ed8",
  "#15803d",
  "#be185d",
  "#0f766e",
  "#a16207",
  "#4338ca",
  "#0369a1",
];

/** Two letters: first letters of the first and last words (split on -, _, ., space), else the first two characters; uppercased; "?" when empty. Code points, not UTF-16 units. */
export function repoInitials(name: string): string {
  const words = name.split(/[-_.\s]+/).filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  // Uppercasing can lengthen a letter ("ß" -> "SS"): keep one code point of each.
  const up = (c: string) => Array.from(c.toUpperCase())[0];
  const picked =
    words.length >= 2
      ? [Array.from(words[0])[0], Array.from(words[words.length - 1])[0]]
      : Array.from(words[0]).slice(0, 2);
  return picked.map(up).join("");
}

/** FNV-1a 32-bit over the UTF-16 code units of name.trim().toLowerCase(), modulo the hue count. */
export function repoAvatarHue(name: string): string {
  const s = name.trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return REPO_AVATAR_HUES[h % REPO_AVATAR_HUES.length];
}
