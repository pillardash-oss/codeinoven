import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentPart } from '../../../src/lib/types'
import type { ChatEngine } from '../../../src/main/chat/chat-engine'
import { ChatEngineUtilitiesTools } from '../../../src/main/chat/chat-engine/chat-engine-utilities-tools'

type ToolPart = Extract<AgentPart, { type: 'tool' }>

/** A host holding nothing but the per-session tool stamps the unit reads. */
function unitWithStamps(
  sessionId: string,
  stamps: Map<string, { start: number; end?: number; actionLabel?: string }>
): ChatEngineUtilitiesTools {
  const toolTimes = new Map([[sessionId, stamps]])
  return new ChatEngineUtilitiesTools({ state: { toolTimes } } as unknown as ChatEngine)
}

/** The Codex shape: a shell call whose title only repeats its command. */
function codexShellPart(overrides: Partial<ToolPart> = {}): ToolPart {
  return {
    type: 'tool',
    id: 'exec-1:tool',
    messageID: 'exec-1',
    callID: 'exec-1',
    tool: 'command_execution',
    state: {
      status: 'completed',
      input: { command: 'rg --files', cwd: '/repo' },
      title: 'rg --files',
      output: 'package.json'
    },
    ...overrides
  }
}

function assistantWith(...parts: AgentPart[]): AgentMessage {
  return { id: 'msg-1', role: 'assistant', parts, createdAt: 1 }
}

describe('applyToolStamps', () => {
  it('copies the label the call earned at ingest onto the mirrored part', () => {
    const part = codexShellPart()
    const unit = unitWithStamps(
      'ses-1',
      new Map([['exec-1:tool', { start: 10, end: 20, actionLabel: 'Search the project files' }]])
    )

    unit.applyToolStamps('ses-1', [assistantWith(part)])

    expect(part.actionLabel).toBe('Search the project files')
  })

  it('keeps the label a part already carries', () => {
    const part = codexShellPart({ actionLabel: 'Read the changelog' })
    const unit = unitWithStamps(
      'ses-1',
      new Map([['exec-1:tool', { start: 10, end: 20, actionLabel: 'Search the project files' }]])
    )

    unit.applyToolStamps('ses-1', [assistantWith(part)])

    expect(part.actionLabel).toBe('Read the changelog')
  })

  it('leaves a call with no recorded label alone', () => {
    const part = codexShellPart()
    const unit = unitWithStamps('ses-1', new Map([['exec-1:tool', { start: 10, end: 20 }]]))

    unit.applyToolStamps('ses-1', [assistantWith(part)])

    expect(part.actionLabel).toBeUndefined()
  })

  it('still stamps the timing it stamps today', () => {
    const part = codexShellPart()
    const unit = unitWithStamps(
      'ses-1',
      new Map([['exec-1:tool', { start: 10, end: 20, actionLabel: 'Search the project files' }]])
    )

    unit.applyToolStamps('ses-1', [assistantWith(part)])

    expect(part.state.time).toEqual({ start: 10, end: 20 })
  })
})
