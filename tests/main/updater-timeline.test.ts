import { describe, expect, it } from 'vitest'
import {
  emptyUpdaterTimeline,
  parseUpdaterTimeline,
  reconcileUpdaterTimeline,
  recordUpdateCheck,
  sameUpdaterTimeline
} from '../../src/main/notifications/updater-timeline'

describe('updater timeline', () => {
  it('records the first launch without claiming an update happened', () => {
    const first = reconcileUpdaterTimeline(emptyUpdaterTimeline(), '0.5.53', 1_000)
    expect(first.version).toBe('0.5.53')
    expect(first.updatedAt).toBeNull()
    expect(first.updatedFromVersion).toBeNull()
  })

  it('stamps the launch that first runs a new version', () => {
    const stored = { ...emptyUpdaterTimeline(), version: '0.5.52', checkedAt: 500 }
    const next = reconcileUpdaterTimeline(stored, '0.5.53', 2_000)
    expect(next).toMatchObject({
      version: '0.5.53',
      updatedAt: 2_000,
      updatedFromVersion: '0.5.52',
      checkedAt: 500
    })
  })

  it('leaves an unchanged version alone, so the stamp never moves', () => {
    const stored = {
      version: '0.5.53',
      checkedAt: 500,
      updatedAt: 2_000,
      updatedFromVersion: '0.5.52'
    }
    expect(reconcileUpdaterTimeline(stored, '0.5.53', 9_000)).toBe(stored)
  })

  it('records a check against the running version', () => {
    const next = recordUpdateCheck(emptyUpdaterTimeline(), '0.5.53', 1_234)
    expect(next).toMatchObject({ version: '0.5.53', checkedAt: 1_234, updatedAt: null })
  })

  it('reads a damaged or foreign file as an empty timeline', () => {
    expect(parseUpdaterTimeline(null)).toEqual(emptyUpdaterTimeline())
    expect(parseUpdaterTimeline('nonsense')).toEqual(emptyUpdaterTimeline())
    expect(
      parseUpdaterTimeline({
        version: '',
        checkedAt: -1,
        updatedAt: 'yesterday',
        updatedFromVersion: 42
      })
    ).toEqual(emptyUpdaterTimeline())
  })

  it('keeps a well-formed file intact', () => {
    const stored = {
      version: '0.5.53',
      checkedAt: 500,
      updatedAt: 2_000,
      updatedFromVersion: '0.5.52'
    }
    expect(parseUpdaterTimeline(stored)).toEqual(stored)
  })

  it('compares timelines by value, so an unchanged read skips the write', () => {
    expect(sameUpdaterTimeline(emptyUpdaterTimeline(), emptyUpdaterTimeline())).toBe(true)
    expect(
      sameUpdaterTimeline({ ...emptyUpdaterTimeline(), checkedAt: 1 }, emptyUpdaterTimeline())
    ).toBe(false)
  })
})
