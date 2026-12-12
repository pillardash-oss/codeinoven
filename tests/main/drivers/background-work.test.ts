/**
 * The lifetime bookkeeping every harness driver shares.
 *
 * A driver asks this registry what a session still owes a report for, so the
 * cases that matter are the ones where a miscount changes a real outcome: a
 * second snapshot restarting a job's clock, a wake that settles nothing it
 * should, or an item that aged out leaving a server pinned for the rest of the
 * session. Nothing here needs a harness.
 */
import { describe, expect, it } from 'vitest'
import { BackgroundWorkRegistry } from '../../../src/main/drivers/background-work'
import type { BackgroundWorkEntry } from '../../../src/main/drivers/background-work'

/** The smallest payload with something a driver would read back. */
interface Job extends BackgroundWorkEntry {
  detail: string
  pid?: number
}

function job(detail: string, startedAt: number, pid?: number): Job {
  return { detail, startedAt, ...(pid === undefined ? {} : { pid }) }
}

describe('BackgroundWorkRegistry', () => {
  it('answers about the work one session recorded', () => {
    const registry = new BackgroundWorkRegistry<Job>()
    registry.record('ses_1', 'shell:sh_1', job('bun run build', 1_000, 42))
    registry.record('ses_1', 'shell:sh_2', job('bun run test', 2_000))

    expect(registry.has('ses_1')).toBe(true)
    expect(registry.count('ses_1')).toBe(2)
    // The item list is what a driver stops listing as running, and it is
    // reported to the user, so it must keep the order the work started in.
    expect(registry.items('ses_1')).toEqual([
      job('bun run build', 1_000, 42),
      job('bun run test', 2_000)
    ])
    expect(registry.keys('ses_1')).toEqual(['shell:sh_1', 'shell:sh_2'])
    expect(registry.get('ses_1', 'shell:sh_1')).toEqual(job('bun run build', 1_000, 42))

    // A session that recorded nothing owes nothing, and must not report a
    // count the caller would treat as outstanding work.
    expect(registry.has('ses_2')).toBe(false)
    expect(registry.count('ses_2')).toBe(0)
    expect(registry.items('ses_2')).toEqual([])
    expect(registry.keys('ses_2')).toEqual([])
    expect(registry.get('ses_2', 'shell:sh_1')).toBeUndefined()
  })

  it('refreshes a job under the same key without restarting its clock', () => {
    const registry = new BackgroundWorkRegistry<Job>()
    registry.record('ses_1', 'shell:sh_1', job('bun run build', 1_000))
    // The same job seen again from a later snapshot, with more to say about it.
    registry.record('ses_1', 'shell:sh_1', job('bun run build --watch', 9_000))

    expect(registry.count('ses_1')).toBe(1)
    // The payload is the newer sighting, but the start time is the first one:
    // pruning measures how long the work has lived, not how recently the driver
    // last heard about it, or a chatty harness could pin a server forever.
    expect(registry.items('ses_1')).toEqual([job('bun run build --watch', 1_000)])
  })

  it('settles a job once and drops the session with its last item', () => {
    const registry = new BackgroundWorkRegistry<Job>()
    registry.record('ses_1', 'shell:sh_1', job('bun run build', 1_000))
    registry.record('ses_1', 'shell:sh_2', job('bun run test', 2_000))

    // One job settling while another runs must not free the session.
    expect(registry.settle('ses_1', 'shell:sh_1')).toBe(true)
    expect(registry.has('ses_1')).toBe(true)
    expect(registry.keys('ses_1')).toEqual(['shell:sh_2'])

    expect(registry.settle('ses_1', 'shell:sh_2')).toBe(true)
    // A second settle reports nothing live, because the caller uses the answer
    // to decide whether it still owes the harness a wake-up channel.
    expect(registry.settle('ses_1', 'shell:sh_2')).toBe(false)
    expect(registry.settle('ses_1', 'shell:never_seen')).toBe(false)
    expect(registry.has('ses_1')).toBe(false)
    expect(registry.sessions()).toEqual([])
  })

  it('takes every item of a session and leaves it empty', () => {
    const registry = new BackgroundWorkRegistry<Job>()
    registry.record('ses_1', 'shell:sh_1', job('bun run build', 1_000, 42))
    registry.record('ses_1', 'task:task_9', job('Scout the composer', 2_000))

    // A harness wake means whatever was outstanding is what woke it, so the
    // caller needs those items back: they carry the pids it must stop listing
    // as running.
    expect(registry.take('ses_1')).toEqual([
      job('bun run build', 1_000, 42),
      job('Scout the composer', 2_000)
    ])
    expect(registry.has('ses_1')).toBe(false)
    expect(registry.items('ses_1')).toEqual([])
    // The same wake must not be explained twice by the same drained items.
    expect(registry.take('ses_1')).toEqual([])
  })

  it('forgets one session or all of them', () => {
    const registry = new BackgroundWorkRegistry<Job>()
    registry.record('ses_1', 'shell:sh_1', job('bun run build', 1_000))
    registry.record('ses_2', 'shell:sh_2', job('bun run test', 2_000))

    // A stopped or deleted session owes no report any more.
    registry.clearSession('ses_1')
    expect(registry.has('ses_1')).toBe(false)
    expect(registry.take('ses_1')).toEqual([])
    expect(registry.sessions()).toEqual(['ses_2'])

    registry.clear()
    expect(registry.sessions()).toEqual([])
    expect(registry.has('ses_2')).toBe(false)
  })

  it('lists the sessions holding work', () => {
    const registry = new BackgroundWorkRegistry<Job>()
    registry.record('ses_1', 'shell:sh_1', job('bun run build', 1_000))
    registry.record('ses_2', 'shell:sh_2', job('bun run test', 2_000))

    // A reaper spares the servers behind these sessions, so the list must name
    // every one of them and nothing else.
    expect(registry.sessions()).toEqual(['ses_1', 'ses_2'])
    registry.record('ses_1', 'shell:sh_3', job('bun run lint', 3_000))
    expect(registry.sessions()).toEqual(['ses_1', 'ses_2'])
  })

  it('prunes only the work past the bound, and the session once nothing is left', () => {
    const cases: Array<{ bound: number; now: number; kept: string[]; sessions: string[] }> = [
      // Both jobs are younger than the bound: a lost report must never cost a
      // live job its protection.
      {
        bound: 60_000,
        now: 30_000,
        kept: ['shell:sh_old', 'shell:sh_young'],
        sessions: ['ses_1']
      },
      // The bound is inclusive, so work that reaches it is dropped rather than
      // kept one tick longer by rounding.
      { bound: 60_000, now: 61_000, kept: ['shell:sh_young'], sessions: ['ses_1'] },
      // Nothing is left, so the session goes too: an empty session left behind
      // would have a reaper spare a server for work that no longer exists.
      { bound: 1_000, now: 60_000, kept: [], sessions: [] }
    ]

    for (const { bound, now, kept, sessions } of cases) {
      const registry = new BackgroundWorkRegistry<Job>()
      registry.record('ses_1', 'shell:sh_old', job('xcodebuild test', 1_000))
      registry.record('ses_1', 'shell:sh_young', job('bun run build', 50_000))

      registry.prune(bound, now)

      expect(registry.keys('ses_1')).toEqual(kept)
      expect(registry.sessions()).toEqual(sessions)
    }
  })
})
