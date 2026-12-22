import { describe, expect, it } from 'vitest'
import {
  lastTurnCheckpointIdForFile,
  normalizeProjectFileView
} from '$lib/stores/project-files-state'

describe('lastTurnCheckpointIdForFile', () => {
  const base = {
    path: 'src/app.ts',
    lastTurnOnly: true,
    checkpointId: 'checkpoint-1',
    checkpointPaths: ['src/app.ts', 'src/other.ts']
  }

  it('resolves a changed file to the latest turn checkpoint while filtered', () => {
    expect(lastTurnCheckpointIdForFile(base)).toBe('checkpoint-1')
  })

  it('opens ordinary files when the last-turn filter is off', () => {
    expect(lastTurnCheckpointIdForFile({ ...base, lastTurnOnly: false })).toBeNull()
  })

  it('returns nothing when no checkpoint is available', () => {
    expect(lastTurnCheckpointIdForFile({ ...base, checkpointId: null })).toBeNull()
  })

  it('returns nothing for a path the checkpoint did not change', () => {
    expect(
      lastTurnCheckpointIdForFile({ ...base, path: 'src/unchanged.ts', checkpointPaths: [] })
    ).toBeNull()
  })
})

describe('normalizeProjectFileView', () => {
  it('maps a tab left in the folded annotate view to the rendered preview', () => {
    expect(normalizeProjectFileView('annotate')).toBe('preview')
  })

  it('keeps the canonical views untouched', () => {
    expect(normalizeProjectFileView('diff')).toBe('diff')
    expect(normalizeProjectFileView('preview')).toBe('preview')
    expect(normalizeProjectFileView('source')).toBe('source')
  })

  it('falls back to source for an unknown view', () => {
    expect(normalizeProjectFileView('stale')).toBe('source')
    expect(normalizeProjectFileView(null)).toBe('source')
  })
})
