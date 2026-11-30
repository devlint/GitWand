import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFaq, plainText } from '../../seo'

const FIXTURES = '.vitepress/theme/__tests__/fixtures'
const siteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

describe('extractFaq', () => {
  it('reads each question and its prose answer as plain text', () => {
    expect(extractFaq(`${FIXTURES}/faq.md`)).toEqual([
      { q: 'What do <<<<<<< markers mean?', a: 'They mark a conflict, see the guide for more.' },
      { q: '1. Is GitWand free?', a: 'Yes, always.' },
    ])
  })

  it('returns [] for a page without a FAQ section', () => {
    const file = `${FIXTURES}/no-faq.md`
    expect(fs.existsSync(path.join(siteDir, file))).toBe(true)
    expect(extractFaq(file)).toEqual([])
  })
})

describe('plainText', () => {
  it('keeps underscores inside words and inside code', () => {
    expect(plainText('Why does `merge_base` differ from merge_base or `__init__.py`?')).toBe(
      'Why does merge_base differ from merge_base or __init__.py?',
    )
  })

  it('keeps underscores of identifiers written outside code', () => {
    expect(plainText('merge_base, _id and __dirname stay')).toBe('merge_base, _id and __dirname stay')
  })

  it('follows Markdown where it reads emphasis (__init__.py renders a bold init)', () => {
    expect(plainText('skip __init__.py')).toBe('skip init.py')
    expect(plainText('skip `__init__.py`')).toBe('skip __init__.py')
  })

  it('reads a link whose label is code as its label', () => {
    expect(plainText('Run [`gitwand preview`](/reference/cli-commands#gitwand-preview) first.')).toBe('Run gitwand preview first.')
  })

  it('strips emphasis that wraps across a line break', () => {
    expect(plainText('This is _really\nimportant_ here.')).toBe('This is really important here.')
  })

  it('reads double-backtick spans and keeps an unpaired backtick, as CommonMark does', () => {
    expect(plainText('Use `` a`b `` here, not ` alone')).toBe('Use a`b here, not ` alone')
  })

  it('drops list bullets and leaves no double space', () => {
    expect(plainText('* one\n* two')).toBe('one two')
  })

  it('keeps asterisks that are not emphasis', () => {
    expect(plainText('ignore fixtures/** and use 2 * 3 workers, **not** *all*')).toBe('ignore fixtures/** and use 2 * 3 workers, not all')
  })

  it('reads an escaped backtick as a backtick, not a code span', () => {
    expect(plainText('use \\`x\\` literally')).toBe('use `x` literally')
  })

  it('reads links with brackets in the label; an undefined reference stays text', () => {
    expect(plainText('see [Merge conflict in [file]](/fix/x) and [the guide][g]')).toBe('see Merge conflict in [file] and [the guide][g]')
    expect(plainText('read rows[0][1] first')).toBe('read rows[0][1] first')
  })

  it('closes each one-letter emphasis at its own underscore', () => {
    expect(plainText('_a_ and _b_')).toBe('a and b')
  })

  it('reads a link whose URL holds parentheses', () => {
    expect(plainText('see [docs](https://en.wikipedia.org/wiki/Foo_(bar)) now')).toBe('see docs now')
  })

  it('reads backslash escapes as the character', () => {
    expect(plainText('escaped \\*star\\* and \\_u\\_ in \\<file\\>')).toBe('escaped *star* and _u_ in <file>')
  })

  it('keeps underscores inside words of any script', () => {
    expect(plainText('naïve_impl_ and café_foo_')).toBe('naïve_impl_ and café_foo_')
  })

  it('reads nested emphasis, list items after a paragraph, exact backtick runs', () => {
    expect(plainText('**not *all* of them**')).toBe('not all of them')
    expect(plainText('Two options.\n\n- rebase\n- merge')).toBe('Two options. rebase merge')
    expect(plainText('`a``b`')).toBe('a``b')
    expect(plainText('C:\\\\`__init__.py`')).toBe('C:\\__init__.py')
  })

  it('renders inline HTML, then keeps its text', () => {
    expect(plainText('Press <kbd>Ctrl</kbd>+<kbd>S</kbd>.')).toBe('Press Ctrl+S.')
  })

  it('keeps a <placeholder> written outside code, decodes every entity', () => {
    expect(plainText('Run git show :1:<path> to print the base')).toBe('Run git show :1:<path> to print the base')
    expect(plainText('<span>a&nbsp;b</span> &#x2014; ok')).toBe('a b \u2014 ok')
  })

  it('keeps backslashes in the text', () => {
    expect(plainText('`C:\\temp` and C:\\\\x')).toBe('C:\\temp and C:\\x')
  })

  it('keeps link syntax inside code', () => {
    expect(plainText('Write `[label](url)` in the body')).toBe('Write [label](url) in the body')
  })

  it('drops emphasis marks and keeps link labels', () => {
    expect(plainText('Is [GitWand](/features) *free* and _always_ **local**?')).toBe('Is GitWand free and always local?')
  })
})
