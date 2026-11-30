import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Markdown inline text to plain text: a link becomes its label, emphasis marks
 * go, inline code keeps its text (links included) without the backticks.
 * Underscores are emphasis only when they wrap a span (`_x_`, `__x__`), so
 * identifiers keep theirs (`merge_base`, `_id`). A name like `__init__.py`
 * outside a code span is rendered bold by Markdown itself ("init" in bold):
 * the plain text follows the page, so write such names in backticks.
 */
export function plainText(md: string): string {
  // Code spans are set aside first (their text is kept as is), so a link whose
  // label is code still reads as one link, and nothing in code is stripped.
  const code: string[] = []
  const text = md
    // A span opens and closes with the same run of backticks (`` a`b ``);
    // one space just inside each end is padding.
    // (An escaped backtick, \`, opens nothing: it is read as an escape below.)
    .replace(/(?<!\\)(`+)([\s\S]*?)\1/g, (_m, _ticks: string, inner: string) => {
      const padded = inner.length > 1 && inner.startsWith(' ') && inner.endsWith(' ')
      return `\u0000${code.push(padded ? inner.slice(1, -1) : inner) - 1}\u0000`
    })
    // A backslash escape (\*, \_, \<) is the character itself, never a mark.
    .replace(/\\([!-/:-@[-`{-~])/g, (_m, ch: string) => `\u0000${code.push(ch) - 1}\u0000`)
    .replace(/`/g, '') // an unpaired backtick
    // A label may hold one level of brackets ([Merge conflict in [file]]), a
    // URL one level of parentheses (…/wiki/Foo_(bar)); [text][ref] is text.
    .replace(/\[((?:[^[\]]|\[[^\]]*\])+)\](?:\((?:[^()]|\([^)]*\))*\)|\[[^\]]*\])/g, '$1')
    // A list bullet at the start of a line is not text.
    .replace(/^[ \t]*[*+-][ \t]+/gm, '')
    .replace(/\s+/g, ' ')
    // Asterisks are emphasis only when they wrap a span (2 * 3 and fixtures/**
    // keep theirs).
    .replace(/(^|[^\p{L}\p{N}*])(\*{1,3})([^\s*](?:.*?[^\s*])??)\2(?![\p{L}\p{N}*])/gu, '$1$3')
    // Lazy, so `_a_ _b_` closes each span at its own underscore; a letter in
    // any script makes an underscore part of a word, as in CommonMark.
    .replace(/(^|[^\p{L}\p{N}_])(__?)(\S(?:.*?\S)??)\2(?![\p{L}\p{N}_])/gu, '$1$3')
    .replace(/\s+/g, ' ') // the marks removed can leave two spaces side by side
  return text.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => code[Number(i)]).trim()
}

/**
 * Pulls "### question" / answer pairs out of the `## FAQ` section of a source
 * markdown file, so the FAQPage JSON-LD is generated from the same text the
 * reader sees. Returns [] when the page has no FAQ section.
 *
 * Answers are flattened to plain text: markdown links become their label,
 * emphasis and inline code markers are stripped, and only the prose paragraphs
 * are kept (schema.org answers must not carry markup or code blocks).
 */
export function extractFaq(filePath: string): { q: string; a: string }[] {
  let raw: string
  try {
    // The config is bundled to ESM, so `__dirname` does not exist here.
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    raw = fs.readFileSync(path.resolve(srcDir, filePath), 'utf-8')
  } catch {
    return []
  }

  const faqSection = raw.split(/^## (?:FAQ|Frequently asked questions)\s*$/mi)[1]
  if (!faqSection) return []
  // Stop at the next h2 (or the trailing `---` + CTA line the pages end on).
  const body = faqSection.split(/^## /m)[0].split(/^---\s*$/m)[0]

  const out: { q: string; a: string }[] = []
  for (const block of body.split(/^### /m).slice(1)) {
    const [question, ...rest] = block.split('\n')
    const answerText = rest
      .join('\n')
      .replace(/```[\s\S]*?```/g, '')
      .split(/\n{2,}/)
      .map((para) => para.trim())
      .filter((para) => para && !para.startsWith('|') && !para.startsWith('#'))
      .join(' ')
    const answer = plainText(answerText)
    // A question is plain text too (a question about `<<<<<<<` markers).
    const q = plainText(question)
    if (q && answer) out.push({ q, a: answer })
  }
  return out
}
