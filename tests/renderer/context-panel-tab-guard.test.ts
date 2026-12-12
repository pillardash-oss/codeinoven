import { describe, expect, it } from 'vitest'
import {
  isDockedTabOnScreen,
  type DockedTabScope
} from '$lib/components/workspace/context-panel-tab-guard'

/**
 * The panel body is the only thing these rules decide, so they are tested on their
 * own: every case here is a tab the strip can highlight, and the answer is whether
 * the body may draw it.
 */
function scope(overrides: Partial<DockedTabScope> = {}): DockedTabScope {
  return {
    dockedProjectId: 'milogs',
    evidenceProjectId: 'milogs',
    activeProjectId: 'milogs',
    spawner: null,
    ...overrides
  }
}

describe('isDockedTabOnScreen', () => {
  it('draws a tab of the project the workspace is reading evidence from', () => {
    expect(isDockedTabOnScreen({ kind: 'display', projectId: 'milogs' }, scope())).toBe(true)
  })

  it('refuses a stale dock, which is what keeps another project panel off screen', () => {
    const stale = scope({ dockedProjectId: 'old', evidenceProjectId: 'milogs' })
    expect(isDockedTabOnScreen({ kind: 'files', projectId: 'old' }, stale)).toBe(false)
    expect(isDockedTabOnScreen({ kind: 'git', projectId: 'old' }, stale)).toBe(false)
  })

  it('draws a mirrored device of the dock that owns it, even from a bound task', () => {
    // A bound assistant task reads evidence from its checkout while its rail is
    // docked on the project the mirror belongs to. Dropping the display tab there
    // left a highlighted tab and an empty body.
    const bound = scope({ dockedProjectId: 'milogs', evidenceProjectId: 'checkout' })
    expect(isDockedTabOnScreen({ kind: 'display', projectId: 'milogs' }, bound)).toBe(true)
  })

  it('still refuses a display tab that is not this dock own tab', () => {
    const bound = scope({ dockedProjectId: 'milogs', evidenceProjectId: 'checkout' })
    expect(isDockedTabOnScreen({ kind: 'display', projectId: 'other' }, bound)).toBe(false)
  })

  it('keeps the board of the row that created a spawned thread', () => {
    const spawned = scope({
      dockedProjectId: 'design',
      evidenceProjectId: 'app',
      spawner: { projectId: 'design', threadId: 'row-1' }
    })
    expect(
      isDockedTabOnScreen({ kind: 'coordinator', projectId: 'design', threadId: 'row-1' }, spawned)
    ).toBe(true)
    expect(
      isDockedTabOnScreen({ kind: 'coordinator', projectId: 'design', threadId: 'row-2' }, spawned)
    ).toBe(false)
  })

  it('refuses nothing when no project is on screen or no evidence is known', () => {
    expect(
      isDockedTabOnScreen({ kind: 'display', projectId: 'x' }, scope({ activeProjectId: null }))
    ).toBe(true)
    expect(
      isDockedTabOnScreen({ kind: 'display', projectId: 'x' }, scope({ evidenceProjectId: null }))
    ).toBe(true)
  })
})
