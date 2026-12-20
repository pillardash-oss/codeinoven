import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentPart } from '../../../src/lib/types'
import {
  buildTraceSegmentLayout,
  buildTranscriptIndex,
  splitTurnTraceParts,
  turnPromptCreatedAt
} from '../../../src/renderer/lib/components/threads/thread-turn-parts'

type TextPart = Extract<AgentPart, { type: 'text' }>

function textPart(id: string, text: string): TextPart {
  return { id, messageID: 'trace', type: 'text', text }
}

function toolPart(id: string, start: number): AgentPart {
  return {
    id,
    messageID: 'trace',
    type: 'tool',
    callID: id,
    tool: 'read',
    state: { status: 'running', input: {}, time: { start } }
  }
}

function user(id: string, createdAt: number): AgentMessage {
  return { id, role: 'user', parts: [textPart(`${id}-text`, 'go')], createdAt }
}

function answer(id: string, createdAt: number): AgentMessage {
  return {
    id: `question-answer-${id}`,
    role: 'user',
    parts: [
      {
        id: `${id}-presentation`,
        messageID: `question-answer-${id}`,
        type: 'user-presentation',
        presentation: {
          action: 'Answered agent question',
          body: '1. Which rail?\n   - the new one'
        }
      }
    ],
    createdAt
  }
}

function assistant(id: string, createdAt: number, parts: AgentPart[]): AgentMessage {
  return { id, role: 'assistant', parts, createdAt, completedAt: createdAt + 1 }
}

describe('an answered question cuts its turn into trace slices', () => {
  it('mounts the work the answer unblocked under the answer record', () => {
    // The harness has not mirrored an assistant row after the answer yet, so the
    // answer record is the only place the resumed work can be drawn. A view that
    // skips this mount point shows the reader their answer with nothing under it.
    const messages: AgentMessage[] = [
      user('prompt', 1_000),
      assistant('first-step', 1_100, [toolPart('before', 1_050)]),
      answer('asked', 2_000)
    ]

    const layout = buildTraceSegmentLayout(messages)
    const resumed = layout.find((segment) => segment.segmentIndex === 1)

    expect(resumed).toBeDefined()
    expect(resumed?.mountIndex).toBe(2)
    expect(resumed?.placement).toBe('after')
    expect(resumed?.boundaries).toEqual([2])
  })

  it('moves that slice onto the first assistant row the harness mirrors after it', () => {
    const messages: AgentMessage[] = [
      user('prompt', 1_000),
      assistant('first-step', 1_100, [toolPart('before', 1_050)]),
      answer('asked', 2_000),
      assistant('resumed-step', 2_100, [toolPart('after', 2_050)])
    ]

    const layout = buildTraceSegmentLayout(messages)
    const resumed = layout.find((segment) => segment.segmentIndex === 1)

    expect(resumed?.mountIndex).toBe(3)
    expect(resumed?.placement).toBe('before')
  })

  it('splits the turn’s steps at the answer instead of showing them all above it', () => {
    const messages: AgentMessage[] = [
      user('prompt', 1_000),
      assistant('first-step', 1_100, [toolPart('before', 1_050)]),
      answer('asked', 2_000),
      assistant('resumed-step', 2_100, [])
    ]
    const parts: AgentPart[] = [toolPart('before', 1_050), toolPart('after', 2_050)]
    const index = buildTranscriptIndex(messages, [])
    const layout = buildTraceSegmentLayout(messages)
    const boundaries = layout[0]?.boundaries ?? []

    const slices = splitTurnTraceParts(messages, parts, boundaries, index)

    expect(slices[0]?.map((part) => part.id)).toEqual(['before'])
    expect(slices[1]?.map((part) => part.id)).toEqual(['after'])
  })
})

describe('turnPromptCreatedAt', () => {
  it('reads a turn boundary against its opening prompt, not its first assistant row', () => {
    // The harness mirrors the turn's first assistant row after the prompt. The
    // durable fold is scoped to the prompt, so using the row's timestamp read a
    // live or restored turn as belonging to an earlier run and hid its work.
    const messages: AgentMessage[] = [
      user('prompt', 1_000),
      assistant('first-step', 1_100, [toolPart('step', 1_050)])
    ]

    expect(turnPromptCreatedAt(messages, 1)).toBe(1_000)
  })

  it('skips a transparent user row when looking for the prompt', () => {
    const transparent: AgentMessage = {
      id: 'activity',
      role: 'user',
      parts: [textPart('activity-text', 'activity')],
      createdAt: 1_200,
      turnTransparent: true
    }
    const messages: AgentMessage[] = [
      user('prompt', 1_000),
      transparent,
      assistant('first-step', 1_300, [toolPart('step', 1_250)])
    ]

    expect(turnPromptCreatedAt(messages, 2)).toBe(1_000)
  })
})
