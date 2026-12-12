import { describe, expect, it } from 'vitest'
import type { AgentPart } from '../../../src/lib/types'
import type { AgentProcessObserver } from '../../../src/main/drivers/driver.interface'
import { isProcessAlive } from '../../../src/main/system/process-ownership'
import { OpenCodeV2BackgroundWork } from '../../../src/main/drivers/opencode-v2/v2-background-work'

/**
 * The app-side rows that make a background command visible.
 *
 * A thread whose turn ended while opencode still runs a command must not read as
 * finished, so the job becomes a row in the app's own process list. The rows are
 * what a person sees and what the reaper respects, so the cases that matter are
 * the ones where a row outlives its command (nobody notices a build that ended)
 * or disappears while the command still runs (its wake is lost).
 */

function shellPart(output: string, callID = 'call_1'): AgentPart {
  return {
    type: 'tool',
    id: `msg_1:${callID}`,
    messageID: 'msg_1',
    callID,
    tool: 'shell',
    state: { status: 'completed', input: { command: 'bun run build' }, output }
  }
}

interface Row {
  pid: number
  command: string
  role: 'background-command' | undefined
}

function observer(): { observer: AgentProcessObserver; rows: Row[]; unwatched: number[] } {
  const rows: Row[] = []
  const unwatched: number[] = []
  const fake: AgentProcessObserver = {
    watchProcess: (_sessionId, pid, command, _cwd, role) => {
      if (pid === undefined) return
      rows.push({ pid, command, role })
    },
    unwatchProcess: (pid) => {
      unwatched.push(pid)
    }
  }
  return { observer: fake, rows, unwatched }
}

const FIRST = 'Command moved to the background (shell ID: sh_first). PID: 30'
const SECOND = 'Command moved to the background (shell ID: sh_second). PID: 31'

describe('OpenCode V2 background work rows', () => {
  it('gives each background command one row of its own', () => {
    const work = new OpenCodeV2BackgroundWork()
    const { observer: fake, rows } = observer()

    work.observePart('ses_1', shellPart(FIRST, 'call_1'))
    work.observePart('ses_1', shellPart(SECOND, 'call_2'))
    work.watch('ses_1', '/project', fake)
    // A second pass is what every later snapshot does; it must not duplicate rows.
    work.watch('ses_1', '/project', fake)

    expect(rows).toEqual([
      { pid: 30, command: 'bun run build', role: 'background-command' },
      { pid: 31, command: 'bun run build', role: 'background-command' }
    ])
  })

  it('drops only the row of the command the server reported finished', () => {
    const work = new OpenCodeV2BackgroundWork()
    const { observer: fake, unwatched } = observer()
    work.observePart('ses_1', shellPart(FIRST, 'call_1'))
    work.observePart('ses_1', shellPart(SECOND, 'call_2'))
    work.watch('ses_1', '/project', fake)

    work.settleReported('ses_1', { shellId: 'sh_first', state: 'completed' }, fake)

    // The other command still runs, so its row has to stay: the process list is
    // how the thread says what it is still waiting on.
    expect(unwatched).toEqual([30])
    expect(work.outstanding('ses_1')).toEqual([
      expect.objectContaining({ shellId: 'sh_second', pid: 31 })
    ])
  })

  it('keeps a command whose process still runs when the session wakes', () => {
    const work = new OpenCodeV2BackgroundWork()
    const { observer: fake, unwatched } = observer()
    work.observePart('ses_1', shellPart(FIRST, 'call_1'))
    work.observePart('ses_1', shellPart(SECOND, 'call_2'))
    work.watch('ses_1', '/project', fake)

    // Only the second command's process is still there when the session wakes.
    work.wake('ses_1', fake, (pid) => pid === 31)

    // The wake names no job, so only the pid that is gone is proof of finishing.
    expect(unwatched).toEqual([30])
    expect(work.outstanding('ses_1')).toHaveLength(1)
    expect(work.hasOutstanding('ses_1')).toBe(true)
  })

  it('forgets every row of a session that lost its server', () => {
    const work = new OpenCodeV2BackgroundWork()
    const { observer: fake, unwatched } = observer()
    work.observePart('ses_1', shellPart(FIRST, 'call_1'))
    work.observePart('ses_1', shellPart(SECOND, 'call_2'))
    work.watch('ses_1', '/project', fake)

    work.release('ses_1', fake)

    // A dead `serve` took both commands with it, so nothing may keep pinning it.
    expect(unwatched).toEqual([30, 31])
    expect(work.hasOutstanding('ses_1')).toBe(false)
    expect(work.sessions()).toEqual([])
  })
})

describe('pid liveness', () => {
  it('treats a pid that cannot be signalled as gone', () => {
    // The test process itself exists; a pid no process can hold does not.
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(0)).toBe(false)
    expect(isProcessAlive(-1)).toBe(false)
  })
})
