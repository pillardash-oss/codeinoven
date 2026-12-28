import { describe, expect, it } from 'vitest'
import { branchMatchesScopeName } from '$lib/threads/thread-scope'

describe('thread row scope/branch duplicate', () => {
  it('matches the managed branch to the scope name through the cio/ prefix and slug', () => {
    expect(branchMatchesScopeName('cio/feature-x', 'Feature X')).toBe(true)
    expect(branchMatchesScopeName('cio/feature-x', 'feature x')).toBe(true)
  })

  it('matches a branch that is the scope name without the prefix', () => {
    expect(branchMatchesScopeName('Feature X', 'Feature X')).toBe(true)
  })

  it('keeps a branch that names different work', () => {
    expect(branchMatchesScopeName('cio/feature-y', 'Feature X')).toBe(false)
    expect(branchMatchesScopeName('main', 'Feature X')).toBe(false)
  })
})
