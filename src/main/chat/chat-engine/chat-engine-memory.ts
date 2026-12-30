import { DEFAULT_HARNESS } from '../../../lib/harness-default'
import type {
  MemoryCategory,
  MemoryPriority,
  MemoryScope,
  ThreadSettings
} from '../../../lib/types'
import { isAssistantSetupThread } from '../../../lib/types'
import { modelKey } from '../../../lib/model-keys'
import {
  MEMORY_AUDIENCE_SCOPES,
  memoryAudienceForContainer,
  memoryLocationForScopes
} from '../../../lib/memory/memory-scopes'
import {
  MEMORY_PROPOSAL_CATEGORIES,
  MEMORY_PROPOSAL_PRIORITIES,
  MEMORY_PROPOSAL_SCOPES
} from '../../../lib/memory-tools'
import { validateBoundedString } from '../../ipc/ipc-validation'
import type { MemoryProposalToolContext } from '../../utilities/utility-orchestration-service'
import type {
  AgentMemoryProposalInput,
  SpecGenerationLesson,
  SpecGenerationMemory
} from './chat-engine-types'
import { SPEC_MEMORY_MAX_LESSONS } from './chat-engine-constants'
import { isRecord } from './chat-engine-generated-artifacts'
import {
  broadcastMemoryProposal,
  knownSpecGenerationLessonInstruction,
  specMemoryPath
} from './chat-engine-pure'
import type { ChatEngine } from '../chat-engine'

function requireMemoryEnum<const Value extends string>(
  value: unknown,
  allowed: readonly Value[],
  label: string
): Value {
  if (typeof value !== 'string' || !allowed.includes(value as Value)) {
    throw new TypeError(`${label} is invalid; use one of: ${allowed.join(', ')}`)
  }
  return value as Value
}

/** ChatEngine memory: persistent memory proposals and spec-generation lessons. */
export class ChatEngineMemory {
  constructor(private readonly host: ChatEngine) {}

  async readSpecGenerationMemory(
    projectId: string,
    settings: ThreadSettings
  ): Promise<SpecGenerationMemory | null> {
    const stored = await this.host.storage.read<unknown>(specMemoryPath(projectId, settings))
    if (!isRecord(stored) || !Array.isArray(stored.lessons)) return null
    const lessons = stored.lessons.flatMap((candidate): SpecGenerationLesson[] => {
      if (
        !isRecord(candidate) ||
        typeof candidate.code !== 'string' ||
        typeof candidate.observations !== 'number' ||
        !Number.isFinite(candidate.observations) ||
        candidate.observations < 1 ||
        typeof candidate.lastObservedAt !== 'number' ||
        !Number.isFinite(candidate.lastObservedAt)
      ) {
        return []
      }
      const instruction = knownSpecGenerationLessonInstruction(candidate.code)
      if (!instruction) return []
      return [
        {
          code: candidate.code,
          instruction,
          observations: Math.max(1, Math.floor(candidate.observations)),
          lastObservedAt: candidate.lastObservedAt
        }
      ]
    })
    return {
      schemaVersion: 1,
      harnessId: settings.harnessId || DEFAULT_HARNESS,
      providerId: settings.providerId,
      modelId: settings.modelId,
      lessons: lessons.slice(-SPEC_MEMORY_MAX_LESSONS),
      updatedAt: typeof stored.updatedAt === 'number' ? stored.updatedAt : 0
    }
  }

  async formatSpecGenerationMemory(projectId: string, settings: ThreadSettings): Promise<string> {
    const memory = await this.readSpecGenerationMemory(projectId, settings)
    if (!memory?.lessons.length) return ''
    return [
      'Model-specific specification generation lessons from earlier validation failures:',
      ...memory.lessons.map((lesson) => `- ${lesson.instruction}`),
      'These lessons concern only the output contract. Do not infer or reuse prior specification content.'
    ].join('\n')
  }

  /**
   * Handle the model's own `cio_propose_memory` tool call while its turn is running.
   *
   * The model judges durability; this method validates the contract and queues
   * the proposal through the same approval workflow the Memory panel owns.
   */
  async runMemoryProposalTool(
    input: Record<string, unknown>,
    context: MemoryProposalToolContext
  ): Promise<Record<string, unknown>> {
    const title = validateBoundedString(input['title'], 'Memory title', 1, 80)
    const content = validateBoundedString(input['content'], 'Memory content', 1, 4_096)
    const category = requireMemoryEnum<MemoryCategory>(
      input['category'],
      MEMORY_PROPOSAL_CATEGORIES,
      'Memory category'
    )
    const priority = requireMemoryEnum<MemoryPriority>(
      input['priority'],
      MEMORY_PROPOSAL_PRIORITIES,
      'Memory priority'
    )
    const scope = requireMemoryEnum<MemoryScope>(
      input['scope'],
      MEMORY_PROPOSAL_SCOPES,
      'Memory scope'
    )
    const ownerThread = await this.host.threadManager.getThread(context.projectId, context.threadId)
    const settings = ownerThread?.settings
    const modelKeys =
      category === 'models' && settings?.providerId && settings?.modelId
        ? [modelKey(settings.harnessId || context.harnessId, settings.providerId, settings.modelId)]
        : undefined
    return this.submitMemoryProposal(
      {
        label: title,
        content,
        category,
        priority,
        scopes: [scope],
        modelKeys
      },
      context.projectId,
      context.threadId
    )
  }

  async submitMemoryProposal(
    input: AgentMemoryProposalInput,
    projectId: string,
    threadId: string
  ): Promise<Record<string, unknown>> {
    const ownerThread = await this.host.threadManager.getThread(projectId, threadId)
    if (ownerThread && isAssistantSetupThread(ownerThread)) {
      return {
        status: 'memory_unavailable',
        message:
          "Memory is not collected on an assistant's getting-started thread. Save the knowledge first, then propose memory on a task."
      }
    }
    const assistantId = ownerThread?.assistantId
    const current = await this.host.state.memoryService.current(
      projectId,
      threadId,
      assistantId,
      ownerThread?.scopeBucketId
    )
    if (!current.enabled) {
      return {
        status: 'memory_disabled',
        message: 'Persistent memory is disabled. No proposal was created.'
      }
    }
    const audience = memoryAudienceForContainer(projectId)
    const allowedScopes = MEMORY_AUDIENCE_SCOPES[audience]
    if (
      input.scopes.length === 0 ||
      !input.scopes.every((scope) => allowedScopes.includes(scope))
    ) {
      throw new TypeError(`This context supports only ${allowedScopes.join(', ')} memory`)
    }

    const queueProjectId = memoryLocationForScopes(input.scopes, {
      projectId,
      threadId,
      assistantId
    }).projectId
    const normalizedContent = input.content.trim().toLowerCase()
    const remembered = current.entries.find(
      (entry) => entry.content.trim().toLowerCase() === normalizedContent
    )
    if (remembered) {
      return {
        status: 'already_remembered',
        memoryId: remembered.id,
        scopes: remembered.scopes,
        message: 'This information is already in persistent memory.'
      }
    }
    const proposalQueues = queueProjectId === undefined ? [undefined] : [undefined, queueProjectId]
    const pending = (
      await Promise.all(
        proposalQueues.map((queue) => this.host.state.memoryService.getPendingProposals(queue))
      )
    )
      .flat()
      .find((proposal) => proposal.content.trim().toLowerCase() === normalizedContent)
    if (pending) {
      return {
        status: 'already_pending',
        proposalId: pending.id,
        scopes: pending.scopes,
        message: 'This memory proposal is already awaiting user approval.'
      }
    }

    const proposal = await this.host.state.memoryService.createProposal(
      input.label,
      input.content,
      {
        category: input.category,
        priority: input.priority,
        scopes: input.scopes,
        modelKeys: input.modelKeys,
        projectId,
        threadId,
        assistantId
      }
    )
    broadcastMemoryProposal(projectId, threadId, proposal.label, proposal.content)
    return {
      status: 'pending_approval',
      proposalId: proposal.id,
      scopes: proposal.scopes,
      message:
        'Memory proposal created and awaiting user approval. Do not claim it is saved until the user approves it.'
    }
  }
}
