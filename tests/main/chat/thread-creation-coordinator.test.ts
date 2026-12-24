import { describe, expect, it } from 'vitest'
import { ThreadCreationCoordinator } from '../../../src/main/chat/thread-creation-coordinator'

/**
 * A thread's readiness gate is what its first typed message, open digest, and
 * command list wait on. A slow optional task (git branch settle) attached to
 * one thread must never delay another thread's readiness.
 */
describe('ThreadCreationCoordinator', () => {
  it('does not let a detached task on one thread block another thread readiness', async () => {
    const coordinator = new ThreadCreationCoordinator()
    coordinator.reserve('thread-a')
    coordinator.begin('thread-a', async () => undefined)
    let releaseDetached!: () => void
    coordinator.beginDetached(
      'thread-a',
      () =>
        new Promise<void>((resolve) => {
          releaseDetached = resolve
        })
    )
    await coordinator.awaitReady('thread-a')

    coordinator.reserve('thread-b')
    let finalizedB = false
    coordinator.begin('thread-b', async () => {
      finalizedB = true
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      coordinator.awaitReady('thread-b'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('thread-b readiness blocked')), 500)
      })
    ])
    if (timer !== undefined) clearTimeout(timer)
    expect(finalizedB).toBe(true)
    releaseDetached()
  })
})
