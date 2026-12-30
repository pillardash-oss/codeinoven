import { describe, expect, it } from 'vitest'
import type { AgentMessage, AgentPart } from '../../../src/lib/types'
import {
  demoteTaskReconcileAnswer,
  taskReconcileAnswer
} from '../../../src/main/chat/chat-engine/chat-engine-task-reconcile'

function textPart(id: string, text: string): AgentPart {
  return { id, messageID: id.split('-text')[0] ?? id, type: 'text', text }
}

function reasoningPart(id: string): AgentPart {
  return { id, messageID: id.split('-reasoning')[0] ?? id, type: 'reasoning', text: 'thinking' }
}

function todoPart(id: string): AgentPart {
  return {
    id,
    messageID: id.split('-todo')[0] ?? id,
    type: 'tool',
    callID: `call-${id}`,
    tool: 'cio_todo_write',
    state: { status: 'completed', input: {} }
  }
}

function userMessage(id: string, text: string, createdAt: number): AgentMessage {
  return {
    id,
    role: 'user',
    origin: 'user',
    visibility: 'conversation',
    parts: [textPart(`${id}-text`, text)],
    createdAt
  }
}

function assistantMessage(
  id: string,
  parts: AgentPart[],
  createdAt: number,
  overrides: Partial<AgentMessage> = {}
): AgentMessage {
  return {
    id,
    role: 'assistant',
    origin: 'provider',
    visibility: 'conversation',
    parts,
    createdAt,
    completedAt: createdAt + 1,
    ...overrides
  }
}

describe('task reconcile answer selection', () => {
  it('keeps the answer owned by a mid-turn reconcile boundary', () => {
    const messages = [
      userMessage('prompt', 'do the work', 1),
      assistantMessage('answer', [textPart('answer-text', 'Finished the work.')], 2),
      assistantMessage('todo', [todoPart('todo-tool')], 3),
      assistantMessage('nudge-reply', [textPart('nudge-text', 'Updated the list.')], 4)
    ]

    expect(taskReconcileAnswer(messages, 'todo', [])?.id).toBe('answer')
  })

  it('does not reach past the current prompt for a previous turn answer', () => {
    const messages = [
      userMessage('old-prompt', 'old request', 1),
      assistantMessage('old-answer', [textPart('old-answer-text', 'Old answer.')], 2),
      userMessage('new-prompt', 'Alright, apply for the rest.', 3),
      assistantMessage('todo', [todoPart('todo-tool')], 4),
      assistantMessage('new-answer', [textPart('new-answer-text', 'Started the rest.')], 5)
    ]

    expect(taskReconcileAnswer(messages, 'todo', [])).toBeUndefined()
  })

  it('does not take a previous turn answer from the surrounding mirror either', () => {
    const messages = [
      userMessage('new-prompt', 'new request', 3),
      assistantMessage('todo', [todoPart('todo-tool')], 4)
    ]
    const earlier = [
      userMessage('old-prompt', 'old request', 1),
      assistantMessage('old-answer', [textPart('old-answer-text', 'Old answer.')], 2)
    ]

    expect(taskReconcileAnswer(messages, 'todo', earlier)).toBeUndefined()
  })

  it('does not cross a steer prompt inside the active turn', () => {
    const messages = [
      userMessage('prompt', 'start', 1),
      assistantMessage('answer-before-steer', [textPart('before-text', 'Before steer.')], 2),
      userMessage('steer', 'change direction', 3),
      assistantMessage('todo', [todoPart('todo-tool')], 4)
    ]

    expect(taskReconcileAnswer(messages, 'todo', [])).toBeUndefined()
  })

  it('finds the earlier answer for an engine-issued reconcile prompt turn', () => {
    const messages = [
      { ...userMessage('reconcile-prompt', 'publish the list', 3), origin: 'orchestrator' as const }
    ]
    const earlier = [
      userMessage('prompt', 'do the work', 1),
      assistantMessage('answer', [textPart('answer-text', 'Finished the work.')], 2)
    ]

    expect(taskReconcileAnswer(messages, 'reconcile-prompt', earlier)?.id).toBe('answer')
  })

  it('returns nothing when the reconcile turn has no answer to keep', () => {
    const messages = [
      { ...userMessage('reconcile-prompt', 'publish the list', 3), origin: 'orchestrator' as const }
    ]
    const earlier = [
      userMessage('prompt', 'do the work', 1),
      assistantMessage('bookkeeping', [todoPart('todo-tool')], 2)
    ]

    expect(taskReconcileAnswer(messages, 'reconcile-prompt', earlier)).toBeUndefined()
  })
})

describe('demoteTaskReconcileAnswer', () => {
  it('drops reconcile prose and reasoning while keeping the earlier answer', () => {
    const messages = [
      userMessage('prompt', 'do the work', 1),
      assistantMessage('answer', [textPart('answer-text', 'Finished the work.')], 2),
      assistantMessage(
        'todo',
        [reasoningPart('todo-reasoning'), todoPart('todo-tool'), textPart('todo-text', 'List.')],
        3
      ),
      assistantMessage('after', [textPart('after-text', 'Also done.')], 4)
    ]

    const demoted = demoteTaskReconcileAnswer(messages, 'answer')
    const kept = demoted.find((message) => message.id === 'answer')
    const after = demoted.find((message) => message.id === 'todo')

    expect(kept?.parts.some((part) => part.type === 'text')).toBe(true)
    expect(after?.visibility).toBe('working_trace')
    expect(after?.parts.some((part) => part.type === 'text')).toBe(false)
    expect(after?.parts.some((part) => part.type === 'reasoning')).toBe(true)
    expect(after?.parts.some((part) => part.type === 'tool')).toBe(true)
  })
})
