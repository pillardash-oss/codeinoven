import { describe, expect, it } from 'vitest'
import { scopeSwapRefusal } from '../../src/lib/thread-scope-swap'
import { DEFAULT_SCOPE_BUCKET_ID } from '../../src/lib/types'
import type { ScopeBucket } from '../../src/lib/types'

/** The Default scope works in the project directory; the other two do not. */
function buckets(): ScopeBucket[] {
  return [
    {
      id: DEFAULT_SCOPE_BUCKET_ID,
      name: 'Default',
      sortOrder: 0,
      collapsed: false,
      collapsedSlices: [],
      root: { kind: 'project' }
    },
    {
      id: 'scope-worktree',
      name: 'PR review',
      sortOrder: 1,
      collapsed: false,
      collapsedSlices: [],
      root: {
        kind: 'worktree',
        directoryName: 'pr-review',
        branch: 'cio/pr-review',
        baseBranch: 'dev',
        baseCommit: 'abc123',
        createdAt: 1,
        environmentMode: 'copy',
        setup: { state: 'succeeded', commands: [], startedAt: 1, finishedAt: 2 }
      }
    },
    {
      id: 'scope-shared-root',
      name: 'Shared root',
      sortOrder: 2,
      collapsed: false,
      collapsedSlices: [],
      root: { kind: 'project' }
    }
  ]
}

describe('scopeSwapRefusal', () => {
  it('refuses a person moving a working thread onto a worktree scope', () => {
    expect(
      scopeSwapRefusal({
        thread: { scopeBucketId: DEFAULT_SCOPE_BUCKET_ID, status: 'executing' },
        targetBucketId: 'scope-worktree',
        buckets: buckets()
      })
    ).toMatch(/Stop this thread before moving it into "PR review"/)
  })

  it('refuses a person moving a working thread out of a worktree scope', () => {
    expect(
      scopeSwapRefusal({
        thread: { scopeBucketId: 'scope-worktree', status: 'planning' },
        targetBucketId: DEFAULT_SCOPE_BUCKET_ID,
        buckets: buckets()
      })
    ).toMatch(/Stop this thread before moving it out of "PR review"/)
  })

  it('allows a person moving a settled thread anywhere', () => {
    expect(
      scopeSwapRefusal({
        thread: { scopeBucketId: DEFAULT_SCOPE_BUCKET_ID, status: 'completed' },
        targetBucketId: 'scope-worktree',
        buckets: buckets()
      })
    ).toBeNull()
  })

  it('allows a move between scopes that share the project directory while it runs', () => {
    expect(
      scopeSwapRefusal({
        thread: { scopeBucketId: 'scope-shared-root', status: 'executing' },
        targetBucketId: DEFAULT_SCOPE_BUCKET_ID,
        buckets: buckets()
      })
    ).toBeNull()
  })

  /**
   * The scope tool hands its own thread the checkout it just built, from inside
   * the turn that asked for it. Refusing that left the thread in the project
   * directory while the scope it built sat on the board with no threads, which
   * is the bug this guards: the agent is named, so the busy rule does not apply.
   */
  it('allows the scope tool to move its own working thread into the scope it created', () => {
    expect(
      scopeSwapRefusal({
        thread: { scopeBucketId: DEFAULT_SCOPE_BUCKET_ID, status: 'executing' },
        targetBucketId: 'scope-worktree',
        buckets: buckets(),
        initiator: 'agent'
      })
    ).toBeNull()
  })

  it('treats a missing initiator as a person acting on the board', () => {
    expect(
      scopeSwapRefusal({
        thread: { scopeBucketId: DEFAULT_SCOPE_BUCKET_ID, status: 'executing' },
        targetBucketId: 'scope-worktree',
        buckets: buckets(),
        initiator: 'user'
      })
    ).not.toBeNull()
  })
})
