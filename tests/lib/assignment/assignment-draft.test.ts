import { describe, expect, it } from 'vitest'
import {
  assignmentDraftPartId,
  failedAssignmentDraftError
} from '../../../src/lib/assignment/assignment-draft'
import type { AgentMessage, AgentSubagentActivity } from '../../../src/lib/types'
import { parseGeneratedAssignmentContent } from '../../../src/lib/assignment/assignment-validation'

const PROJECT = 'project1'
const THREAD = 'thread1'

function draftActivity(activity: Partial<AgentSubagentActivity> = {}): AgentSubagentActivity {
  return {
    status: 'error',
    agent: 'Sr. Engineer',
    description: 'Assignment draft',
    assignmentDraft: true,
    background: true,
    error: 'Upstream request failed: Model is unavailable.',
    time: { start: 1, end: 2 },
    ...activity
  }
}

function draftMessage(activity: AgentSubagentActivity): AgentMessage {
  const id = assignmentDraftPartId(PROJECT, THREAD)
  return {
    id,
    role: 'assistant',
    createdAt: 1,
    parts: [
      {
        type: 'subagent',
        id,
        messageID: id,
        callID: id,
        activity
      }
    ]
  }
}

const FAILED = 'Upstream request failed: Model is unavailable.'

describe('failedAssignmentDraftError', () => {
  it('reports the draft failure its errored card carries', () => {
    expect(
      failedAssignmentDraftError({
        messages: [draftMessage(draftActivity())],
        projectId: PROJECT,
        threadId: THREAD,
        lastError: FAILED
      })
    ).toBe(FAILED)
  })

  it('reports nothing for a failed thread that never ran a draft', () => {
    expect(
      failedAssignmentDraftError({
        messages: [
          {
            id: 'm1',
            role: 'user',
            createdAt: 1,
            parts: [{ type: 'text', id: 'p1', messageID: 'm1', text: 'Can you design?' }]
          }
        ],
        projectId: PROJECT,
        threadId: THREAD,
        lastError: FAILED
      })
    ).toBe('')
  })

  it('reports nothing when the draft card did not fail', () => {
    expect(
      failedAssignmentDraftError({
        messages: [draftMessage(draftActivity({ status: 'completed', error: undefined }))],
        projectId: PROJECT,
        threadId: THREAD,
        lastError: FAILED
      })
    ).toBe('')
  })

  it('ignores a card that is not the draft worker', () => {
    const card = draftMessage(draftActivity())
    const part = card.parts[0]
    expect(
      failedAssignmentDraftError({
        messages: [
          {
            ...card,
            parts: [
              part.type === 'subagent'
                ? { ...part, activity: { ...part.activity, assignmentDraft: undefined } }
                : part
            ]
          }
        ],
        projectId: PROJECT,
        threadId: THREAD,
        lastError: FAILED
      })
    ).toBe('')
  })

  it('reports nothing without a failed row to explain', () => {
    expect(
      failedAssignmentDraftError({
        messages: [draftMessage(draftActivity())],
        projectId: PROJECT,
        threadId: THREAD,
        lastError: undefined
      })
    ).toBe('')
  })
})

describe('parseGeneratedAssignmentContent', () => {
  const graph = {
    title: 'Fix the editor',
    summary: 'Repair the editor.',
    phases: [{ id: 'fix', title: 'Fix', description: 'Fix the editor.' }],
    tasks: [
      {
        id: 'editor-fix',
        phaseId: 'fix',
        title: 'Fix the toolbar',
        description: 'Restore the toolbar.',
        prompt: 'Restore the toolbar.',
        owner: 'worker',
        dependsOn: [],
        expectedFiles: ['src/editor.ts'],
        auditChecklist: ['Toolbar works']
      }
    ]
  }

  it('accepts a graph wrapped in a schemaVersion/content envelope', () => {
    const parsed = parseGeneratedAssignmentContent({
      schemaVersion: 1,
      content: graph
    })
    expect(parsed.title).toBe('Fix the editor')
    expect(parsed.tasks).toHaveLength(1)
  })
})
