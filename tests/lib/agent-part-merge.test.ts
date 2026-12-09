import { describe, expect, it } from 'vitest'
import type { AgentPart } from '../../src/lib/types'
import { keepToolCallDetail, mergeStreamedPart } from '../../src/lib/agent-part-merge'

type ToolPart = Extract<AgentPart, { type: 'tool' }>

function shell(
  status: ToolPart['state']['status'],
  input: Record<string, unknown>,
  extra: Partial<ToolPart> = {}
): ToolPart {
  return {
    id: 'part-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool: 'shell',
    state: { status, input },
    ...extra
  }
}

describe('keepToolCallDetail', () => {
  it('keeps the arguments and the label a settling snapshot dropped', () => {
    const running = shell(
      'running',
      { command: 'rg -l "Search models" src/renderer', description: 'Find the model picker' },
      { actionLabel: 'Find the model picker' }
    )
    const settled = shell('completed', {})
    const merged = keepToolCallDetail(running, settled)

    expect(merged.state.status).toBe('completed')
    expect(merged.state.input).toEqual(running.state.input)
    expect(merged.actionLabel).toBe('Find the model picker')
  })

  it('does not let a bare primitive label replace the sentence already shown', () => {
    const running = shell(
      'running',
      { command: 'bun test', description: 'Run the matching tests' },
      { actionLabel: 'Run the matching tests' }
    )
    // The argument-less progress event is labelled from its empty input.
    const progress = shell('running', {}, { actionLabel: 'Shell' })

    expect(keepToolCallDetail(running, progress).actionLabel).toBe('Run the matching tests')
    const merged = mergeStreamedPart(running, progress)
    expect(merged.type === 'tool' ? merged.actionLabel : undefined).toBe('Run the matching tests')
  })

  it('takes a label the harness states itself, even with no arguments', () => {
    const running = shell('running', { command: 'bun test' }, { actionLabel: 'Shell' })
    const settled = shell(
      'completed',
      {},
      {
        actionLabel: 'Ran the test suite',
        state: { status: 'completed', input: {}, title: 'Ran the test suite' }
      }
    )

    expect(keepToolCallDetail(running, settled).actionLabel).toBe('Ran the test suite')
  })

  it('takes a newer label that arrives with its own arguments', () => {
    const running = shell('running', { command: 'rg -n foo' }, { actionLabel: 'Searched files' })
    const settled = shell(
      'completed',
      { command: 'rg -n foo', description: 'Find every foo call site' },
      { actionLabel: 'Find every foo call site' }
    )

    expect(keepToolCallDetail(running, settled).actionLabel).toBe('Find every foo call site')
  })
})
