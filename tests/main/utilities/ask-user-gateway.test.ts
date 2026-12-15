import { describe, expect, it, vi } from 'vitest'
import { GATEWAY_TOOLS, ASK_USER_TOOL_NAME } from '../../../src/lib/gateway-tools'
import { AGENT_QUESTION_GATEWAY_INPUT_SCHEMA } from '../../../src/lib/agent-question-request'
import { UtilityOrchestrationServiceOrchestration } from '../../../src/main/utilities/utility-orchestration-service/utility-orchestration-service-orchestration'
import type {
  AgentQuestionRequestExecutor,
  TurnState,
  UtilityOrchestrationService
} from '../../../src/main/utilities/utility-orchestration-service'

const TURN = {
  request: {
    projectId: 'project-1',
    threadId: 'thread-1',
    projectPath: '/project',
    sessionId: 'session-1',
    harnessId: 'antigravity'
  }
} as unknown as TurnState

describe('app-owned cio_ask_user gateway tool', () => {
  it('publishes a rich question schema with option visuals', () => {
    const tool = GATEWAY_TOOLS.find((entry) => entry.name === ASK_USER_TOOL_NAME)
    expect(tool).toBeDefined()
    expect(tool?.route).toBe('/ask-user')
    expect(tool?.description).toContain('visual')
    expect(tool?.inputSchema).toBe(AGENT_QUESTION_GATEWAY_INPUT_SCHEMA)
    const questions = tool?.inputSchema['properties'] as Record<string, Record<string, unknown>>
    const items = questions['questions']['items'] as Record<string, unknown>
    const properties = items['properties'] as Record<string, unknown>
    const options = properties['options'] as Record<string, unknown>
    const optionItems = options['items'] as Record<string, unknown>
    const optionProperties = optionItems['properties'] as Record<string, unknown>
    expect(optionProperties).toHaveProperty('visual')
  })

  it('normalizes rich questions and returns the user answers to the model', async () => {
    const executor = vi.fn<AgentQuestionRequestExecutor>(async () => ({
      status: 'answered',
      answers: [['Warm & conversational']]
    }))
    const host = { agentQuestionExecutor: executor } as unknown as UtilityOrchestrationService
    const unit = new UtilityOrchestrationServiceOrchestration(host)
    const result = await unit.askUser(TURN, {
      questions: [
        {
          question: "How should Osai's Corner feel at first glance?",
          header: 'Vibe',
          options: [
            {
              label: 'Warm & conversational',
              description: 'Approachable, personal, creator-led',
              visual: { svg: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>' }
            },
            { label: 'Sharp & technical', description: 'Clean, confident, builder-focused' }
          ]
        }
      ]
    })
    expect(executor).toHaveBeenCalledTimes(1)
    const [questions, context] = executor.mock.calls[0] ?? []
    expect(context).toMatchObject({
      projectId: 'project-1',
      threadId: 'thread-1',
      sessionId: 'session-1',
      harnessId: 'antigravity'
    })
    expect(questions?.[0]?.richOptions?.[0]?.visual?.svg).toContain('<svg')
    expect(result).toMatchObject({
      status: 'answered',
      answers: [
        {
          question: "How should Osai's Corner feel at first glance?",
          answers: ['Warm & conversational']
        }
      ]
    })
  })

  it('returns a dismissed result instead of hanging the turn', async () => {
    const executor = vi.fn<AgentQuestionRequestExecutor>(async (questions) => ({
      status: 'dismissed',
      answers: questions.map(() => [])
    }))
    const host = { agentQuestionExecutor: executor } as unknown as UtilityOrchestrationService
    const unit = new UtilityOrchestrationServiceOrchestration(host)
    const result = await unit.askUser(TURN, {
      questions: [
        {
          question: 'Pick a direction',
          header: 'Direction',
          options: [
            { label: 'Bold', description: 'High contrast' },
            { label: 'Quiet', description: 'Understated' }
          ]
        }
      ]
    })
    expect(result).toMatchObject({ status: 'dismissed', answers: [] })
  })
})
