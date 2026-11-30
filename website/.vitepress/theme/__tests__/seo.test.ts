import { describe, it, expect } from 'vitest'
import { extractFaq } from '../../seo'

const FIXTURE = '.vitepress/theme/__tests__/fixtures/faq.md'

describe('extractFaq', () => {
  it('reads each question and its prose answer as plain text', () => {
    expect(extractFaq(FIXTURE)).toEqual([
      { q: 'What do <<<<<<< markers mean?', a: 'They mark a conflict, see the guide for more.' },
      { q: 'Is GitWand free?', a: 'Yes, always.' },
    ])
  })

  it('returns [] for a page without a FAQ', () => {
    expect(extractFaq('guide/index.md')).toEqual([])
  })
})
