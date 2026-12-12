import { describe, expect, it } from 'vitest'
import {
  durableThreadIndicators,
  resolveThreadIndicator,
  type ThreadIndicator
} from '../../src/renderer/lib/components/threads/thread-indicator'

/**
 * The row's durable marks say what a thread is still doing long after its turn
 * ended. The one this locks in is the background command: the thread reads
 * settled, so the mark is the only thing telling a reader that work continues
 * and that the thread will resume on its own.
 */

const none = {
  engineering: false,
  dispatched: false,
  delegates: false,
  backgroundCommands: 0
}

describe('durable thread indicators', () => {
  it('draws nothing for a thread with nothing outstanding', () => {
    expect(durableThreadIndicators(none)).toEqual([])
  })

  it('marks a thread whose harness is still running a background command', () => {
    expect(durableThreadIndicators({ ...none, backgroundCommands: 2 })).toEqual(['background'])
  })

  it('keeps every durable fact, in a stable row order', () => {
    expect(
      durableThreadIndicators({
        engineering: true,
        dispatched: true,
        delegates: true,
        backgroundCommands: 1
      })
    ).toEqual(['engineering', 'orchestrator', 'pawn', 'background'])
  })

  it('gives the slot to a live action over a durable mark', () => {
    // A thread that wakes while its command still runs shows the running turn:
    // the live candidate is newer, which is how every durable mark yields.
    const winner = resolveThreadIndicator([
      { indicator: 'background' satisfies ThreadIndicator, at: 1_000 },
      { indicator: 'recording', at: 2_000 }
    ])
    expect(winner).toBe('recording')
  })
})
