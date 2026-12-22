import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn((): unknown[] => []) },
  app: { isPackaged: false, getPath: () => tmpdir() },
  ipcMain: { handle: () => undefined }
}))

import { createTestDb, destroyTestDb } from './database/test-helper'
import type { Database } from '../../src/main/database/database'
import { ProjectRepo } from '../../src/main/database/repositories/project-repo'
import { AssistantRepo } from '../../src/main/database/repositories/assistant-repo'
import { StorageEngine } from '../../src/main/storage/storage-engine'
import { ChatEngine } from '../../src/main/chat/chat-engine'
import { AssistantAuthoringCheckpoints } from '../../src/main/chat/assistant-authoring-checkpoints'
import { ASSISTANT_SPACE_ID } from '../../src/lib/types'
import { ASSISTANT_BRIEF_REPLY_INSTRUCTION } from '../../src/lib/assistant-voice'
import type { AgentMessage, CreateThreadInput, Assistant, Thread } from '../../src/lib/types'
import { removeTempRoot } from '../helpers/temp-root'

/**
 * An assistant's Getting started conversation is an interview, and the interview
 * has to survive the model or harness the user is working on changing mid-way.
 * These lock in what every authoring turn starts from: the contract, the
 * checkpoint the agent keeps current, and every answer the user already
 * submitted.
 */

const SESSION_ID = 'sess-authoring'

const temporaryDatabases: Database[] = []
const originalConfigRoot = process.env['CODEINOVEN_CONFIG_ROOT']
let temporaryConfigRoot = ''

beforeEach(() => {
  temporaryConfigRoot = mkdtempSync(join(tmpdir(), 'codeinoven-assistant-authoring-'))
  process.env['CODEINOVEN_CONFIG_ROOT'] = temporaryConfigRoot
})

afterEach(async () => {
  temporaryDatabases.splice(0).forEach(destroyTestDb)
  await removeTempRoot(temporaryConfigRoot)
  temporaryConfigRoot = ''
  if (originalConfigRoot === undefined) delete process.env['CODEINOVEN_CONFIG_ROOT']
  else process.env['CODEINOVEN_CONFIG_ROOT'] = originalConfigRoot
})

interface EngineInternals {
  threadManager: {
    createThread(input: CreateThreadInput): Promise<Thread>
    upsertMessages(
      projectId: string,
      threadId: string,
      messages: AgentMessage[],
      sessionId?: string
    ): Promise<void>
  }
  assistantAuthoringInstruction(
    projectId: string,
    threadId: string,
    thread: Thread | null | undefined
  ): Promise<string | undefined>
  assistantRunHiddenContext(thread: Thread | null | undefined): Promise<string | undefined>
  assistantPersonaLayers(thread: Thread | null | undefined): Promise<string | undefined>
  createAssistantRunThread(input: { task: Thread; title: string }): Promise<Thread>
}

function internals(engine: ChatEngine): EngineInternals {
  return engine as unknown as EngineInternals
}

function assistant(knowledge: string): Assistant {
  const now = Date.now()
  return {
    id: 'assistant-authoring',
    name: 'Slack latest info',
    color: '#336699',
    schedule: null,
    knowledge,
    connections: [],
    paused: false,
    createdAt: now,
    updatedAt: now
  }
}

async function setup(knowledge: string): Promise<{
  engine: ChatEngine
  thread: Thread
  checkpoints: AssistantAuthoringCheckpoints
}> {
  const database = await createTestDb()
  temporaryDatabases.push(database)
  new ProjectRepo(database).upsert({
    id: ASSISTANT_SPACE_ID,
    name: 'Assistant',
    path: '',
    source: 'local',
    providerId: 'pi',
    workflowId: 'default',
    threadLimit: 10,
    changeTrackingMode: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  new AssistantRepo(database).upsert(assistant(knowledge))

  const storage = new StorageEngine(temporaryConfigRoot)
  const engine = new ChatEngine(storage, database)
  const thread = await internals(engine).threadManager.createThread({
    projectId: ASSISTANT_SPACE_ID,
    providerId: 'pi',
    title: 'Getting started',
    assistantId: assistant(knowledge).id,
    assistantGettingStarted: true
  })
  return { engine, thread, checkpoints: new AssistantAuthoringCheckpoints(storage) }
}

/** The visible text of one stored message. */
function messageText(message: AgentMessage | undefined): string {
  return (message?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('')
}

/** One stored question card, shaped as the engine persists an answer. */
function answeredQuestion(body: string): AgentMessage {
  const id = 'question-answer-0123456789abcdef01234567'
  return {
    id,
    role: 'user',
    origin: 'user',
    visibility: 'conversation',
    parts: [
      {
        type: 'user-presentation',
        id: `${id}-presentation`,
        messageID: id,
        presentation: { action: 'Answered agent question', body }
      }
    ],
    transportParts: [{ type: 'text', id: `${id}-transport-text`, messageID: id, text: body }],
    transportOrigin: 'user',
    createdAt: Date.now(),
    completedAt: Date.now()
  }
}

describe('assistant run threads', () => {
  it('inherit their task assistant so the knowledge and run contract reach the run', async () => {
    const knowledge = '# Saved knowledge\n\nSearch the web and report.'
    const { engine, thread } = await setup(knowledge)

    const run = await internals(engine).createAssistantRunThread({
      task: thread,
      title: 'Run · 09:07'
    })

    // The run keeps the task's assistant, which is what carries the knowledge and
    // the run contract into its system prompt.
    expect(run.assistantId).toBe(assistant(knowledge).id)
    expect(run.assistantTaskId).toBe(thread.id)
    // The persona layers ride ahead of the knowledge, so the run still reads
    // the instruction set it was given.
    expect(await internals(engine).assistantPersonaLayers(run)).toContain(knowledge)
    const contract = await internals(engine).assistantRunHiddenContext(run)
    expect(contract).toContain('Slack latest info')
    expect(contract).toContain('Its knowledge is your instruction set')
    expect(contract?.includes(ASSISTANT_BRIEF_REPLY_INSTRUCTION)).toBe(true)
    // A run is never an authoring turn: the interview contract must not apply.
    expect(
      await internals(engine).assistantAuthoringInstruction(ASSISTANT_SPACE_ID, run.id, run)
    ).toBeUndefined()
  })
})

describe('assistantAuthoringInstruction', () => {
  it('carries the contract, the checkpoint, and every resolved answer', async () => {
    const { engine, thread, checkpoints } = await setup('')
    await checkpoints.save(assistant('').id, '- Cadence: 08:05 daily\n- Digest goes in CodeInOven')
    await internals(engine).threadManager.upsertMessages(
      ASSISTANT_SPACE_ID,
      thread.id,
      [answeredQuestion('1. Where should the daily digest be delivered?\n   - In CodeInOven')],
      SESSION_ID
    )

    const instruction = await internals(engine).assistantAuthoringInstruction(
      ASSISTANT_SPACE_ID,
      thread.id,
      thread
    )

    expect(instruction).toBeDefined()
    expect(instruction).toContain('Slack latest info')
    expect(instruction).toContain('two separate single-choice questions')
    expect(instruction).toContain('## Getting started checkpoint (app-owned)')
    expect(instruction).toContain('- Cadence: 08:05 daily')
    expect(instruction).toContain('## Resolved decisions (app-owned, verbatim)')
    expect(instruction).toContain('Where should the daily digest be delivered?')
    expect(instruction).toContain('never ask about one again')
  })

  it('still carries the contract when the interview has saved nothing yet', async () => {
    const { engine, thread } = await setup('')

    const instruction = await internals(engine).assistantAuthoringInstruction(
      ASSISTANT_SPACE_ID,
      thread.id,
      thread
    )

    expect(instruction).toContain('Slack latest info')
    expect(instruction).not.toContain('## Getting started checkpoint (app-owned)')
    expect(instruction).not.toContain('## Resolved decisions (app-owned, verbatim)')
  })

  it('carries the editing contract once the assistant is saved, and never the run contract', async () => {
    const knowledge = '# Saved knowledge\n\nSearch the web and report.'
    const { engine, thread, checkpoints } = await setup(knowledge)
    await checkpoints.save(assistant('').id, '- Stale interview state')

    // An assistant's Getting started thread is where the user comes back to change
    // the knowledge. Handing it the run contract made the agent answer a tweak
    // ("more Nigerian news, less politics") by running the assistant's job.
    expect(await internals(engine).assistantRunHiddenContext(thread)).toBeUndefined()

    const instruction = await internals(engine).assistantAuthoringInstruction(
      ASSISTANT_SPACE_ID,
      thread.id,
      thread
    )

    expect(instruction).toBeDefined()
    expect(instruction).toContain('Slack latest info')
    expect(instruction).toContain('tweak or update its knowledge and its connections')
    expect(instruction).toContain('This thread never runs the assistant')
    // The saved state is what the agent revises, so it rides the contract.
    expect(instruction).toContain('## Saved state (app-owned)')
    expect(instruction).toContain(knowledge)
    expect(instruction).toContain('Current schedule: Not scheduled')
    // The interview's own state belongs to the authoring conversation only.
    expect(instruction).not.toContain('two separate single-choice questions')
    expect(instruction).not.toContain('## Getting started checkpoint (app-owned)')
    expect(instruction).not.toContain('- Stale interview state')
  })
})

describe('hiring a teammate from a conversation', () => {
  it('introduces the new teammate where the hire came from, and never asks there', async () => {
    const { engine } = await setup('')
    const don = await internals(engine).threadManager.createThread({
      id: 'don-test',
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Don',
      titleSource: 'manual'
    })
    const sendPrompt = vi.spyOn(engine, 'sendPrompt').mockResolvedValue({
      id: 'msg-hire',
      role: 'user',
      parts: [],
      createdAt: Date.now()
    })

    const hired = await engine.openRecruitedAssistantConversation({
      assistant: assistant(''),
      purpose: 'Watches the reporting inbox',
      request: 'Watch the inbox and summarise it every morning',
      settings: {
        harnessId: 'pi',
        providerId: 'openai',
        modelId: 'gpt-5',
        thinkingLevel: 'medium',
        permissionLevel: 'auto_review'
      },
      initiator: { projectId: ASSISTANT_SPACE_ID, threadId: don.id }
    })

    // The team grows where the request was made: one line in Don's conversation
    // under the new teammate's own name, naming what it was built for.
    const messages = await engine.threadManager.loadMessageRecords(ASSISTANT_SPACE_ID, don.id)
    const announced = messages.find((message) => message.id === `don-hire-${hired.id}`)
    expect(announced?.author?.name).toBe('Slack latest info')
    expect(messageText(announced)).toContain('Watches the reporting inbox')
    expect(messageText(announced)).toContain(`@thread:${hired.id}`)
    // The hiring is never a questionnaire on a thread the user never opened.
    expect(messageText(announced)).not.toContain('?')
    // The knowledge was written before the thread existed, so the announcement
    // never says the instructions are still being drafted.
    expect(messageText(announced)).toContain('My instructions are written')
    // The announcement is written while the teammate is created, before the create
    // result reaches Don and before Don dispatches the waiting request, so it may
    // only say the teammate is ready. Claiming the work already left for it would
    // announce a handoff that has not happened yet.
    expect(messageText(announced)).toContain('ready to take the request')
    expect(messageText(announced)).not.toMatch(
      /on its way|already with me|has been dispatched|is running/i
    )

    // Nothing is written into the teammate's own thread: everything the user is
    // meant to see about a hire lives in the conversation that asked for it.
    expect(
      await engine.threadManager.loadMessageRecords(ASSISTANT_SPACE_ID, hired.id)
    ).toHaveLength(0)

    // No authoring interview is spent on a hire: the knowledge is written before
    // the thread exists, so a hire costs no model turn before the work it was
    // hired for.
    expect(sendPrompt).not.toHaveBeenCalled()
  })
})
