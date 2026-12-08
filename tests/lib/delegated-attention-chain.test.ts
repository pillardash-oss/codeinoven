import { describe, expect, it } from 'vitest'
import { delegationChainRoot } from '../../src/lib/delegated-attention'
import type { Thread } from '../../src/lib/types'

/**
 * The walk that decides where a delegated card and its notice land.
 *
 * A worker, auditor or pawn names its owner in `coordinatorThreadId`, and either
 * of those can itself be a run dispatched from another project. The card is drawn
 * in the conversation at the head of that chain, so the walk has to follow both
 * links and stop where they end, including on a chain that loops.
 */

function thread(
  id: string,
  extra: Partial<
    Pick<Thread, 'coordinatorThreadId'> & {
      dispatchOrigin: NonNullable<Thread['dispatchOrigin']>
    }
  > = {}
): Thread {
  return {
    id,
    projectId: 'project1',
    providerId: 'pi',
    title: id,
    titleSource: 'manual',
    status: 'completed',
    pinned: false,
    archived: false,
    read: true,
    createdAt: 1,
    updatedAt: 1,
    lastActivity: 1,
    workingDirectory: '/tmp/project',
    ...extra
  }
}

describe('delegationChainRoot', () => {
  it('follows a pawn to the thread that spawned it', async () => {
    const threads = [thread('spawner'), thread('pawn', { coordinatorThreadId: 'spawner' })]
    const byId = new Map(threads.map((candidate) => [candidate.id, candidate]))
    const pawn = byId.get('pawn') as Thread
    await expect(delegationChainRoot(pawn, (id) => byId.get(id))).resolves.toMatchObject({
      id: 'spawner'
    })
  })

  it('follows a dispatched run through its origin and a pawn through both links', async () => {
    const origin = {
      initiatorProjectId: 'project1',
      initiatorThreadId: 'conversation',
      at: 1
    }
    const threads = [
      thread('conversation'),
      thread('run', { dispatchOrigin: origin }),
      thread('pawn', { coordinatorThreadId: 'run' })
    ]
    const byId = new Map(threads.map((candidate) => [candidate.id, candidate]))
    const pawn = byId.get('pawn') as Thread
    await expect(delegationChainRoot(pawn, (id) => byId.get(id))).resolves.toMatchObject({
      id: 'conversation'
    })
  })

  it('stops at a thread that has no owner and no origin', async () => {
    const threads = [thread('conversation')]
    const byId = new Map(threads.map((candidate) => [candidate.id, candidate]))
    const conversation = byId.get('conversation') as Thread
    await expect(delegationChainRoot(conversation, (id) => byId.get(id))).resolves.toMatchObject({
      id: 'conversation'
    })
  })

  it('ends a chain that loops instead of walking it forever', async () => {
    const threads = [
      thread('a', { coordinatorThreadId: 'b' }),
      thread('b', { coordinatorThreadId: 'a' })
    ]
    const byId = new Map(threads.map((candidate) => [candidate.id, candidate]))
    const start = byId.get('a') as Thread
    const root = await delegationChainRoot(start, (id) => byId.get(id))
    expect(['a', 'b']).toContain(root.id)
  })

  it('stops at the last thread it can read when a parent is gone', async () => {
    const threads = [thread('pawn', { coordinatorThreadId: 'deleted-owner' })]
    const byId = new Map(threads.map((candidate) => [candidate.id, candidate]))
    const pawn = byId.get('pawn') as Thread
    await expect(delegationChainRoot(pawn, (id) => byId.get(id))).resolves.toMatchObject({
      id: 'pawn'
    })
  })
})
