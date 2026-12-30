import { DEFAULT_HARNESS } from '../../../lib/harness-default'
import type {
  MemoryCategory,
  MemoryEntry,
  MemoryPriority,
  MemoryScope,
  ThreadSettings
} from '../../../lib/types'
import { isAssistantSetupThread } from '../../../lib/types'
import { modelKey } from '../../../lib/model-keys'
import {
  MEMORY_AUDIENCE_SCOPES,
  memoryAudienceForContainer,
  memoryLocationForScopes,
  memoryScopesMatchContext
} from '../../../lib/memory/memory-scopes'
import {
  MEMORY_PROPOSAL_CATEGORIES,
  MEMORY_PROPOSAL_PRIORITIES,
  MEMORY_PROPOSAL_SCOPES,
  MEMORY_RETRIEVAL_SCOPES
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

const MEMORY_PRIORITY_RANK: Record<MemoryPriority, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3
}

/** ChatEngine memory: persistent memory proposals, retrieval and spec-generation lessons. */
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

  /**
   * Handle the model's `cio_get_memories` call.
   *
   * Results are isolated to the calling context by the same scope matcher that
   * decides what an agent receives: global memory is visible everywhere, while
   * project, chat, assistant, routine and task memory stays inside its own
   * audience and place.
   */
  async runMemoryRetrievalTool(
    input: Record<string, unknown>,
    context: MemoryProposalToolContext
  ): Promise<Record<string, unknown>> {
    const query =
      input['query'] === undefined
        ? ''
        : validateBoundedString(input['query'], 'Memory query', 0, 200)
    const category =
      input['category'] === undefined
        ? undefined
        : requireMemoryEnum<MemoryCategory>(
            input['category'],
            MEMORY_PROPOSAL_CATEGORIES,
            'Memory category'
          )
    const priority =
      input['priority'] === undefined
        ? undefined
        : requireMemoryEnum<MemoryPriority>(
            input['priority'],
            MEMORY_PROPOSAL_PRIORITIES,
            'Memory priority'
          )
    const scope =
      input['scope'] === undefined
        ? undefined
        : requireMemoryEnum<MemoryScope | 'global'>(
            input['scope'],
            MEMORY_RETRIEVAL_SCOPES,
            'Memory scope'
          )
    const enabledRaw = input['enabled']
    if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
      throw new TypeError('Memory enabled filter must be a boolean')
    }
    const enabled = enabledRaw as boolean | undefined
    const limitRaw = input['limit']
    let limit = 50
    if (limitRaw !== undefined) {
      if (
        typeof limitRaw !== 'number' ||
        !Number.isInteger(limitRaw) ||
        limitRaw < 1 ||
        limitRaw > 100
      ) {
        throw new TypeError('Memory limit must be an integer between 1 and 100')
      }
      limit = limitRaw
    }

    const ownerThread = await this.host.threadManager.getThread(context.projectId, context.threadId)
    const assistantId = ownerThread?.assistantId
    const scopeBucketId = ownerThread?.scopeBucketId
    const current = await this.host.state.memoryService.current(
      context.projectId,
      context.threadId,
      assistantId,
      scopeBucketId
    )
    const audience = memoryAudienceForContainer(context.projectId)
    const normalizedQuery = query.trim().toLowerCase()
    const matches = (entry: {
      label: string
      content: string
      category: MemoryCategory
      priority: MemoryPriority
      scopes: readonly MemoryScope[]
    }): boolean => {
      if (category && entry.category !== category) return false
      if (priority && entry.priority !== priority) return false
      if (
        scope &&
        (scope === 'global' ? entry.scopes.length !== 0 : !entry.scopes.includes(scope))
      ) {
        return false
      }
      if (
        normalizedQuery &&
        !entry.label.toLowerCase().includes(normalizedQuery) &&
        !entry.content.toLowerCase().includes(normalizedQuery)
      ) {
        return false
      }
      return true
    }

    const filtered = current.entries
      .filter((entry) => enabled === undefined || entry.enabled === enabled)
      .filter(matches)
      .sort(
        (left, right) =>
          MEMORY_PRIORITY_RANK[right.priority] - MEMORY_PRIORITY_RANK[left.priority] ||
          right.updatedAt - left.updatedAt ||
          left.label.localeCompare(right.label)
      )
    const entries = filtered.slice(0, limit).map((entry: MemoryEntry) => ({
      id: entry.id,
      label: entry.label,
      content: entry.content,
      category: entry.category,
      priority: entry.priority,
      scopes: entry.scopes,
      enabled: entry.enabled,
      status: entry.enabled ? 'enabled' : 'disabled',
      source: entry.source,
      updatedAt: entry.updatedAt,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      ...(entry.threadId ? { threadId: entry.threadId } : {}),
      ...(entry.assistantId ? { assistantId: entry.assistantId } : {}),
      ...(entry.modelKeys ? { modelKeys: entry.modelKeys } : {})
    }))

    const pendingProposals =
      enabled === undefined
        ? (
            await Promise.all([
              this.host.state.memoryService.getPendingProposals(),
              this.host.state.memoryService.getPendingProposals(context.projectId)
            ])
          )
            .flat()
            .filter(
              (proposal, index, list) =>
                list.findIndex((candidate) => candidate.id === proposal.id) === index
            )
            .filter((proposal) =>
              memoryScopesMatchContext(proposal, {
                audience,
                projectId: context.projectId,
                scopeBucketId,
                threadId: context.threadId,
                assistantId
              })
            )
            .filter(matches)
            .sort((left, right) => right.createdAt - left.createdAt)
            .map((proposal) => ({
              id: proposal.id,
              label: proposal.label,
              content: proposal.content,
              category: proposal.category,
              priority: proposal.priority,
              scopes: proposal.scopes,
              status: proposal.status,
              expiresAt: proposal.expiresAt
            }))
        : []

    return {
      persistentMemoryEnabled: current.enabled,
      total: filtered.length,
      truncated: filtered.length > limit,
      entries,
      pendingProposals
    }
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
      if (MEMORY_PRIORITY_RANK[input.priority] > MEMORY_PRIORITY_RANK[remembered.priority]) {
        const location = memoryLocationForScopes(remembered.scopes, {
          projectId: remembered.projectId,
          scopeBucketId: remembered.scopeBucketId,
          threadId: remembered.threadId,
          assistantId: remembered.assistantId
        })
        const updated = await this.host.state.memoryService.updateEntryPriority(
          remembered.id,
          input.priority,
          location.projectId,
          location.threadId
        )
        if (updated) {
          return {
            status: 'priority_raised',
            memoryId: remembered.id,
            previousPriority: remembered.priority,
            priority: updated.priority,
            scopes: remembered.scopes,
            message: `Existing memory priority raised from ${remembered.priority} to ${updated.priority}.`
          }
        }
      }
      return {
        status: 'already_remembered',
        memoryId: remembered.id,
        priority: remembered.priority,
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
