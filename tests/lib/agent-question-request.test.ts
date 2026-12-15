import { describe, expect, it } from 'vitest'
import {
  agentQuestionGatewayResult,
  normalizeAgentQuestionGatewayInput
} from '../../src/lib/agent-question-request'

describe('agent question gateway contract', () => {
  it('normalizes stringified questions and visual option fields', () => {
    const questions = normalizeAgentQuestionGatewayInput({
      questions: JSON.stringify([
        {
          question: 'Which direction?',
          header: 'Direction',
          is_multi_select: true,
          options: [
            {
              label: 'Warm editorial',
              description: 'Warm paper tones and serif display type',
              visual: { html: '<div>sample</div>' }
            },
            { label: 'Sharp technical', description: 'Cool neutrals and monospace' }
          ]
        }
      ])
    })
    expect(questions).toHaveLength(1)
    expect(questions[0]?.prompt).toBe('Which direction?')
    expect(questions[0]?.multiple).toBe(true)
    expect(questions[0]?.richOptions?.[0]?.visual?.html).toBe('<div>sample</div>')
  })

  it('rejects malformed question batches before showing a card', () => {
    expect(() => normalizeAgentQuestionGatewayInput({ questions: [] })).toThrow(/non-empty array/u)
    expect(() =>
      normalizeAgentQuestionGatewayInput({
        questions: [{ question: 'Pick one', header: 'Pick', options: [{ label: 'Only' }] }]
      })
    ).toThrow(/at least two options/u)
  })

  it('formats answered, timed out and dismissed results for the model', () => {
    const questions = [
      {
        prompt: 'Which vibe?',
        header: 'Vibe',
        options: ['Warm', 'Sharp']
      }
    ]
    expect(
      agentQuestionGatewayResult(questions, {
        status: 'answered',
        answers: [['Warm']]
      })
    ).toMatchObject({
      status: 'answered',
      answers: [{ question: 'Which vibe?', answers: ['Warm'] }]
    })
    expect(
      agentQuestionGatewayResult(questions, {
        status: 'timed_out',
        answers: [['Warm']]
      })
    ).toMatchObject({ status: 'timed_out' })
    expect(
      agentQuestionGatewayResult(questions, {
        status: 'dismissed',
        answers: [[]]
      })
    ).toMatchObject({ status: 'dismissed', answers: [] })
  })
})
