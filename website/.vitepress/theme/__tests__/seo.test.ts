import { describe, it, expect } from 'vitest'
import { extractFaq } from '../../seo'

describe('extractFaq', () => {
  it('reads every question of a page FAQ, without markup in questions or answers', () => {
    const faq = extractFaq('blog/reading-git-conflict-markers.md')
    expect(faq.length).toBe(6)
    expect(faq[0].q).toBe('What do <<<<<<<, ======= and >>>>>>> mean in a file?')
    for (const { q, a } of faq) {
      expect(q).not.toMatch(/`/)
      expect(a).not.toMatch(/[`*]|\]\(/)
    }
  })

  it('stops at the next h2 (the Going further list is not an answer)', () => {
    const faq = extractFaq('blog/reading-git-conflict-markers.md')
    expect(faq.at(-1)!.a).not.toMatch(/Going further|Lockfile conflicts/)
  })

  it('returns [] for a page without a FAQ', () => {
    expect(extractFaq('guide/index.md')).toEqual([])
  })
})
