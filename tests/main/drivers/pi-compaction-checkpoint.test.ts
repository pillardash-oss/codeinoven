import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { piCompactionExtension } from '../../../src/main/drivers/pi-compaction-extension'

const roots: string[] = []

afterEach(async () => {
  delete process.env.CIO_OVERSIZED_FLAG_PATH
  delete process.env.CIO_COMPACTION_CONTEXT_PATH
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface TestMessage {
  role: 'user' | 'assistant' | 'toolResult'
  content: Array<Record<string, unknown>>
  timestamp: number
  stopReason?: string
  toolCallId?: string
  toolName?: string
  isError?: boolean
  details?: Record<string, unknown>
}

interface TestEntry {
  type: 'message'
  id: string
  message: TestMessage
}

interface SummaryUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
}

interface CompleteResponse {
  stopReason: string
  content: Array<{ type: string; text?: string }>
  usage: SummaryUsage
}

interface CompleteCall {
  model: unknown
  context: unknown
  options: unknown
}

interface CompactionContext {
  model: { contextWindow: number; maxTokens: number }
  modelRegistry: {
    complete: (model: unknown, context: unknown, options: unknown) => Promise<CompleteResponse>
  }
  sessionManager: { getSessionFile: () => string | undefined }
  ui: { setStatus: ReturnType<typeof vi.fn>; notify: ReturnType<typeof vi.fn> }
}

type ExtensionEventHandler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>

interface ExtensionApiStub {
  on: (name: string, handler: ExtensionEventHandler) => void
}

interface CompactionResultEnvelope {
  cancel?: boolean
  compaction?: {
    summary: string
    firstKeptEntryId: string
    tokensBefore: number
    details: Record<string, unknown>
    usage?: SummaryUsage
  }
}

/** Load the generated extension with a stub ExtensionAPI and flag/context files. */
async function loadExtension(): Promise<{
  compact: (event: unknown, ctx: CompactionContext) => Promise<CompactionResultEnvelope | undefined>
  handlers: ReadonlyMap<string, ExtensionEventHandler>
}> {
  const scratch = join(process.cwd(), '.cio', 'tmp')
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'pi-compaction-checkpoint-'))
  roots.push(root)
  await writeFile(join(root, 'flag.json'), JSON.stringify({ armed: false }))
  await writeFile(
    join(root, 'compaction-context.json'),
    JSON.stringify({
      threadId: 'thread-test',
      plan: null,
      progress: null,
      planPath: null,
      progressPath: null
    })
  )
  const sdk = join(process.cwd(), 'node_modules/@earendil-works/pi-coding-agent/dist/core')
  const sdkFileFor = (binding: string): string => {
    if (binding === 'serializeConversation') return 'compaction/utils.js'
    if (binding === 'findCutPoint') return 'compaction/compaction.js'
    return 'messages.js'
  }
  process.env.CIO_OVERSIZED_FLAG_PATH = join(root, 'flag.json')
  process.env.CIO_COMPACTION_CONTEXT_PATH = join(root, 'compaction-context.json')
  const source = piCompactionExtension().replace(
    /^import \{ ([^}]+) \} from '@earendil-works\/pi-coding-agent'$/mu,
    (_line: string, bindings: string) =>
      bindings
        .split(',')
        .map((binding) => binding.trim())
        .filter((binding) => binding.length > 0)
        .map(
          (binding) =>
            `import { ${binding} } from '${pathToFileURL(join(sdk, sdkFileFor(binding))).href}'`
        )
        .join('\n')
  )
  await writeFile(join(root, 'ext.ts'), source)
  const handlers = new Map<string, ExtensionEventHandler>()
  const module = (await import(pathToFileURL(join(root, 'ext.ts')).href)) as unknown as {
    default: (pi: ExtensionApiStub) => void
  }
  module.default({
    on: (name: string, handler: ExtensionEventHandler) => {
      handlers.set(name, handler)
    }
  })
  const handler = handlers.get('session_before_compact')
  if (!handler) throw new Error('Generated extension registered no session_before_compact hook')
  return {
    compact: async (event, ctx) =>
      (await handler(event, ctx)) as CompactionResultEnvelope | undefined,
    handlers
  }
}

function user(id: string, text: string, timestamp: number): TestEntry {
  return {
    type: 'message',
    id,
    message: { role: 'user', content: [{ type: 'text', text }], timestamp }
  }
}

function assistantText(id: string, text: string, timestamp: number, stopReason: string): TestEntry {
  return {
    type: 'message',
    id,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      timestamp,
      stopReason
    }
  }
}

function assistantToolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
  timestamp: number
): TestEntry {
  return {
    type: 'message',
    id,
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: `${id}:call`, name, arguments: args }],
      timestamp,
      stopReason: 'toolUse'
    }
  }
}

function toolResult(id: string, text: string, timestamp: number): TestEntry {
  return {
    type: 'message',
    id,
    message: {
      role: 'toolResult',
      content: [{ type: 'text', text }],
      timestamp,
      toolCallId: 'call',
      toolName: 'bash',
      isError: false,
      details: {}
    }
  }
}

function usage(): SummaryUsage {
  return {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function makeContext(
  complete: (model: unknown, context: unknown, options: unknown) => Promise<CompleteResponse>
): CompactionContext & { notify: ReturnType<typeof vi.fn>; setStatus: ReturnType<typeof vi.fn> } {
  const notify = vi.fn()
  const setStatus = vi.fn()
  return {
    model: { contextWindow: 1_000_000, maxTokens: 384_000 },
    modelRegistry: { complete },
    sessionManager: { getSessionFile: () => '/tmp/session.jsonl' },
    ui: { setStatus, notify },
    notify,
    setStatus
  }
}

function compactionEvent(branchEntries: TestEntry[]): Record<string, unknown> {
  return {
    reason: 'threshold',
    preparation: { tokensBefore: 520_000 },
    branchEntries,
    customInstructions: undefined,
    signal: new AbortController().signal
  }
}

describe('pi compaction checkpoints', () => {
  it('does not checkpoint every turn when the model output reserve is implausibly large', async () => {
    const { handlers } = await loadExtension()
    const contextHandler = handlers.get('context')
    if (!contextHandler) throw new Error('Generated extension registered no context hook')
    const setStatus = vi.fn()
    const ctx = {
      model: { contextWindow: 4_194_304, maxTokens: 4_194_304 },
      getContextUsage: () => ({ tokens: 17_218, contextWindow: 4_194_304 }),
      sessionManager: { buildContextEntries: () => [] },
      ui: { setStatus, notify: vi.fn() }
    }
    const messages = Array.from({ length: 300 }, (_, index) => ({
      role: 'user',
      content: [{ type: 'text', text: `message ${index}` }],
      timestamp: index
    }))
    await contextHandler({ messages }, ctx)
    expect(setStatus).not.toHaveBeenCalled()
  })

  it('keeps a deterministic checkpoint without calling a summary model', async () => {
    const { compact } = await loadExtension()
    const branch: TestEntry[] = [
      user('older-user', 'Build the referral system with admin search', 1),
      assistantText('older-done', 'The referral system is in place.', 2, 'stop'),
      user('current-user', 'Put the referral code above AI credits', 3),
      assistantToolCall('current-tool', 'edit', { path: '/repo/src/AccountPage.svelte' }, 4),
      toolResult('current-result', 'ok', 5)
    ]
    const calls: CompleteCall[] = []
    const ctx = makeContext(async (model, context, options) => {
      calls.push({ model, context, options })
      return {
        stopReason: 'stop',
        content: [{ type: 'text', text: 'should never be called' }],
        usage: usage()
      }
    })
    const result = await compact(compactionEvent(branch), ctx)

    expect(result?.compaction?.details.kind).toBe('cio-checkpoint')
    expect(calls).toHaveLength(0)
    const summary = result?.compaction?.summary ?? ''
    expect(summary).toContain('# Continuation checkpoint')
    expect(summary).toContain('Thread id: thread-test')
    expect(summary).toContain('Put the referral code above AI credits')
    expect(summary).toContain('## How to continue')
    expect(summary).not.toContain('should never be called')
    expect(result?.compaction?.firstKeptEntryId).toBe('current-user')
    expect(ctx.notify).not.toHaveBeenCalled()
  })

  it('rebuilds requests, steering, task list, touched files, and database pointer deterministically', async () => {
    const { compact } = await loadExtension()
    const branch: TestEntry[] = [
      user('first-request', 'Build the referral system with admin search', 1),
      assistantToolCall('write-file', 'write', { path: '/repo/src/referral.ts' }, 2),
      assistantToolCall(
        'todo-call',
        'cio_todo_write',
        {
          todos: [
            { content: 'Registration flow', id: 'reg', status: 'in_progress' },
            { content: 'Admin view', id: 'admin', status: 'pending' }
          ]
        },
        3
      ),
      assistantToolCall('big-batch', 'bash', { command: 'x'.repeat(40_000) }, 4),
      assistantText('page-one-done', 'Finished the backend.', 5, 'stop'),
      user('current-request', 'Put the referral code above AI credits', 6),
      assistantToolCall('edit-account', 'edit', { path: '/repo/src/AccountPage.svelte' }, 7),
      user('steer-request', 'Also keep the referral badge visible', 8),
      toolResult('edit-result', 'Successfully replaced 1 block', 9)
    ]
    let calls = 0
    const ctx = makeContext(async () => {
      calls += 1
      return {
        stopReason: 'error',
        content: [{ type: 'text', text: 'provider failed' }],
        usage: usage()
      }
    })
    const result = await compact(compactionEvent(branch), ctx)
    const summary = result?.compaction?.summary ?? ''

    expect(calls).toBe(0)
    expect(result?.compaction?.details.kind).toBe('cio-checkpoint')
    expect(result?.compaction?.firstKeptEntryId).toBe('current-request')
    expect(summary).toContain('## Earlier requests (oldest first)')
    expect(summary).toContain('Build the referral system with admin search')
    expect(summary).toContain('## Steering during this turn')
    expect(summary).toContain('Also keep the referral badge visible')
    expect(summary).toContain('## Task list')
    expect(summary).toContain('- (in progress) Registration flow')
    expect(summary).toContain('## Files already created or changed')
    expect(summary).toContain('/repo/src/referral.ts')
    expect(summary).toContain('/repo/src/AccountPage.svelte')
    expect(summary).toContain('Thread id: thread-test')
    expect(summary).toContain('## Current request')
    expect(summary).toContain('Put the referral code above AI credits')
    expect(ctx.notify).not.toHaveBeenCalled()
  })
})
