/**
 * Contract for the app-owned `cio_ask_user` gateway tool.
 *
 * Harnesses with a native question tool can still use it, but their schemas
 * cannot carry the app's richer card: option descriptions, copyable
 * instructions, and visual direction samples. This gateway tool gives every
 * gateway-capable harness one structured question API that renders the same
 * full CodeInOven card and blocks the tool call until the user answers.
 */

import { normalizeAgentQuestions } from './agent-interactions'
import type { AgentQuestion, AgentQuestionResolution } from './types'

/** The user's answer to one `cio_ask_user` gateway request. */
export interface AgentQuestionGatewayResolution {
  status: AgentQuestionResolution
  /** One entry per question, in the order the agent asked them. */
  answers: string[][]
}

const QUESTION_VISUAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    html: {
      type: 'string',
      minLength: 1,
      description:
        'A self-contained HTML document (inline styles only, no scripts) drawing what this option means.'
    },
    svg: {
      type: 'string',
      minLength: 1,
      description: 'Raw SVG markup drawing what this option means.'
    },
    image: {
      type: 'string',
      minLength: 1,
      description: 'A generated picture: a data URL, an http(s) URL, or a path inside the project.'
    },
    mermaid: {
      type: 'string',
      minLength: 1,
      description: 'A Mermaid diagram, when the point is a flow or a relationship.'
    },
    caption: {
      type: 'string',
      minLength: 1,
      description: 'One short line naming what the picture shows.'
    }
  }
} as const

/** JSON schema for the `cio_ask_user` gateway tool's input. */
export const AGENT_QUESTION_GATEWAY_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      description: 'Questions to ask the user, in order.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          question: { type: 'string', minLength: 1, description: 'The question text.' },
          header: {
            type: 'string',
            minLength: 1,
            maxLength: 40,
            description: 'Short header label (24 or fewer characters).'
          },
          options: {
            type: 'array',
            minItems: 2,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                label: { type: 'string', minLength: 1, description: 'Short option label.' },
                description: {
                  type: 'string',
                  minLength: 1,
                  description: 'One short sentence explaining the impact or tradeoff.'
                },
                instruction: {
                  type: 'string',
                  minLength: 1,
                  description:
                    'Exact text the user must run or paste to produce this answer. Shown in a copyable modal, not as the description.'
                },
                visual: {
                  ...QUESTION_VISUAL_SCHEMA,
                  description:
                    'Optional visual direction sample shown behind the option eye button. Belongs on an option, never on the question.'
                }
              },
              required: ['label', 'description']
            }
          },
          multiple: {
            type: 'boolean',
            description: 'Allow more than one option to be selected.'
          }
        },
        required: ['question', 'header', 'options']
      }
    }
  },
  required: ['questions']
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Validate and normalize a `cio_ask_user` gateway call. */
export function normalizeAgentQuestionGatewayInput(
  input: Record<string, unknown>
): AgentQuestion[] {
  let raw = input['questions']
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      throw new TypeError('questions must be a JSON array')
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new TypeError('questions must be a non-empty array')
  }
  if (raw.length > 10) {
    throw new TypeError('questions must contain at most 10 entries')
  }
  for (const [index, entry] of raw.entries()) {
    const question = record(entry)
    if (!question || typeof question['question'] !== 'string' || !question['question'].trim()) {
      throw new TypeError(`Question ${index + 1} needs a non-empty "question" string`)
    }
    if (!Array.isArray(question['options']) || question['options'].length < 2) {
      throw new TypeError(`Question ${index + 1} needs at least two options`)
    }
  }
  return normalizeAgentQuestions({ questions: raw })
}

/** The structured result returned to the model by a completed `cio_ask_user` call. */
export function agentQuestionGatewayResult(
  questions: AgentQuestion[],
  resolution: AgentQuestionGatewayResolution
): Record<string, unknown> {
  const entries = questions.map((question, index) => ({
    question: question.prompt,
    answers: resolution.answers[index] ?? []
  }))
  if (resolution.status === 'dismissed') {
    return {
      status: 'dismissed',
      answers: [],
      message:
        'The user dismissed the question. Continue without that answer, or explain why the task cannot continue.'
    }
  }
  if (resolution.status === 'timed_out') {
    return {
      status: 'timed_out',
      answers: entries,
      message:
        'The user did not answer before the deadline, so the recommended choices were submitted on their behalf. Continue using these answers and do not ask the same question again.'
    }
  }
  return {
    status: 'answered',
    answers: entries,
    message:
      'The user answered the questions. Continue from these answers without asking the same question again.'
  }
}
