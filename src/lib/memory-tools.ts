import type { GatewayToolDefinition } from './gateway-tools'
import { GET_MEMORIES_TOOL_NAME, PROPOSE_MEMORY_TOOL_NAME } from './agent-tool-names'

/**
 * The app-owned persistent-memory proposal tool.
 *
 * The model itself judges durability and proposes a memory while the turn is
 * still running, the moment the user states a lasting preference, rule or fact.
 * The application still owns the approval workflow: a call only queues a
 * proposal, and the user approves it in the Memory panel (or its toast) before
 * anything becomes persistent memory.
 */

export const MEMORY_PROPOSAL_CATEGORIES = [
  'behavioral',
  'project-rule',
  'identity',
  'preference',
  'models'
] as const

export const MEMORY_PROPOSAL_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const

/** Every scope a proposal may name in any container. The turn's own audience
 *  validates the subset it accepts, and the error names the allowed scopes. */
export const MEMORY_PROPOSAL_SCOPES = [
  'projects',
  'chat',
  'assistant',
  'browser',
  'project',
  'thread',
  'routine',
  'task'
] as const

export const MEMORY_RETRIEVAL_SCOPES = ['global', ...MEMORY_PROPOSAL_SCOPES] as const

export const GET_MEMORIES_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      type: 'string',
      maxLength: 200,
      description: 'Optional case-insensitive keywords to match against memory labels and content.'
    },
    category: {
      type: 'string',
      enum: [...MEMORY_PROPOSAL_CATEGORIES],
      description: 'Only return memories of this category.'
    },
    priority: {
      type: 'string',
      enum: [...MEMORY_PROPOSAL_PRIORITIES],
      description: 'Only return memories with this priority.'
    },
    scope: {
      type: 'string',
      enum: [...MEMORY_RETRIEVAL_SCOPES],
      description:
        'Only return memories carrying this scope. Use global for memories with no scope set that apply everywhere.'
    },
    enabled: {
      type: 'boolean',
      description: 'Filter by whether the memory is enabled or disabled.'
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: 'Maximum entries to return. Defaults to 50; narrow the filters when truncated.'
    }
  }
}

export const PROPOSE_MEMORY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: {
      type: 'string',
      minLength: 1,
      maxLength: 80,
      description: 'A concise title for the memory, written for the user.'
    },
    content: {
      type: 'string',
      minLength: 1,
      maxLength: 4_096,
      description:
        'Self-contained lasting information in the user’s own intent. Never store the artifact or task deliverable the user was requesting.'
    },
    category: {
      type: 'string',
      enum: [...MEMORY_PROPOSAL_CATEGORIES],
      description: 'The semantic kind of durable information.'
    },
    priority: {
      type: 'string',
      enum: [...MEMORY_PROPOSAL_PRIORITIES],
      description: 'How important it is to preserve and consistently apply this memory.'
    },
    scope: {
      type: 'string',
      enum: [...MEMORY_PROPOSAL_SCOPES],
      description:
        'Where the memory should apply. Projects: projects (every project), project (this project), thread (this conversation). Chats: chat (every standalone chat), thread (this chat). Assistants: assistant (every assistant task), routine (this assistant’s tasks), task (this task). Browser: browser (every browser chat), thread (this browser chat). Use only a scope the current context accepts.'
    }
  },
  required: ['title', 'content', 'category', 'priority', 'scope']
}

const MEMORY_RETRIEVAL_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: true
}

export const MEMORY_TOOLS: GatewayToolDefinition[] = [
  {
    name: GET_MEMORIES_TOOL_NAME,
    description:
      'List and search the persistent memories visible in the current context before proposing a new one. Results are isolated to this context: a project thread sees global memories plus its own project, feature-scope and thread memory; a standalone chat sees global plus chat memory; an assistant task sees global plus assistant, this assistant’s memory, and this task’s memory; a browser chat sees global plus browser-chat memory. Other projects, chats, assistants and audiences are never returned. Results include the enabled or disabled status and can be filtered by keywords, category, priority, scope and enabled state, and include pending proposals awaiting approval. Call this before cio_propose_memory and do not duplicate a memory that already exists; if an existing memory should be stronger for this thread, propose the same content with a higher priority to raise it.',
    inputSchema: GET_MEMORIES_SCHEMA,
    outputSchema: MEMORY_RETRIEVAL_RESULT_SCHEMA,
    route: '/get-memories',
    sentWhen:
      'Every agent turn, before proposing a memory and whenever the agent needs to check what the user already remembers'
  },
  {
    name: PROPOSE_MEMORY_TOOL_NAME,
    description:
      'Propose a lasting memory for the user to approve. Call this during the turn as soon as the user states something that should govern future turns: a standing preference, reusable rule or convention, identity fact, or behavioral instruction. Before proposing, call cio_get_memories to check whether a similar memory already exists; do not duplicate it. If an existing memory should carry a higher priority for this thread, call this tool with that memory’s exact content and the higher priority to raise it instead of creating a duplicate. The proposal is queued immediately while your turn continues, and the user approves or rejects it separately before it becomes persistent memory. Do not wait for the turn to end and never write memory files yourself. Never propose a one-off task request, a repeated request for the same deliverable, a confirmation, a question, or frustration with no lasting rule. When uncertain, do not propose. Use only the scope valid for the current context: project threads accept projects, project, thread; standalone chats accept chat, thread; assistant tasks accept assistant, routine, task; browser chats accept browser, thread.',
    inputSchema: PROPOSE_MEMORY_SCHEMA,
    route: '/propose-memory',
    sentWhen:
      'Every agent turn, the moment the user states a lasting preference, rule, identity fact, or standing instruction'
  }
]
