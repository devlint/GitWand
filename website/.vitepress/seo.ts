import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import MarkdownIt from 'markdown-it'

const md = new MarkdownIt()

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }

/**
 * Markdown to plain text, as the page shows it: rendered by markdown-it (the
 * CommonMark parser VitePress uses), then stripped of its tags. A link reads
 * as its label, emphasis and code marks go, escapes and code keep their
 * characters, a list reads as its items. No hand-written rules: an earlier
 * regex version kept meeting Markdown it read differently from the page.
 */
export function plainText(src: string): string {
  return md
    .render(src)
    .replace(/<\/(?:p|li|h[1-6]|pre|blockquote|tr|th|td)>|<br\s*\/?>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39);/g, (_m, name: string) => ENTITIES[name])
    .replace(/\s+/g, ' ')
    .trim()
}

/**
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
      .join('\n\n') // kept as paragraphs, so a list in an answer parses as one
    const answer = plainText(answerText)
    // A question is plain text too (a question about `<<<<<<<` markers).
    const q = plainText(question)
    if (q && answer) out.push({ q, a: answer })
  }
  return out
}
