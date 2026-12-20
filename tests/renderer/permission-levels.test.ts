import { describe, expect, it } from 'vitest'
import { permissionLevelsFor } from '../../src/renderer/lib/actions/permission-actions'

function ids(options?: Parameters<typeof permissionLevelsFor>[0]): string[] {
  return permissionLevelsFor(options).map((level) => level.id)
}

describe('permission level offering', () => {
  it('offers Read-only only to project surfaces', () => {
    expect(ids()).toEqual(['auto_review', 'full_access'])
    expect(ids({ project: true })).toEqual(['read_only', 'auto_review', 'full_access'])
    expect(ids({ oven: true })).toEqual(['auto_review', 'full_access', 'oven_mode'])
    expect(ids({ project: true, oven: true })).toEqual([
      'read_only',
      'auto_review',
      'full_access',
      'oven_mode'
    ])
  })
})
