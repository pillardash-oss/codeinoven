import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentPart } from '../../../src/lib/types'
import {
  closingStatementSurfaces,
  getTurnFinalText
} from '../../../src/renderer/lib/components/threads/thread-turn-parts'
import {
  closingTextSurfaced,
  rememberSurfacedClosingText
} from '../../../src/renderer/lib/components/threads/surfaced-closing-text'

type TextPart = Extract<AgentPart, { type: 'text' }>

function textPart(id: string, text: string): TextPart {
  return { id, messageID: 'trace', type: 'text', text }
}

function closingOf(messages: AgentMessage[], endIndex: number) {
  const closing = getTurnFinalText(messages, endIndex)
  if (!closing) throw new Error('the fixture turn has no closing text')
  return closing
}

describe('closingStatementSurfaces', () => {
  const commentary = textPart('commentary', 'Now the rail component:')

  it('keeps a running turn’s newest prose inside the trace', () => {
    expect(
      closingStatementSurfaces({
        closing: commentary,
        isLastTurnEnd: true,
        runIsWorking: true,
        endsOnQuestion: false,
        alreadySurfaced: false
      })
    ).toBe(false)
  })

  it('surfaces the answer once the run stops', () => {
    expect(
      closingStatementSurfaces({
        closing: commentary,
        isLastTurnEnd: true,
        runIsWorking: false,
        endsOnQuestion: false,
        alreadySurfaced: false
      })
    ).toBe(true)
  })

  it('surfaces a harness-declared final answer while the turn is still busy', () => {
    expect(
      closingStatementSurfaces({
        closing: { ...commentary, phase: 'final_answer' },
        isLastTurnEnd: true,
        runIsWorking: true,
        endsOnQuestion: false,
        alreadySurfaced: false
      })
    ).toBe(true)
  })

  it('surfaces the statement of a turn paused on its own question', () => {
    expect(
      closingStatementSurfaces({
        closing: commentary,
        isLastTurnEnd: true,
        runIsWorking: true,
        endsOnQuestion: true,
        alreadySurfaced: false
      })
    ).toBe(true)
  })

  it('surfaces every older turn on screen', () => {
    expect(
      closingStatementSurfaces({
        closing: commentary,
        isLastTurnEnd: false,
        runIsWorking: true,
        endsOnQuestion: false,
        alreadySurfaced: false
      })
    ).toBe(true)
  })

  it('never takes back a statement this transcript already drew', () => {
    expect(
      closingStatementSurfaces({
        closing: commentary,
        isLastTurnEnd: true,
        runIsWorking: true,
        endsOnQuestion: false,
        alreadySurfaced: true
      })
    ).toBe(true)
  })

  it('reads the turn’s last text through the transcript’s own answer rule', () => {
    const messages: AgentMessage[] = [
      { id: 'prompt', role: 'user', parts: [textPart('prompt-text', 'do it')], createdAt: 1 },
      {
        id: 'step',
        role: 'assistant',
        parts: [textPart('lead-in', 'Now the rail component:')],
        createdAt: 2,
        completedAt: 3
      }
    ]

    expect(closingOf(messages, 1).id).toBe('lead-in')
    expect(
      closingStatementSurfaces({
        closing: closingOf(messages, 1),
        isLastTurnEnd: true,
        runIsWorking: true,
        endsOnQuestion: false,
        alreadySurfaced: false
      })
    ).toBe(false)
  })
})

describe('surfaced closing text memory', () => {
  it('remembers a statement per conversation, not per view', () => {
    rememberSurfacedClosingText('thread-a', 'shared-part')
    expect(closingTextSurfaced('thread-a', 'shared-part')).toBe(true)
    // The same provider part id can exist in a fork of the thread, and a fork
    // that never drew it must still decide on its own.
    expect(closingTextSurfaced('thread-b', 'shared-part')).toBe(false)
  })

  it('keeps decisions apart by part id', () => {
    rememberSurfacedClosingText('thread-c', 'first-answer')
    expect(closingTextSurfaced('thread-c', 'second-answer')).toBe(false)
  })
})
