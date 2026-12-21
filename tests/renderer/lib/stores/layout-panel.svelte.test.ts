// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { layoutPanelState } from '$lib/stores/layout-panel.svelte'

/**
 * The header aligns the open thread's name to the reading column. Switching
 * threads unmounts the old conversation before the next one reports its
 * column, so a clear must keep the last measured coordinates instead of
 * dropping the name back to the header chrome for a frame.
 */
describe('layout panel reading column', () => {
  it('publishes the reported column and keeps it when the reporter clears', () => {
    const conversation = {}
    layoutPanelState.setReadingColumn(conversation, 320, 768)

    expect(layoutPanelState.readingColumnLeft).toBe(320)
    expect(layoutPanelState.readingColumnWidth).toBe(768)

    layoutPanelState.clearReadingColumn(conversation)

    expect(layoutPanelState.readingColumnLeft).toBe(320)
    expect(layoutPanelState.readingColumnWidth).toBe(768)
  })

  it('lets the next surface replace the retained column', () => {
    const first = {}
    const second = {}
    layoutPanelState.setReadingColumn(first, 320, 768)
    layoutPanelState.clearReadingColumn(first)
    layoutPanelState.setReadingColumn(second, 400, 640)

    expect(layoutPanelState.readingColumnLeft).toBe(400)
    expect(layoutPanelState.readingColumnWidth).toBe(640)
  })

  it('ignores a clear from a surface that no longer owns the column', () => {
    const stale = {}
    const current = {}
    layoutPanelState.setReadingColumn(stale, 320, 768)
    layoutPanelState.setReadingColumn(current, 400, 640)
    layoutPanelState.clearReadingColumn(stale)

    expect(layoutPanelState.readingColumnLeft).toBe(400)
    expect(layoutPanelState.readingColumnWidth).toBe(640)
  })
})
