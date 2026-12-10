import { describe, expect, it } from 'vitest'
import type { AgentPart } from '../../../src/lib/types'
import { OpenCodeV2BackgroundJobs } from '../../../src/main/drivers/opencode-v2/v2-background-jobs'

/** A shell tool part, at whatever point in its life the driver saw it. */
function shellPart(input: {
  callID?: string
  status?: 'pending' | 'running' | 'completed' | 'error'
  command?: string
  output?: string
  metadata?: Record<string, unknown>
}): AgentPart {
  return {
    type: 'tool',
    id: `msg_1:${input.callID ?? 'call_1'}`,
    messageID: 'msg_1',
    callID: input.callID ?? 'call_1',
    tool: 'shell',
    state: {
      status: input.status ?? 'running',
      input: {
        ...(input.command === undefined ? {} : { command: input.command })
      },
      ...(input.output === undefined ? {} : { output: input.output }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata })
    }
  }
}

const MOVED =
  'Command moved to the background (shell ID: sh_25e5e465c001PgsLonNMzE0aLQ). PID: 14255\n' +
  'Output is streaming to: /Users/x/.local/share/opencode/shell/aa/sh_25e5e465c001.out'

describe('OpenCode V2 background jobs', () => {
  it('learns a job from the shell id opencode reports when it backgrounds a command', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 1_000)

    expect(jobs.hasOutstanding('ses_1')).toBe(true)
    expect(jobs.outstanding('ses_1')).toEqual([
      {
        sessionId: 'ses_1',
        shellId: 'sh_25e5e465c001PgsLonNMzE0aLQ',
        // The report opencode prints also names the process it started.
        pid: 14255,
        startedAt: 1_000
      }
    ])
    expect(jobs.sessionsWithOutstanding()).toEqual(['ses_1'])
  })

  it('learns a job the model asked for with background: true before a shell id exists', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    const part = shellPart({ status: 'running', command: 'bun run build' })
    if (part.type !== 'tool') throw new Error('expected a tool part')
    part.state.input['background'] = true
    jobs.observePart('ses_1', part, 2_000)

    expect(jobs.outstanding('ses_1')).toEqual([
      { sessionId: 'ses_1', detail: 'bun run build', startedAt: 2_000 }
    ])
  })

  it('records the process opencode reports, so the app can list the command', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 1_000)

    expect(jobs.outstanding('ses_1')[0]?.pid).toBe(14255)
    expect(jobs.outstanding('ses_1')[0]?.detail).toBeUndefined()
  })

  it('reads a shell id a transport put in metadata instead of the text', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart(
      'ses_1',
      shellPart({ status: 'running', metadata: { shellID: 'sh_from_metadata' } }),
      3_000
    )

    expect(jobs.outstanding('ses_1')[0]?.shellId).toBe('sh_from_metadata')
  })

  it('keeps the original start time and command across repeated snapshots', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    const part = shellPart({ status: 'running', command: 'xcodebuild test' })
    if (part.type !== 'tool') throw new Error('expected a tool part')
    part.state.input['background'] = true
    jobs.observePart('ses_1', part, 1_000)
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 5_000)

    const outstanding = jobs.outstanding('ses_1')
    expect(outstanding).toHaveLength(1)
    expect(outstanding[0]?.startedAt).toBe(1_000)
    expect(outstanding[0]?.detail).toBe('xcodebuild test')
    expect(outstanding[0]?.shellId).toBe('sh_25e5e465c001PgsLonNMzE0aLQ')
  })

  it('ignores a foreground call, which owes no notification', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: 'hello\nworld' }), 1_000)
    expect(jobs.hasOutstanding('ses_1')).toBe(false)
  })

  it('treats the harness starting an execution as settling the jobs that woke it', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 1_000)

    expect(jobs.executionStarted('ses_1')).toBe(true)
    expect(jobs.hasOutstanding('ses_1')).toBe(false)
    // A settled session that starts work for no known job is not a wake.
    expect(jobs.executionStarted('ses_1')).toBe(false)
  })

  it('tracks a background delegation by its task id and settles it with its card', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    const running: AgentPart = {
      type: 'subagent',
      id: 'msg_1:call_1',
      messageID: 'msg_1',
      callID: 'call_1',
      activity: {
        status: 'running',
        agent: 'scout',
        description: 'Scout the composer',
        background: true,
        providerTaskId: 'task_9'
      }
    }
    jobs.observePart('ses_1', running, 1_000)
    expect(jobs.hasOutstanding('ses_1')).toBe(true)

    jobs.observePart(
      'ses_1',
      {
        ...running,
        activity: { ...running.activity, status: 'completed' }
      },
      2_000
    )
    expect(jobs.hasOutstanding('ses_1')).toBe(false)
  })

  it('forgets jobs past the pinning bound so a lost notification cannot hold a server', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 1_000)

    jobs.prune(60_000, 30_000)
    expect(jobs.hasOutstanding('ses_1')).toBe(true)

    jobs.prune(60_000, 61_000)
    expect(jobs.hasOutstanding('ses_1')).toBe(false)
    expect(jobs.sessionsWithOutstanding()).toEqual([])
  })

  it('drops a session counter and a cleared session', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 1_000)
    jobs.clearSession('ses_1')
    expect(jobs.hasOutstanding('ses_1')).toBe(false)
    expect(jobs.outstanding('ses_1')).toEqual([])

    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 1_000)
    jobs.clear()
    expect(jobs.sessionsWithOutstanding()).toEqual([])
  })
})

describe('OpenCode V2 background jobs   the notification itself', () => {
  // The real shape opencode delivers, for the same shell id it backgrounded.
  const FINISHED =
    '<shell id="sh_25e5e465c001PgsLonNMzE0aLQ" state="completed" ' +
    'command="sleep 12; echo PROBE-BACKGROUND-DONE">\nPROBE-BACKGROUND-DONE\n</shell>'

  it('settles the job when the same call carries the finished envelope', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: MOVED }), 1_000)
    expect(jobs.hasOutstanding('ses_1')).toBe(true)

    // The wake delivers the result on the call that started it, with the same
    // `background: true` input, so recording it again would pin the server for
    // an hour after the notification already arrived.
    const finished = shellPart({ status: 'completed', output: FINISHED })
    if (finished.type !== 'tool') throw new Error('expected a tool part')
    finished.state.input['background'] = true
    jobs.observePart('ses_1', finished, 2_000)

    expect(jobs.hasOutstanding('ses_1')).toBe(false)
  })

  it('does not start a job from a finished envelope it never saw start', () => {
    const jobs = new OpenCodeV2BackgroundJobs()
    jobs.observePart('ses_1', shellPart({ status: 'completed', output: FINISHED }), 1_000)
    expect(jobs.hasOutstanding('ses_1')).toBe(false)
  })
})
