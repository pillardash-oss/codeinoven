import { describe, expect, it } from 'vitest'
import {
  updateAppliedLabel,
  updateAppliedTooltip,
  updateCheckedLabel,
  updateCheckedTooltip
} from '../../../src/renderer/lib/update-timeline-copy'

const MINUTE = 60 * 1_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

describe('update timeline copy', () => {
  const now = Date.UTC(2026, 8, 23, 20, 5)

  it('says nothing has been checked yet', () => {
    expect(updateCheckedLabel(null, now)).toBe('Not checked for updates yet')
    expect(updateCheckedLabel(undefined, now)).toBe('Not checked for updates yet')
  })

  it('reads a recent check as a relative age', () => {
    expect(updateCheckedLabel(now - 30 * 1_000, now)).toBe('Last checked just now')
    expect(updateCheckedLabel(now - 10 * MINUTE, now)).toBe('Last checked 10m ago')
    expect(updateCheckedLabel(now - 3 * HOUR, now)).toBe('Last checked 3h ago')
  })

  it('reads an old check as a calendar day instead of a day count', () => {
    const label = updateCheckedLabel(now - 30 * DAY, now)
    expect(label.startsWith('Last checked on ')).toBe(true)
    expect(label).not.toContain('30d')
  })

  it('names the replaced version on an applied update', () => {
    expect(updateAppliedLabel(now - 2 * HOUR, '0.5.52', now)).toBe('Updated from v0.5.52 2h ago')
  })

  it('omits the update line when no update was ever observed', () => {
    expect(updateAppliedLabel(null, null, now)).toBe('')
  })

  it('carries the exact moments in the tooltips', () => {
    expect(updateCheckedTooltip(null)).toBe('No update check has run yet')
    expect(updateCheckedTooltip(now)).toContain('Last check for a new release:')
    expect(updateAppliedTooltip(now, '0.5.52')).toContain('Updated from v0.5.52')
    expect(updateAppliedTooltip(null, null)).toBe(
      'No update has been applied since the app started recording them'
    )
  })
})
