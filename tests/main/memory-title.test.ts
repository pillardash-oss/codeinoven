import { describe, expect, it } from 'vitest'
import { MEMORY_LIMITS } from '../../src/main/chat/memory/memory-constants'
import { memoryTitleFrom } from '../../src/main/chat/memory/memory-title'

describe('memoryTitleFrom', () => {
  it('keeps a cut title inside the label cap when a word ends on the boundary', () => {
    const content = `${'a'.repeat(120)} tail`
    const title = memoryTitleFrom(content)

    expect(title.length).toBeLessThanOrEqual(MEMORY_LIMITS.maxLabelCharacters)
    expect(title.endsWith('…')).toBe(true)
  })
})
