import { describe, expect, it } from 'vitest'
import type { AgentPart } from '../../src/lib/types'
import { ToolCallSnapshots } from '../../src/main/chat/tool-call-snapshots'

type ToolPart = Extract<AgentPart, { type: 'tool' }>

function shell(
  callID: string,
  status: ToolPart['state']['status'],
  input: Record<string, unknown>,
  extra: Partial<ToolPart> = {}
): ToolPart {
  return {
    id: `part-${callID}`,
    messageID: 'message-1',
    type: 'tool',
    callID,
    tool: 'shell',
    state: { status, input },
    ...extra
  }
}

describe('ToolCallSnapshots', () => {
  it('settles a call as the call it was, not as an empty row', () => {
    const snapshots = new ToolCallSnapshots()
    const session = 'ses_1'

    snapshots.carry(session, shell('call-1', 'pending', {}))
    const running = snapshots.carry(
      session,
      shell(
        'call-1',
        'running',
        { command: 'rg -l "Search models" src/renderer', description: 'Find the picker' },
        { actionLabel: 'Find the picker' }
      )
    )
    // OpenCode's progress event: the same call, no arguments, no title.
    const settled = snapshots.carry(session, shell('call-1', 'completed', {}))

    expect(running.actionLabel).toBe('Find the picker')
    expect(settled.state.status).toBe('completed')
    expect(settled.state.input).toEqual({
      command: 'rg -l "Search models" src/renderer',
      description: 'Find the picker'
    })
    expect(settled.actionLabel).toBe('Find the picker')
  })

  it('keeps calls apart by session and by call id', () => {
    const snapshots = new ToolCallSnapshots()
    snapshots.carry('ses_1', shell('call-1', 'running', { command: 'bun test' }))
    const otherCall = snapshots.carry('ses_1', shell('call-2', 'running', {}))
    const otherSession = snapshots.carry('ses_2', shell('call-1', 'running', {}))

    expect(otherCall.state.input).toEqual({})
    expect(otherSession.state.input).toEqual({})
  })

  it('forgets a session whose turn ended', () => {
    const snapshots = new ToolCallSnapshots()
    snapshots.carry('ses_1', shell('call-1', 'running', { command: 'bun test' }))
    snapshots.clear('ses_1')

    expect(snapshots.carry('ses_1', shell('call-1', 'completed', {})).state.input).toEqual({})
  })
})
